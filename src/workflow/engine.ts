import crypto from 'node:crypto';
import { audit } from '../audit.js';
import { log, warn } from '../log.js';
import { escapeHtml, mdToHtml } from '../render.js';
import { readNoFollow, writePrivateFileAtomic } from '../secure-fs.js';
import { botOf, keyOf, type Target } from '../store.js';
import { evalCondition, loadWorkflow, renderTemplate, resolveParams, stepTimeoutMs, WorkflowError, type StepDef, type WorkflowDef } from './spec.js';

/**
 * Runs file-defined workflows (src/workflow/spec.ts) one step at a time.
 *
 * Each agent step goes into the session of (bot, chat, topic) like a normal message: it
 * waits until that session is idle, sends the rendered prompt, waits for the turn to end
 * (or the step timeout), and keeps the turn's final reply text as the step output. A status
 * message in the chat is edited as steps progress. Runs are kept in
 * $TGMUX_HOME/workflow-runs.json (last 100, 0600, atomic writes); a run that was going when
 * the daemon stopped is marked interrupted on the next start (it is not resumed).
 */

export type StepStatus = 'pending' | 'running' | 'ok' | 'error' | 'skipped' | 'cancelled';
export type RunStatus = 'running' | 'ok' | 'failed' | 'aborted' | 'cancelled' | 'interrupted';

export interface StepRun {
  id: string;
  status: StepStatus;
  startedAt?: number;
  finishedAt?: number;
  /** Final reply text (truncated to MAX_KEEP for the history file). */
  output?: string;
  error?: string;
  sessionId?: string;
  bot?: string;
}

export interface WorkflowRun {
  id: string;
  workflow: string;
  target: Target;
  params: Record<string, string>;
  input: string;
  status: RunStatus;
  startedAt: number;
  finishedAt?: number;
  startedBy: { via: 'telegram' | 'session' | 'host' | 'dashboard'; userId?: number; sessionId?: string };
  steps: StepRun[];
  /** Why it stopped early (abortIf / error / cancel). */
  reason?: string;
  statusMessageId?: number;
}

export interface TurnResult {
  sessionId: string;
  done: Promise<'done' | 'error' | 'interrupted'>;
  output?: Promise<string>;
}

export interface WorkflowDeps {
  dir: string;
  runsFile: string;
  /** Send a prompt into the session of `target` (creates it if needed). */
  deliver: (target: Target, text: string, o: { notice?: string; agent?: string; model?: string; effort?: string; fromId?: number }) => Promise<TurnResult | void>;
  send: (target: Target, html: string) => Promise<number>;
  edit: (target: Target, messageId: number, html: string) => Promise<void>;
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
  maxConcurrent?: number;
}

const MAX_RUNS = 100;
const MAX_KEEP = 4000;

const ICON: Record<StepStatus, string> = { pending: '⬜', running: '⏳', ok: '✅', error: '❌', skipped: '⏭', cancelled: '⏹' };
const RUN_LABEL: Record<RunStatus, string> = { running: '執行中', ok: '完成', failed: '失敗', aborted: '已中止', cancelled: '已取消', interrupted: 'daemon 重啟而中斷' };

export class WorkflowEngine {
  private runs: WorkflowRun[] = [];
  private live = new Map<string, { cancel: boolean; current?: Target; wake?: () => void }>();
  private now: () => number;
  private saveTimer?: NodeJS.Timeout;

