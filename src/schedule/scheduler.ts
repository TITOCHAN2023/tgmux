import crypto from 'node:crypto';
import path from 'node:path';
import { audit } from '../audit.js';
import { log, warn } from '../log.js';
import { readNoFollow, writePrivateFileAtomic } from '../secure-fs.js';
import { botOf, type Target } from '../store.js';
import { wallOf } from './cron.js';
import { describeRule, formatDuration, nextAfter, parseDeadline, parseDuration, parseSpec, type Rule } from './spec.js';
import { DEFAULT_CALENDAR, WorkCalendars } from './calendar.js';
import { DEFAULT_IF_TIMEOUT_MS, MAX_IF_TIMEOUT_MS, validatePrecondition, type PreconditionResult } from './precondition.js';
import { messageLink, RunLog, type RunRecord, type RunTrigger } from './runs.js';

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
  /** `skipped`: not a working day, or the precondition said no (not failures). */
  ledger: { runs: number; failures: number; missed: number; consecutiveFailures: number; skipped?: number };
  untilDone?: { deadline?: number; retryEveryMs?: number };
  doneAt?: number;
  doneNote?: string;
  createdAt: number;
  /** `userId`: the Telegram user who created it (or was named with --creator); notified on failures, required for message triggers. */
  createdBy?: { via: 'telegram' | 'session' | 'host' | 'dashboard'; userId?: number; sessionId?: string };
  // ---- extras (calendar, precondition, topics, agent/model, notifications, message triggers)
  /** Only automatic fires on working days of this calendar (src/schedule/calendar.ts). */
  workdays?: { calendar: string };
  /** Bash precondition (src/schedule/precondition.ts): fire only when it exits 0. */
  precondition?: { cmd: string; timeoutMs?: number };
  /** Each run opens a new forum topic (falls back to the target when the chat has no topics). */
  newTopic?: boolean;
  /** Agent / model for the session this task creates (an existing session keeps its own). */
  agent?: string;
  model?: string;
  /** Tell the creator after this many consecutive failures (once per streak). 0 = never; default 3. */
  notifyAfter?: number;
  notifiedStreak?: boolean;
  /** Fire when a message in the chat/topic matches (src/schedule/triggers.ts). */
  onMessage?: MessageTrigger;
  // ---- data: identity, delivery, reasoning effort (see docs: 執行身分與權限)
  /** Execution identity set on the host (`--run-as`); a claim wins over it. */
  runAs?: number;
  /** Someone took over the identity (`/schedule claim`, or the claim button). */
  claimedBy?: { userId: number; at: number };
  /** Last time a "please claim" notice was posted (at most once a day). */
  claimNoticeAt?: number;
  /** Deliver into the private chat of the run identity instead of the chat. */
  dm?: boolean;
  /** One fixed topic for this task, created on the first run and reused. */
  taskTopic?: boolean;
  /** Topic ids of `taskTopic`, per `<bot>/<chatId>`. */
  topics?: Record<string, number>;
  /** Further chats the task runs in, each in its own session (host / dashboard only). */
  alsoTo?: Target[];
  /** Reasoning effort for the session this task creates (Claude --effort, Codex model_reasoning_effort). */
  effort?: string;
  /** Message-trigger fires in the last 24 h (for maxPerDay; survives restarts). */
  triggerDay?: number[];
}

export interface MessageTrigger {
  /** JavaScript regular expression, matched case-insensitively against the message text. */
  pattern: string;
  /** Only messages from this bot (bot name of this daemon, @username, or numeric Telegram id). */
  fromBot?: string;
  /** Runs per rolling hour (default 6, max 60). */
  maxPerHour?: number;
  /** Matching messages within this window are coalesced into one run (default 30s). */
  debounceMs?: number;
  /** The text must contain at least one of these (case-insensitive). */
  include?: string[];
  /** The text must contain none of these (case-insensitive). */
  exclude?: string[];
  /** Runs per rolling 24 h (unset = no daily cap; max 500). */
  maxPerDay?: number;
}

export const MAX_TRIGGER_PER_DAY = 500;
export const MAX_ALSO_TO = 4;
export const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export const DEFAULT_NOTIFY_AFTER = 3;
export const DEFAULT_TRIGGER_PER_HOUR = 6;
export const MAX_TRIGGER_PER_HOUR = 60;
export const DEFAULT_TRIGGER_DEBOUNCE_MS = 30_000;
const MAX_PATTERN = 300;

export interface FireOpts {
  /** Prompt text as delivered to the CLI (with the schedule header / until-done footer). */
  prompt: string;
  /** Short notice posted to the chat before the turn (absent for silent tasks). */
  notice?: string;
  silent: boolean;
  trigger?: RunTrigger;
  /** Per-task agent / model, applied when the run creates the session. */
  agent?: string;
  model?: string;
  /** Open a new forum topic with this name for the run (fall back to the target when impossible). */
  newTopic?: { name: string };
  // ---- data
  /** Where this delivery goes (multi-chat / DM); default the task's target. */
  target?: Target;
  /** Telegram user the run executes as (caller-scoped features: `send --dm caller`, usage attribution). */
  runAs?: number;
  effort?: string;
  /** Fixed task topic: reuse `threadId`, or create one named `name` and `remember` it. */
  taskTopic?: { name: string; threadId?: number; remember: (threadId: number | undefined) => void };
}

export type TurnEnd = 'done' | 'error' | 'interrupted';

