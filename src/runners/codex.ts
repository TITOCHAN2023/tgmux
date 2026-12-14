import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { paths } from '../config.js';
import { tmuxEnvFlags } from '../env.js';
import { log, warn } from '../log.js';
import { RpcPeer, stdioTransport, wsTransport, type RpcTransport } from './jsonrpc.js';
import { tmux, tmuxHasSession, TMUX_SOCKET } from './tmux.js';
import { codexAnswer, codexAskFromParams, type CodexAsk } from './ask.js';
import { sandboxArgv } from './sandbox.js';
import type { PermissionRequest, Runner, RunnerEvents, RunnerOptions } from './types.js';
import { CodexUsage } from './usage.js';
import { STOP_GRACE_MS, stopChild } from './child.js';
import { t } from '../i18n/index.js';

/** `codex app-server` flags from agent options (requestUserInput enables asking outside plan mode). */
function appServerFlags(o: RunnerOptions): string[] {
  return o.agentOptions.requestUserInput ? ['--enable', 'default_mode_request_user_input'] : [];
}

/** Strip the `/bin/bash -lc '...'` wrapper Codex puts around shell commands. */
function shellCmd(cmd: unknown): string {
  const s = Array.isArray(cmd) ? cmd.join(' ') : String(cmd ?? '');
  const m = s.match(/^\/bin\/(?:ba|z)?sh -l?c (['"])([\s\S]*)\1$/);
  return (m ? m[2] : s).split('\n')[0].slice(0, 160);
}

/**
 * Codex app-server protocol (JSON-RPC): threads, turns, item deltas,
 * approval requests as server->client requests. Subclasses provide the connection.
 */
abstract class CodexBase implements Runner {
  abstract readonly persistent: boolean;
  protected rpc?: RpcPeer;
  protected threadId?: string;
  private turnId?: string;
  protected inTurn = false;
  private queue: string[] = [];
  private approvals = new Map<string, (optionId: string) => void>();
  private nextApproval = 1;
  private asks = new Map<string, { ask: CodexAsk; resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private usage = new CodexUsage();
  protected closed = false;

  constructor(protected o: RunnerOptions, protected ev: RunnerEvents) {}

  /** Open the JSON-RPC channel to a running app-server. */
  protected abstract connect(): Promise<RpcTransport>;
  /** Called once the thread id is known. */
  protected async afterThread(): Promise<void> {}
  abstract stop(): Promise<void>;
  abstract alive(): boolean;
  protected abstract kill(): void;

  async start(): Promise<void> {
    const t = await this.connect();
    t.onClose(() => this.onClosed());
    this.rpc = new RpcPeer(t, { notify: (m, p) => this.onNotify(m, p), request: (m, p) => this.onRequest(m, p) }, false);
    await this.rpc.call('initialize', { clientInfo: { name: 'tgmux', version: '0.2.0' } });
    this.rpc.notify('initialized');

    const ao = this.o.agentOptions;
    const common = {
      cwd: this.o.cwd,
      approvalPolicy: (ao.approvalPolicy as string) ?? 'on-request',
      sandbox: (ao.sandbox as string) ?? 'workspace-write',
      ...(ao.model ? { model: ao.model } : {}),
      // Scheduled task --reasoning-effort (config override, like `codex -c model_reasoning_effort=…`).
      ...(ao.reasoningEffort ? { config: { model_reasoning_effort: String(ao.reasoningEffort) } } : {}),
      developerInstructions: this.o.systemPrompt,
    };
    let res: any;
    if (this.o.resumeId) {
      try {
        res = await this.rpc.call('thread/resume', { threadId: this.o.resumeId, ...common });
      } catch (e: any) {
        warn(`codex: resume ${this.o.resumeId} failed (${e.message}); starting a new thread`);
      }
    }
    if (!res && this.o.forkFrom) {
      try {
        res = await this.rpc.call('thread/fork', { threadId: this.o.forkFrom, ...common });
      } catch (e: any) {
        warn(`codex: fork ${this.o.forkFrom} failed (${e.message}); starting a new thread`);
      }
    }
    if (!res) res = await this.rpc.call('thread/start', common);
    this.threadId = res.thread.id;
    this.ev.init(this.threadId!);
    await this.afterThread();
  }

  private onClosed(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.inTurn) {
      this.inTurn = false;
      this.ev.turnEnd({ ok: false, error: 'codex connection closed' });
    }
    this.ev.exit(null, 'codex app-server connection closed');
  }

  private onNotify(method: string, p: any): void {
    if (p?.threadId && this.threadId && p.threadId !== this.threadId) return;
    switch (method) {
      case 'item/agentMessage/delta':
        this.ev.text(p.delta ?? '');
        break;
      case 'item/started': {
        const it = p.item || {};
        if (it.type === 'agentMessage') this.ev.textBreak();
        else if (it.type === 'commandExecution') this.ev.tool(`🔧 shell: ${shellCmd(it.command)}`, it.id);
        else if (it.type === 'fileChange') {
          const files = (it.changes || []).map((c: any) => c.path).filter(Boolean);
          this.ev.tool(`🔧 edit: ${files.join(', ').slice(0, 160) || 'files'}`, it.id);
        } else if (it.type === 'mcpToolCall') this.ev.tool(`🔧 ${it.server ?? 'mcp'}.${it.tool ?? ''}`, it.id);
        else if (it.type === 'webSearch') this.ev.tool(`🔧 web search: ${it.query ?? ''}`, it.id);
        // Collab (sub-agent) calls: the status header counts tools named "collab…".
        else if (it.type === 'collabAgentToolCall') this.ev.tool(`collab: ${collabDesc(it)}`, it.id);
        break;
      }
      case 'item/completed': {
        const it = p.item || {};
        if (it.id && ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'collabAgentToolCall'].includes(it.type)) {
          const failed = it.status === 'failed' || it.status === 'declined' || (typeof it.exitCode === 'number' && it.exitCode !== 0);
          this.ev.toolResult?.(it.id, !failed);
        }
        break;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        if (p.delta) this.ev.thinking?.(p.delta);
        break;
      case 'turn/started':
        this.turnId = p.turn?.id;
        this.inTurn = true;
        break;
      case 'thread/tokenUsage/updated':
        this.usage.onUpdate(p);
        break;
      case 'turn/completed': {
        const t = p.turn || {};
        const u = this.usage.flush();
        if (u) this.ev.usage?.(u);
        this.inTurn = false;
        this.turnId = undefined;
        const ok = t.status === 'completed';
        this.ev.turnEnd({ ok, error: ok ? undefined : t.error?.message || t.status });
        this.drain();
        break;
      }
    }
  }

  private onRequest(method: string, p: any): Promise<unknown> | unknown {
    if (method === 'item/tool/requestUserInput') return this.onUserInput(p);
    const v2 = method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval';
    const v1 = method === 'execCommandApproval' || method === 'applyPatchApproval';
    if (!v2 && !v1) throw new Error(`tgmux does not support ${method}`);
    const isCmd = method.includes('ommand') || method === 'execCommandApproval';
    const title = isCmd ? `shell: ${shellCmd(p.command)}` : `edit files${p.reason ? ` (${p.reason})` : ''}`;
    const opts = v2
      ? [
          { id: 'accept', label: t('core.runners.perm.allow') },
          { id: 'acceptForSession', label: t('core.runners.perm.allowSession') },
          { id: 'decline', label: t('core.runners.perm.reject') },
        ]
      : [
          { id: 'approved', label: t('core.runners.perm.allow') },
          { id: 'approved_for_session', label: t('core.runners.perm.allowSession') },
          { id: 'denied', label: t('core.runners.perm.reject') },
        ];
    const id = `cx${this.nextApproval++}`;
    return new Promise((resolve) => {
      this.approvals.set(id, (optionId) => resolve({ decision: optionId }));
      if (this.ev.permission) this.ev.permission({ id, title, options: opts } satisfies PermissionRequest);
      else this.answerPermission(id, v2 ? 'decline' : 'denied');
    });
  }

  /** request_user_input: forward the questions; the JSON-RPC reply waits for the answer. */
  private onUserInput(p: any): Promise<unknown> {
    const ask = codexAskFromParams(p);
    if (!this.ev.ask) return Promise.reject(new Error('questions cannot be shown to the user right now'));
    return new Promise((resolve, reject) => {
      this.asks.set(ask.req.id, { ask, resolve, reject });
      this.ev.ask!(ask.req);
    });
  }

  answerAsk(id: string, answers: string[][] | undefined): void {
    const a = this.asks.get(id);
    if (!a) return;
    this.asks.delete(id);
    if (answers) a.resolve(codexAnswer(a.ask, answers));
    else a.reject(new Error('the user dismissed these questions without answering'));
  }

  answerPermission(id: string, optionId: string): void {
    const r = this.approvals.get(id);
    if (!r) return;
    this.approvals.delete(id);
    r(optionId);
  }

  readonly setNameWhileBusy = true;

  /** app-server `thread/name/set` (present in the v2 schema; older servers answer "method not found"). */
  async setName(name: string): Promise<boolean> {
    if (!this.rpc || !this.threadId || this.closed) return false;
    try {
      await this.rpc.call('thread/name/set', { threadId: this.threadId, name });
      return true;
    } catch (e: any) {
      if (/method not found|unknown (method|variant)|-32601/i.test(String(e?.message))) return false;
      throw e;
    }
  }

  async send(text: string): Promise<void> {
    if (this.inTurn) {
      this.queue.push(text);
      return;
    }
    await this.startTurn(text);
  }

  private async startTurn(text: string): Promise<void> {
    this.inTurn = true;
    const res: any = await this.rpc!.call('turn/start', { threadId: this.threadId, input: [{ type: 'text', text }] });
    this.turnId ??= res?.turn?.id;
  }

  private drain(): void {
    const next = this.queue.shift();
    if (next !== undefined) this.startTurn(next).catch((e) => this.ev.turnEnd({ ok: false, error: e.message }));
  }

  async interrupt(): Promise<boolean> {
    if (!this.rpc || !this.inTurn) return false;
    this.queue = [];
    for (const id of [...this.approvals.keys()]) this.answerPermission(id, 'decline');
    for (const id of [...this.asks.keys()]) this.answerAsk(id, undefined);
    if (this.turnId) await this.rpc.call('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }).catch(() => {});
    setTimeout(() => {
      if (this.inTurn) this.kill();
    }, 8000).unref();
    return true;
  }
}

/** Headless: `codex app-server` over stdio, owned by the daemon. */
export class CodexAppRunner extends CodexBase {
  /** stop(): how long the CLI gets after SIGTERM before SIGKILL. */
  stopGraceMs = STOP_GRACE_MS;
  readonly persistent = false;
  private proc?: ChildProcessWithoutNullStreams;

  protected async connect(): Promise<RpcTransport> {
    const [bin, ...rest] = sandboxArgv([...this.o.command, 'app-server', ...appServerFlags(this.o)], this.o);
    const proc = spawn(bin, rest, { cwd: this.o.cwd, env: this.o.env, stdio: 'pipe' });
    this.proc = proc;
    proc.on('error', (e) => warn('codex spawn error', e.message));
    proc.stderr.resume();
    return stdioTransport(proc);
  }

  protected kill(): void {
    this.proc?.kill('SIGTERM');
  }

  async stop(): Promise<void> {
    const p = this.proc;
    if (!p) return;
    this.closed = true;
    this.inTurn = false;
    await stopChild(p, this.stopGraceMs); // SIGTERM, wait for the exit, SIGKILL after the grace
  }

  alive(): boolean {
    return !this.closed && !!this.proc && this.proc.exitCode === null;
  }
}

/**
 * tmux hybrid (as botmux does): the app-server runs in tmux window "server" on a unix socket;
 * window "tui" runs `codex --remote` on the same thread so a human can attach to the real TUI.
 * The daemon drives turns over the socket and survives restarts by reconnecting.
 */
export class CodexTmuxRunner extends CodexBase {
  readonly persistent = true;

  constructor(o: RunnerOptions & { sessionName: string }, ev: RunnerEvents) {
    super(o, ev);
  }

  private get name(): string {
    return (this.o as RunnerOptions & { sessionName: string }).sessionName;
  }

  private get sock(): string {
    // Own directory: a sandboxed app-server gets exactly this one bound into run/ (src/runners/sandbox.ts).
    return path.join(this.sockDir, 'app.sock');
  }

  private get sockDir(): string {
    return path.join(paths.run, `${this.name}.codex`);
  }

  protected async connect(): Promise<RpcTransport> {
    if (!tmuxHasSession(this.name)) {
      fs.mkdirSync(this.sockDir, { recursive: true, mode: 0o700 });
      if (fs.existsSync(this.sock)) fs.unlinkSync(this.sock);
      const envArgs = tmuxEnvFlags(this.o.env);
      await tmux(['new-session', '-d', '-s', this.name, '-n', 'server', '-x', '110', '-y', '45', '-c', this.o.cwd, ...envArgs, '--',
        ...sandboxArgv([...this.o.command, 'app-server', ...appServerFlags(this.o), '--listen', `unix://${this.sock}`], { ...this.o, tty: true, runRw: [this.sockDir] })]);
      log(`tmux: started codex app-server in ${this.name}`);
    } else {
      log(`tmux: reattach codex ${this.name}`);
    }
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        const ws = await openWs(this.sock);
        return wsTransport(ws);
      } catch (e: any) {
        if (Date.now() > deadline) throw new Error(`cannot connect to codex app-server: ${e.message}`);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  protected async afterThread(): Promise<void> {
    const windows = await tmux(['list-windows', '-t', `=${this.name}`, '-F', '#{window_name}']).catch(() => '');
    if (windows.split('\n').includes('tui')) return;
    await tmux(['new-window', '-t', `=${this.name}:`, '-n', 'tui', '-c', this.o.cwd, ...tmuxEnvFlags(this.o.env), '--',
      ...sandboxArgv([...this.o.command, 'resume', '--remote', `unix://${this.sock}`, this.threadId!], { ...this.o, tty: true, runRw: [this.sockDir] })]);
  }

  protected kill(): void {
    void this.stop();
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.inTurn = false;
    await tmux(['kill-session', '-t', `=${this.name}`]).catch(() => {});
  }

  alive(): boolean {
    return !this.closed && tmuxHasSession(this.name);
  }

  attachCommand(): string {
    return `tmux -L ${TMUX_SOCKET} attach -t ${this.name}`;
  }
}

function openWs(sock: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(sock)) return reject(new Error('socket not ready'));
    // Codex symlinks the socket into a short /tmp path; connect there (sun_path is ~108 bytes).
    const real = fs.realpathSync(sock);
    const ws = new WebSocket(`ws+unix://${real}:/`);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

/** One-line description of a Codex collabAgentToolCall item: its tool and a prompt snippet. */
export function collabDesc(it: any): string {
  const tool = typeof it?.tool === 'string' && it.tool ? it.tool : 'agent';
  const prompt = typeof it?.prompt === 'string' ? it.prompt.replace(/\s+/g, ' ').trim() : '';
  return (prompt ? `${tool} ${prompt}` : tool).slice(0, 120);
}