  constructor(private d: WorkflowDeps) {
    this.now = d.now ?? Date.now;
    try {
      const raw = readNoFollow(d.runsFile);
      if (raw.trim()) {
        const data = JSON.parse(raw);
        if (Array.isArray(data?.runs)) this.runs = data.runs;
      }
    } catch (e: any) {
      warn('workflow runs: cannot read', e?.message || e);
    }
    let dirty = false;
    for (const r of this.runs) {
      if (r.status === 'running') {
        r.status = 'interrupted';
        r.finishedAt = r.finishedAt ?? this.now();
        for (const st of r.steps) if (st.status === 'running' || st.status === 'pending') st.status = 'cancelled';
        dirty = true;
      }
    }
    if (dirty) this.flush();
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

  // ---------------------------------------------------------------- start / cancel

  /** Validate and start a run in the background; returns once it is recorded. */
  async start(o: { name: string; target: Target; params?: Record<string, string>; input?: string; startedBy: WorkflowRun['startedBy'] }): Promise<WorkflowRun> {
    const def = loadWorkflow(this.d.dir, o.name);
    const params = resolveParams(def, o.params ?? {});
    const bot = botOf(o.target);
    for (const st of def.steps) {
      if (st.bot && !this.d.hasBot(st.bot)) throw new WorkflowError(`步驟 ${st.id}：bot「${st.bot}」沒有在這個 daemon 執行`);
      if (st.agent) {
        const err = this.d.checkAgent?.(st.agent);
        if (err) throw new WorkflowError(`步驟 ${st.id}：${err}`);
      }
    }
    const max = this.d.maxConcurrent ?? 3;
    if (this.active().length >= max) throw new WorkflowError(`同時執行的 workflow 已達上限（${max}）`);
    const where = keyOf(o.target);
    if (this.active().some((r) => keyOf(r.target) === where)) throw new WorkflowError('這個聊天室／話題已有 workflow 在執行；先等它結束或 /workflow cancel');
    let target: Target = { ...o.target, bot };
    if (def.topic === 'new' && this.d.createTopic) {
      try {
        target = { chatId: o.target.chatId, threadId: await this.d.createTopic(o.target.chatId, `🧩 ${def.name} · ${new Date(this.now()).toISOString().slice(0, 16).replace('T', ' ')}`, bot), bot };
      } catch (e: any) {
        warn(`workflow ${def.name}: no new topic (${e?.message || e}), running here`);
      }
    }
    const run: WorkflowRun = {
      id: crypto.randomBytes(4).toString('hex'),
      workflow: def.name,
      target,
      params,
      input: (o.input ?? '').slice(0, 8000),
      status: 'running',
      startedAt: this.now(),
      startedBy: o.startedBy,
      steps: def.steps.map((s) => ({ id: s.id, status: 'pending' as StepStatus, ...(s.bot ? { bot: s.bot } : {}) })),
    };
    this.runs.push(run);
    if (this.runs.length > MAX_RUNS) this.runs.splice(0, this.runs.length - MAX_RUNS);
    this.live.set(run.id, { cancel: false });
    this.save();
    audit('workflow.start', { run: run.id, workflow: def.name, chatId: target.chatId, threadId: target.threadId ?? 0, via: o.startedBy.via, userId: o.startedBy.userId });
    run.statusMessageId = await this.d.send(target, this.statusHtml(run)).catch((e) => void warn('workflow status', e?.message));
    void this.execute(run, def).catch((e) => {
      warn(`workflow ${run.id}: ${e?.message || e}`);
      this.finish(run, 'failed', String(e?.message || e));
    });
    return run;
  }

  async cancel(ref: string, by?: string): Promise<WorkflowRun> {
    const run = this.get(ref);
    if (run.status !== 'running') throw new WorkflowError(`run ${run.id} 已結束（${RUN_LABEL[run.status]}）`);
    const l = this.live.get(run.id);
    if (!l) {
      this.finish(run, 'cancelled', by ? `由 ${by} 取消` : '已取消');
      return run;
    }
    l.cancel = true;
    run.reason = by ? `由 ${by} 取消` : '已取消';
    l.wake?.();
    if (l.current) await this.d.stop(l.current).catch(() => {});
    audit('workflow.cancel', { run: run.id, by });
    return run;
  }

  // ---------------------------------------------------------------- execution

  private ctx(run: WorkflowRun) {
    const steps: Record<string, { output?: string; status: string }> = {};
    for (const s of run.steps) steps[s.id] = { output: this.outputs.get(`${run.id}:${s.id}`) ?? s.output, status: s.status };
    return { input: run.input, params: run.params, steps, runId: run.id };
  }

  /** Full outputs of running runs (the history file keeps a truncated copy). */
  private outputs = new Map<string, string>();

  private async execute(run: WorkflowRun, def: WorkflowDef): Promise<void> {
    const l = this.live.get(run.id)!;
    for (let i = 0; i < def.steps.length; i++) {
      const sd = def.steps[i];
      const st = run.steps[i];
      const prevId = i > 0 ? def.steps[i - 1].id : undefined;
      if (l.cancel) return this.finish(run, 'cancelled', run.reason);
      const ctx = this.ctx(run);
      if (sd.when && !evalCondition(sd.when, ctx, prevId)) {
        st.status = 'skipped';
        await this.update(run);
        continue;
      }
      st.status = 'running';
      st.startedAt = this.now();
      await this.update(run);
      try {
        const out = await this.runStep(run, def, sd, st, i, l);
        this.outputs.set(`${run.id}:${sd.id}`, out);
        st.output = out.length > MAX_KEEP ? out.slice(0, MAX_KEEP) + '…' : out;
        st.status = 'ok';
      } catch (e: any) {
        st.error = String(e?.message || e).slice(0, 300);
        st.status = l.cancel ? 'cancelled' : 'error';
      }
      st.finishedAt = this.now();
      await this.update(run);
      if (l.cancel) return this.finish(run, 'cancelled', run.reason);
      if (st.status === 'error' && (sd.onError ?? 'abort') === 'abort') return this.finish(run, 'failed', `步驟 ${sd.id} 失敗：${st.error}`);
      if (sd.abortIf && evalCondition(sd.abortIf, this.ctx(run), sd.id)) {
        const msg = sd.abortMessage ? renderTemplate(sd.abortMessage, { ...this.ctx(run), prev: this.ctx(run).steps[sd.id] }) : `步驟 ${sd.id} 符合 abortIf`;
        for (const rest of run.steps.slice(i + 1)) rest.status = 'skipped';
        return this.finish(run, 'aborted', msg);
      }
    }
    this.finish(run, 'ok');
  }

  private async runStep(run: WorkflowRun, def: WorkflowDef, sd: StepDef, st: StepRun, i: number, l: { cancel: boolean; current?: Target; wake?: () => void }): Promise<string> {
    const ctx = this.ctx(run);
    const prev = i > 0 ? ctx.steps[def.steps[i - 1].id] : undefined;
    const tctx = { ...ctx, prev };
    if (sd.send !== undefined) {
      const text = renderTemplate(sd.send, tctx);
      await this.d.send(run.target, mdToHtml(text));
      return text;
    }
    const target: Target = { ...run.target, bot: sd.bot ?? botOf(run.target) };
    const timeout = stepTimeoutMs(def, sd);
    const deadline = this.now() + timeout;
    // Wait until the session is idle: a prompt sent into a running turn would merge with it.
    while (this.d.busy(target)) {
      if (l.cancel) throw new WorkflowError('已取消');
      if (this.now() > deadline) throw new WorkflowError('等待會話空閒逾時');
      await this.sleep(this.d.pollMs ?? 2000, l);
    }
    const prompt = [
      `[Workflow ${def.name}（run ${run.id}），步驟 ${i + 1}/${def.steps.length}：${sd.id}。你這一回合的最後回覆會交給後續步驟。]`,
      renderTemplate(sd.prompt!, tctx),
    ].join('\n');
    l.current = target;
    const r = await this.d.deliver(target, prompt, {
      notice: `🧩 <b>${escapeHtml(def.name)}</b> · 步驟 ${i + 1}/${def.steps.length}：<code>${escapeHtml(sd.id)}</code>`,
      agent: sd.agent,
      model: sd.model,
      effort: sd.effort,
      fromId: run.startedBy.userId,
    });
    if (!r) throw new WorkflowError('訊息沒有送進會話');
    st.sessionId = r.sessionId;
    let timer: NodeJS.Timeout | undefined;
    const end = await Promise.race([
      r.done,
      new Promise<'timeout'>((res) => {
        timer = setTimeout(() => res('timeout'), Math.max(0, deadline - this.now()));
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
    l.current = undefined;
    if (end === 'timeout') {
      await this.d.stop(target).catch(() => {});
      throw new WorkflowError(`逾時（${Math.round(timeout / 60_000)} 分鐘）`);
    }
    const out = (await r.output) ?? '';
    if (end === 'interrupted') throw new WorkflowError(l.cancel ? '已取消' : '回合被中斷');
    if (end === 'error') throw new WorkflowError(`回合以錯誤結束${out ? `：${out.slice(-200)}` : ''}`);
    return out;
  }

  private sleep(ms: number, l: { wake?: () => void }): Promise<void> {
    return new Promise((res) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        l.wake = undefined;
        res();
      }
      l.wake = done;
    });
  }

  private finish(run: WorkflowRun, status: RunStatus, reason?: string): void {
    if (run.status !== 'running') return;
    run.status = status;
    run.finishedAt = this.now();
    if (reason) run.reason = reason;
    for (const st of run.steps) if (st.status === 'pending' || st.status === 'running') st.status = status === 'ok' ? 'skipped' : 'cancelled';
    this.live.delete(run.id);
    for (const k of [...this.outputs.keys()]) if (k.startsWith(`${run.id}:`)) this.outputs.delete(k);
    log(`workflow ${run.id} (${run.workflow}): ${status}${reason ? ` — ${reason}` : ''}`);
    audit('workflow.finish', { run: run.id, workflow: run.workflow, status });
    void this.update(run, true);
  }

  private async update(run: WorkflowRun, final = false): Promise<void> {
    this.save();
    if (!run.statusMessageId) return;
    await this.d.edit(run.target, run.statusMessageId, this.statusHtml(run)).catch((e) => warn('workflow status edit', e?.message));
    if (final && run.status !== 'ok') {
      // The end of a failed / aborted run is worth a new message (the status line is far up).
      await this.d.send(run.target, `🧩 ${escapeHtml(run.workflow)}（run <code>${run.id}</code>）${RUN_LABEL[run.status]}${run.reason ? `：${escapeHtml(run.reason)}` : ''}`).catch(() => {});
    }
  }

  statusHtml(run: WorkflowRun): string {
    const dur = (a?: number, b?: number) => (a && b ? ` · ${fmtDur(b - a)}` : '');
    const lines = run.steps.map((s) => `${ICON[s.status]} <code>${escapeHtml(s.id)}</code>${s.bot ? `（${escapeHtml(s.bot)}）` : ''}${dur(s.startedAt, s.finishedAt)}${s.status === 'running' ? '（執行中）' : ''}${s.error ? `：${escapeHtml(s.error.slice(0, 120))}` : ''}`);
    const head = `🧩 Workflow <b>${escapeHtml(run.workflow)}</b>（run <code>${run.id}</code>）${run.status === 'running' ? '' : ` — ${RUN_LABEL[run.status]}${dur(run.startedAt, run.finishedAt)}`}`;
    return [head, ...lines, run.reason && run.status !== 'running' ? `\n${escapeHtml(run.reason)}` : '', run.status === 'running' ? `\n取消：/workflow cancel ${run.id}` : ''].filter(Boolean).join('\n');
  }

  private save(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), 200);
    this.saveTimer.unref?.();
  }

  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    try {
      writePrivateFileAtomic(this.d.runsFile, JSON.stringify({ version: 1, runs: this.runs }));
    } catch (e: any) {
      warn('workflow runs: cannot write', e?.message || e);
    }
  }

  /** Daemon shutdown: mark running runs interrupted. */
  stop(): void {
    for (const r of this.active()) {
      r.status = 'interrupted';
      r.finishedAt = this.now();
      for (const st of r.steps) if (st.status === 'running' || st.status === 'pending') st.status = 'cancelled';
    }
    this.flush();
  }
}

export function fmtDur(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))}s`;
  if (ms < 3600_000) return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
  return `${Math.floor(ms / 3600_000)}h${Math.round((ms % 3600_000) / 60_000)}m`;
}

export const RUN_STATUS_LABEL = RUN_LABEL;