/** What a delivery reports back (all optional). */
export interface DeliverResult {
  /** Where it actually ran (a new topic). */
  target?: Target;
  sessionId?: string;
  /** Notice message id (for the run-history link). */
  messageId?: number;
  /** E.g. "new topic not possible, ran in the chat". */
  note?: string;
  /** Resolves when the CLI turn ends. */
  done?: Promise<TurnEnd>;
}

/** Delivers a prompt into the target's session (creating one if needed). Resolves once the CLI accepted it. */
export type Deliver = (s: Schedule, o: FireOpts) => Promise<void | DeliverResult>;

export interface SchedulerOpts {
  file: string;
  tz: string;
  deliver: Deliver;
  now?: () => number;
  tickMs?: number;
  graceMs?: number;
  onceCatchUpMs?: number;
  /** Run history file; default schedule-runs.json next to `file`. */
  runsFile?: string;
  /** Work calendars for --workdays; default work-calendar.json next to `file`. */
  calendars?: WorkCalendars;
  /** Runs a task's --if command (in the target session's cwd). Without it, tasks with a precondition fail. */
  precondition?: (s: Schedule) => Promise<PreconditionResult>;
  /** Tell the creator about repeated failures. */
  notify?: (s: Schedule, text: string) => Promise<void>;
  /** The run identity is gone (left allowedUsers): post a claim prompt in the task's chat. */
  claimNotice?: (s: Schedule, text: string) => Promise<void>;
  /** Extra validation (agent names, bot names, creator ids); return an error message to refuse. */
  checks?: {
    agent?: (name: string) => string | undefined;
    bot?: (ref: string) => string | undefined;
    creator?: (target: Target, userId: number) => string | undefined;
    /** Does the task's agent (default agent when unset) support --reasoning-effort? */
    effort?: (agent: string | undefined, effort: string) => string | undefined;
  };
  /** How long a run waits for the CLI turn to end before it is recorded as delivered. Default 30 min. */
  turnTimeoutMs?: number;
}

/** Options shared by add and update (undefined = unchanged on update; null = clear). */
export interface ExtraInput {
  /** true / calendar name: only working days; null / false: off. */
  workdays?: boolean | string | null;
  /** --if '<cmd>'; null clears it. */
  precondition?: string | null;
  /** --if-timeout (duration, e.g. "30s", "2m"). */
  ifTimeout?: string;
  newTopic?: boolean;
  agent?: string | null;
  model?: string | null;
  /** 0 = never. */
  notifyAfter?: number;
  /** --on-message; null removes the trigger. */
  onMessage?: { pattern: string; fromBot?: string; maxPerHour?: number; debounce?: string; include?: string[] | string; exclude?: string[] | string; maxPerDay?: number | null } | null;
  /** Telegram user id of the creator (host / dashboard only; checked against allowedUsers). */
  creatorId?: number;
  // ---- data
  /** --run-as (host / dashboard only); null clears. */
  runAs?: number | null;
  dm?: boolean;
  taskTopic?: boolean;
  /** --chats (host / dashboard only); null / [] clears. */
  alsoTo?: Target[] | null;
  effort?: string | null;
}

export interface AddInput extends ExtraInput {
  target: Target;
  /** Empty with onMessage: a task that only runs on message triggers. */
  spec: string;
  prompt: string;
  name?: string;
  silent?: boolean;
  untilDone?: boolean;
  deadline?: string;
  retryEvery?: string;
  createdBy?: Schedule['createdBy'];
}

export interface UpdateInput extends ExtraInput {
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
  readonly runs: RunLog;
  readonly calendars: WorkCalendars;

  constructor(private o: SchedulerOpts) {
    this.now = o.now ?? Date.now;
    this.tz = o.tz;
    this.graceMs = o.graceMs ?? 5 * 60e3;
    this.onceCatchUpMs = o.onceCatchUpMs ?? DAY;
    this.runs = new RunLog(o.runsFile ?? path.join(path.dirname(o.file), 'schedule-runs.json'));
    this.calendars = o.calendars ?? new WorkCalendars(path.join(path.dirname(o.file), 'work-calendar.json'), o.tz);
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
    this.runs.flush();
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
    if (s.rule.kind === 'trigger') return undefined;
    if (s.rule.kind === 'once') {
      if (!s.untilDone) return undefined;
      return now + (s.untilDone.retryEveryMs ?? DAY);
    }
    let next = nextAfter(s.rule, now, s.tz);
    const deadline = s.untilDone?.deadline;
    if (next !== undefined && deadline !== undefined && next > deadline) next = deadline;
    return next;
  }

  /** A run failed: count it, and tell the creator once per streak. */
  private failed(s: Schedule, msg: string): void {
    s.lastResult = 'error';
    s.lastError = msg.slice(0, 300);
    s.ledger.failures++;
    s.ledger.consecutiveFailures++;
    const limit = s.notifyAfter ?? DEFAULT_NOTIFY_AFTER;
    if (limit > 0 && s.ledger.consecutiveFailures >= limit && !s.notifiedStreak && this.o.notify) {
      s.notifiedStreak = true;
      const label = s.name ? `「${s.name}」` : '';
      const text =
        `⚠️ 定時任務 ${s.id}${label} 已連續失敗 ${s.ledger.consecutiveFailures} 次。\n最近的錯誤：${s.lastError}\n` +
        `查看紀錄：/schedule runs ${s.id}　暫停：/schedule pause ${s.id}`;
      void this.o.notify(s, text).catch((e) => warn(`schedule ${s.id}: notify failed`, e?.message || e));
    }
  }

