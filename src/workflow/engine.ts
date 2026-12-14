import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { audit } from '../audit.js';
import { log, warn } from '../log.js';
import { escapeHtml, mdToHtml } from '../render.js';
import { readNoFollow, writePrivateFileAtomic } from '../secure-fs.js';
import { botOf, keyOf, type Target } from '../store.js';
import type { Button } from '../transport.js';
import { boardHtml, fmtDur, NODE_LABEL, RUN_LABEL, TERMINAL, topicLink, type NodeStatus, type RunStatus } from './board.js';
import {
  allNodes,
  checkResult,
  cut,
  DEFAULT_CONCURRENCY,
  DEFAULT_REVISIT_PER_PAIR,
  DEFAULT_REVISIT_PER_RUN,
  descendantsOf,
  edgesOf,
  evalCondition,
  extractJson,
  gateOf,
  loadWorkflow,
  nodeKind,
  nodeTimeoutMs,
  onErrorOf,
  renderTemplate,
  resolveParams,
  resultInstruction,
  topoOrder,
  triggerOf,
  validateWorkflow,
  WorkflowError,
  type NodeDef,
  type NodeKind,
  type NodeView,
  type TemplateCtx,
  type WorkflowDef,
} from './spec.js';

export type { NodeStatus, RunStatus } from './board.js';

/**
 * Runs workflows (src/workflow/spec.ts) as a DAG: botmux v3 semantics on Telegram.
 *
 *  - Scheduler: `pump()` walks every scope (top level + running loop bodies) in topological
 *    order. A pending node whose incoming edges have all settled is skipped (edge conditions /
 *    trigger rule / `when` not met), stopped at its human gate (approval card), or started when
 *    the run's concurrency allows. Parallel nodes run at once; two nodes that target the same
 *    session (same bot, chat and topic) take turns (a per-session lock, plus waiting while a
 *    person is talking to that session).
 *  - Agent node: renders the prompt (templates + upstream outputs + structured-result
 *    instructions), sends it into the session of its target — this chat/topic, or a new forum
 *    topic per node (multi-topic) — and waits for the turn to end. Its output is the turn's
 *    final reply text; in send mode that is the final `tgmux send` (manager AutoResult.output).
 *  - Failure: retries, then onError: block (受阻 card: retry / skip / cancel), fail (the run
 *    fails) or continue. Loops repeat their body until `until` holds; at the limit they block
 *    and a person may grant another round. A node may send its work back to an ancestor
 *    (revisit), within per-pair / per-run budgets a person may raise.
 *  - Persistence: one JSON file per run in `runsDir` (0600, atomic). After a daemon restart
 *    `resume()` re-runs nodes whose turn was in flight (a new attempt) and keeps gates and
 *    blocked nodes waiting; their buttons keep working.
 *  - The board message in the run's chat is edited in place (throttled).
 */

export interface Attempt {
  n: number;
  iteration?: number;
  startedAt: number;
  finishedAt?: number;
  status: NodeStatus;
  error?: string;
  prompt?: string;
  output?: string;
  sessionId?: string;
  bot?: string;
  note?: string;
}

export interface NodeRun {
  id: string;
  kind: NodeKind;
  /** Body node: its loop. */
  loop?: string;
  status: NodeStatus;
  /** Attempts started (also the stale-result guard). */
  attempt: number;
  /** Loop: current round and the limit (with grants); body node: the round it ran in. */
  iteration?: number;
  maxIterations?: number;
  startedAt?: number;
  finishedAt?: number;
  output?: string;
  result?: Record<string, unknown>;
  choice?: string;
  error?: string;
  sessionId?: string;
  bot?: string;
  /** Topic node: its forum topic and node card. */
  threadId?: number;
  cardId?: number;
  gate?: { messageId?: number; edit?: string; decision?: 'approved' | 'rejected'; by?: number; at?: number };
  block?: { kind: 'error' | 'loop' | 'revisit'; reason: string; messageId?: number; revisit?: { to: string; reason: string } };
  /** Why an ancestor sent this node back (shown in its next prompt). */
  revisitNote?: string;
  retriesUsed?: number;
  /** Loop: outputs of the previous round's body nodes, and the exit node's last output. */
  prev?: Record<string, string>;
  feedback?: string;
  attempts: Attempt[];
}

export interface RunEvent {
  at: number;
  kind: string;
  node?: string;
  text?: string;
}

export interface WorkflowRun {
  id: string;
  v: 2;
  workflow: string;
  def: WorkflowDef;
  /** Where the board lives (a new topic when the workflow says `topic: "new"`). */
  target: Target;
  /** Where the run was started. */
  origin?: Target;
  params: Record<string, string>;
  input: string;
  status: RunStatus;
  startedAt: number;
  finishedAt?: number;
  startedBy: { via: 'telegram' | 'session' | 'host' | 'dashboard'; userId?: number; sessionId?: string };
  source?: { draft?: string; file?: string };
  nodes: NodeRun[];
  events: RunEvent[];
  revisits: { pairs: Record<string, number>; total: number; grantPairs: Record<string, number>; grantTotal: number };
  reason?: string;
  statusMessageId?: number;
}

export interface TurnResult {
  sessionId: string;
  done: Promise<'done' | 'error' | 'interrupted'>;
  output?: Promise<string>;
  note?: string;
}

export interface WorkflowDeps {
  /** Library directory. */
  dir: string;
  /** One JSON file per run. */
  runsDir: string;
  /** v1 history file (workflow-runs.json), imported once. */
  legacyRunsFile?: string;
  /** Send a prompt into the session of `target` (creates it if needed). */
  deliver: (target: Target, text: string, o: { notice?: string; agent?: string; model?: string; effort?: string; cwd?: string; fromId?: number }) => Promise<TurnResult | void>;
  send: (target: Target, html: string, buttons?: Button[][]) => Promise<number>;
  edit: (target: Target, messageId: number, html: string, buttons?: Button[][]) => Promise<void>;
  createTopic?: (chatId: number, name: string, bot: string) => Promise<number>;
  /** Is the session of this target in a turn right now? */
  busy: (target: Target) => boolean;
  /** Interrupt the turn of this target (cancel / timeout). */
  stop: (target: Target) => Promise<void>;
  hasBot: (bot: string) => boolean;
  checkAgent?: (name: string) => string | undefined;
  now?: () => number;
  /** Poll interval while waiting for a busy session (tests shorten it). */
  pollMs?: number;
  /** Minimum interval between board edits (tests: 0). */
  boardMs?: number;
  /** Concurrent active runs (default 5). */
  maxConcurrent?: number;
}

const MAX_RUNS = 200;
const KEEP_OUTPUT = 32_000;
const KEEP_ATTEMPT = 4000;
const MAX_EVENTS = 400;
const MAX_ATTEMPTS = 40;
const EDIT_TTL = 10 * 60_000;

interface Ctl {
  attempt: number;
  aborted?: string;
  target?: Target;
  wake?: () => void;
}

const runFileRe = /^[0-9a-f]{8}\.json$/;

export class WorkflowEngine {
  private runs: WorkflowRun[] = [];
  private ctls = new Map<string, Ctl>();
  private locks = new Map<string, string>();
  private dirty = new Set<string>();
  private saveTimer?: NodeJS.Timeout;
  private pumping = new Set<string>();
  private again = new Set<string>();
  private boardAt = new Map<string, number>();
  private boardTimer = new Map<string, NodeJS.Timeout>();
  private boardChain = new Map<string, Promise<void>>();
  /** ✏️ waiting for a person's text: userId → what it edits. */
  private edits = new Map<number, { kind: 'gate'; run: string; node: string; chatId: number; threadId?: number; exp: number }>();
  /** Extra listeners (drafts) for text edits. */
  textHooks: ((m: { target: Target; text: string; fromId: number }) => boolean)[] = [];
  private now: () => number;
  private stopped = false;

  constructor(private d: WorkflowDeps) {
    this.now = d.now ?? Date.now;
    this.load();
  }

  // ---------------------------------------------------------------- persistence

