import crypto from 'node:crypto';
import path from 'node:path';
import { audit } from '../audit.js';
import { log, warn } from '../log.js';
import { readNoFollow, writePrivateFileAtomic } from '../secure-fs.js';
import type { Target } from '../store.js';
import { wallOf } from './cron.js';
import { describeRule, nextAfter, parseDeadline, parseDuration, parseSpec, type Rule } from './spec.js';

/**
 * Scheduled prompts. Persisted in $TGMUX_HOME/schedules.json (0600, atomic writes).
 *
 * Firing is at-most-once: the next run time and `lastRun` are persisted BEFORE the
 * prompt is delivered, so a crash or restart never fires the same slot twice.
 *
 * Catch-up policy (daemon was down or the slot was missed by more than `graceMs`):
 * - recurring (cron / every): skip to the next future slot, counted as `missed`;
 * - one-shot: fire once, late, if missed by less than `onceCatchUpMs` (24h); otherwise
 *   it is closed as missed;
 * - --until-done: fire once right away to catch up, then continue the normal rhythm.
 */

export type ScheduleState = 'active' | 'finished' | 'done' | 'expired' | 'missed';

export interface Schedule {
  id: string;
  name?: string;
  /** Where the prompt is delivered (chat + topic, and the bot that owns it). */
  target: Target;
  /** What the user wrote, e.g. "每天9:00" or "0 9 * * *". */
  spec: string;
  rule: Rule;
  tz: string;
  prompt: string;
  /** No start notice and no streamed reply; the agent uses `tgmux send` when it has something to say. */
  silent?: boolean;
  /** Paused when false. */
  enabled: boolean;
  state: ScheduleState;
  nextRun?: number;
  /** Slot (scheduled time) of the last fire. */
  lastRun?: number;
  lastFiredAt?: number;
  lastResult?: 'ok' | 'error' | 'missed';
  lastError?: string;
  /** Set while a delivery is in flight; a leftover value after restart means it was interrupted. */
  runningSince?: number;
  ledger: { runs: number; failures: number; missed: number; consecutiveFailures: number };
  untilDone?: { deadline?: number; retryEveryMs?: number };
  doneAt?: number;
  doneNote?: string;
  createdAt: number;
  createdBy?: { via: 'telegram' | 'session' | 'host' | 'dashboard'; userId?: number; sessionId?: string };
}

export interface FireOpts {
  /** Prompt text as delivered to the CLI (with the schedule header / until-done footer). */
  prompt: string;
  /** Short notice posted to the chat before the turn (absent for silent tasks). */
  notice?: string;
  silent: boolean;
}

/** Delivers a prompt into the target's session (creating one if needed). Resolves once the CLI accepted it. */
export type Deliver = (s: Schedule, o: FireOpts) => Promise<void>;

export interface SchedulerOpts {
  file: string;
  tz: string;
  deliver: Deliver;
  now?: () => number;
  tickMs?: number;
  graceMs?: number;
  onceCatchUpMs?: number;
}

export interface AddInput {
  target: Target;
  spec: string;
  prompt: string;
  name?: string;
  silent?: boolean;
  untilDone?: boolean;
  deadline?: string;
  retryEvery?: string;
  createdBy?: Schedule['createdBy'];
}

export interface UpdateInput {
  spec?: string;
  prompt?: string;
  name?: string;
  silent?: boolean;
  deadline?: string | null;
}

const DAY = 86400e3;
const HOUR = 3600e3;
const MAX_SCHEDULES = 500;

export class ScheduleError extends Error {}

export class Scheduler {
  private list: Schedule[] = [];
  private timer?: NodeJS.Timeout;
  private now: () => number;
  readonly tz: string;
  private graceMs: number;
  private onceCatchUpMs: number;
  /** session id → schedule id last delivered into it (for `tgmux schedule done self`). */
  private lastInSession = new Map<string, string>();

  constructor(private o: SchedulerOpts) {
    this.now = o.now ?? Date.now;
    this.tz = o.tz;
    this.graceMs = o.graceMs ?? 5 * 60e3;
    this.onceCatchUpMs = o.onceCatchUpMs ?? DAY;
    this.load();
  }

  // ---------------------------------------------------------------- persistence