  private succeeded(s: Schedule): void {
    s.lastResult = 'ok';
    s.lastError = undefined;
    s.ledger.consecutiveFailures = 0;
    s.notifiedStreak = undefined;
  }

  /** Persist the advance first, then check calendar and precondition, then deliver. */
  private async fire(s: Schedule, slot: number, o: { late?: boolean; final?: boolean; manual?: boolean; trigger?: RunTrigger; extra?: string }): Promise<void> {
    const now = this.now();
    const trigger: RunTrigger = o.trigger ?? (o.manual ? 'manual' : o.late ? 'catchup' : 'schedule');
    if (!o.manual) {
      s.lastRun = slot;
      if (s.state === 'active') {
        s.nextRun = this.computeNext(s, now);
        if (s.nextRun === undefined) s.state = 'finished';
      }
    }
    const runBase = { at: now, ...(o.manual ? {} : { slot }), trigger, chatId: s.target.chatId, threadId: s.target.threadId, bot: s.target.bot };

    // Work calendar: automatic recurring fires only (manual runs, message triggers and the until-done wrap-up bypass it).
    if (s.workdays && !o.manual && !o.final && s.rule.kind !== 'once') {
      const day = this.calendars.check(s.workdays.calendar, slot);
      if (!day.ok) {
        this.runs.finish(this.runs.start(s.id, { ...runBase, status: 'running' }), 'error', { reason: day.detail }, now);
        this.failed(s, day.detail);
        warn(`schedule ${s.id}: ${day.detail}`);
        return this.save();
      }
      if (!day.workday) {
        s.ledger.skipped = (s.ledger.skipped ?? 0) + 1;
        this.runs.finish(this.runs.start(s.id, { ...runBase, status: 'running' }), 'skipped', { reason: `${day.date} 不是工作日（${day.reason}）` }, now);
        log(`schedule ${s.id}: ${day.date} is not a working day, skipped`);
        return this.save();
      }
    }

    s.lastFiredAt = now;
    s.runningSince = now;
    this.save();
    const run = this.runs.start(s.id, { ...runBase, status: 'running' });
    let preExtra: string | undefined;

    if (s.precondition) {
      let r: PreconditionResult;
      try {
        if (!this.o.precondition) throw new Error('這個 daemon 沒有啟用前置條件');
        r = await this.o.precondition(s);
      } catch (e: any) {
        r = { pass: false, code: null, timedOut: false, error: String(e?.message || e), output: '', durationMs: 0 };
      }
      const pre = { code: r.code, ...(r.timedOut ? { timedOut: true } : {}), ...(r.output ? { output: r.output.slice(0, 300) } : {}) };
      if (!r.pass) {
        s.runningSince = undefined;
        if (r.error || r.timedOut) {
          const why = r.timedOut ? `前置條件逾時（${formatDuration(s.precondition.timeoutMs ?? DEFAULT_IF_TIMEOUT_MS)}）` : `前置條件無法執行：${r.error}`;
          this.runs.finish(run, 'error', { reason: why, precondition: pre }, this.now());
          this.failed(s, why);
        } else {
          s.ledger.skipped = (s.ledger.skipped ?? 0) + 1;
          this.runs.finish(run, 'skipped', { reason: `前置條件未通過（exit ${r.code}）`, precondition: pre }, this.now());
          log(`schedule ${s.id}: precondition exit ${r.code}, skipped`);
        }
        return this.save();
      }
      this.runs.update(run, { precondition: { ...pre, ...(r.extra ? { fd3: r.extra.length } : {}) } });
      // FD 3 of the precondition is appended to the prompt (once, shared by every target).
      if (r.extra?.trim()) preExtra = `[前置條件補充資訊（FD 3）]\n${r.extra.trim()}`;
    }

    s.ledger.runs++;
    this.save();
    const opts = this.fireOpts(s, { ...o, extra: [o.extra, preExtra].filter(Boolean).join('\n\n') || undefined });
    log(`schedule ${s.id}: firing${o.manual ? ` (${trigger})` : ''}${o.late ? ' (late)' : ''}${o.final ? ' (final)' : ''}`);
    try {
      const res = await this.deliverAll(s, opts);
      this.succeeded(s);
      const where = res.target ?? s.target;
      this.runs.update(run, {
        chatId: where.chatId,
        threadId: where.threadId,
        sessionId: res.sessionId,
        messageId: res.messageId,
        link: messageLink(where.chatId, res.messageId, where.threadId),
        ...(res.note ? { reason: res.note } : {}),
      });
      if (res.done) this.awaitTurn(s, run, res.done);
      else this.runs.finish(run, 'ok', {}, this.now());
    } catch (e: any) {
      const msg = String(e?.message || e).slice(0, 300);
      this.failed(s, msg);
      this.runs.finish(run, 'error', { reason: msg }, this.now());
      warn(`schedule ${s.id}: delivery failed: ${msg}`);
      // until-done one-shots retry within the hour instead of waiting a whole retry period.
      if (s.untilDone && s.state === 'active' && s.rule.kind === 'once') s.nextRun = Math.min(s.nextRun ?? Infinity, now + HOUR);
    } finally {
      s.runningSince = undefined;
      this.save();
    }
  }

  // ---------------------------------------------------------------- data: identity and delivery targets