  private load(): void {
    try {
      fs.mkdirSync(this.d.runsDir, { recursive: true, mode: 0o700 });
      for (const f of fs.readdirSync(this.d.runsDir)) {
        if (!runFileRe.test(f)) continue;
        try {
          const r = JSON.parse(readNoFollow(path.join(this.d.runsDir, f)));
          if (r?.v === 2 && Array.isArray(r.nodes)) this.runs.push(r);
        } catch (e: any) {
          warn(`workflow run ${f}: cannot read`, e?.message || e);
        }
      }
    } catch (e: any) {
      warn('workflow runs: cannot read', e?.message || e);
    }
    if (this.d.legacyRunsFile && fs.existsSync(this.d.legacyRunsFile)) this.importLegacy(this.d.legacyRunsFile);
    this.runs.sort((a, b) => a.startedAt - b.startedAt);
    this.prune();
  }

  /** v1 history: finished runs as they were; running ones are marked interrupted (v1 runs could not resume). */
  private importLegacy(file: string): void {
    try {
      const raw = readNoFollow(file);
      const data = raw.trim() ? JSON.parse(raw) : {};
      for (const r of Array.isArray(data?.runs) ? data.runs : []) {
        if (!r?.id || this.runs.some((x) => x.id === r.id)) continue;
        const steps: any[] = Array.isArray(r.steps) ? r.steps : [];
        const running = r.status === 'running';
        const run: WorkflowRun = {
          id: r.id,
          v: 2,
          workflow: r.workflow,
          def: { name: r.workflow, version: 1, nodes: steps.map((s, i) => ({ id: s.id, prompt: '（v1）', ...(i ? { depends: [steps[i - 1].id], trigger: 'done' as const } : {}) })) },
          target: r.target,
          params: r.params ?? {},
          input: r.input ?? '',
          status: running ? 'interrupted' : r.status,
          startedAt: r.startedAt,
          finishedAt: r.finishedAt ?? (running ? this.now() : undefined),
          startedBy: r.startedBy ?? { via: 'host' },
          nodes: steps.map((s) => ({
            id: s.id,
            kind: 'agent',
            status: s.status === 'running' || s.status === 'pending' ? (running ? 'cancelled' : s.status) : s.status,
            attempt: s.startedAt ? 1 : 0,
            startedAt: s.startedAt,
            finishedAt: s.finishedAt,
            output: s.output,
            error: s.error,
            sessionId: s.sessionId,
            bot: s.bot,
            attempts: [],
          })),
          events: [],
          revisits: { pairs: {}, total: 0, grantPairs: {}, grantTotal: 0 },
          reason: r.reason,
          statusMessageId: r.statusMessageId,
        };
        this.runs.push(run);
        this.dirty.add(run.id);
      }
      this.flush();
      fs.renameSync(file, `${file}.migrated`);
      log(`workflow: imported v1 run history from ${file}`);
    } catch (e: any) {
      warn('workflow: cannot import v1 run history', e?.message || e);
    }
  }

  private prune(): void {
    while (this.runs.length > MAX_RUNS) {
      const i = this.runs.findIndex((r) => r.status !== 'running');
      if (i < 0) break;
      const [r] = this.runs.splice(i, 1);
      try {
        fs.unlinkSync(path.join(this.d.runsDir, `${r.id}.json`));
      } catch {}
    }
  }

