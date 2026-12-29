import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { warn } from '../log.js';
import { RpcPeer, stdioTransport } from './jsonrpc.js';
import { sandboxArgv } from './sandbox.js';
import type { Runner, RunnerEvents, RunnerOptions } from './types.js';
import { AcpUsage } from './usage.js';
import { STOP_GRACE_MS, stopChild } from './child.js';
import { t, type MessageKey } from '../i18n/index.js';

const KIND_LABEL: Record<string, MessageKey> = {
  allow_once: 'core.runners.perm.allow',
  allow_always: 'core.runners.perm.allowAlways',
  reject_once: 'core.runners.perm.reject',
  reject_always: 'core.runners.perm.rejectAlways',
};

/**
 * Any agent that speaks the Agent Client Protocol over stdio
 * (Antigravity `agy acp`, `opencode acp`, Gemini CLI `--experimental-acp`, ...).
 */
export class AcpRunner implements Runner {
  /** stop(): how long the CLI gets after SIGTERM before SIGKILL. */
  stopGraceMs = STOP_GRACE_MS;
  readonly persistent = false;
  private proc?: ChildProcessWithoutNullStreams;
  private rpc?: RpcPeer;
  private sessionId?: string;
  private inTurn = false;
  private loading = false;
  private needsPreamble = false;
  private queue: string[] = [];
  private seenTools = new Set<string>();
  private permits = new Map<string, (optionId: string | null) => void>();
  private nextPermit = 1;
  private stderrTail: string[] = [];
  private usage = new AcpUsage();
  private model?: string;
  /** Config option that selects the model, when the agent has no `models`. */
  private modelOption?: string;

  constructor(private o: RunnerOptions, private ev: RunnerEvents) {}

