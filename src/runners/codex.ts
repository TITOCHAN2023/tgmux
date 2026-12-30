import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { paths } from '../config.js';
import { tmuxEnvFlags } from '../env.js';
import { log, warn } from '../log.js';
import { RpcPeer, stdioTransport, wsTransport, type RpcTransport } from './jsonrpc.js';
import { tmux, tmuxHasSession, TMUX_SOCKET } from './tmux.js';
import { codexAnswer, codexAskFromParams, type CodexAsk } from './ask.js';
import { sandboxArgv, sandboxTmp } from './sandbox.js';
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
  /** The rules are in the system prompt / developer instructions. */
  readonly keepsRules = true;
  protected rpc?: RpcPeer;
  protected threadId?: string;
  private turnId?: string;
  protected inTurn = false;
  private queue: string[] = [];
  private approvals = new Map<string, (optionId: string) => void>();
  private nextApproval = 1;
  private asks = new Map<string, { ask: CodexAsk; resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private usage = new CodexUsage();
  /** The thread's model (thread/start, thread/resume). */
  private model?: string;
  protected closed = false;
  /** Collab agents spawned by this thread: child thread id -> last known status. */
  private agents = new Map<string, string>();
  /** Child thread id -> the spawnAgent tool item still shown as running on the card. */
  private spawnItems = new Map<string, string>();
  private lastBackground = 0;
  private replaying = false;

  constructor(protected o: RunnerOptions, protected ev: RunnerEvents) {}

  /** Open the JSON-RPC channel to a running app-server. */
  protected abstract connect(): Promise<RpcTransport>;
  /** Called once the thread id is known. */
  protected async afterThread(): Promise<void> {}
  /** A protocol turn completed (tmux: the thread now has a rollout, so a `--remote` TUI can resume it). */
  protected onTurnCompleted(): void {}
  /** The thread was resumed or forked (it has a rollout), as opposed to started fresh. */
  protected persisted = false;
  abstract stop(): Promise<void>;
  abstract alive(): boolean;
  protected abstract kill(): void;

  async start(): Promise<void> {
    const transport = await this.connect();
    transport.onClose(() => this.onClosed());
    this.rpc = new RpcPeer(transport, { notify: (m, p) => this.onNotify(m, p), request: (m, p) => this.onRequest(m, p) }, false);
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
    this.common = common;
    let res: any;
    let resumeFailed = false;
    if (this.o.resumeId) {
      try {
        res = await this.rpc.call('thread/resume', { threadId: this.o.resumeId, ...common });
        this.persisted = true;
      } catch (e: any) {
        resumeFailed = true;
        warn(`codex: resume ${this.o.resumeId} failed (${e.message})`);
        // A fresh thread has no rollout until its first turn completes, so a restart during that
        // turn cannot resume it. The app-server in tmux still has it loaded: rejoin it there.
        if (this.reattached) res = await this.rejoinLoaded(this.o.resumeId);
        if (res) resumeFailed = false;
        else warn('codex: starting a new thread');
      }
    }
    if (!res && this.o.forkFrom) {
      try {
        res = await this.rpc.call('thread/fork', { threadId: this.o.forkFrom, ...common });
        this.persisted = true;
      } catch (e: any) {
        warn(`codex: fork ${this.o.forkFrom} failed (${e.message}); starting a new thread`);
      }
    }
    if (!res) res = await this.rpc.call('thread/start', common);
    this.threadId = res.thread.id;
    this.ev.init(this.threadId!);
    const model = res.model ?? res.thread.model;
    if (typeof model === 'string' && model) {
      this.model = model;
      this.ev.usage?.({ model });
    }
    await this.afterThread();
    if (!this.o.resumeTurnAt) return;
    if (resumeFailed) {
      // The turn in flight belonged to a thread that is gone (first turn, app-server restarted too):
      // say so instead of leaving the card spinning; the user can /retry into the new thread.
      setTimeout(() => this.ev.turnEnd({ ok: false, error: t('core.runners.codex.firstTurnLost') }), 0);
      return;
    }
    if (this.detached) {
      // Rejoined without a subscription: follow the turn by polling the thread status.
      if (res.thread?.status?.type === 'active') {
        log('codex: first turn still running after restart; following it by polling');
        this.inTurn = true;
        this.detachedSince = this.o.resumeTurnAt;
      } else setTimeout(() => void this.detachedTurnDone(this.o.resumeTurnAt!), 0);
      return;
    }
    await this.recoverTurn(res.thread, this.o.resumeTurnAt);
  }

  /** thread/start | thread/resume parameters (also for re-subscribing a rejoined thread). */
  private common: Record<string, unknown> = {};
  /** connect() found the app-server already running (tmux kept it across a daemon restart). */
  protected reattached = false;
  /** Rejoined a loaded thread without a subscription: turn state comes from polling thread/read. */
  private detached = false;
  private detachedSince?: number;
  private detachedTimer?: NodeJS.Timeout;
  /** Poll cadence while detached (tests shorten it). */
  detachedPollMs = 1000;

  /**
   * Resume failed but the app-server is the one that ran the thread: if the thread is still loaded,
   * rejoin it. First a metadata-only resume (rejoins a running thread without reading a rollout);
   * if the server refuses that too, adopt the id and follow the thread with thread/read until it
   * has a rollout, then subscribe with a normal resume.
   */
  private async rejoinLoaded(id: string): Promise<any> {
    const loaded: any = await this.rpc!.call('thread/loaded/list', {}).catch(() => undefined);
    if (!Array.isArray(loaded?.data) || !loaded.data.includes(id)) return undefined;
    try {
      const r: any = await this.rpc!.call('thread/resume', { threadId: id, excludeTurns: true, ...this.common });
      log(`codex: rejoined loaded thread ${id} (metadata-only resume)`);
      return r;
    } catch (e: any) {
      log(`codex: metadata-only resume of ${id} refused (${e.message}); following it by polling`);
    }
    const r: any = await this.rpc!.call('thread/read', { threadId: id }).catch(() => undefined);
    this.detached = true;
    this.pollDetached();
    return { thread: { ...(r?.thread ?? {}), id, status: r?.thread?.status ?? { type: 'idle' } } };
  }

  private pollDetached(): void {
    clearTimeout(this.detachedTimer);
    this.detachedTimer = setTimeout(() => void this.pollDetachedOnce(), this.detachedPollMs);
    this.detachedTimer.unref?.();
  }

  private async pollDetachedOnce(): Promise<void> {
    if (!this.detached || this.closed || !this.rpc) return;
    const r: any = await this.rpc.call('thread/read', { threadId: this.threadId }).catch(() => undefined);
    const active = r?.thread?.status?.type === 'active';
    if (active && !this.inTurn) {
      // A turn started that this connection is not subscribed to (typed into the TUI).
      this.inTurn = true;
      this.detachedSince = Date.now();
    } else if (!active && r && this.inTurn) {
      await this.detachedTurnDone(this.detachedSince ?? Date.now());
    }
    if (this.detached) this.pollDetached();
  }

  /** A turn followed by polling is over: subscribe now (the thread has a rollout), replay it, end it. */
  private async detachedTurnDone(since: number): Promise<void> {
    if (this.closed) return;
    this.inTurn = false;
    this.turnId = undefined;
    this.detachedSince = undefined;
    let thread: any;
    try {
      thread = (await this.rpc!.call('thread/resume', { threadId: this.threadId, ...this.common }))?.thread;
      this.detached = false;
      this.persisted = true;
      clearTimeout(this.detachedTimer);
      log(`codex: re-subscribed to thread ${this.threadId}`);
    } catch (e: any) {
      warn(`codex: re-subscribing ${this.threadId} failed (${e.message}); still polling`);
    }
    if (!Array.isArray(thread?.turns) || !thread.turns.length) {
      const r: any = await this.rpc!.call('thread/read', { threadId: this.threadId, includeTurns: true }).catch(() => undefined);
      thread = { ...(thread ?? {}), ...(r?.thread ?? {}) };
    }
    this.onTurnCompleted();
    // The thread is idle now: recoverTurn replays the turn's items and ends it as recorded.
    await this.recoverTurn({ ...thread, status: { type: 'idle' } }, since);
    this.drain();
  }

  /**
   * Daemon restart in the middle of a turn: the app-server kept running (tmux). Replay the items of
   * the turn(s) that started since `since` from the thread, then either keep the turn open (still in
   * progress: later notifications continue it) or end it as the thread recorded.
   */
  private async recoverTurn(thread: any, since: number): Promise<void> {
    let turns: any[] = Array.isArray(thread?.turns) ? thread.turns : [];
    if (!turns.length) {
      const r: any = await this.rpc!.call('thread/read', { threadId: this.threadId, includeTurns: true }).catch(() => undefined);
      if (Array.isArray(r?.thread?.turns)) turns = r.thread.turns;
    }
    const mine = turns.filter((tu) => typeof tu?.startedAt !== 'number' || tu.startedAt * 1000 >= since - 10_000);
    const last = mine[mine.length - 1];
    for (const tu of mine) {
      for (const it of Array.isArray(tu.items) ? tu.items : []) this.replayItem(it);
    }
    const active = thread?.status?.type === 'active';
    if (last?.status === 'inProgress' || (!last && active)) {
      log(`codex: turn in flight after restart (${last?.id ?? 'unknown id'}); following it`);
      this.inTurn = true;
      this.turnId = last?.id;
      return;
    }
    const ok = !last || last.status === 'completed';
    log(`codex: the turn in flight at restart ended while tgmux was down (${last?.status ?? 'not found'})`);
    // After start() resolves, so the manager has the runner when the turn ends.
    setTimeout(() => this.ev.turnEnd({ ok, error: ok ? undefined : last?.error?.message || last?.status }), 0);
  }

  /** One completed thread item as runner events (restart replay). */
  private replayItem(it: any): void {
    if (!it || typeof it !== 'object') return;
    if (it.type === 'agentMessage' && typeof it.text === 'string' && it.text) {
      this.ev.textBreak();
      this.ev.text(it.text);
      return;
    }
    // Collab agents of a replayed turn are not tracked: their later state is unknown.
    this.replaying = true;
    try {
      this.itemStarted(it);
      if (it.status && it.status !== 'inProgress') this.itemCompleted(it);
    } finally {
      this.replaying = false;
    }
  }

  /** The app-server reports a turn in progress on this thread. */
  get protocolBusy(): boolean {
    return this.inTurn;
  }

  /** Collab agents still running (pendingInit / running). */
  get runningAgents(): number {
    let n = 0;
    for (const st of this.agents.values()) if (st === 'pendingInit' || st === 'running') n++;
    return n;
  }

  /** Report the running collab agents when the count changed (the card shows them after the main turn). */
  protected reportBackground(force = false): void {
    const n = this.runningAgents;
    if (!force && n === this.lastBackground) return;
    this.lastBackground = n;
    this.ev.background?.(n);
  }

  private setAgent(threadId: string, status: string): void {
    if (!threadId || !status) return;
    this.agents.set(threadId, status);
    if (status !== 'pendingInit' && status !== 'running') {
      const item = this.spawnItems.get(threadId);
      if (item) {
        this.spawnItems.delete(threadId);
        this.ev.toolResult?.(item, status === 'completed' || status === 'shutdown');
      }
    }
    this.reportBackground();
  }

  /** Notifications of a collab child thread (its own turns / status). */
  private onChild(method: string, p: any): void {
    const id = p.threadId as string;
    if (method === 'turn/started') this.setAgent(id, 'running');
    else if (method === 'turn/completed') this.setAgent(id, p.turn?.status === 'failed' ? 'errored' : 'completed');
    else if (method === 'thread/status/changed') {
      const ty = p.status?.type;
      if (ty === 'active') this.setAgent(id, 'running');
      else if (ty === 'idle') this.setAgent(id, 'completed');
      else if (ty === 'systemError') this.setAgent(id, 'errored');
      else if (ty === 'notLoaded') this.setAgent(id, 'shutdown');
    } else if (method === 'thread/closed') this.setAgent(id, 'shutdown');
  }

  private itemStarted(it: any): void {
    if (it.type === 'agentMessage') this.ev.textBreak();
    else if (it.type === 'commandExecution') this.ev.tool(`🔧 shell: ${shellCmd(it.command)}`, it.id);
    else if (it.type === 'fileChange') {
      const files = (it.changes || []).map((c: any) => c.path).filter(Boolean);
      this.ev.tool(`🔧 edit: ${files.join(', ').slice(0, 160) || 'files'}`, it.id);
    } else if (it.type === 'mcpToolCall') this.ev.tool(`🔧 ${it.server ?? 'mcp'}.${it.tool ?? ''}`, it.id);
    else if (it.type === 'webSearch') this.ev.tool(`🔧 web search: ${it.query ?? ''}`, it.id);
    else if (it.type === 'collabAgentToolCall') {
      // A spawned agent is a subtask (the status header counts "collab…" tools still open) until
      // the agent itself finishes; the other collab tools (wait, sendInput, closeAgent…) are plain tools.
      if (isSpawn(it)) {
        this.ev.tool(`collab: ${collabDesc(it)}`, it.id);
        this.trackSpawn(it);
      } else this.ev.tool(`🔧 agents.${collabDesc(it)}`, it.id);
    }
  }

  private trackSpawn(it: any): void {
    if (this.replaying) return;
    for (const tid of Array.isArray(it.receiverThreadIds) ? it.receiverThreadIds : []) {
      if (typeof tid !== 'string' || this.spawnItems.has(tid) || this.agents.has(tid)) continue;
      this.spawnItems.set(tid, it.id);
      this.setAgent(tid, it.agentsStates?.[tid]?.status ?? 'running');
    }
  }

  private itemCompleted(it: any): void {
    if (!it.id || !['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'collabAgentToolCall'].includes(it.type)) return;
    const failed = it.status === 'failed' || it.status === 'declined' || (typeof it.exitCode === 'number' && it.exitCode !== 0);
    if (it.type === 'collabAgentToolCall') {
      if (isSpawn(it)) this.trackSpawn(it);
      for (const [tid, st] of Object.entries(it.agentsStates ?? {})) {
        const status = (st as any)?.status;
        if (typeof status === 'string' && !this.replaying && (this.agents.has(tid) || isSpawn(it))) this.setAgent(tid, status);
      }
      // A spawn stays open while its agent runs; a failed spawn, or one whose agent is unknown, ends here.
      if (isSpawn(it) && !failed && [...this.spawnItems.values()].includes(it.id)) return;
    }
    this.ev.toolResult?.(it.id, !failed);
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

  /** Read-only observer of the main thread's notifications (send mode: botmux CoT collector). */
  observe?: (method: string, params: any) => void;

  private onNotify(method: string, p: any): void {
    if (p?.threadId && this.threadId && p.threadId !== this.threadId) {
      if (this.agents.has(p.threadId)) this.onChild(method, p);
      return;
    }
    this.observe?.(method, p);
    switch (method) {
      case 'item/agentMessage/delta':
        this.ev.text(p.delta ?? '');
        break;
      case 'item/started':
        this.itemStarted(p.item || {});
        break;
      case 'item/completed':
        this.itemCompleted(p.item || {});
        break;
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
        this.inTurn = false;
        this.turnId = undefined;
        this.onTurnCompleted();
        const u = this.usage.flush();
        if (u) this.ev.usage?.({ ...(this.model ? { model: this.model } : {}), ...u });
        const ok = t.status === 'completed';
        this.ev.turnEnd({ ok, error: ok ? undefined : t.error?.message || t.status });
        if (this.runningAgents) this.reportBackground(true);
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
      this.reattached = true;
      log(`tmux: reattach codex ${this.name}`);
    }
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        const ws = await openWs(this.sock, this.o.sandbox && process.platform === 'linux' ? sandboxTmp(this.o.env.TGMUX_SESSION) : undefined);
        return wsTransport(ws);
      } catch (e: any) {
        if (Date.now() > deadline) throw new Error(`cannot connect to codex app-server: ${e.message}`);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  /**
   * The `codex resume --remote` window. A fresh thread has no rollout until its first turn completes
   * and the TUI cannot resume it before (codex 0.163: "no rollout found"), so it opens then.
   */
  protected async afterThread(): Promise<void> {
    if (this.persisted) await this.openTui();
  }

  protected onTurnCompleted(): void {
    if (!this.tuiOpen) void this.openTui().catch((e) => warn('codex tui window', e?.message));
  }

  private tuiOpen = false;
  get hasTui(): boolean {
    return this.tuiOpen;
  }

  private async openTui(): Promise<void> {
    if (this.tuiOpen || this.closed) return;
    const windows = await tmux(['list-windows', '-t', `=${this.name}`, '-F', '#{window_name}']).catch(() => '');
    if (!windows.split('\n').includes('tui')) {
      await tmux(['new-window', '-t', `=${this.name}:`, '-n', 'tui', '-c', this.o.cwd, ...tmuxEnvFlags(this.o.env), '--',
        // No startup update dialog: nobody may be at the pane to answer it (botmux does the same).
        ...sandboxArgv([...this.o.command, '-c', 'check_for_update_on_startup=false', 'resume', '--remote', `unix://${this.sock}`, this.threadId!], { ...this.o, tty: true, runRw: [this.sockDir] })]);
    }
    this.tuiOpen = true;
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

/** Codex makes `sock` a link to a socket in /tmp; a sandboxed one has a /tmp of its own (`tmp`). */
export function socketOnHost(sock: string, tmp?: string): string {
  if (!tmp) return fs.realpathSync(sock);
  const to = fs.lstatSync(sock).isSymbolicLink() ? path.resolve(path.dirname(sock), fs.readlinkSync(sock)) : sock;
  const real = fs.realpathSync(to.startsWith('/tmp/') ? path.join(tmp, to.slice(5)) : to);
  // Written from inside: nothing but the session's own socket.
  if (![tmp, path.dirname(sock)].some((d) => real.startsWith(fs.realpathSync(d) + path.sep))) throw new Error('codex socket points outside its sandbox');
  // sun_path is ~108 bytes: a short way to the same directory.
  if (real.length < 100) return real;
  const link = path.join(os.tmpdir(), `tgmux-cx-${process.getuid?.() ?? 0}`);
  fs.mkdirSync(link, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(link).uid !== process.getuid?.() || !fs.lstatSync(link).isDirectory()) throw new Error(`${link} belongs to somebody else`);
  const short = path.join(link, createHash('sha256').update(path.dirname(real)).digest('hex').slice(0, 16));
  fs.rmSync(short, { force: true });
  fs.symlinkSync(path.dirname(real), short);
  return path.join(short, path.basename(real));
}

function openWs(sock: string, tmp?: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(sock)) return reject(new Error('socket not ready'));
    // Codex symlinks the socket into a short /tmp path; connect there (sun_path is ~108 bytes).
    const real = socketOnHost(sock, tmp);
    const ws = new WebSocket(`ws+unix://${real}:/`);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function isSpawn(it: any): boolean {
  return it?.tool === 'spawnAgent' || it?.tool === 'spawn_agent';
}

/** One-line description of a Codex collabAgentToolCall item: its tool and a prompt snippet. */
export function collabDesc(it: any): string {
  const tool = typeof it?.tool === 'string' && it.tool ? it.tool : 'agent';
  const prompt = typeof it?.prompt === 'string' ? it.prompt.replace(/\s+/g, ' ').trim() : '';
  return (prompt ? `${tool} ${prompt}` : tool).slice(0, 120);
}
