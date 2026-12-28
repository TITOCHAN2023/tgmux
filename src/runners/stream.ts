import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { warn } from '../log.js';
import { claudeAnswerMap, claudeAskFromInput } from './ask.js';
import { sandboxArgv } from './sandbox.js';
import { summarizeTool, type AskRequest, type Runner, type RunnerEvents, type RunnerOptions } from './types.js';
import { ClaudeStreamUsage } from './usage.js';
import { ClaudeBackground } from './background.js';
import { STOP_GRACE_MS, stopChild } from './child.js';
import { t } from '../i18n/index.js';

/**
 * Runs `claude -p` with stream-json in and out, kept alive across turns.
 * Structured events mean no terminal scraping and no idle heuristics.
 */
export class StreamRunner implements Runner {
  /** stop(): how long the CLI gets after SIGTERM before SIGKILL. */
  stopGraceMs = STOP_GRACE_MS;
  readonly persistent = false;
  /** The rules are in the system prompt / developer instructions. */
  readonly keepsRules = true;
  private proc?: ChildProcessWithoutNullStreams;
  private stderrTail: string[] = [];
  private inTurn = false;
  private pendingInputs = new Map<string, unknown>();
  private pendingAsks = new Map<string, { requestId: string; input: any; req: AskRequest }>();
  private usage = new ClaudeStreamUsage();
  /** Background agents / shells still running (status card after the main turn). */
  private bg = new ClaudeBackground();

  constructor(private o: RunnerOptions, private ev: RunnerEvents) {}