  private load(): void {
    const raw = readNoFollow(this.o.file);
    if (!raw.trim()) return;
    const data = JSON.parse(raw);
    this.list = Array.isArray(data?.schedules) ? data.schedules : [];
    const now = this.now();
    let dirty = false;
    for (const s of this.list) {
      s.ledger ??= { runs: 0, failures: 0, missed: 0, consecutiveFailures: 0 };
      if (s.runningSince) {
        // The daemon stopped while delivering: never re-fire a regular slot; until-done retries soon.
        s.runningSince = undefined;
        s.lastResult = 'error';
        s.lastError = 'daemon 重啟，執行被中斷';
        s.ledger.failures++;
        s.ledger.consecutiveFailures++;
        if (s.untilDone && s.state === 'active' && s.rule.kind === 'once') s.nextRun = Math.min(s.nextRun ?? Infinity, now + 60e3);
        dirty = true;
      }
    }
    if (dirty) this.save();
  }

  private save(): void {
    writePrivateFileAtomic(this.o.file, JSON.stringify({ version: 1, schedules: this.list }, null, 2));
  }

  // ---------------------------------------------------------------- lifecycle

  start(): void {
    if (this.timer) return;
    const tick = () => void this.tick().catch((e) => warn('schedule tick', e?.message || e));
    this.timer = setInterval(tick, this.o.tickMs ?? 15_000);
    this.timer.unref?.();
    tick();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Fire everything that is due. Exposed for tests. */
  async tick(): Promise<void> {
    const now = this.now();
    const due = this.list.filter((s) => s.enabled && s.state === 'active' && s.nextRun !== undefined && s.nextRun <= now && !s.runningSince);
    for (const s of due) await this.consider(s, now);
  }

  private async consider(s: Schedule, now: number): Promise<void> {
    const slot = s.nextRun!;
    const late = now - slot;
    const deadline = s.untilDone?.deadline;
    if (s.untilDone && deadline !== undefined && now >= deadline) {
      // Final wrap-up run, then close as expired.
      s.state = 'expired';
      s.nextRun = undefined;
      return this.fire(s, slot, { final: true });
    }
    if (late > this.graceMs && !s.untilDone) {
      if (s.rule.kind === 'once') {
        if (late <= this.onceCatchUpMs) return this.fire(s, slot, { late: true });
        s.state = 'missed';
        s.nextRun = undefined;
        s.lastResult = 'missed';
        s.ledger.missed++;
        log(`schedule ${s.id}: one-shot missed by ${Math.round(late / 60e3)} min, closed`);
        return this.save();
      }
      s.ledger.missed++;
      s.lastResult = 'missed';
      s.nextRun = this.computeNext(s, now);
      log(`schedule ${s.id}: missed slot ${new Date(slot).toISOString()}, next ${s.nextRun ? new Date(s.nextRun).toISOString() : '-'}`);
      return this.save();
    }
    return this.fire(s, slot, { late: late > this.graceMs });
  }

  private computeNext(s: Schedule, now: number): number | undefined {
    if (s.rule.kind === 'once') {
      if (!s.untilDone) return undefined;
      return now + (s.untilDone.retryEveryMs ?? DAY);
    }
    let next = nextAfter(s.rule, now, s.tz);
    const deadline = s.untilDone?.deadline;
    if (next !== undefined && deadline !== undefined && next > deadline) next = deadline;
    return next;
  }

  /** Persist the advance first, then deliver. */
  private async fire(s: Schedule, slot: number, o: { late?: boolean; final?: boolean; manual?: boolean }): Promise<void> {
    const now = this.now();
    if (!o.manual) {
      s.lastRun = slot;
      if (s.state === 'active') {
        s.nextRun = this.computeNext(s, now);
        if (s.nextRun === undefined) s.state = 'finished';
      }
    }
    s.ledger.runs++;
    s.lastFiredAt = now;
    s.runningSince = now;
    this.save();
    const opts = this.fireOpts(s, o);
    log(`schedule ${s.id}: firing${o.manual ? ' (manual)' : ''}${o.late ? ' (late)' : ''}${o.final ? ' (final)' : ''}`);
    try {
      await this.o.deliver(s, opts);
      s.lastResult = 'ok';
      s.lastError = undefined;
      s.ledger.consecutiveFailures = 0;
    } catch (e: any) {
      s.lastResult = 'error';
      s.lastError = String(e?.message || e).slice(0, 300);
      s.ledger.failures++;
      s.ledger.consecutiveFailures++;
      warn(`schedule ${s.id}: delivery failed: ${s.lastError}`);
      // until-done one-shots retry within the hour instead of waiting a whole retry period.
      if (s.untilDone && s.state === 'active' && s.rule.kind === 'once') s.nextRun = Math.min(s.nextRun ?? Infinity, now + HOUR);
    } finally {
      s.runningSince = undefined;
      this.save();
    }
  }

  private fireOpts(s: Schedule, o: { late?: boolean; final?: boolean; manual?: boolean }): FireOpts {
    const label = s.name ? `${s.name}（${s.id}）` : s.id;
    const lines = [`[定時任務 ${label}，第 ${s.ledger.runs} 次執行${o.late ? '，延遲補跑' : ''}${o.manual ? '，手動觸發' : ''}]`, s.prompt];
    if (s.untilDone) {
      lines.push(
        '',
        `[直到完成任務：已執行 ${s.ledger.runs} 次${s.untilDone.deadline ? `，截止 ${fmtTime(s.untilDone.deadline, s.tz)}` : ''}。` +
          (o.final
            ? '已到截止時間，這是最後一次執行，請做收尾並回報結果。]'
            : `確認事情做完後先執行 \`tgmux schedule done ${s.id} --note "結果說明"\` 再回覆；還沒做完就說明現況，之後會再執行。]`),
      );
    }
    if (s.silent) lines.push('', '[靜默任務：你的一般回覆不會送到聊天室；只有需要通知時才用 `tgmux send` 發訊息。]');
    return {
      prompt: lines.join('\n'),
      notice: s.silent ? undefined : `⏰ 定時任務 <code>${s.id}</code>${s.name ? ` ${escape(s.name)}` : ''}${o.final ? '（截止前最後一次）' : ''}`,
      silent: !!s.silent,
    };
  }

  /** Remember which schedule fired into which session (for `done self`). */
  noteDelivered(sessionId: string, scheduleId: string): void {
    this.lastInSession.set(sessionId, scheduleId);
  }

  // ---------------------------------------------------------------- CRUD

  all(): Schedule[] {
    return this.list;
  }

  get(id: string): Schedule | undefined {
    return this.list.find((s) => s.id === id);
  }

  /** Resolve an id, a unique prefix, or "self" (the schedule that last fired into `sessionId`). */
  resolve(ref: string, sessionId?: string): Schedule {
    const id = ref === 'self' && sessionId ? this.lastInSession.get(sessionId) : ref;
    if (!id) throw new ScheduleError(ref === 'self' ? '這個會話最近沒有被定時任務觸發，請改用任務 ID。' : '缺少任務 ID');
    const exact = this.get(id);
    if (exact) return exact;
    const hits = this.list.filter((s) => s.id.startsWith(id));
    if (hits.length === 1) return hits[0];
    throw new ScheduleError(hits.length ? `ID 前綴不唯一：${id}` : `找不到任務：${id}`);
  }

  add(inp: AddInput): Schedule {
    const now = this.now();
    if (!inp.prompt.trim()) throw new ScheduleError('缺少要執行的內容（prompt）');
    if (inp.prompt.length > 8000) throw new ScheduleError('prompt 太長（上限 8000 字）');
    if (this.list.filter((s) => s.state === 'active').length >= MAX_SCHEDULES) throw new ScheduleError(`任務太多（上限 ${MAX_SCHEDULES}）`);
    const rule = parseSpec(inp.spec, now, this.tz);
    const s: Schedule = {
      id: crypto.randomBytes(4).toString('hex'),
      name: inp.name?.trim().slice(0, 100) || undefined,
      target: { ...inp.target },
      spec: inp.spec.trim(),
      rule,
      tz: this.tz,
      prompt: inp.prompt.trim(),
      silent: inp.silent || undefined,
      enabled: true,
      state: 'active',
      ledger: { runs: 0, failures: 0, missed: 0, consecutiveFailures: 0 },
      createdAt: now,
      createdBy: inp.createdBy,
    };
    if (inp.untilDone) {
      s.untilDone = {};
      if (inp.deadline) s.untilDone.deadline = parseDeadline(inp.deadline, now, this.tz);
      if (inp.retryEvery) {
        const ms = parseDuration(inp.retryEvery);
        if (!ms || ms < 60e3) throw new ScheduleError(`看不懂的 --retry-every：${inp.retryEvery}`);
        s.untilDone.retryEveryMs = ms;
      }
      if (s.untilDone.deadline !== undefined && s.untilDone.deadline <= now) throw new ScheduleError('截止時間已經過了');
    } else if (inp.deadline || inp.retryEvery) {
      throw new ScheduleError('--deadline / --retry-every 只能和 --until-done 一起用');
    }
    s.nextRun = rule.kind === 'once' ? rule.at : this.computeNext(s, now);
    this.list.push(s);
    this.save();
    audit('schedule.add', { id: s.id, chatId: s.target.chatId, threadId: s.target.threadId ?? 0, bot: s.target.bot, via: inp.createdBy?.via });
    return s;
  }

  update(ref: string, u: UpdateInput, sessionId?: string): Schedule {
    const s = this.resolve(ref, sessionId);
    const now = this.now();
    if (s.state !== 'active') throw new ScheduleError(`任務已結束（${STATE_LABEL[s.state]}），不能修改；請新建一個。`);
    if (u.spec !== undefined) {
      const rule = parseSpec(u.spec, now, this.tz);
      s.spec = u.spec.trim();
      s.rule = rule;
      s.tz = this.tz;
      s.nextRun = rule.kind === 'once' ? rule.at : this.computeNext(s, now);
    }
    if (u.prompt !== undefined) {
      if (!u.prompt.trim()) throw new ScheduleError('prompt 不能是空的');
      s.prompt = u.prompt.trim().slice(0, 8000);
    }
    if (u.name !== undefined) s.name = u.name.trim().slice(0, 100) || undefined;
    if (u.silent !== undefined) s.silent = u.silent || undefined;
    if (u.deadline !== undefined) {
      if (!s.untilDone) throw new ScheduleError('--deadline 只適用於 --until-done 任務');
      s.untilDone.deadline = u.deadline === null ? undefined : parseDeadline(u.deadline, now, this.tz);
    }
    this.save();
    audit('schedule.update', { id: s.id });
    return s;
  }

  remove(ref: string, sessionId?: string): Schedule {
    const s = this.resolve(ref, sessionId);
    this.list = this.list.filter((x) => x !== s);
    this.save();
    audit('schedule.remove', { id: s.id });
    return s;
  }

  pause(ref: string, sessionId?: string): Schedule {
    const s = this.resolve(ref, sessionId);
    if (s.state !== 'active') throw new ScheduleError(`任務已結束（${STATE_LABEL[s.state]}）`);
    s.enabled = false;
    this.save();
    audit('schedule.pause', { id: s.id });
    return s;
  }

  resume(ref: string, sessionId?: string): Schedule {
    const s = this.resolve(ref, sessionId);
    if (s.state !== 'active') throw new ScheduleError(`任務已結束（${STATE_LABEL[s.state]}），不能恢復；請新建一個。`);
    const now = this.now();
    if (s.rule.kind === 'once') {
      if ((s.nextRun ?? 0) <= now && !s.untilDone) throw new ScheduleError('一次性時間已經過了，請用 update --schedule 改時間。');
      if (s.untilDone && (s.nextRun ?? 0) <= now) s.nextRun = now;
    } else {
      // Slots that passed while paused are not caught up.
      s.nextRun = this.computeNext(s, now);
    }
    s.enabled = true;
    this.save();
    audit('schedule.resume', { id: s.id });
    return s;
  }

  /** Run now, without changing the regular rhythm. */
  async runNow(ref: string, sessionId?: string): Promise<Schedule> {
    const s = this.resolve(ref, sessionId);
    if (s.state !== 'active') throw new ScheduleError(`任務已結束（${STATE_LABEL[s.state]}）`);
    if (!s.enabled) throw new ScheduleError('任務已暫停，請先恢復。');
    if (s.runningSince) throw new ScheduleError('任務正在執行');
    await this.fire(s, this.now(), { manual: true });
    return s;
  }

  done(ref: string, note: string | undefined, sessionId?: string): Schedule {
    const s = this.resolve(ref, sessionId);
    if (!s.untilDone) throw new ScheduleError('只有 --until-done 任務可以標記完成；一般任務請用 remove。');
    if (s.state !== 'active') throw new ScheduleError(`任務已結束（${STATE_LABEL[s.state]}）`);
    s.state = 'done';
    s.enabled = false;
    s.nextRun = undefined;
    s.doneAt = this.now();
    s.doneNote = note?.trim().slice(0, 1000) || undefined;
    this.save();
    audit('schedule.done', { id: s.id });
    return s;
  }

  // ---------------------------------------------------------------- views

  view(s: Schedule): ScheduleView {
    return {
      id: s.id,
      name: s.name,
      target: s.target,
      spec: s.spec,
      rule: describeRule(s.rule),
      prompt: s.prompt,
      silent: !!s.silent,
      untilDone: !!s.untilDone,
      deadline: s.untilDone?.deadline,
      enabled: s.enabled,
      state: s.state,
      nextRun: s.enabled && s.state === 'active' ? s.nextRun : undefined,
      lastFiredAt: s.lastFiredAt,
      lastResult: s.lastResult,
      lastError: s.lastError,
      ledger: s.ledger,
      doneNote: s.doneNote,
      tz: s.tz,
      createdAt: s.createdAt,
    };
  }
}

export interface ScheduleView {
  id: string;
  name?: string;
  target: Target;
  spec: string;
  rule: string;
  prompt: string;
  silent: boolean;
  untilDone: boolean;
  deadline?: number;
  enabled: boolean;
  state: ScheduleState;
  nextRun?: number;
  lastFiredAt?: number;
  lastResult?: string;
  lastError?: string;
  ledger: Schedule['ledger'];
  doneNote?: string;
  tz: string;
  createdAt: number;
}

export const STATE_LABEL: Record<ScheduleState, string> = {
  active: '進行中',
  finished: '已執行完',
  done: '已完成',
  expired: '已到期',
  missed: '已錯過',
};

export function fmtTime(ms: number, tz: string): string {
  const w = wallOf(ms, tz);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${w.y}-${p(w.mo)}-${p(w.d)} ${p(w.h)}:${p(w.mi)}`;
}

function escape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** One-line-per-task text listing (plain text; callers escape for HTML). */
export function formatList(views: ScheduleView[], tz: string): string {
  if (!views.length) return '目前沒有定時任務。';
  return views
    .map((v) => {
      const status = v.state !== 'active' ? STATE_LABEL[v.state] : v.enabled ? '啟用' : '暫停';
      const where = `${v.target.bot ? v.target.bot + ' · ' : ''}${v.target.chatId}${v.target.threadId ? '/' + v.target.threadId : ''}`;
      const lines = [
        `${v.id}  ${status}  ${v.spec}${v.name ? `  「${v.name}」` : ''}${v.silent ? '  [靜默]' : ''}`,
        `   下次：${v.nextRun ? fmtTime(v.nextRun, tz) : '—'}  位置：${where}`,
        `   內容：${v.prompt.length > 80 ? v.prompt.slice(0, 80) + '…' : v.prompt}`,
        `   帳本：執行 ${v.ledger.runs} · 失敗 ${v.ledger.failures} · 錯過 ${v.ledger.missed}${v.lastFiredAt ? `（最近 ${fmtTime(v.lastFiredAt, tz)}${v.lastResult === 'error' ? ' 失敗：' + (v.lastError ?? '') : ''}）` : ''}`,
      ];
      if (v.untilDone) lines.push(`   直到完成：${STATE_LABEL[v.state]}${v.deadline ? ` · 截止 ${fmtTime(v.deadline, tz)}` : ''}${v.doneNote ? ` · ${v.doneNote}` : ''}`);
      return lines.join('\n');
    })
    .join('\n');
}

export function schedulesFile(home: string): string {
  return path.join(home, 'schedules.json');
}