  /** Who the task runs as: claimer, else --run-as, else creator. */
  identityOf(s: Schedule): number | undefined {
    return s.claimedBy?.userId ?? s.runAs ?? s.createdBy?.userId;
  }

  /** The identity if it may still use the task's bot, else undefined (with the reason). */
  validIdentity(s: Schedule): { userId?: number; lost?: string } {
    const uid = this.identityOf(s);
    if (!uid) return {};
    const err = this.o.checks?.creator?.(s.target, uid);
    return err ? { lost: err } : { userId: uid };
  }

  /** Deliver to every target of the task (precondition already passed). Throws only when all failed. */
  private async deliverAll(s: Schedule, opts: FireOpts): Promise<DeliverResult> {
    const id = this.validIdentity(s);
    if (id.lost) this.askClaim(s, id.lost);
    const bot = botOf(s.target);
    let targets: Target[];
    if (s.dm) {
      if (!id.userId) throw new ScheduleError(`私訊投遞需要執行身分${id.lost ? `（${id.lost}）` : ''}；請用 /schedule claim ${s.id} 認領`);
      targets = [{ chatId: id.userId, bot }];
    } else targets = [s.target, ...(s.alsoTo ?? []).map((t) => ({ ...t, bot }))];
    const ok: DeliverResult[] = [];
    const errors: string[] = [];
    for (const target of targets) {
      const key = `${bot}/${target.chatId}`;
      const one: FireOpts = {
        ...opts,
        target,
        ...(id.userId ? { runAs: id.userId } : {}),
        ...(s.taskTopic && opts.taskTopic
          ? {
              taskTopic: {
                name: opts.taskTopic.name,
                threadId: s.topics?.[key],
                remember: (threadId) => {
                  const cur = this.get(s.id);
                  if (!cur) return;
                  cur.topics = { ...(cur.topics ?? {}) };
                  if (threadId) cur.topics[key] = threadId;
                  else delete cur.topics[key];
                  this.save();
                },
              },
            }
          : {}),
      };
      try {
        ok.push((await this.o.deliver(s, one)) || { target });
      } catch (e: any) {
        if (targets.length === 1) throw e;
        errors.push(`${target.chatId}：${String(e?.message || e).slice(0, 100)}`);
      }
    }
    if (!ok.length) throw new Error(`所有目標都失敗：${errors.join('；')}`);
    const first = ok[0];
    const dones = ok.map((r) => r.done).filter((d): d is Promise<TurnEnd> => !!d);
    const notes = [first.note, ok.length > 1 ? `共 ${ok.length} 個聊天室` : '', errors.length ? `${errors.length} 個目標失敗：${errors.join('；')}` : ''].filter(Boolean);
    return {
      ...first,
      ...(notes.length ? { note: notes.join('；') } : {}),
      ...(dones.length
        ? { done: Promise.all(dones.map((d) => d.catch(() => 'error' as const))).then((st) => (st.includes('error') ? 'error' : st.includes('interrupted') ? 'interrupted' : 'done')) }
        : {}),
    };
  }

  /** The identity left: ask the chat to claim the task (at most once a day). */
  private askClaim(s: Schedule, why: string): void {
    const now = this.now();
    if (!this.o.claimNotice || (s.claimNoticeAt && now - s.claimNoticeAt < DAY)) return;
    s.claimNoticeAt = now;
    this.save();
    const text = `🔑 定時任務 ${s.id}${s.name ? `「${s.name}」` : ''} 的執行身分已失效（${why}）。\n這次沒有身分執行（私訊呼叫者、用量歸屬等功能不可用）。請有權限的人認領：/schedule claim ${s.id}`;
    void this.o.claimNotice(s, text).catch((e) => warn(`schedule ${s.id}: claim notice failed`, e?.message || e));
  }

  /** Take over the run identity. Permission checks are the caller's (commands.ts). */
  claim(ref: string, userId: number): Schedule {
    const s = this.resolve(ref);
    if (s.state !== 'active') throw new ScheduleError(`任務已結束（${STATE_LABEL[s.state]}）`);
    const err = this.o.checks?.creator?.(s.target, userId);
    if (err) throw new ScheduleError(err);
    s.claimedBy = { userId, at: this.now() };
    s.claimNoticeAt = undefined;
    this.save();
    audit('schedule.claim', { id: s.id, userId });
    return s;
  }

  /** A message trigger fired: count it for maxPerDay (persisted). */
  noteTriggerFire(id: string, at: number): void {
    const s = this.get(id);
    if (!s) return;
    s.triggerDay = [...(s.triggerDay ?? []).filter((t) => at - t < DAY), at].slice(-MAX_TRIGGER_PER_DAY);
    this.save();
  }

  /** Message-trigger fires of a task in the last 24 h. */
  triggersToday(id: string, now = this.now()): number {
    return (this.get(id)?.triggerDay ?? []).filter((t) => now - t < DAY).length;
  }