  async start(): Promise<void> {
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-mode', this.o.permissionMode,
      '--append-system-prompt', this.o.systemPrompt,
      '--allowedTools', 'Bash(tgmux send:*)',
      // Tool approvals come to us as control_request messages and are answered from Telegram buttons.
      '--permission-prompt-tool', 'stdio',
      ...(this.o.resumeId ? ['--resume', this.o.resumeId] : []),
      ...this.o.extraArgs,
    ];
    const [bin, ...rest] = sandboxArgv([...this.o.command, ...args], this.o);
    const proc = spawn(bin, rest, { cwd: this.o.cwd, env: this.o.env, stdio: 'pipe' });
    this.proc = proc;
    proc.on('error', (e) => warn('claude spawn error', e.message));
    proc.stdin.on('error', () => {}); // EPIPE when claude exits mid-write; 'exit' reports it
    readline.createInterface({ input: proc.stdout }).on('line', (l) => this.onLine(l));
    readline.createInterface({ input: proc.stderr }).on('line', (l) => {
      this.stderrTail.push(l);
      if (this.stderrTail.length > 20) this.stderrTail.shift();
    });
    proc.on('exit', (code) => {
      this.proc = undefined;
      if (this.inTurn) {
        this.inTurn = false;
        this.ev.turnEnd({ ok: false, error: this.stderrTail.slice(-3).join(' ').slice(0, 300) || `claude exited (${code})` });
      }
      this.ev.exit(code, this.stderrTail.join('\n'));
    });
  }

  private onLine(line: string): void {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (process.env.TGMUX_DEBUG) console.error('[claude]', line.slice(0, 300));
    // Skip subagent traffic; only the top-level conversation goes to chat.
    if (e.parent_tool_use_id) return;
    if (this.bg.observe(e)) this.ev.background?.(this.bg.count);
    switch (e.type) {
      case 'system':
        if (e.subtype === 'init' && e.session_id) this.ev.init(e.session_id);
        break;
      case 'stream_event': {
        const se = e.event;
        this.inTurn = true;
        if (se?.type === 'content_block_start' && se.content_block?.type === 'text') this.ev.textBreak();
        if (se?.type === 'content_block_delta' && se.delta?.type === 'text_delta') this.ev.text(se.delta.text);
        if (se?.type === 'content_block_delta' && se.delta?.type === 'thinking_delta' && se.delta.thinking) this.ev.thinking?.(se.delta.thinking);
        break;
      }
      case 'assistant':
        this.usage.onAssistant(e.message);
        for (const b of e.message?.content || []) {
          if (b.type === 'tool_use') this.ev.tool(summarizeTool(b.name, b.input), b.id);
        }
        break;
      case 'user':
        for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
          if (b?.type === 'tool_result') this.ev.toolResult?.(b.tool_use_id, !b.is_error);
        }
        break;
      case 'control_request': {
        const r = e.request || {};
        if (r.subtype === 'can_use_tool' && r.tool_name === 'AskUserQuestion') {
          this.onAskUserQuestion(e.request_id, r.input);
        } else if (r.subtype === 'can_use_tool') {
          this.pendingInputs.set(e.request_id, r.input);
          if (this.ev.permission) {
            this.ev.permission({
              id: e.request_id,
              title: summarizeTool(r.tool_name, r.input).replace(/^🔧 /, ''),
              options: [
                { id: 'allow', label: t('core.runners.perm.allow') },
                { id: 'deny', label: t('core.runners.perm.reject') },
              ],
            });
          } else {
            this.answerPermission(e.request_id, 'deny');
          }
        } else {
          this.write({ type: 'control_response', response: { subtype: 'error', request_id: e.request_id, error: `unsupported: ${r.subtype}` } });
        }
        break;
      }
      case 'result': {
        this.inTurn = false;
        const u = this.usage.onResult(e);
        if (u) this.ev.usage?.(u);
        this.ev.turnEnd({
          ok: e.subtype === 'success' && !e.is_error,
          error: e.is_error || e.subtype !== 'success' ? String(e.result || e.subtype || 'error').slice(0, 300) : undefined,
          costUsd: typeof e.total_cost_usd === 'number' ? e.total_cost_usd : undefined,
        });
        if (this.bg.count) this.ev.background?.(this.bg.count);
        break;
      }
    }
  }

  /** AskUserQuestion arrives as a can_use_tool request; the answer goes back as updatedInput.answers. */
  private onAskUserQuestion(requestId: string, input: any): void {
    const req = claudeAskFromInput(input, `sq-${requestId}`);
    if (!req || !this.ev.ask) {
      this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { behavior: 'deny', message: 'Questions cannot be shown to the user right now; ask in plain text instead.' } } });
      return;
    }
    this.pendingAsks.set(req.id, { requestId, input, req });
    this.ev.ask(req);
  }

  answerAsk(id: string, answers: string[][] | undefined): void {
    const p = this.pendingAsks.get(id);
    if (!p) return;
    this.pendingAsks.delete(id);
    if (!this.proc) return;
    const response = answers
      ? { behavior: 'allow', updatedInput: { ...p.input, answers: claudeAnswerMap(p.req, answers) } }
      : { behavior: 'deny', message: 'The user dismissed these questions in Telegram without answering. Do not assume an answer.' };
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: p.requestId, response } });
  }

  private write(obj: unknown): void {
    if (!this.proc) throw new Error('claude is not running');
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  async send(text: string): Promise<void> {
    this.inTurn = true;
    this.write({ type: 'user', message: { role: 'user', content: text } });
  }

  answerPermission(id: string, optionId: string): void {
    const allow = optionId === 'allow';
    if (!this.pendingInputs.has(id) || !this.proc) return;
    const input = this.pendingInputs.get(id);
    this.pendingInputs.delete(id);
    const response = allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'The user denied this from Telegram.' };
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
  }

  async interrupt(): Promise<boolean> {
    if (!this.proc) return false;
    for (const id of [...this.pendingAsks.keys()]) this.answerAsk(id, undefined);
    this.write({ type: 'control_request', request_id: crypto.randomUUID(), request: { subtype: 'interrupt' } });
    // If claude does not wrap up the turn on its own, kill it; the session is resumed on the next message.
    setTimeout(() => {
      if (this.inTurn && this.proc) this.proc.kill('SIGTERM');
    }, 8000).unref();
    return true;
  }

  async stop(): Promise<void> {
    if (!this.proc) return;
    const p = this.proc;
    this.inTurn = false;
    p.stdin.end();
    await stopChild(p, this.stopGraceMs); // SIGTERM, wait for the exit, SIGKILL after the grace
  }

  alive(): boolean {
    return !!this.proc && this.proc.exitCode === null;
  }
}