  private save(run: WorkflowRun): void {
    this.dirty.add(run.id);
    if (this.stopped) return this.flush(); // shutting down: no timer will fire
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), 200);
    this.saveTimer.unref?.();
  }

  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    for (const id of this.dirty) {
      const r = this.runs.find((x) => x.id === id);
      if (!r) continue;
      try {
        writePrivateFileAtomic(path.join(this.d.runsDir, `${id}.json`), JSON.stringify(r));
      } catch (e: any) {
        warn(`workflow run ${id}: cannot write`, e?.message || e);
      }
    }
    this.dirty.clear();
  }

  // ---------------------------------------------------------------- queries

  list(filter?: (r: WorkflowRun) => boolean, limit = 20): WorkflowRun[] {
    return this.runs.filter((r) => !filter || filter(r)).slice(-limit).reverse();
  }

  get(ref: string): WorkflowRun {
    const exact = this.runs.find((r) => r.id === ref);
    if (exact) return exact;
    const hits = this.runs.filter((r) => r.id.startsWith(ref));
    if (hits.length === 1 && ref.length >= 4) return hits[0];
    throw new WorkflowError(hits.length > 1 ? `run ID 前綴不唯一：${ref}` : `找不到 run：${ref}`);
  }

  active(): WorkflowRun[] {
    return this.runs.filter((r) => r.status === 'running');
  }

  node(run: WorkflowRun, id: string): NodeRun {
    const n = run.nodes.find((x) => x.id === id);
    if (!n) throw new WorkflowError(`run ${run.id} 沒有節點 ${id}`);
    return n;
  }

  private defNode(run: WorkflowRun, id: string): NodeDef {
    return allNodes(run.def).find((n) => n.id === id)!;
  }

  // ---------------------------------------------------------------- start / resume / cancel

  /** Validate and start a run (library name or inline definition); returns once it is recorded. */
  async start(o: { name?: string; def?: unknown; target: Target; params?: Record<string, string>; input?: string; startedBy: WorkflowRun['startedBy']; source?: WorkflowRun['source'] }): Promise<WorkflowRun> {
    const inlineName = o.name ?? (o.def && typeof o.def === 'object' && typeof (o.def as any).name === 'string' ? (o.def as any).name : 'adhoc');
    const def = o.def !== undefined ? validateWorkflow(o.def, inlineName) : loadWorkflow(this.d.dir, String(o.name ?? ''));
    const params = resolveParams(def, o.params ?? {});
    for (const n of allNodes(def)) {
      if (n.bot && !this.d.hasBot(n.bot)) throw new WorkflowError(`節點 ${n.id}：bot「${n.bot}」沒有在這個 daemon 執行`);
      if (n.agent) {
        const err = this.d.checkAgent?.(n.agent);
        if (err) throw new WorkflowError(`節點 ${n.id}：${err}`);
      }
      if (n.cwd) {
        const dir = expandHome(n.cwd);
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new WorkflowError(`節點 ${n.id}：工作目錄不存在：${n.cwd}`);
      }
    }
    const max = this.d.maxConcurrent ?? 5;
    if (this.active().length >= max) throw new WorkflowError(`同時執行的 workflow 已達上限（${max}）`);
    const bot = botOf(o.target);
    let target: Target = { ...o.target, bot };
    if (def.topic === 'new' && this.d.createTopic && o.target.chatId < 0) {
      try {
        target = { chatId: o.target.chatId, threadId: await this.d.createTopic(o.target.chatId, `🧩 ${def.name} · ${new Date(this.now()).toISOString().slice(0, 16).replace('T', ' ')}`, bot), bot };
      } catch (e: any) {
        warn(`workflow ${def.name}: no new topic (${e?.message || e}), running here`);
      }
    }
    const run: WorkflowRun = {
      id: this.newId(),
      v: 2,
      workflow: def.name,
      def,
      target,
      origin: { ...o.target, bot },
      params,
      input: (o.input ?? '').slice(0, 8000),
      status: 'running',
      startedAt: this.now(),
      startedBy: o.startedBy,
      ...(o.source ? { source: o.source } : {}),
      nodes: [],
      events: [],
      revisits: { pairs: {}, total: 0, grantPairs: {}, grantTotal: 0 },
    };
    for (const n of def.nodes) {
      run.nodes.push(this.freshNode(n));
      for (const b of n.body ?? []) run.nodes.push({ ...this.freshNode(b), loop: n.id });
    }
    this.runs.push(run);
    this.prune();
    this.event(run, 'run.start', undefined, `由 ${o.startedBy.via}${o.startedBy.userId ? ` ${o.startedBy.userId}` : ''} 開始`);
    this.save(run);
    audit('workflow.start', { run: run.id, workflow: def.name, chatId: target.chatId, threadId: target.threadId ?? 0, via: o.startedBy.via, userId: o.startedBy.userId });
    run.statusMessageId = await this.d.send(target, boardHtml(run), this.boardButtons(run)).catch((e) => void warn('workflow board', e?.message));
    this.save(run);
    this.pump(run);
    return run;
  }

  private freshNode(n: NodeDef): NodeRun {
    return { id: n.id, kind: nodeKind(n), status: 'pending', attempt: 0, attempts: [] };
  }

  private newId(): string {
    for (;;) {
      const id = crypto.randomBytes(4).toString('hex');
      if (!this.runs.some((r) => r.id === id)) return id;
    }
  }

  /** Daemon start: continue the runs that were going (call once the bots are up). */
  resume(): number {
    let n = 0;
    for (const run of this.active()) {
      for (const nr of run.nodes) {
        if (nr.status === 'queued' || nr.status === 'running') {
          this.closeAttempt(nr, 'cancelled', 'daemon 重啟');
          nr.status = 'pending';
          this.event(run, 'node.resume', nr.id, 'daemon 重啟，重新執行這個節點');
        }
      }
      this.event(run, 'run.resume', undefined, 'daemon 重啟後繼續');
      this.save(run);
      this.pump(run);
      n++;
    }
    if (n) log(`workflow: resumed ${n} run(s)`);
    return n;
  }

  async cancel(ref: string, by?: string): Promise<WorkflowRun> {
    const run = this.get(ref);
    if (run.status !== 'running') throw new WorkflowError(`run ${run.id} 已結束（${RUN_LABEL[run.status]}）`);
    audit('workflow.cancel', { run: run.id, by });
    await this.finish(run, 'cancelled', by ? `由 ${by} 取消` : '已取消');
    return run;
  }

  // ---------------------------------------------------------------- scheduler

  private pump(run: WorkflowRun): void {
    if (run.status !== 'running' || this.stopped) return;
    if (this.pumping.has(run.id)) {
      this.again.add(run.id);
      return;
    }
    this.pumping.add(run.id);
    try {
      do {
        this.again.delete(run.id);
        this.step(run);
      } while (this.again.has(run.id) && run.status === 'running');
    } finally {
      this.pumping.delete(run.id);
    }
    this.save(run);
    this.board(run);
  }

  private ctx(run: WorkflowRun, nd?: NodeDef): TemplateCtx {
    const nodes: Record<string, NodeView> = {};
    for (const n of run.nodes) nodes[n.id] = { output: n.output, status: n.status, choice: n.choice, result: n.result, attempt: n.attempt, iteration: n.iteration };
    const first = nd ? edgesOf(nd)[0]?.from : undefined;
    const ctx: TemplateCtx = { input: run.input, params: run.params, nodes, steps: nodes, runId: run.id, ...(first ? { prev: nodes[first] } : {}) };
    if (nd) {
      ctx.inputs = this.inputsText(run, edgesOf(nd).map((e) => e.from));
      const loopId = run.nodes.find((x) => x.id === nd.id)?.loop;
      if (loopId) {
        const l = this.node(run, loopId);
        ctx.loop = { iteration: l.iteration ?? 1, max: l.maxIterations ?? 1, feedback: l.feedback ?? '', prev: l.prev ?? {} };
      }
    }
    return ctx;
  }

  private inputsText(run: WorkflowRun, ids: string[]): string {
    return ids
      .map((id) => {
        const n = run.nodes.find((x) => x.id === id);
        if (!n) return '';
        return `— ${id}（${NODE_LABEL[n.status]}${n.choice ? `，選擇：${n.choice}` : ''}）：\n${cut(n.output, 4000) || '（沒有輸出）'}`;
      })
      .filter(Boolean)
      .join('\n\n');
  }

  private scopes(run: WorkflowRun): NodeDef[][] {
    const out: NodeDef[][] = [run.def.nodes];
    for (const n of run.def.nodes) if (n.body && this.node(run, n.id).status === 'running') out.push(n.body);
    return out;
  }

  private step(run: WorkflowRun): void {
    const conc = run.def.concurrency ?? (run.def.version === 1 ? 1 : DEFAULT_CONCURRENCY);
    let changed = true;
    while (changed && run.status === 'running') {
      changed = false;
      for (const scope of this.scopes(run)) {
        const byId = new Map(scope.map((n) => [n.id, n]));
        for (const id of topoOrder(scope)) {
          const nd = byId.get(id)!;
          const nr = this.node(run, id);
          if (nr.status !== 'pending') continue;
          const v = this.readiness(run, nd);
          if (v === 'wait') continue;
          if (v !== 'ready') {
            this.settle(run, nr, 'skipped', v);
            changed = true;
            continue;
          }
          if (nd.when && !evalCondition(nd.when, this.ctx(run), edgesOf(nd)[0]?.from)) {
            this.settle(run, nr, 'skipped', '條件（when）不成立');
            changed = true;
            continue;
          }
          const gate = gateOf(nd);
          if (gate && nr.gate?.decision !== 'approved') {
            nr.status = 'gate';
            nr.gate = { ...(nr.gate ?? {}), decision: undefined };
            this.event(run, 'node.gate', id, '等待核准');
            void this.gateCard(run, nd, nr);
            changed = true;
            continue;
          }
          if (nr.kind === 'loop') {
            this.startLoop(run, nd, nr);
            changed = true;
            continue;
          }
          if (this.inFlight(run) >= conc) continue;
          void this.exec(run, nd, nr);
          changed = true;
        }
      }
      for (const nd of run.def.nodes) {
        if (!nd.body) continue;
        const l = this.node(run, nd.id);
        if (l.status !== 'running') continue;
        const body = nd.body.map((b) => this.node(run, b.id));
        if (body.every((b) => TERMINAL.has(b.status))) {
          this.endIteration(run, nd, l);
          changed = true;
        }
      }
    }
    if (run.status === 'running' && run.def.nodes.every((n) => TERMINAL.has(this.node(run, n.id).status))) void this.finish(run, 'ok');
  }

  private inFlight(run: WorkflowRun): number {
    return run.nodes.filter((n) => n.status === 'queued' || n.status === 'running').length;
  }

  /** 'ready' | 'wait' | why it is skipped. */
  private readiness(run: WorkflowRun, nd: NodeDef): 'ready' | 'wait' | string {
    const edges = edgesOf(nd);
    if (!edges.length) return 'ready';
    const srcs = edges.map((e) => this.node(run, e.from));
    if (srcs.some((s) => !TERMINAL.has(s.status))) return 'wait';
    const ctx = this.ctx(run);
    const condOk = edges.map((e) => !e.when || evalCondition(e.when, ctx, e.from));
    const active = edges.map((e, i) => srcs[i].status === 'ok' && condOk[i]);
    const t = triggerOf(nd);
    const n = active.filter(Boolean).length;
    if (t === 'done') return condOk.every(Boolean) ? 'ready' : '分支條件不成立';
    if (t === 'all') return n === edges.length ? 'ready' : condOk.every(Boolean) ? '上游沒有全部完成' : '分支條件不成立';
    if (t === 'any') return n >= 1 ? 'ready' : '沒有任何上游完成';
    return n >= t.quorum ? 'ready' : `完成的上游不到 ${t.quorum} 個`;
  }

  private settle(run: WorkflowRun, nr: NodeRun, status: NodeStatus, why?: string): void {
    nr.status = status;
    nr.finishedAt = this.now();
    if (status === 'skipped' && why) nr.error = why;
    this.event(run, `node.${status}`, nr.id, why);
  }

  // ---------------------------------------------------------------- loops

  private startLoop(run: WorkflowRun, nd: NodeDef, nr: NodeRun): void {
    nr.status = 'running';
    nr.startedAt = nr.startedAt ?? this.now();
    nr.iteration = 1;
    nr.maxIterations = nd.maxIterations!;
    nr.prev = {};
    nr.feedback = '';
    nr.attempt++;
    this.resetBody(run, nd, 1);
    this.event(run, 'loop.iteration', nd.id, `第 1/${nr.maxIterations} 輪`);
  }

  private resetBody(run: WorkflowRun, nd: NodeDef, iteration: number): void {
    for (const b of nd.body!) {
      const br = this.node(run, b.id);
      this.abortNode(run, br, '迴圈下一輪');
      Object.assign(br, { status: 'pending', iteration, output: undefined, result: undefined, error: undefined, block: undefined, startedAt: undefined, finishedAt: undefined, retriesUsed: 0 });
    }
  }

  private endIteration(run: WorkflowRun, nd: NodeDef, l: NodeRun): void {
    const untilNode = nd.until!.node ?? nd.until!.step!;
    const exit = this.node(run, untilNode);
    const outNode = this.node(run, nd.output ?? untilNode);
    const met = exit.status === 'ok' && evalCondition(nd.until!, this.ctx(run), untilNode);
    if (met) {
      Object.assign(l, { status: 'ok', output: outNode.output, result: outNode.result, finishedAt: this.now() });
      this.event(run, 'node.ok', nd.id, `第 ${l.iteration} 輪達成結束條件`);
      return;
    }
    l.prev = Object.fromEntries(nd.body!.map((b) => [b.id, this.node(run, b.id).output ?? '']));
    l.feedback = [exit.output ?? '', exit.error ? `（${exit.error}）` : ''].join('').trim();
    if ((l.iteration ?? 1) < (l.maxIterations ?? 1)) {
      l.iteration = (l.iteration ?? 1) + 1;
      this.resetBody(run, nd, l.iteration);
      this.event(run, 'loop.iteration', nd.id, `第 ${l.iteration}/${l.maxIterations} 輪`);
      return;
    }
    l.status = 'blocked';
    l.output = outNode.output;
    l.result = outNode.result;
    l.block = { kind: 'loop', reason: `跑滿 ${l.maxIterations} 輪仍未達成結束條件` };
    this.event(run, 'node.blocked', nd.id, l.block.reason);
    void this.blockCard(run, nd, l);
  }

  // ---------------------------------------------------------------- node execution

  private nodeCtl(run: WorkflowRun, nr: NodeRun): Ctl {
    const c: Ctl = { attempt: nr.attempt };
    this.ctls.set(`${run.id}:${nr.id}`, c);
    return c;
  }

  /** Stop an in-flight attempt of a node (its late result is ignored). */
  private abortNode(run: WorkflowRun, nr: NodeRun, why: string): void {
    const c = this.ctls.get(`${run.id}:${nr.id}`);
    if (!c || c.attempt !== nr.attempt || c.aborted) return;
    c.aborted = why;
    c.wake?.();
    if (c.target) void this.d.stop(c.target).catch(() => {});
  }

  private async nodeTarget(run: WorkflowRun, nd: NodeDef, nr: NodeRun): Promise<Target> {
    const bot = nd.bot ?? botOf(run.target);
    const where = nd.target ?? run.def.nodeTarget ?? 'here';
    if (where === 'topic' && this.d.createTopic && run.target.chatId < 0) {
      if (!nr.threadId) {
        try {
          nr.threadId = await this.d.createTopic(run.target.chatId, `🧩 ${nd.title ?? nd.id} · ${run.workflow}`.slice(0, 120), botOf(run.target));
          this.event(run, 'node.topic', nd.id, `開了新話題 ${nr.threadId}`);
        } catch (e: any) {
          this.event(run, 'node.topic', nd.id, `開不了新話題（${e?.message || e}），改在這裡執行`);
        }
      }
      if (nr.threadId) return { chatId: run.target.chatId, threadId: nr.threadId, bot };
    }
    return { ...run.target, bot };
  }

  private buildPrompt(run: WorkflowRun, nd: NodeDef, nr: NodeRun): string {
    const ctx = this.ctx(run, nd);
    const l = nr.loop ? this.node(run, nr.loop) : undefined;
    const head = `[Workflow ${run.workflow}（run ${run.id}）· 節點 ${nd.id}${nd.title ? `「${nd.title}」` : ''}${l ? ` · 迴圈 ${l.id} 第 ${l.iteration}/${l.maxIterations} 輪` : ''}${nr.attempt > 1 ? ` · 第 ${nr.attempt} 次嘗試` : ''}。你這一回合的最終回覆（send 模式：最後一則 final）會交給後續節點。]`;
    const body = renderTemplate(nd.prompt!, ctx);
    const parts = [head, body];
    const refsNodes = /\{\{\s*(?:nodes|steps|prev|inputs)\b/.test(nd.prompt!);
    const want = nd.inputs === true ? edgesOf(nd).map((e) => e.from) : Array.isArray(nd.inputs) ? nd.inputs : nd.inputs === undefined && !refsNodes ? edgesOf(nd).map((e) => e.from) : [];
    if (want.length) parts.push(`[上游產出]\n${this.inputsText(run, want)}`);
    if (l && (l.iteration ?? 1) > 1 && l.feedback && !/\{\{\s*loop\.(feedback|prev)/.test(nd.prompt!)) parts.push(`[上一輪的結果（未達成結束條件）]\n${cut(l.feedback, 4000)}`);
    if (nr.gate?.edit) parts.push(`[使用者核准前的修改指示]\n${nr.gate.edit}`);
    if (nr.revisitNote) parts.push(`[退回重做]\n${nr.revisitNote}`);
    if (nr.attempt > 1 && nr.attempts.at(-2)?.error) parts.push(`[上一次嘗試失敗：${nr.attempts.at(-2)!.error}]`);
    const ri = resultInstruction(nd);
    if (ri) parts.push(ri);
    return parts.join('\n\n');
  }

  private closeAttempt(nr: NodeRun, status: NodeStatus, error?: string, output?: string): void {
    const a = nr.attempts.at(-1);
    if (!a || a.finishedAt) return;
    a.finishedAt = this.now();
    a.status = status;
    if (error) a.error = error.slice(0, 500);
    if (output !== undefined) a.output = cut(output, KEEP_ATTEMPT);
  }

  private async exec(run: WorkflowRun, nd: NodeDef, nr: NodeRun): Promise<void> {
    nr.attempt++;
    nr.status = 'queued';
    nr.error = undefined;
    nr.block = undefined;
    nr.startedAt = this.now();
    nr.finishedAt = undefined;
    const ctl = this.nodeCtl(run, nr);
    const attempt: Attempt = { n: nr.attempt, ...(nr.iteration ? { iteration: nr.iteration } : {}), startedAt: this.now(), status: 'running' };
    nr.attempts.push(attempt);
    if (nr.attempts.length > MAX_ATTEMPTS) nr.attempts.splice(0, nr.attempts.length - MAX_ATTEMPTS);
    const alive = () => run.status === 'running' && nr.attempt === ctl.attempt && !ctl.aborted && (nr.status === 'queued' || nr.status === 'running');
    let lock: string | undefined;
    try {
      if (nr.kind === 'send') {
        const text = nr.gate?.edit ?? renderTemplate(nd.send!, this.ctx(run, nd));
        nr.status = 'running';
        await this.d.send(run.target, mdToHtml(text));
        attempt.prompt = cut(text, KEEP_ATTEMPT);
        return this.complete(run, nd, nr, ctl, text);
      }
      const target = await this.nodeTarget(run, nd, nr);
      if (!alive()) return;
      const timeout = nodeTimeoutMs(run.def, nd);
      const deadline = this.now() + timeout;
      // Wait until no other node holds the session and no turn is running in it.
      const key = keyOf(target);
      while (this.locks.has(key) || this.d.busy(target)) {
        if (!alive()) return;
        if (this.now() > deadline) throw new WorkflowError('等待會話空閒逾時');
        await this.sleep(this.d.pollMs ?? 2000, ctl);
      }
      if (!alive()) return;
      lock = `${run.id}:${nd.id}:${ctl.attempt}`;
      this.locks.set(key, lock);
      nr.status = 'running';
      nr.bot = target.bot;
      const prompt = this.buildPrompt(run, nd, nr);
      attempt.prompt = cut(prompt, KEEP_ATTEMPT);
      attempt.bot = target.bot;
      this.event(run, 'node.start', nd.id, `第 ${nr.attempt} 次嘗試${target.threadId !== run.target.threadId ? `（話題 ${target.threadId}）` : ''}`);
      this.save(run);
      this.board(run);
      if (nr.threadId) await this.nodeCard(run, nd, nr);
      ctl.target = target;
      const r = await this.d.deliver(target, prompt, {
        notice: nr.threadId ? undefined : `🧩 <b>${escapeHtml(run.workflow)}</b> · 節點 <code>${escapeHtml(nd.id)}</code>${nr.loop ? `（第 ${nr.iteration} 輪）` : ''}`,
        agent: nd.agent,
        model: nd.model,
        effort: nd.effort,
        cwd: nd.cwd ? expandHome(nd.cwd) : undefined,
        fromId: run.startedBy.userId,
      });
      if (!r) throw new WorkflowError('訊息沒有送進會話');
      nr.sessionId = r.sessionId;
      attempt.sessionId = r.sessionId;
      if (r.note) attempt.note = r.note;
      const end = await this.race(r.done, ctl, Math.max(0, deadline - this.now()));
      if (end === 'aborted') return;
      if (end === 'timeout') {
        await this.d.stop(target).catch(() => {});
        throw new WorkflowError(`逾時（${Math.round(timeout / 60_000)} 分鐘）`);
      }
      const out = (await r.output) ?? '';
      if (end === 'interrupted') throw new WorkflowError('回合被中斷');
      if (end === 'error') throw new WorkflowError(`回合以錯誤結束${out ? `：${out.slice(-200)}` : ''}`);
      return this.complete(run, nd, nr, ctl, out);
    } catch (e: any) {
      if (!alive()) return;
      this.fail(run, nd, nr, String(e?.message || e).slice(0, 500));
    } finally {
      if (this.ctls.get(`${run.id}:${nr.id}`) === ctl) this.ctls.delete(`${run.id}:${nr.id}`);
      if (lock) {
        for (const [k, v] of this.locks) if (v === lock) this.locks.delete(k);
      }
      if (!alive() && ctl.aborted) this.closeAttempt(nr, 'cancelled', ctl.aborted);
      this.save(run);
    }
  }

  private complete(run: WorkflowRun, nd: NodeDef, nr: NodeRun, ctl: Ctl, out: string): void {
    if (run.status !== 'running' || nr.attempt !== ctl.attempt || ctl.aborted) return;
    if (this.ctls.get(`${run.id}:${nr.id}`) === ctl) this.ctls.delete(`${run.id}:${nr.id}`); // the turn is over: nothing to stop
    nr.output = cut(out, KEEP_OUTPUT);
    if (nd.result || nd.revisitTo?.length) {
      const json = extractJson(out);
      if (nd.result) {
        const problem = checkResult(nd.result, json);
        if (problem) return this.fail(run, nd, nr, `結構化結果不符：${problem}`);
        nr.result = Object.fromEntries(Object.keys(nd.result).filter((k) => json![k] !== undefined).map((k) => [k, json![k]]));
      }
      const to = json?.revisit;
      if (typeof to === 'string' && nd.revisitTo?.includes(to)) {
        this.closeAttempt(nr, 'ok', undefined, out);
        return this.revisit(run, nd, nr, to, String(json?.reason ?? '').slice(0, 1000) || '（沒有寫原因）');
      }
    }
    this.closeAttempt(nr, 'ok', undefined, out);
    nr.status = 'ok';
    nr.finishedAt = this.now();
    nr.revisitNote = undefined;
    this.event(run, 'node.ok', nd.id, nr.startedAt ? fmtDur(nr.finishedAt - nr.startedAt) : undefined);
    if (nr.threadId) void this.nodeCard(run, nd, nr);
    if (nd.abortIf && evalCondition(nd.abortIf, this.ctx(run), nd.id)) {
      const msg = nd.abortMessage ? renderTemplate(nd.abortMessage, { ...this.ctx(run), prev: this.ctx(run).nodes[nd.id] }) : `節點 ${nd.id} 符合 abortIf`;
      void this.finish(run, 'aborted', msg);
      return;
    }
    this.pump(run);
  }

  private fail(run: WorkflowRun, nd: NodeDef, nr: NodeRun, error: string): void {
    this.closeAttempt(nr, 'error', error);
    nr.error = error;
    nr.finishedAt = this.now();
    if ((nr.retriesUsed ?? 0) < (nd.retries ?? 0)) {
      nr.retriesUsed = (nr.retriesUsed ?? 0) + 1;
      nr.status = 'pending';
      this.event(run, 'node.retry', nd.id, `自動重試 ${nr.retriesUsed}/${nd.retries}：${error}`);
      this.pump(run);
      return;
    }
    const mode = onErrorOf(run.def, nd);
    this.event(run, 'node.error', nd.id, error);
    if (nr.threadId) void this.nodeCard(run, nd, nr);
    if (mode === 'continue') {
      nr.status = 'error';
      this.pump(run);
    } else if (mode === 'fail') {
      nr.status = 'error';
      void this.finish(run, 'failed', `${run.def.version === 1 ? '步驟' : '節點'} ${nd.id} 失敗：${error}`);
    } else {
      nr.status = 'blocked';
      nr.block = { kind: 'error', reason: error };
      void this.blockCard(run, nd, nr);
      this.pump(run);
    }
  }

  // ---------------------------------------------------------------- revisit

  private revisitBudget(run: WorkflowRun, pair: string): { pairLeft: number; runLeft: number } {
    const perPair = (run.def.revisitBudget?.perPair ?? DEFAULT_REVISIT_PER_PAIR) + (run.revisits.grantPairs[pair] ?? 0);
    const perRun = (run.def.revisitBudget?.perRun ?? DEFAULT_REVISIT_PER_RUN) + run.revisits.grantTotal;
    return { pairLeft: perPair - (run.revisits.pairs[pair] ?? 0), runLeft: perRun - run.revisits.total };
  }

  private revisit(run: WorkflowRun, nd: NodeDef, nr: NodeRun, to: string, reason: string): void {
    const pair = `${nd.id}>${to}`;
    const b = this.revisitBudget(run, pair);
    if (b.pairLeft <= 0 || b.runLeft <= 0) {
      nr.status = 'blocked';
      nr.finishedAt = this.now();
      nr.block = { kind: 'revisit', reason: `想退回 ${to} 重做，但回溯次數用完了（${b.pairLeft <= 0 ? `${nd.id}→${to}` : '整個 run'}）：${reason}`, revisit: { to, reason } };
      this.event(run, 'node.blocked', nd.id, nr.block.reason);
      void this.blockCard(run, nd, nr);
      this.pump(run);
      return;
    }
    run.revisits.pairs[pair] = (run.revisits.pairs[pair] ?? 0) + 1;
    run.revisits.total++;
    this.event(run, 'node.revisit', nd.id, `退回 ${to}：${reason}`);
    const reset = [to, ...descendantsOf(run.def, to)];
    for (const id of reset) this.resetNode(run, id);
    this.node(run, to).revisitNote = `下游節點 ${nd.id} 把這一步退回重做，原因：${reason}`;
    void this.d.send(run.target, `↩️ 節點 <code>${escapeHtml(nd.id)}</code> 把 <code>${escapeHtml(to)}</code> 退回重做：${escapeHtml(reason.slice(0, 500))}`).catch(() => {});
    this.pump(run);
  }

  /** Back to pending (an in-flight attempt is stopped and ignored; gates ask again). */
  private resetNode(run: WorkflowRun, id: string): void {
    const nr = this.node(run, id);
    this.abortNode(run, nr, '被重設');
    if (nr.status === 'queued' || nr.status === 'running') this.closeAttempt(nr, 'cancelled', '被重設');
    void this.retireCard(run, nr, '（節點已重設）');
    Object.assign(nr, { status: 'pending', output: undefined, result: undefined, choice: undefined, error: undefined, block: undefined, finishedAt: undefined, retriesUsed: 0 });
    if (nr.gate) nr.gate = { ...nr.gate, decision: undefined, messageId: undefined };
    const nd = this.defNode(run, id);
    if (nd.body) for (const b of nd.body) this.resetNode(run, b.id);
  }

  // ---------------------------------------------------------------- human actions

  /** Who acts, for messages and the event log. */
  private by(userId?: number, label?: string): string {
    return label ?? (userId ? `使用者 ${userId}` : '主機');
  }

  async approve(runRef: string, nodeId: string, o: { userId?: number; option?: number; by?: string } = {}): Promise<string> {
    const run = this.get(runRef);
    const nr = this.node(run, nodeId);
    const nd = this.defNode(run, nodeId);
    if (run.status !== 'running' || nr.status !== 'gate') throw new WorkflowError(`節點 ${nodeId} 沒有在等待核准（${NODE_LABEL[nr.status]}）`);
    this.checkApprover(nd, o.userId);
    const g = gateOf(nd)!;
    const choice = g.options ? g.options[o.option ?? 0] : undefined;
    if (g.options && choice === undefined) throw new WorkflowError('沒有這個選項');
    nr.gate = { ...(nr.gate ?? {}), decision: 'approved', by: o.userId, at: this.now() };
    if (choice !== undefined) nr.choice = choice;
    const who = this.by(o.userId, o.by);
    this.event(run, 'gate.approved', nodeId, `${who}${choice ? `：${choice}` : ''}`);
    audit('workflow.gate', { run: run.id, node: nodeId, decision: 'approved', choice, userId: o.userId });
    if (nr.gate.messageId) await this.d.edit(run.target, nr.gate.messageId, `${this.gateText(run, nd, nr)}\n\n✅ 已由 ${escapeHtml(who)} 核准${choice ? `：<b>${escapeHtml(choice)}</b>` : ''}`).catch(() => {});
    if (nr.kind === 'gate') {
      nr.attempt++;
      Object.assign(nr, { status: 'ok', output: choice ?? 'approved', result: { choice: choice ?? 'approved' }, startedAt: nr.startedAt ?? this.now(), finishedAt: this.now() });
      if (choice === undefined) nr.choice = 'approved';
    } else nr.status = 'pending';
    this.pump(run);
    return `已核准 ${nodeId}${choice ? `：${choice}` : ''}`;
  }

  async reject(runRef: string, nodeId: string, o: { userId?: number; by?: string } = {}): Promise<string> {
    const run = this.get(runRef);
    const nr = this.node(run, nodeId);
    const nd = this.defNode(run, nodeId);
    if (run.status !== 'running' || nr.status !== 'gate') throw new WorkflowError(`節點 ${nodeId} 沒有在等待核准（${NODE_LABEL[nr.status]}）`);
    this.checkApprover(nd, o.userId);
    nr.gate = { ...(nr.gate ?? {}), decision: 'rejected', by: o.userId, at: this.now() };
    const who = this.by(o.userId, o.by);
    this.settle(run, nr, 'rejected', `由 ${who} 拒絕`);
    audit('workflow.gate', { run: run.id, node: nodeId, decision: 'rejected', userId: o.userId });
    if (nr.gate.messageId) await this.d.edit(run.target, nr.gate.messageId, `${this.gateText(run, nd, nr)}\n\n🚫 已由 ${escapeHtml(who)} 拒絕`).catch(() => {});
    this.pump(run);
    return `已拒絕 ${nodeId}`;
  }

  /** Change what a gated node will do (agent: extra instructions; send: the message). */
  async editGate(runRef: string, nodeId: string, text: string, o: { userId?: number; by?: string } = {}): Promise<string> {
    const run = this.get(runRef);
    const nr = this.node(run, nodeId);
    const nd = this.defNode(run, nodeId);
    if (run.status !== 'running' || nr.status !== 'gate') throw new WorkflowError(`節點 ${nodeId} 沒有在等待核准`);
    this.checkApprover(nd, o.userId);
    if (nr.kind === 'gate' || gateOf(nd)?.edit === false) throw new WorkflowError('這個關卡不能修改');
    const t = text.trim().slice(0, 4000);
    if (!t) throw new WorkflowError('修改內容是空的');
    nr.gate = { ...(nr.gate ?? {}), edit: t };
    this.event(run, 'gate.edit', nodeId, `${this.by(o.userId, o.by)} 修改了內容`);
    if (nr.gate.messageId) await this.d.edit(run.target, nr.gate.messageId, this.gateText(run, nd, nr), this.gateButtons(run, nd)).catch(() => {});
    this.save(run);
    return `已更新 ${nodeId} 的內容，請再按一次核准`;
  }

  private checkApprover(nd: NodeDef, userId?: number): void {
    const a = gateOf(nd)?.approvers;
    if (a?.length && userId !== undefined && !a.includes(userId)) throw new WorkflowError('你不在這個關卡的核准人名單');
  }

  /** Blocked / failed node: run it again (a finished run that failed or was interrupted is revived). */
  async retry(runRef: string, nodeId?: string, o: { userId?: number; by?: string } = {}): Promise<string> {
    const run = this.get(runRef);
    const revive = run.status === 'failed' || run.status === 'interrupted' || run.status === 'cancelled';
    if (run.status !== 'running' && !revive) throw new WorkflowError(`run ${run.id} 已結束（${RUN_LABEL[run.status]}），不能重試`);
    const cands = run.nodes.filter((n) => n.status === 'blocked' || n.status === 'error' || (revive && n.status === 'cancelled'));
    const targets = nodeId ? [this.node(run, nodeId)] : cands.slice(0, 1);
    if (!targets.length) throw new WorkflowError('沒有受阻或失敗的節點可以重試');
    for (const nr of targets) if (!['blocked', 'error', 'cancelled', 'rejected'].includes(nr.status)) throw new WorkflowError(`節點 ${nr.id} 是「${NODE_LABEL[nr.status]}」，不用重試`);
    const who = this.by(o.userId, o.by);
    if (revive) {
      run.status = 'running';
      run.finishedAt = undefined;
      run.reason = undefined;
      for (const n of run.nodes) if (n.status === 'cancelled' || (n.status === 'error' && onErrorOf(run.def, this.defNode(run, n.id)) !== 'continue')) this.reopen(run, n);
      this.event(run, 'run.revive', undefined, `${who} 重新開始`);
    }
    for (const nr of targets) {
      if (nr.kind === 'loop' && nr.block?.kind === 'loop') {
        return this.grant(run.id, nr.id, o);
      }
      this.reopen(run, nr);
      this.event(run, 'node.retry', nr.id, `${who} 重試`);
    }
    audit('workflow.retry', { run: run.id, nodes: targets.map((t) => t.id), userId: o.userId });
    this.pump(run);
    return `已重試 ${targets.map((t) => t.id).join(', ')}`;
  }

  private reopen(run: WorkflowRun, nr: NodeRun): void {
    void this.retireCard(run, nr, '（已處理）');
    const keepGate = nr.status !== 'rejected' && nr.gate?.decision === 'approved' && nr.kind !== 'gate';
    Object.assign(nr, { status: 'pending', error: undefined, block: undefined, finishedAt: undefined, retriesUsed: 0 });
    if (nr.gate && !keepGate) nr.gate = { ...nr.gate, decision: undefined, messageId: undefined };
    if (nr.kind === 'loop') {
      nr.attempt = Math.max(0, nr.attempt);
      const nd = this.defNode(run, nr.id);
      for (const b of nd.body ?? []) this.reopen(run, this.node(run, b.id));
    }
  }

  /** Blocked node: give up on it (downstream treats it as skipped). */
  async skip(runRef: string, nodeId: string, o: { userId?: number; by?: string } = {}): Promise<string> {
    const run = this.get(runRef);
    const nr = this.node(run, nodeId);
    if (run.status !== 'running' || (nr.status !== 'blocked' && nr.status !== 'gate')) throw new WorkflowError(`節點 ${nodeId} 沒有受阻（${NODE_LABEL[nr.status]}）`);
    void this.retireCard(run, nr, `⏭ 已由 ${this.by(o.userId, o.by)} 略過`);
    nr.block = undefined;
    this.settle(run, nr, 'skipped', `由 ${this.by(o.userId, o.by)} 略過`);
    if (nr.kind === 'loop') for (const b of this.defNode(run, nodeId).body ?? []) {
      const br = this.node(run, b.id);
      if (!TERMINAL.has(br.status)) this.settle(run, br, 'skipped');
    }
    this.pump(run);
    return `已略過 ${nodeId}`;
  }

  /** Blocked node: accept what it has (loop: last round's output; revisit: do not send back). */
  async accept(runRef: string, nodeId: string, o: { userId?: number; by?: string } = {}): Promise<string> {
    const run = this.get(runRef);
    const nr = this.node(run, nodeId);
    if (run.status !== 'running' || nr.status !== 'blocked' || (nr.block?.kind !== 'loop' && nr.block?.kind !== 'revisit')) throw new WorkflowError(`節點 ${nodeId} 沒有可以接受的結果`);
    void this.retireCard(run, nr, `✅ 已由 ${this.by(o.userId, o.by)} 接受目前結果`);
    nr.block = undefined;
    this.settle(run, nr, 'ok', `${this.by(o.userId, o.by)} 接受目前結果`);
    this.pump(run);
    return `已接受 ${nodeId} 的結果`;
  }

  /** Loop at its limit: one more round. Revisit budget used up: +1 and send back. */
  async grant(runRef: string, nodeId?: string, o: { userId?: number; by?: string } = {}): Promise<string> {
    const run = this.get(runRef);
    if (run.status !== 'running') throw new WorkflowError(`run ${run.id} 已結束`);
    const nr = nodeId ? this.node(run, nodeId) : run.nodes.find((n) => n.status === 'blocked' && (n.block?.kind === 'loop' || n.block?.kind === 'revisit'));
    if (!nr || nr.status !== 'blocked' || (nr.block?.kind !== 'loop' && nr.block?.kind !== 'revisit')) throw new WorkflowError('沒有跑滿的迴圈或用完的回溯額度可以追加');
    const who = this.by(o.userId, o.by);
    const nd = this.defNode(run, nr.id);
    void this.retireCard(run, nr, `➕ 已由 ${who} 追加`);
    audit('workflow.grant', { run: run.id, node: nr.id, kind: nr.block.kind, userId: o.userId });
    if (nr.block.kind === 'loop') {
      nr.maxIterations = (nr.maxIterations ?? 1) + 1;
      nr.iteration = (nr.iteration ?? 1) + 1;
      nr.status = 'running';
      nr.block = undefined;
      this.resetBody(run, nd, nr.iteration);
      this.event(run, 'loop.grant', nr.id, `${who} 追加 1 輪（第 ${nr.iteration}/${nr.maxIterations} 輪）`);
      this.pump(run);
      return `已追加 1 輪：${nr.id} 第 ${nr.iteration}/${nr.maxIterations} 輪`;
    }
    const rv = nr.block.revisit!;
    const pair = `${nr.id}>${rv.to}`;
    const b = this.revisitBudget(run, pair);
    if (b.pairLeft <= 0) run.revisits.grantPairs[pair] = (run.revisits.grantPairs[pair] ?? 0) + 1;
    if (b.runLeft <= 0) run.revisits.grantTotal++;
    nr.block = undefined;
    nr.status = 'running';
    this.event(run, 'revisit.grant', nr.id, `${who} 准許回溯 +1`);
    this.revisit(run, nd, nr, rv.to, rv.reason);
    return `已准許 ${nr.id} 退回 ${rv.to}`;
  }

  // ---------------------------------------------------------------- cards

  private gateText(run: WorkflowRun, nd: NodeDef, nr: NodeRun): string {
    const g = gateOf(nd)!;
    const ctx = this.ctx(run, nd);
    const lines = [`🛂 <b>需要核准</b>：節點 <code>${escapeHtml(nd.id)}</code>${nd.title ? ` ${escapeHtml(nd.title)}` : ''}（${escapeHtml(run.workflow)} · run <code>${run.id}</code>）`];
    if (g.prompt) lines.push(escapeHtml(renderTemplate(g.prompt, ctx)));
    if (nr.kind === 'send') lines.push(`<b>即將發出的訊息</b>：\n<blockquote>${escapeHtml(cut(nr.gate?.edit ?? renderTemplate(nd.send!, ctx), 1500))}</blockquote>`);
    else if (nr.kind === 'agent') {
      lines.push(`<b>任務</b>：\n<blockquote expandable>${escapeHtml(cut(renderTemplate(nd.prompt!, ctx), 1500))}</blockquote>`);
      if (nr.gate?.edit) lines.push(`<b>修改指示</b>：${escapeHtml(nr.gate.edit)}`);
    } else if (nr.kind === 'loop') lines.push(`迴圈最多 ${nd.maxIterations} 輪`);
    if (g.approvers?.length) lines.push(`核准人：${g.approvers.join(', ')}`);
    return lines.join('\n');
  }

  private gateButtons(run: WorkflowRun, nd: NodeDef): Button[][] {
    const g = gateOf(nd)!;
    const id = nd.id;
    const opts = g.options ? g.options.map((o, i) => ({ text: `✅ ${o}`, data: `wf:ap:${run.id}:${id}:${i}` })) : [{ text: '✅ 通過', data: `wf:ap:${run.id}:${id}:0` }];
    const rows: Button[][] = [];
    for (let i = 0; i < opts.length; i += 2) rows.push(opts.slice(i, i + 2));
    const last: Button[] = [{ text: '❌ 拒絕', data: `wf:rj:${run.id}:${id}` }];
    if (nodeKind(nd) !== 'gate' && nodeKind(nd) !== 'loop' && g.edit !== false) last.push({ text: '✏️ 修改', data: `wf:ed:${run.id}:${id}` });
    rows.push(last);
    return rows;
  }

  private async gateCard(run: WorkflowRun, nd: NodeDef, nr: NodeRun): Promise<void> {
    try {
      const id = await this.d.send(run.target, this.gateText(run, nd, nr), this.gateButtons(run, nd));
      if (nr.status === 'gate') nr.gate = { ...(nr.gate ?? {}), messageId: id };
      this.save(run);
    } catch (e: any) {
      warn('workflow gate card', e?.message || e);
    }
  }

  private blockButtons(run: WorkflowRun, nr: NodeRun): Button[][] {
    const k = nr.block?.kind;
    const p = `${run.id}:${nr.id}`;
    if (k === 'loop') return [[{ text: '➕ 追加 1 輪', data: `wf:gr:${p}` }, { text: '✅ 用最後結果', data: `wf:ac:${p}` }], [{ text: '⏭ 略過', data: `wf:sk:${p}` }, { text: '⏹ 取消 run', data: `wf:cx:${run.id}` }]];
    if (k === 'revisit') return [[{ text: '➕ 准許回溯 +1', data: `wf:gr:${p}` }, { text: '➡️ 不退回，繼續', data: `wf:ac:${p}` }], [{ text: '⏹ 取消 run', data: `wf:cx:${run.id}` }]];
    return [[{ text: '🔄 重試', data: `wf:rt:${p}` }, { text: '⏭ 略過', data: `wf:sk:${p}` }], [{ text: '⏹ 取消 run', data: `wf:cx:${run.id}` }]];
  }

  private async blockCard(run: WorkflowRun, nd: NodeDef, nr: NodeRun): Promise<void> {
    const text = `⚠️ <b>受阻</b>：節點 <code>${escapeHtml(nd.id)}</code>（${escapeHtml(run.workflow)} · run <code>${run.id}</code>）\n${escapeHtml(nr.block?.reason ?? '')}`;
    try {
      const id = await this.d.send(run.target, text, this.blockButtons(run, nr));
      if (nr.status === 'blocked' && nr.block) nr.block.messageId = id;
      this.save(run);
    } catch (e: any) {
      warn('workflow block card', e?.message || e);
    }
  }

  /** Take the buttons off a node's open card (gate / blocked). */
  private async retireCard(run: WorkflowRun, nr: NodeRun, note: string): Promise<void> {
    const id = nr.status === 'gate' ? nr.gate?.messageId : nr.status === 'blocked' ? nr.block?.messageId : undefined;
    if (!id) return;
    const nd = this.defNode(run, nr.id);
    const base = nr.status === 'gate' ? this.gateText(run, nd, nr) : `⚠️ 節點 <code>${escapeHtml(nr.id)}</code> 受阻：${escapeHtml(nr.block?.reason ?? '')}`;
    await this.d.edit(run.target, id, `${base}\n\n${escapeHtml(note)}`).catch(() => {});
  }

  /** Node card in its own topic (multi-topic): status, edited in place. */
  private async nodeCard(run: WorkflowRun, nd: NodeDef, nr: NodeRun): Promise<void> {
    if (!nr.threadId) return;
    const t: Target = { chatId: run.target.chatId, threadId: nr.threadId, bot: botOf(run.target) };
    const back = topicLink(run.target.chatId, run.target.threadId);
    const text = [
      `🧩 <b>${escapeHtml(run.workflow)}</b> · 節點 <code>${escapeHtml(nd.id)}</code>${nd.title ? ` ${escapeHtml(nd.title)}` : ''}（run <code>${run.id}</code>）`,
      `狀態：${NODE_LABEL[nr.status]}${nr.attempt > 1 ? ` · 第 ${nr.attempt} 次` : ''}${nr.loop ? ` · 第 ${nr.iteration} 輪` : ''}${nr.startedAt && nr.finishedAt ? ` · ${fmtDur(nr.finishedAt - nr.startedAt)}` : ''}`,
      nr.error && nr.status !== 'ok' ? `錯誤：${escapeHtml(nr.error)}` : '',
      back ? `<a href="${back}">回到進度板</a>` : '',
    ]
      .filter(Boolean)
      .join('\n');
    try {
      if (nr.cardId) await this.d.edit(t, nr.cardId, text);
      else nr.cardId = await this.d.send(t, text);
    } catch (e: any) {
      warn('workflow node card', e?.message || e);
    }
  }

  // ---------------------------------------------------------------- Telegram glue

  /** Inline button `wf:<op>:<run>:<node>[:<arg>]`; returns the toast. */
  async onCallback(data: string, userId: number): Promise<string> {
    const [, op, runId, node, arg] = data.split(':');
    try {
      const o = { userId };
      switch (op) {
        case 'ap':
          return await this.approve(runId, node, { ...o, option: Number(arg) || 0 });
        case 'rj':
          return await this.reject(runId, node, o);
        case 'ed': {
          const run = this.get(runId);
          const nr = this.node(run, node);
          if (nr.status !== 'gate') return '這個關卡已處理';
          this.checkApprover(this.defNode(run, node), userId);
          this.edits.set(userId, { kind: 'gate', run: run.id, node, chatId: run.target.chatId, threadId: run.target.threadId, exp: this.now() + EDIT_TTL });
          await this.d.send(run.target, `✏️ 請<b>回覆這則訊息</b>，寫下節點 <code>${escapeHtml(node)}</code> 的${nr.kind === 'send' ? '新訊息內容' : '修改指示'}（10 分鐘內有效；也可以用 /workflow edit ${run.id} ${escapeHtml(node)} 內容）。`).catch(() => {});
          return '請回覆修改內容';
        }
        case 'rt':
          return await this.retry(runId, node, o);
        case 'sk':
          return await this.skip(runId, node, o);
        case 'ac':
          return await this.accept(runId, node, o);
        case 'gr':
          return await this.grant(runId, node, o);
        case 'cx':
          await this.cancel(runId, `使用者 ${userId}`);
          return '已取消';
        default:
          return '看不懂的按鈕';
      }
    } catch (e: any) {
      return e instanceof WorkflowError ? e.message : `錯誤：${e?.message || e}`;
    }
  }

  /** A text message, before it reaches the session: a pending ✏️ edit consumes it. */
  route(m: { target: Target; text: string; fromId: number }): boolean {
    const p = this.edits.get(m.fromId);
    if (p && p.exp > this.now() && p.chatId === m.target.chatId && (p.threadId ?? 0) === (m.target.threadId ?? 0) && m.text.trim() && !m.text.startsWith('/')) {
      this.edits.delete(m.fromId);
      void this.editGate(p.run, p.node, m.text, { userId: m.fromId })
        .then((msg) => this.d.send({ ...m.target }, escapeHtml(msg)))
        .catch((e) => this.d.send({ ...m.target }, escapeHtml(e?.message || String(e))).catch(() => {}));
      return true;
    }
    if (p && p.exp <= this.now()) this.edits.delete(m.fromId);
    for (const h of this.textHooks) if (h(m)) return true;
    return false;
  }

  // ---------------------------------------------------------------- finish / board / misc

  private async finish(run: WorkflowRun, status: RunStatus, reason?: string): Promise<void> {
    if (run.status !== 'running') return;
    run.status = status;
    run.finishedAt = this.now();
    if (reason) run.reason = reason;
    for (const nr of run.nodes) {
      if (TERMINAL.has(nr.status)) continue;
      const open = nr.status === 'gate' || nr.status === 'blocked';
      if (open) void this.retireCard(run, nr, `（run 已${RUN_LABEL[status]}）`);
      this.abortNode(run, nr, RUN_LABEL[status]);
      if (nr.status === 'queued' || nr.status === 'running') this.closeAttempt(nr, 'cancelled', RUN_LABEL[status]);
      nr.status = status === 'ok' || (status === 'aborted' && nr.status === 'pending') ? 'skipped' : 'cancelled';
    }
    for (const [u, e] of this.edits) if (e.run === run.id) this.edits.delete(u);
    log(`workflow ${run.id} (${run.workflow}): ${status}${reason ? ` — ${reason}` : ''}`);
    audit('workflow.finish', { run: run.id, workflow: run.workflow, status });
    this.event(run, `run.${status}`, undefined, reason);
    this.save(run);
    await this.board(run, true);
    if (status !== 'ok') {
      // The end of a failed / aborted run is worth a new message (the board is far up).
      await this.d.send(run.target, `🧩 ${escapeHtml(run.workflow)}（run <code>${run.id}</code>）${RUN_LABEL[status]}${reason ? `：${escapeHtml(reason)}` : ''}`).catch(() => {});
    }
  }

  private event(run: WorkflowRun, kind: string, node?: string, text?: string): void {
    run.events.push({ at: this.now(), kind, ...(node ? { node } : {}), ...(text ? { text: text.slice(0, 500) } : {}) });
    if (run.events.length > MAX_EVENTS) run.events.splice(0, run.events.length - MAX_EVENTS);
  }

  private boardButtons(run: WorkflowRun): Button[][] | undefined {
    return run.status === 'running' ? [[{ text: '⏹ 取消 run', data: `wf:cx:${run.id}` }]] : undefined;
  }

  statusHtml(run: WorkflowRun): string {
    return boardHtml(run);
  }

  /** Edit the board in place (throttled; `now` forces it, e.g. at the end). */
  private board(run: WorkflowRun, now = false): Promise<void> {
    if (!run.statusMessageId) return Promise.resolve();
    const min = this.d.boardMs ?? 1500;
    const last = this.boardAt.get(run.id) ?? 0;
    const wait = now ? 0 : Math.max(0, last + min - this.now());
    if (wait > 0) {
      if (!this.boardTimer.has(run.id)) {
        const t = setTimeout(() => {
          this.boardTimer.delete(run.id);
          void this.board(run);
        }, wait);
        t.unref?.();
        this.boardTimer.set(run.id, t);
      }
      return Promise.resolve();
    }
    const t = this.boardTimer.get(run.id);
    if (t) clearTimeout(t);
    this.boardTimer.delete(run.id);
    this.boardAt.set(run.id, this.now());
    const prev = this.boardChain.get(run.id) ?? Promise.resolve();
    const next = prev.then(() => this.d.edit(run.target, run.statusMessageId!, boardHtml(run), this.boardButtons(run)).catch((e) => warn('workflow board edit', e?.message)));
    this.boardChain.set(run.id, next);
    return next;
  }

  private sleep(ms: number, c: Ctl): Promise<void> {
    return new Promise((res) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        c.wake = undefined;
        res();
      }
      c.wake = done;
    });
  }

  private race(p: Promise<'done' | 'error' | 'interrupted'>, c: Ctl, ms: number): Promise<'done' | 'error' | 'interrupted' | 'timeout' | 'aborted'> {
    if (c.aborted) return Promise.resolve('aborted');
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      p,
      new Promise<'timeout'>((res) => {
        timer = setTimeout(() => res('timeout'), ms);
        timer.unref?.();
      }),
      new Promise<'aborted'>((res) => (c.wake = () => res('aborted'))),
    ]).finally(() => {
      clearTimeout(timer);
      c.wake = undefined;
    });
  }

  /**
   * `suspend` (daemon shutdown, the default): in-flight node attempts are detached (their turn's
   * interruption by the shutdown is not a node failure), runs stay `running` on disk and resume()
   * re-runs those nodes on the next start. `cancel` (an explicit stop): every active run is
   * cancelled and its turns are interrupted.
   */
  async stop(o: { mode?: 'suspend' | 'cancel'; reason?: string } = {}): Promise<void> {
    if (o.mode === 'cancel') {
      for (const run of this.active()) await this.finish(run, 'cancelled', o.reason ?? '工作流程引擎已停止').catch((e) => warn('workflow stop', e?.message));
    }
    this.stopped = true;
    for (const run of this.active()) {
      for (const nr of run.nodes) {
        const c = this.ctls.get(`${run.id}:${nr.id}`);
        if (!c || c.aborted) continue;
        c.aborted = 'daemon 停止';
        c.wake?.();
      }
      this.event(run, 'run.suspend', undefined, 'daemon 停止，重啟後繼續');
      this.dirty.add(run.id);
    }
    for (const t of this.boardTimer.values()) clearTimeout(t);
    this.boardTimer.clear();
    this.flush();
  }
}

export function expandHome(p: string): string {
  return p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

export { fmtDur };
export const RUN_STATUS_LABEL = RUN_LABEL;