  /** Record the end of the CLI turn (status + duration) without blocking the scheduler. */
  private awaitTurn(s: Schedule, run: RunRecord, done: Promise<TurnEnd>): void {
    const limit = this.o.turnTimeoutMs ?? 30 * 60e3;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((r) => {
      timer = setTimeout(() => r('timeout'), limit);
      timer.unref?.();
    });
    void Promise.race([done.catch(() => 'error' as const), timeout]).then((end) => {
      clearTimeout(timer);
      if (run.status !== 'running') return;
      if (end === 'timeout') this.runs.finish(run, 'ok', { reason: `已送出；${formatDuration(limit)} 內沒有等到回合結束` }, this.now());
      else if (end === 'done') this.runs.finish(run, 'ok', {}, this.now());
      else if (end === 'interrupted') this.runs.finish(run, 'interrupted', { reason: '回合被中斷' }, this.now());
      else {
        this.runs.finish(run, 'error', { reason: '回合以錯誤結束' }, this.now());
        if (this.get(s.id) === s) {
          this.failed(s, '回合以錯誤結束');
          this.save();
        }
      }
    });
  }

  private fireOpts(s: Schedule, o: { late?: boolean; final?: boolean; manual?: boolean; trigger?: RunTrigger; extra?: string }): FireOpts {
    const label = s.name ? `${s.name}（${s.id}）` : s.id;
    const how = o.trigger === 'message' ? '，訊息觸發' : o.manual ? '，手動觸發' : '';
    const lines = [`[定時任務 ${label}，第 ${s.ledger.runs} 次執行${o.late ? '，延遲補跑' : ''}${how}]`, s.prompt];
    if (o.extra) lines.push('', o.extra);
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
    const now = this.now();
    return {
      prompt: lines.join('\n'),
      notice: s.silent
        ? undefined
        : `⏰ 定時任務 <code>${s.id}</code>${s.name ? ` ${escape(s.name)}` : ''}${o.trigger === 'message' ? '（訊息觸發）' : ''}${o.final ? '（截止前最後一次）' : ''}`,
      silent: !!s.silent,
      trigger: o.trigger ?? (o.manual ? 'manual' : o.late ? 'catchup' : 'schedule'),
      ...(s.agent ? { agent: s.agent } : {}),
      ...(s.model ? { model: s.model } : {}),
      ...(s.newTopic ? { newTopic: { name: `${(s.name || s.prompt.replace(/\s+/g, ' ')).slice(0, 60)} · ${fmtTime(now, s.tz)}` } } : {}),
      ...(s.taskTopic ? { taskTopic: { name: `⏰ ${(s.name || s.prompt.replace(/\s+/g, ' ')).slice(0, 80)}`, remember: () => {} } } : {}),
      ...(s.effort ? { effort: s.effort } : {}),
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
    const spec = (inp.spec ?? '').trim();
    if (!spec && !inp.onMessage) throw new ScheduleError('缺少時間（只靠訊息觸發的任務要加 --on-message）');
    const rule: Rule = spec ? parseSpec(spec, now, this.tz) : { kind: 'trigger' };
    const s: Schedule = {
      id: crypto.randomBytes(4).toString('hex'),
      name: inp.name?.trim().slice(0, 100) || undefined,
      target: { ...inp.target },
      spec,
      rule,
      tz: this.tz,
      prompt: inp.prompt.trim(),
      silent: inp.silent || undefined,
      enabled: true,
      state: 'active',
      ledger: { runs: 0, failures: 0, missed: 0, consecutiveFailures: 0, skipped: 0 },
      createdAt: now,
      createdBy: inp.createdBy ? { ...inp.createdBy } : undefined,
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
    this.applyExtras(s, inp);
    s.nextRun = rule.kind === 'once' ? rule.at : this.computeNext(s, now);
    this.list.push(s);
    this.save();
    audit('schedule.add', { id: s.id, chatId: s.target.chatId, threadId: s.target.threadId ?? 0, bot: s.target.bot, via: inp.createdBy?.via, precondition: !!s.precondition, onMessage: !!s.onMessage });
    return s;
  }

  /** Validate and apply the extra options to `s` (a copy is validated first by callers that must not half-apply). */
  private applyExtras(s: Schedule, x: ExtraInput): void {
    const checks = this.o.checks ?? {};
    if (x.creatorId !== undefined) {
      if (!Number.isSafeInteger(x.creatorId) || x.creatorId <= 0) throw new ScheduleError('--creator 要是 Telegram user id');
      const err = checks.creator?.(s.target, x.creatorId);
      if (err) throw new ScheduleError(err);
      s.createdBy = { ...(s.createdBy ?? { via: 'host' }), userId: x.creatorId };
    }
    if (x.workdays !== undefined) {
      if (x.workdays === null || x.workdays === false) s.workdays = undefined;
      else {
        const cal = x.workdays === true || x.workdays === '' ? DEFAULT_CALENDAR : String(x.workdays);
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(cal)) throw new ScheduleError(`日曆名稱不合法：${cal}`);
        s.workdays = { calendar: cal };
      }
    }
    if (x.precondition !== undefined) {
      if (x.precondition === null || x.precondition === '') s.precondition = undefined;
      else {
        try {
          s.precondition = { cmd: validatePrecondition(x.precondition), ...(s.precondition?.timeoutMs ? { timeoutMs: s.precondition.timeoutMs } : {}) };
        } catch (e: any) {
          throw new ScheduleError(e.message);
        }
      }
    }
    if (x.ifTimeout !== undefined) {
      const ms = parseDuration(x.ifTimeout);
      if (!ms || ms < 1000 || ms > MAX_IF_TIMEOUT_MS) throw new ScheduleError('--if-timeout 要在 1s 到 10m 之間');
      if (!s.precondition) throw new ScheduleError('--if-timeout 要和 --if 一起用');
      s.precondition.timeoutMs = ms;
    }
    if (x.newTopic !== undefined) s.newTopic = x.newTopic || undefined;
    if (x.agent !== undefined) {
      const a = x.agent?.trim();
      if (a) {
        const err = checks.agent?.(a);
        if (err) throw new ScheduleError(err);
      }
      s.agent = a || undefined;
    }
    if (x.model !== undefined) {
      const m = x.model?.trim();
      if (m && !/^[\w.:/@+-]{1,100}$/.test(m)) throw new ScheduleError(`模型名稱不合法：${m}`);
      s.model = m || undefined;
    }
    if (x.notifyAfter !== undefined) {
      if (!Number.isInteger(x.notifyAfter) || x.notifyAfter < 0 || x.notifyAfter > 100) throw new ScheduleError('--notify-failures 要是 0 到 100 的整數（0 = 不通知）');
      s.notifyAfter = x.notifyAfter;
      s.notifiedStreak = undefined;
    }
    if (x.onMessage !== undefined) {
      if (x.onMessage === null) s.onMessage = undefined;
      else {
        const pattern = String(x.onMessage.pattern ?? '');
        if (!pattern.trim()) throw new ScheduleError('--on-message 需要一個正規表示式');
        if (pattern.length > MAX_PATTERN) throw new ScheduleError(`--on-message 太長（上限 ${MAX_PATTERN} 字）`);
        try {
          new RegExp(pattern, 'i');
        } catch (e: any) {
          throw new ScheduleError(`--on-message 不是合法的正規表示式：${e?.message || e}`);
        }
        const fromBot = x.onMessage.fromBot?.trim() || undefined;
        if (fromBot) {
          const err = checks.bot?.(fromBot);
          if (err) throw new ScheduleError(err);
        }
        const perHour = x.onMessage.maxPerHour ?? DEFAULT_TRIGGER_PER_HOUR;
        if (!Number.isInteger(perHour) || perHour < 1 || perHour > MAX_TRIGGER_PER_HOUR) throw new ScheduleError(`--max-per-hour 要在 1 到 ${MAX_TRIGGER_PER_HOUR} 之間`);
        let debounceMs = DEFAULT_TRIGGER_DEBOUNCE_MS;
        if (x.onMessage.debounce !== undefined) {
          const d = x.onMessage.debounce === '0' || x.onMessage.debounce === '0s' ? 0 : parseDuration(x.onMessage.debounce);
          if (d === undefined || d > 10 * 60e3) throw new ScheduleError('--debounce 要在 0 到 10m 之間');
          debounceMs = d;
        }
        const words = (v: string[] | string | undefined) =>
          (Array.isArray(v) ? v : (v ?? '').split(/[,，]/))
            .map((w) => String(w).trim().toLowerCase())
            .filter(Boolean)
            .slice(0, 20);
        const include = words(x.onMessage.include);
        const exclude = words(x.onMessage.exclude);
        if ([...include, ...exclude].some((w) => w.length > 100)) throw new ScheduleError('關鍵字太長（上限 100 字）');
        const perDay = x.onMessage.maxPerDay;
        if (perDay !== undefined && perDay !== null && (!Number.isInteger(perDay) || perDay < 1 || perDay > MAX_TRIGGER_PER_DAY)) throw new ScheduleError(`--max-per-day 要在 1 到 ${MAX_TRIGGER_PER_DAY} 之間`);
        s.onMessage = {
          pattern,
          ...(fromBot ? { fromBot } : {}),
          maxPerHour: perHour,
          debounceMs,
          ...(include.length ? { include } : {}),
          ...(exclude.length ? { exclude } : {}),
          ...(perDay ? { maxPerDay: perDay } : {}),
        };
      }
    }
    // ---- data: identity, delivery, effort
    if (x.runAs !== undefined) {
      if (x.runAs === null) s.runAs = undefined;
      else {
        if (!Number.isSafeInteger(x.runAs) || x.runAs <= 0) throw new ScheduleError('--run-as 要是 Telegram user id');
        const err = checks.creator?.(s.target, x.runAs);
        if (err) throw new ScheduleError(err);
        s.runAs = x.runAs;
      }
    }
    if (x.dm !== undefined) s.dm = x.dm || undefined;
    if (x.taskTopic !== undefined) {
      s.taskTopic = x.taskTopic || undefined;
      if (!s.taskTopic) s.topics = undefined;
    }
    if (x.alsoTo !== undefined) {
      const list = (x.alsoTo ?? []).filter((t) => !(t.chatId === s.target.chatId && (t.threadId ?? 0) === (s.target.threadId ?? 0)));
      if (list.length > MAX_ALSO_TO) throw new ScheduleError(`最多再綁 ${MAX_ALSO_TO} 個聊天室（共 ${MAX_ALSO_TO + 1} 個）`);
      for (const t of list) {
        if (!Number.isSafeInteger(t.chatId) || t.chatId === 0) throw new ScheduleError(`聊天 ID 不合法：${t.chatId}`);
        if (t.threadId !== undefined && !(Number.isSafeInteger(t.threadId) && t.threadId > 0)) throw new ScheduleError(`話題 ID 不合法：${t.threadId}`);
        if (t.chatId > 0) {
          // A positive id is a private chat: only users of this bot.
          const err = checks.creator?.(s.target, t.chatId);
          if (err) throw new ScheduleError(`私訊對象：${err}`);
        }
      }
      s.alsoTo = list.length ? list.map((t) => ({ chatId: t.chatId, ...(t.threadId ? { threadId: t.threadId } : {}) })) : undefined;
    }
    if (x.effort !== undefined) {
      const e = x.effort?.trim().toLowerCase();
      if (e && !(EFFORTS as readonly string[]).includes(e)) throw new ScheduleError(`--reasoning-effort 要是 ${EFFORTS.join(' / ')} 其中之一`);
      if (e) {
        const err = checks.effort?.(s.agent, e);
        if (err) throw new ScheduleError(err);
      }
      s.effort = e || undefined;
    }
    if (s.dm && s.alsoTo?.length) throw new ScheduleError('私訊投遞（--dm）不能和多群綁定（--chats）一起用');
    if (s.taskTopic && s.newTopic) throw new ScheduleError('--task-topic 和 --new-topic 只能選一個');
    if (s.taskTopic && s.alsoTo?.length) throw new ScheduleError('任務專屬話題（--task-topic）只支援單一聊天室');
    if (s.dm && !this.identityOf(s)) throw new ScheduleError('私訊投遞需要執行身分：在 Telegram 裡建立，或在主機上加 --run-as <Telegram user id>');
    // Cross-field rules.
    if (s.onMessage) {
      if (s.untilDone) throw new ScheduleError('--until-done 任務不能設訊息觸發');
      if (s.rule.kind === 'once') throw new ScheduleError('一次性任務不能設訊息觸發；只要訊息觸發時不要給時間');
      if (!s.createdBy?.userId) throw new ScheduleError('訊息觸發需要建立者：在 Telegram 裡建立，或在主機上加 --creator <Telegram user id>');
      const err = checks.creator?.(s.target, s.createdBy.userId);
      if (err) throw new ScheduleError(err);
    } else if (s.rule.kind === 'trigger') {
      throw new ScheduleError('沒有時間的任務一定要有 --on-message');
    }
    if (s.workdays && s.rule.kind === 'once') throw new ScheduleError('一次性任務不能用 --workdays');
  }

  update(ref: string, u: UpdateInput, sessionId?: string): Schedule {
    const s = this.resolve(ref, sessionId);
    const now = this.now();
    if (s.state !== 'active') throw new ScheduleError(`任務已結束（${STATE_LABEL[s.state]}），不能修改；請新建一個。`);
    // Validate on a copy so a bad option leaves the task untouched.
    const next: Schedule = JSON.parse(JSON.stringify(s));
    if (u.spec !== undefined) {
      const spec = u.spec.trim();
      next.rule = spec ? parseSpec(spec, now, this.tz) : { kind: 'trigger' };
      next.spec = spec;
      next.tz = this.tz;
    }
    if (u.prompt !== undefined) {
      if (!u.prompt.trim()) throw new ScheduleError('prompt 不能是空的');
      next.prompt = u.prompt.trim().slice(0, 8000);
    }
    if (u.name !== undefined) next.name = u.name.trim().slice(0, 100) || undefined;
    if (u.silent !== undefined) next.silent = u.silent || undefined;
    if (u.deadline !== undefined) {
      if (!next.untilDone) throw new ScheduleError('--deadline 只適用於 --until-done 任務');
      next.untilDone.deadline = u.deadline === null ? undefined : parseDeadline(u.deadline, now, this.tz);
    }
    this.applyExtras(next, u);
    if (u.spec !== undefined) next.nextRun = next.rule.kind === 'once' ? next.rule.at : this.computeNext(next, now);
    const keep = { runningSince: s.runningSince, ledger: s.ledger };
    Object.keys(s).forEach((k) => delete (s as any)[k]);
    Object.assign(s, next, keep);
    this.save();
    audit('schedule.update', { id: s.id });
    return s;
  }

  remove(ref: string, sessionId?: string): Schedule {
    const s = this.resolve(ref, sessionId);
    this.list = this.list.filter((x) => x !== s);
    this.save();
    this.runs.drop(s.id);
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

  /** Run now, without changing the regular rhythm. Bypasses the work calendar, not the precondition. */
  async runNow(ref: string, sessionId?: string): Promise<Schedule> {
    const s = this.resolve(ref, sessionId);
    if (s.state !== 'active') throw new ScheduleError(`任務已結束（${STATE_LABEL[s.state]}）`);
    if (!s.enabled) throw new ScheduleError('任務已暫停，請先恢復。');
    if (s.runningSince) throw new ScheduleError('任務正在執行');
    await this.fire(s, this.now(), { manual: true });
    return s;
  }

  /** A message trigger fired (src/schedule/triggers.ts). `data` is appended to the prompt as untrusted data. */
  async fireByMessage(id: string, data: string): Promise<void> {
    const s = this.get(id);
    if (!s || s.state !== 'active' || !s.enabled || !s.onMessage) throw new ScheduleError('任務不存在、已暫停或沒有訊息觸發');
    if (s.runningSince) throw new ScheduleError('任務正在執行');
    await this.fire(s, this.now(), { manual: true, trigger: 'message', extra: data });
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

  /**
   * Next `n` fire times of a spec (dashboard preview), honouring a work calendar.
   * Throws a user-facing error for a bad spec.
   */
  preview(spec: string, opts: { workdays?: boolean | string | null; n?: number } = {}): { rule: string; times: number[]; skipped: number; note?: string } {
    const now = this.now();
    const s = spec.trim();
    if (!s) return { rule: describeRule({ kind: 'trigger' }), times: [], skipped: 0 };
    const rule = parseSpec(s, now, this.tz);
    const n = Math.min(Math.max(opts.n ?? 5, 1), 20);
    const cal = opts.workdays ? (opts.workdays === true ? DEFAULT_CALENDAR : String(opts.workdays)) : undefined;
    const times: number[] = [];
    let skipped = 0;
    let note: string | undefined;
    let t = rule.kind === 'once' ? rule.at - 1 : now;
    for (let i = 0; i < 1000 && times.length < n; i++) {
      const next = nextAfter(rule, t, this.tz);
      if (next === undefined) break;
      t = next;
      if (cal && rule.kind !== 'once') {
        const d = this.calendars.check(cal, next);
        if (!d.ok) {
          note = d.detail;
          break;
        }
        if (d.note) note = d.note;
        if (!d.workday) {
          skipped++;
          continue;
        }
      }
      times.push(next);
      if (rule.kind === 'once') break;
    }
    return { rule: describeRule(rule), times, skipped, ...(note ? { note } : {}) };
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
      createdBy: s.createdBy,
      workdays: s.workdays?.calendar,
      precondition: s.precondition?.cmd,
      ifTimeoutMs: s.precondition?.timeoutMs,
      newTopic: !!s.newTopic,
      agent: s.agent,
      model: s.model,
      notifyAfter: s.notifyAfter ?? DEFAULT_NOTIFY_AFTER,
      onMessage: s.onMessage,
      runAs: this.identityOf(s),
      runAsSource: s.claimedBy ? 'claim' : s.runAs ? 'run-as' : s.createdBy?.userId ? 'creator' : undefined,
      identityLost: this.validIdentity(s).lost,
      dm: !!s.dm,
      taskTopic: !!s.taskTopic,
      topics: s.topics,
      alsoTo: s.alsoTo,
      effort: s.effort,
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
  createdBy?: Schedule['createdBy'];
  workdays?: string;
  precondition?: string;
  ifTimeoutMs?: number;
  newTopic: boolean;
  agent?: string;
  model?: string;
  notifyAfter: number;
  onMessage?: MessageTrigger;
  // ---- data
  /** Effective run identity (Telegram user id). */
  runAs?: number;
  runAsSource?: 'claim' | 'run-as' | 'creator';
  /** Set when the identity may no longer use the bot. */
  identityLost?: string;
  dm: boolean;
  taskTopic: boolean;
  topics?: Record<string, number>;
  alsoTo?: Target[];
  effort?: string;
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
        `${v.id}  ${status}  ${v.spec || v.rule}${v.name ? `  「${v.name}」` : ''}${v.silent ? '  [靜默]' : ''}`,
        `   下次：${v.nextRun ? fmtTime(v.nextRun, tz) : '—'}  位置：${where}`,
        `   內容：${v.prompt.length > 80 ? v.prompt.slice(0, 80) + '…' : v.prompt}`,
        `   帳本：執行 ${v.ledger.runs} · 失敗 ${v.ledger.failures} · 錯過 ${v.ledger.missed}${v.ledger.skipped ? ` · 跳過 ${v.ledger.skipped}` : ''}${v.lastFiredAt ? `（最近 ${fmtTime(v.lastFiredAt, tz)}${v.lastResult === 'error' ? ' 失敗：' + (v.lastError ?? '') : ''}）` : ''}`,
      ];
      const extras = [
        v.workdays ? `工作日（日曆 ${v.workdays}）` : '',
        v.newTopic ? '每次開新話題' : '',
        v.agent ? `agent=${v.agent}` : '',
        v.model ? `model=${v.model}` : '',
        v.precondition ? `前置條件：${v.precondition.length > 60 ? v.precondition.slice(0, 60) + '…' : v.precondition}` : '',
        v.onMessage ? `訊息觸發：/${v.onMessage.pattern}/${v.onMessage.fromBot ? ` 來自 ${v.onMessage.fromBot}` : ''}${v.onMessage.include?.length ? ` 含「${v.onMessage.include.join('、')}」` : ''}${v.onMessage.exclude?.length ? ` 不含「${v.onMessage.exclude.join('、')}」` : ''}${v.onMessage.maxPerDay ? ` 每日上限 ${v.onMessage.maxPerDay}` : ''}` : '',
        v.runAs ? `執行身分 ${v.runAs}${v.runAsSource === 'claim' ? '（認領）' : v.runAsSource === 'run-as' ? '（指定）' : ''}${v.identityLost ? '［已失效，請認領］' : ''}` : '',
        v.dm ? '私訊投遞' : '',
        v.taskTopic ? '專屬話題' : '',
        v.alsoTo?.length ? `另綁 ${v.alsoTo.map((t) => `${t.chatId}${t.threadId ? '/' + t.threadId : ''}`).join(', ')}` : '',
        v.effort ? `effort=${v.effort}` : '',
      ].filter(Boolean);
      if (extras.length) lines.push(`   選項：${extras.join(' · ')}`);
      if (v.untilDone) lines.push(`   直到完成：${STATE_LABEL[v.state]}${v.deadline ? ` · 截止 ${fmtTime(v.deadline, tz)}` : ''}${v.doneNote ? ` · ${v.doneNote}` : ''}`);
      return lines.join('\n');
    })
    .join('\n');
}

export function schedulesFile(home: string): string {
  return path.join(home, 'schedules.json');
}