  async start(): Promise<void> {
    const [bin, ...args] = sandboxArgv(this.o.command, this.o);
    const proc = spawn(bin, args, { cwd: this.o.cwd, env: this.o.env, stdio: 'pipe' });
    this.proc = proc;
    proc.on('error', (e) => warn('acp spawn error', e.message));
    proc.stderr.on('data', (d) => {
      this.stderrTail.push(String(d));
      if (this.stderrTail.length > 20) this.stderrTail.shift();
    });
    proc.on('exit', (code) => {
      this.proc = undefined;
      if (this.inTurn) {
        this.inTurn = false;
        this.ev.turnEnd({ ok: false, error: `agent exited (${code})` });
      }
      this.ev.exit(code, this.stderrTail.join('').slice(-2000));
    });
    this.rpc = new RpcPeer(stdioTransport(proc), { notify: (m, p) => this.onNotify(m, p), request: (m, p) => this.onRequest(m, p) }, true);
    const init: any = await this.rpc.call('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'tgmux', version: '0.2.0' },
    });
    const canLoad = !!init?.agentCapabilities?.loadSession;
    if (this.o.resumeId && canLoad) {
      // session/load replays history as updates; do not forward the replay to chat.
      this.loading = true;
      try {
        this.setModel(await this.rpc.call('session/load', { sessionId: this.o.resumeId, cwd: this.o.cwd, mcpServers: [] }));
        this.sessionId = this.o.resumeId;
      } catch (e: any) {
        warn(`acp: load ${this.o.resumeId} failed (${e.message}); starting a new session`);
      } finally {
        this.loading = false;
      }
    }
    if (!this.sessionId) {
      const res: any = await this.rpc.call('session/new', { cwd: this.o.cwd, mcpServers: [] });
      this.sessionId = res.sessionId;
      this.setModel(res);
      this.needsPreamble = true;
    }
    const model = this.o.agentOptions.model;
    // Newer agents offer the model as a config option; the older call is `session/set_model`.
    if (model && String(model) !== this.model)
      await (this.modelOption
        ? this.rpc.call('session/set_config_option', { sessionId: this.sessionId, configId: this.modelOption, value: String(model) })
        : this.rpc.call('session/set_model', { sessionId: this.sessionId, modelId: model })
      ).then(
        () => this.setModel({ models: { currentModelId: String(model) } }),
        (e) => warn('acp set_model', e.message),
      );
    this.ev.init(this.sessionId!);
  }

  /** The session's model, from session/new, session/load or a config update (`models` or the `model` config option). */
  private setModel(r: any): void {
    const option = (Array.isArray(r?.configOptions) ? r.configOptions : []).find((o: any) => o?.category === 'model' || o?.id === 'model');
    if (option?.id && !r?.models) this.modelOption = String(option.id);
    const model = r?.models?.currentModelId ?? option?.currentValue;
    if (typeof model !== 'string' || !model || model === this.model) return;
    this.model = model;
    this.ev.usage?.({ model });
  }

  private onNotify(method: string, p: any): void {
    if (method !== 'session/update' || this.loading || p?.sessionId !== this.sessionId) return;
    const u = p.update || {};
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text') this.ev.text(u.content.text ?? '');
        break;
      case 'tool_call':
        if (u.toolCallId && !this.seenTools.has(u.toolCallId)) {
          this.seenTools.add(u.toolCallId);
          this.ev.tool(`🔧 ${String(u.title || u.name || u.kind || 'tool').split('\n')[0].slice(0, 160)}`, u.toolCallId);
          this.ev.textBreak();
        }
        break;
      case 'tool_call_update':
        if (u.toolCallId && (u.status === 'completed' || u.status === 'failed')) this.ev.toolResult?.(u.toolCallId, u.status === 'completed');
        break;
      case 'agent_thought_chunk':
        if (u.content?.type === 'text' && u.content.text) this.ev.thinking?.(u.content.text);
        break;
      case 'config_option_update':
        this.setModel(u);
        break;
      case 'usage_update':
        this.usage.onUpdate(u);
        break;
    }
  }

  private onRequest(method: string, p: any): Promise<unknown> {
    if (method !== 'session/request_permission') return Promise.reject(new Error(`tgmux does not support ${method}`));
    const id = `acp${this.nextPermit++}`;
    const options: { optionId: string; name: string; kind: string }[] = p.options || [];
    return new Promise((resolve) => {
      this.permits.set(id, (optionId) =>
        resolve({ outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } }),
      );
      const title = String(p.toolCall?.title || p.toolCall?.name || 'tool').split('\n')[0].slice(0, 200);
      if (!this.ev.permission) return this.answerPermission(id, '');
      this.ev.permission({
        id,
        title,
        options: options.map((o) => ({ id: o.optionId, label: KIND_LABEL[o.kind] ? t(KIND_LABEL[o.kind]) : o.name })),
      });
    });
  }

  answerPermission(id: string, optionId: string): void {
    const r = this.permits.get(id);
    if (!r) return;
    this.permits.delete(id);
    r(optionId || null);
  }

  async send(text: string): Promise<void> {
    if (this.inTurn) {
      this.queue.push(text);
      return;
    }
    this.prompt(text);
  }

  private prompt(text: string): void {
    this.inTurn = true;
    const body = this.needsPreamble ? `<tgmux_instructions>\n${this.o.systemPrompt}\n</tgmux_instructions>\n\n${text}` : text;
    this.needsPreamble = false;
    this.rpc!.call('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text: body }] }).then(
      (res: any) => {
        this.inTurn = false;
        const u = this.usage.flush(res);
        if (u) this.ev.usage?.({ ...u, ...(this.model ? { model: this.model } : {}) });
        const reason = res?.stopReason;
        this.ev.turnEnd({ ok: reason === 'end_turn', error: reason === 'end_turn' ? undefined : reason });
        const next = this.queue.shift();
        if (next !== undefined) this.prompt(next);
      },
      (e) => {
        this.inTurn = false;
        this.ev.turnEnd({ ok: false, error: e.message });
      },
    );
  }

  async interrupt(): Promise<boolean> {
    if (!this.rpc || !this.inTurn) return false;
    this.queue = [];
    for (const id of [...this.permits.keys()]) this.answerPermission(id, '');
    this.rpc.notify('session/cancel', { sessionId: this.sessionId });
    setTimeout(() => {
      if (this.inTurn && this.proc) this.proc.kill('SIGTERM');
    }, 8000).unref();
    return true;
  }

  async stop(): Promise<void> {
    const p = this.proc;
    if (!p) return;
    this.inTurn = false;
    await stopChild(p, this.stopGraceMs); // SIGTERM, wait for the exit, SIGKILL after the grace
  }

  alive(): boolean {
    return !!this.proc && this.proc.exitCode === null;
  }
}
