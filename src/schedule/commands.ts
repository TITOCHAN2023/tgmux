import { t } from '../i18n/index.js';
import { escapeHtml } from '../render.js';
import type { SessionRec, Target } from '../store.js';
import { CALENDAR_EXAMPLE } from './calendar.js';
import type { RunRecord } from './runs.js';
import { fmtTime, formatList, ScheduleError, type ExtraInput, type Scheduler, type ScheduleView } from './scheduler.js';
import { specExamples, splitSpecPrompt } from './spec.js';

/** `tgmux schedule --help` (evaluated at call time: locale). */
export function scheduleUsage(): string {
  return t('automation.schedule.usage', { examples: specExamples() });
}

/** IPC payload of `tgmux schedule ...`. */
export interface ScheduleIpcReq {
  op: 'schedule';
  session?: string;
  secret?: string;
  action: 'add' | 'list' | 'update' | 'remove' | 'pause' | 'resume' | 'run' | 'done' | 'runs' | 'preview' | 'calendars' | 'claim';
  id?: string;
  spec?: string;
  prompt?: string;
  name?: string;
  silent?: boolean;
  topLevel?: boolean;
  untilDone?: boolean;
  deadline?: string | null;
  retryEvery?: string;
  note?: string;
  all?: boolean;
  limit?: number;
  /** Host mode only (no session): where to deliver. */
  chatId?: number;
  threadId?: number;
  bot?: string;
  // ---- extras
  workdays?: boolean | string | null;
  precondition?: string | null;
  ifTimeout?: string;
  newTopic?: boolean;
  agent?: string | null;
  model?: string | null;
  notifyAfter?: number;
  onMessage?: string | null;
  fromBot?: string;
  maxPerHour?: number;
  debounce?: string;
  /** Host mode only: Telegram user id recorded as the creator. */
  creatorId?: number;
  // ---- data
  runAs?: number | null;
  dm?: boolean;
  taskTopic?: boolean;
  chats?: string | null;
  effort?: string | null;
  include?: string;
  exclude?: string;
  maxPerDay?: number | null;
}

type Req = Partial<Omit<ScheduleIpcReq, 'op' | 'session' | 'secret'>> & { json?: boolean };

/**
 * Options shared by the CLI and `/schedule` in Telegram. `v` = takes a value; `set` = the
 * value stored when the flag has none.
 */
const FLAGS: Record<string, { key: keyof Req; v?: 'str' | 'int'; set?: unknown }> = {
  '--name': { key: 'name', v: 'str' },
  '--silent': { key: 'silent', set: true },
  '--no-silent': { key: 'silent', set: false },
  '--top-level': { key: 'topLevel', set: true },
  '--until-done': { key: 'untilDone', set: true },
  '--deadline': { key: 'deadline', v: 'str' },
  '--no-deadline': { key: 'deadline', set: null },
  '--retry-every': { key: 'retryEvery', v: 'str' },
  '--note': { key: 'note', v: 'str' },
  '--schedule': { key: 'spec', v: 'str' },
  '--prompt': { key: 'prompt', v: 'str' },
  '--all': { key: 'all', set: true },
  '--json': { key: 'json', set: true },
  '--limit': { key: 'limit', v: 'int' },
  '--chat': { key: 'chatId', v: 'int' },
  '--chat-id': { key: 'chatId', v: 'int' },
  '--thread': { key: 'threadId', v: 'int' },
  '--topic-id': { key: 'threadId', v: 'int' },
  '--bot': { key: 'bot', v: 'str' },
  '--workdays': { key: 'workdays', set: true },
  '--calendar': { key: 'workdays', v: 'str' },
  '--no-workdays': { key: 'workdays', set: null },
  '--if': { key: 'precondition', v: 'str' },
  '--no-if': { key: 'precondition', set: null },
  '--if-timeout': { key: 'ifTimeout', v: 'str' },
  '--new-topic': { key: 'newTopic', set: true },
  '--no-new-topic': { key: 'newTopic', set: false },
  '--agent': { key: 'agent', v: 'str' },
  '--no-agent': { key: 'agent', set: null },
  '--model': { key: 'model', v: 'str' },
  '--no-model': { key: 'model', set: null },
  '--notify-failures': { key: 'notifyAfter', v: 'int' },
  '--on-message': { key: 'onMessage', v: 'str' },
  '--no-on-message': { key: 'onMessage', set: null },
  '--from-bot': { key: 'fromBot', v: 'str' },
  '--max-per-hour': { key: 'maxPerHour', v: 'int' },
  '--debounce': { key: 'debounce', v: 'str' },
  '--creator': { key: 'creatorId', v: 'int' },
  // ---- data
  '--run-as': { key: 'runAs', v: 'int' },
  '--no-run-as': { key: 'runAs', set: null },
  '--dm': { key: 'dm', set: true },
  '--no-dm': { key: 'dm', set: false },
  '--task-topic': { key: 'taskTopic', set: true },
  '--no-task-topic': { key: 'taskTopic', set: false },
  '--chats': { key: 'chats', v: 'str' },
  '--no-chats': { key: 'chats', set: null },
  '--reasoning-effort': { key: 'effort', v: 'str' },
  '--effort': { key: 'effort', v: 'str' },
  '--no-reasoning-effort': { key: 'effort', set: null },
  '--trigger-include': { key: 'include', v: 'str' },
  '--trigger-exclude': { key: 'exclude', v: 'str' },
  '--max-per-day': { key: 'maxPerDay', v: 'int' },
};

function setFlag(r: any, flag: string, next: () => string | undefined): void {
  const f = FLAGS[flag];
  if (!f) throw new ScheduleError(t('automation.schedule.cmd.unknownFlag', { flag, usage: scheduleUsage() }));
  if (!f.v) {
    r[f.key] = f.set;
    return;
  }
  const v = next();
  if (v === undefined) throw new ScheduleError(t('automation.schedule.cmd.needsValue', { flag }));
  if (f.v === 'int') {
    const n = Number(v);
    if (!Number.isSafeInteger(n)) throw new ScheduleError(t('automation.schedule.cmd.needsInt', { flag }));
    r[f.key] = n;
  } else r[f.key] = v;
}

const ACTIONS = ['add', 'list', 'ls', 'update', 'remove', 'rm', 'delete', 'pause', 'resume', 'run', 'done', 'runs', 'log', 'logs', 'preview', 'calendars', 'claim'];

/** Parse CLI argv (after `schedule`) into an IPC request. */
export function parseScheduleArgv(argv: string[], readFile: (f: string) => string): Req & Pick<ScheduleIpcReq, 'action'> {
  const [action, ...rest] = argv;
  if (!action || !ACTIONS.includes(action)) throw new ScheduleError(scheduleUsage());
  const alias: Record<string, ScheduleIpcReq['action']> = { ls: 'list', rm: 'remove', delete: 'remove', log: 'runs', logs: 'runs' };
  const r: any = { action: alias[action] ?? action };
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--prompt-file') {
      const f = rest[++i];
      if (f === undefined) throw new ScheduleError(t('automation.schedule.cmd.needsValue', { flag: a }));
      r.prompt = readFile(f);
    } else if (a.startsWith('--')) setFlag(r, a, () => rest[++i]);
    else pos.push(a);
  }
  if (r.action === 'add') {
    // With --on-message the time is optional: `add --on-message RE "<prompt>"`.
    if (r.onMessage && (pos.length === 1 || (pos.length === 0 && r.prompt !== undefined))) {
      r.spec = r.spec ?? '';
      r.prompt ??= pos[0];
    } else {
      if (pos.length < 2 && r.prompt === undefined) throw new ScheduleError(t('automation.schedule.cmd.addUsage', { examples: specExamples() }));
      r.spec = pos[0];
      r.prompt ??= pos.slice(1).join(' ');
    }
  } else if (r.action === 'preview') {
    r.spec = r.spec ?? pos.join(' ');
  } else if (r.action !== 'list' && r.action !== 'calendars') {
    if (!pos[0]) throw new ScheduleError(t('automation.schedule.cmd.idUsage', { action: r.action }));
    r.id = pos[0];
    if (r.action === 'done' && r.note === undefined && pos.length > 1) r.note = pos.slice(1).join(' ');
  }
  return r;
}

export interface ScheduleCaller {
  /** Authenticated session (inside an agent), or undefined for the host user over the 0600 socket. */
  rec?: SessionRec;
  /** Telegram user who started the session's current turn (recorded as the creator). */
  userId?: number;
  /** The caller's agent runs in a sandbox: it may not add host-side preconditions. */
  sandboxed?: boolean;
  /** Permission tiers (absent = everyone allowed may do everything, the old behaviour). */
  policy?: SchedulePolicy;
  /** Would this agent run outside the sandbox the caller is in? */
  escapes?: (agent: string) => boolean;
}

// ---------------------------------------------------------------- data: permission tiers

/**
 * Who may do what with schedules (config `schedule.permissions`). Host-side calls and the
 * dashboard are not limited by this (the 0600 socket / dashboard login are the boundary).
 * - create: `allowed` (any allowed user, default) or `admins`
 * - manage (update, remove, pause, resume, run, done): `creator` (the task's creator or claimer,
 *   plus admins; default), `allowed`, or `admins`
 * - claim (take over the run identity): `allowed` (default) or `admins`; claiming a task whose
 *   identity is still valid additionally needs manage rights
 * Admins are resolved per bot at call time (`bots[].admins` or the global list; /admin
 * promote|demote applies at once). With no admins for that bot every allowed user counts.
 */
export interface SchedulePolicy {
  create: 'allowed' | 'admins';
  manage: 'allowed' | 'creator' | 'admins';
  claim: 'allowed' | 'admins';
  isAdmin: (userId: number, bot?: string) => boolean;
  /** User of the bot at all (a guest may talk, but not leave work behind that outlives the grant). */
  isUser?: (userId: number, bot?: string) => boolean;
}

export function schedulePolicy(p: { create?: string; manage?: string; claim?: string } | undefined, admins: number[] | ((bot?: string) => number[]), users?: (bot?: string) => number[]): SchedulePolicy {
  const list = typeof admins === 'function' ? admins : () => admins;
  const pick = <T extends string>(v: string | undefined, ok: readonly T[], def: T): T => (ok.includes(v as T) ? (v as T) : def);
  return {
    create: pick(p?.create, ['allowed', 'admins'] as const, 'allowed'),
    manage: pick(p?.manage, ['allowed', 'creator', 'admins'] as const, 'creator'),
    claim: pick(p?.claim, ['allowed', 'admins'] as const, 'allowed'),
    isAdmin: (uid, bot) => {
      const a = list(bot);
      return !a.length || a.includes(uid);
    },
    ...(users ? { isUser: (uid: number, bot?: string) => users(bot).includes(uid) || list(bot).includes(uid) } : {}),
  };
}

function tierLabel(tier: 'allowed' | 'creator' | 'admins'): string {
  return t(`automation.schedule.tier.${tier}`);
}

function mustBeUser(p: SchedulePolicy | undefined, uid: number | undefined, bot?: string): void {
  if (uid && p?.isUser?.(uid, bot) === false) throw new ScheduleError(t('automation.schedule.perm.usersOnly'));
}

function mayCreate(p: SchedulePolicy | undefined, uid: number | undefined, bot?: string): void {
  mustBeUser(p, uid, bot);
  if (!p || p.create === 'allowed') return;
  if (!uid || !p.isAdmin(uid, bot)) throw new ScheduleError(t('automation.schedule.perm.create', { who: tierLabel(p.create) }));
}

function mayManage(p: SchedulePolicy | undefined, uid: number | undefined, s: { target: Target; createdBy?: { userId?: number }; claimedBy?: { userId: number }; runAs?: number }): void {
  mustBeUser(p, uid, s.target.bot);
  if (!p || p.manage === 'allowed') return;
  if (uid && p.isAdmin(uid, s.target.bot)) return;
  if (p.manage === 'creator' && uid && (uid === s.createdBy?.userId || uid === s.claimedBy?.userId || uid === s.runAs)) return;
  throw new ScheduleError(t('automation.schedule.perm.manage', { who: tierLabel(p.manage) }));
}

/** Claim checks: tier, plus manage rights when the current identity is still valid. */
export function claimSchedule(sch: Scheduler, ref: string, uid: number, p: SchedulePolicy | undefined): ScheduleView {
  const s = sch.resolve(ref);
  mustBeUser(p, uid, s.target.bot);
  if (p?.claim === 'admins' && !p.isAdmin(uid, s.target.bot)) throw new ScheduleError(t('automation.schedule.perm.claim'));
  const id = sch.validIdentity(s);
  if (id.userId && id.userId !== uid) mayManage(p, uid, s);
  return sch.view(sch.claim(s.id, uid));
}

/** `--chats -100123,-100456/7,42` → targets (thread after "/"). */
export function parseChats(v: string): Target[] {
  return v
    .split(/[,\s]+/)
    .filter(Boolean)
    .map((part) => {
      const m = part.match(/^(-?\d+)(?:\/(\d+))?$/);
      if (!m) throw new ScheduleError(t('automation.schedule.cmd.badChats', { part }));
      return { chatId: Number(m[1]), ...(m[2] ? { threadId: Number(m[2]) } : {}) };
    });
}

function sameChat(t: Target, rec: SessionRec): boolean {
  return t.chatId === rec.target.chatId && (t.bot ?? '') === (rec.target.bot ?? '');
}

/** Extra options of a request, for Scheduler.add/update. `existing` fills a partial --on-message update. */
function extrasOf(req: Partial<ScheduleIpcReq>, existing?: ScheduleView): ExtraInput {
  const x: ExtraInput = {};
  if (req.workdays !== undefined) x.workdays = req.workdays;
  if (req.precondition !== undefined) x.precondition = req.precondition;
  if (req.ifTimeout !== undefined) x.ifTimeout = req.ifTimeout;
  if (req.newTopic !== undefined) x.newTopic = req.newTopic;
  if (req.agent !== undefined) x.agent = req.agent;
  if (req.model !== undefined) x.model = req.model;
  if (req.notifyAfter !== undefined) x.notifyAfter = req.notifyAfter;
  if (req.creatorId !== undefined) x.creatorId = req.creatorId;
  // ---- data
  if (req.runAs !== undefined) x.runAs = req.runAs;
  if (req.dm !== undefined) x.dm = req.dm;
  if (req.taskTopic !== undefined) x.taskTopic = req.taskTopic;
  if (req.chats !== undefined) x.alsoTo = req.chats === null ? null : parseChats(req.chats);
  if (req.effort !== undefined) x.effort = req.effort;
  const tuning = req.fromBot !== undefined || req.maxPerHour !== undefined || req.debounce !== undefined || req.include !== undefined || req.exclude !== undefined || req.maxPerDay !== undefined;
  if (req.onMessage === null) x.onMessage = null;
  else if (req.onMessage !== undefined || tuning) {
    const prev = existing?.onMessage;
    const pattern = req.onMessage ?? prev?.pattern;
    if (!pattern) throw new ScheduleError(t('automation.schedule.cmd.tuningNeedsTrigger'));
    x.onMessage = {
      pattern,
      fromBot: req.fromBot ?? (req.onMessage === undefined ? prev?.fromBot : undefined),
      maxPerHour: req.maxPerHour ?? (req.onMessage === undefined ? prev?.maxPerHour : undefined),
      debounce: req.debounce ?? (req.onMessage === undefined && prev?.debounceMs !== undefined ? `${Math.round(prev.debounceMs / 1000)}s` : undefined),
      include: req.include ?? (req.onMessage === undefined ? prev?.include : undefined),
      exclude: req.exclude ?? (req.onMessage === undefined ? prev?.exclude : undefined),
      maxPerDay: req.maxPerDay !== undefined ? req.maxPerDay : req.onMessage === undefined ? prev?.maxPerDay : undefined,
    };
    if (x.onMessage.debounce === '0s') x.onMessage.debounce = '0';
  }
  return x;
}

/**
 * Daemon side of `tgmux schedule`. A session may only see and change schedules of its
 * own bot + chat; new schedules go to its own chat/topic (or the chat's main thread
 * with --top-level). The host user (no session) sees everything.
 */
export async function handleScheduleIpc(req: ScheduleIpcReq, sch: Scheduler, caller: ScheduleCaller, primaryBot: string): Promise<unknown> {
  const rec = caller.rec;
  const own = (ref: string) => {
    const s = sch.resolve(ref, rec?.id);
    if (rec && !sameChat(s.target, rec)) throw new ScheduleError(t('automation.schedule.err.notFound', { id: ref }));
    if (rec && req.action !== 'runs') {
      // A session acts for the human who started its turn; without one (a scheduled run with
      // no identity) it may only stop / finish the task that fired into it (`self`).
      if (caller.userId) mayManage(caller.policy, caller.userId, s);
      else if (caller.policy && !(ref === 'self' && ['pause', 'remove', 'done'].includes(req.action))) throw new ScheduleError(t('automation.schedule.cmd.noCallerSelfOnly'));
    }
    return s.id;
  };
  if (rec) {
    if (req.creatorId !== undefined) throw new ScheduleError(t('automation.schedule.cmd.creatorHostOnly'));
    if (req.runAs !== undefined || req.chats !== undefined) throw new ScheduleError(t('automation.schedule.cmd.runAsHostOnly'));
    if (caller.sandboxed && typeof req.precondition === 'string') throw new ScheduleError(t('automation.schedule.cmd.sandboxSession'));
    if (caller.sandboxed && req.agent && caller.escapes?.(req.agent)) throw new ScheduleError(t('automation.schedule.cmd.sandboxAgent', { agent: req.agent }));
  }
  const view = (s: Parameters<Scheduler['view']>[0]) => sch.view(s);
  switch (req.action) {
    case 'list': {
      const all = sch.all().filter((s) => (rec ? sameChat(s.target, rec) : true));
      const shown = req.all ? all : all.filter((s) => s.state === 'active');
      return { schedules: shown.map(view), tz: sch.tz };
    }
    case 'add': {
      if (rec && caller.policy && !caller.userId) throw new ScheduleError(t('automation.schedule.cmd.noCallerSelfOnly'));
      if (rec) mayCreate(caller.policy, caller.userId, rec.target.bot);
      let target: Target;
      if (rec) target = req.topLevel ? { chatId: rec.target.chatId, bot: rec.target.bot } : { ...rec.target };
      else {
        if (!Number.isSafeInteger(req.chatId)) throw new ScheduleError(t('automation.schedule.cmd.needChat'));
        target = { chatId: req.chatId!, ...(req.threadId ? { threadId: req.threadId } : {}), bot: req.bot || primaryBot };
      }
      const s = sch.add({
        target,
        spec: String(req.spec ?? ''),
        prompt: String(req.prompt ?? ''),
        name: req.name,
        silent: req.silent,
        untilDone: req.untilDone,
        deadline: req.deadline ?? undefined,
        retryEvery: req.retryEvery,
        createdBy: rec ? { via: 'session', sessionId: rec.id, ...(caller.userId ? { userId: caller.userId } : {}) } : { via: 'host' },
        ...extrasOf(req),
      });
      return { schedule: view(s), tz: sch.tz };
    }
    case 'update': {
      const id = own(req.id!);
      const s = sch.update(id, { spec: req.spec, prompt: req.prompt, name: req.name, silent: req.silent, deadline: req.deadline, ...extrasOf(req, view(sch.get(id)!)) });
      return { schedule: view(s), tz: sch.tz };
    }
    case 'remove':
      return { schedule: view(sch.remove(own(req.id!))), tz: sch.tz };
    case 'pause':
      return { schedule: view(sch.pause(own(req.id!))), tz: sch.tz };
    case 'resume':
      return { schedule: view(sch.resume(own(req.id!))), tz: sch.tz };
    case 'run':
      return { schedule: view(await sch.runNow(own(req.id!))), tz: sch.tz };
    case 'done':
      return { schedule: view(sch.done(own(req.id!), req.note)), tz: sch.tz };
    case 'runs': {
      const id = own(req.id!);
      return { schedule: view(sch.get(id)!), runs: sch.runs.list(id, Math.min(Math.max(req.limit ?? 20, 1), 50)), tz: sch.tz };
    }
    case 'preview':
      return { ...sch.preview(String(req.spec ?? ''), { workdays: req.workdays }), tz: sch.tz };
    case 'calendars':
      return { ...sch.calendars.list(), example: CALENDAR_EXAMPLE };
    case 'claim': {
      if (!rec) throw new ScheduleError(t('automation.schedule.cmd.claimOnHost'));
      if (!caller.userId) throw new ScheduleError(t('automation.schedule.cmd.noCallerClaim'));
      const s = sch.resolve(req.id!, rec.id);
      if (!sameChat(s.target, rec)) throw new ScheduleError(t('automation.schedule.err.notFound', { id: req.id }));
      return { schedule: claimSchedule(sch, s.id, caller.userId, caller.policy), tz: sch.tz };
    }
    default:
      throw new ScheduleError('unknown schedule action');
  }
}

const runStatus = (st: RunRecord['status']) => t(`automation.schedule.runStatus.${st}`);
const runTrigger = (tr: RunRecord['trigger']) => t(`automation.schedule.runTrigger.${tr}`);

export function formatRuns(runs: RunRecord[], tz: string): string {
  if (!runs.length) return t('automation.schedule.runs.empty');
  return runs
    .map((r) => {
      const dur = r.durationMs !== undefined ? `${r.durationMs < 60e3 ? `${Math.round(r.durationMs / 1000)}s` : `${Math.round(r.durationMs / 60e3)}m`}` : '';
      const where = `${r.chatId ?? ''}${r.threadId ? '/' + r.threadId : ''}`;
      return [
        `${fmtTime(r.at, tz)}  ${runStatus(r.status)}  ${runTrigger(r.trigger)}${dur ? `  ${dur}` : ''}${where ? `  ${where}` : ''}`,
        r.reason ? `   ${r.reason}` : '',
        r.link ? `   ${r.link}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');
}

/** Human output of the CLI for one IPC result. */
export function formatResult(action: string, res: any): string {
  if (action === 'list') return formatList(res.schedules, res.tz);
  if (action === 'runs')
    return t('automation.schedule.runs.header', { id: res.schedule.id, label: res.schedule.name ? t('automation.schedule.nameLabel', { name: res.schedule.name }) : '', tz: res.tz }) + `\n${formatRuns(res.runs, res.tz)}`;
  if (action === 'preview') {
    const lines = res.times.map((t: number) => `  ${fmtTime(t, res.tz)}`);
    return (
      t('automation.schedule.preview.header', { rule: res.rule, tz: res.tz }) +
      '\n' +
      (lines.length ? lines.join('\n') : t('automation.schedule.preview.none')) +
      (res.skipped ? '\n' + t('automation.schedule.preview.skipped', { n: res.skipped }) : '') +
      (res.note ? `\n  ${res.note}` : '')
    );
  }
  if (action === 'calendars') {
    return [
      t('automation.schedule.calendars.file', { file: res.file, missing: res.exists ? '' : t('automation.schedule.calendars.missing') }),
      res.names.length ? t('automation.schedule.calendars.names', { names: res.names.join(', ') }) : '',
      ...res.errors.map((e: string) => t('automation.schedule.calendars.problem', { error: e })),
      '',
      t('automation.schedule.calendars.format'),
      res.example,
    ]
      .filter((l, i) => l || i > 0)
      .join('\n');
  }
  const v: ScheduleView = res.schedule;
  const next = v.nextRun ? fmtTime(v.nextRun, res.tz) : '—';
  switch (action) {
    case 'add':
      return (
        t('automation.schedule.result.added', { id: v.id, rule: v.rule, next, tz: res.tz }) +
        (v.onMessage
          ? '\n' + t('automation.schedule.result.trigger', { pattern: v.onMessage.pattern, from: v.onMessage.fromBot ? t('automation.schedule.result.triggerFrom', { bot: v.onMessage.fromBot }) : '' })
          : '')
      );
    case 'update':
      return t('automation.schedule.result.updated', { id: v.id, rule: v.rule, next });
    case 'remove':
      return t('automation.schedule.result.removed', { id: v.id });
    case 'pause':
      return t('automation.schedule.result.paused', { id: v.id });
    case 'resume':
      return t('automation.schedule.result.resumed', { id: v.id, next });
    case 'run':
      return v.lastResult === 'error' ? t('automation.schedule.result.runFailed', { id: v.id, error: v.lastError }) : t('automation.schedule.result.ran', { id: v.id });
    case 'done':
      return t('automation.schedule.result.done', { id: v.id });
    case 'claim':
      return t('automation.schedule.result.claimed', { id: v.id, user: v.runAs });
  }
  return 'ok';
}

const TG_ALIASES: Record<string, ScheduleIpcReq['action']> = {
  list: 'list', ls: 'list', 列表: 'list', 清單: 'list',
  remove: 'remove', rm: 'remove', delete: 'remove', 刪除: 'remove', 删除: 'remove',
  pause: 'pause', disable: 'pause', 暫停: 'pause', 暂停: 'pause', 停用: 'pause', 禁用: 'pause',
  resume: 'resume', enable: 'resume', 恢復: 'resume', 恢复: 'resume', 啟用: 'resume', 启用: 'resume',
  run: 'run', 執行: 'run', 执行: 'run',
  done: 'done', 完成: 'done',
  update: 'update', edit: 'update', 修改: 'update', 編輯: 'update',
  runs: 'runs', log: 'runs', 紀錄: 'runs', 記錄: 'runs', 日誌: 'runs',
  calendars: 'calendars', 日曆: 'calendars',
  claim: 'claim', 認領: 'claim', 认领: 'claim',
};

/** Shell-like words: quotes ("…", '…', 「…」) group, backslash-free. */
export function shellWords(s: string): { word: string; end: number }[] {
  const out: { word: string; end: number }[] = [];
  const re = /"([^"]*)"|'([^']*)'|「([^」]*)」|“([^”]*)”|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push({ word: m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5], end: re.lastIndex });
  return out;
}

/** Leading `--flag [value]` words of `text`; returns the request fields and the rest of the text. */
export function takeFlags(text: string): { req: Req; rest: string } {
  const req: any = {};
  const words = shellWords(text);
  let i = 0;
  let end = 0;
  while (i < words.length && /^--[a-z]/.test(words[i].word)) {
    const flag = words[i].word;
    setFlag(req, flag, () => {
      i++;
      return words[i]?.word;
    });
    end = words[i]?.end ?? text.length;
    i++;
  }
  return { req, rest: text.slice(end).trim() };
}

export interface TelegramScheduleEnv {
  /** The agent of this chat runs sandboxed: refuse host-side preconditions. */
  sandboxed?: (t: Target) => boolean;
  /** Would this agent take the chat's work out of its sandbox, without an admin asking for it? */
  escapes?: (t: Target, agent: string) => boolean;
  /** Permission tiers (src/schedule/commands.ts SchedulePolicy). */
  policy?: SchedulePolicy;
}

/**
 * `/schedule` in Telegram (the caller already checked the user is allowed).
 * `/schedule` or `/schedule list`, `/schedule remove|pause|resume|run|done|runs <id>`,
 * `/schedule update <id> --flags…`, otherwise `/schedule <時間> [靜默] [新話題] [--flags…] <prompt>`
 * or `/schedule --on-message '<re>' <prompt>`.
 */
export async function telegramSchedule(target: Target, arg: string, sch: Scheduler, userId?: number, env: TelegramScheduleEnv = {}): Promise<string> {
  // `/schedule add <time> <prompt>` = `/schedule <time> <prompt>` (same verb as `tgmux schedule add`).
  const text = arg.trim().replace(/^add\s+/i, '');
  const [first, second, ...more] = text.split(/\s+/);
  const inChat = () => sch.all().filter((s) => s.target.chatId === target.chatId && (s.target.bot ?? '') === (target.bot ?? ''));
  const action = text ? TG_ALIASES[first.toLowerCase()] : 'list';
  const guard = (r: Req) => {
    if (r.creatorId !== undefined || r.chatId !== undefined || r.threadId !== undefined || r.bot !== undefined || r.runAs !== undefined || r.chats !== undefined)
      throw new ScheduleError(t('automation.schedule.tg.hostOnlyFlags'));
    if (typeof r.precondition === 'string' && env.sandboxed?.(target)) throw new ScheduleError(t('automation.schedule.tg.sandboxChat'));
    if (r.agent && env.escapes?.(target, r.agent)) throw new ScheduleError(t('core.sandbox.leave', { agent: r.agent }));
  };
  try {
    if (action === 'list') {
      const views = inChat().filter((s) => s.state === 'active').map((s) => sch.view(s));
      const body = formatList(views, sch.tz);
      return t('automation.schedule.tg.list', { tz: escapeHtml(sch.tz), body: escapeHtml(body) });
    }
    if (action === 'calendars') return `<pre>${escapeHtml(formatResult('calendars', { ...sch.calendars.list(), example: CALENDAR_EXAMPLE }))}</pre>`;
    if (action) {
      if (!second) return t('automation.schedule.tg.idUsage', { action: escapeHtml(first) });
      const s = sch.resolve(second);
      if (!inChat().includes(s)) return t('automation.schedule.err.notFound', { id: escapeHtml(second) });
      const res: any = { tz: sch.tz, schedule: sch.view(s) };
      if (action === 'runs') return `<pre>${escapeHtml(formatResult('runs', { ...res, runs: sch.runs.list(s.id, 15) }))}</pre>`;
      if (action === 'claim') {
        if (!userId) return t('automation.schedule.tg.unknownUser');
        res.schedule = claimSchedule(sch, s.id, userId, env.policy);
        return escapeHtml(formatResult('claim', res));
      }
      mayManage(env.policy, userId, s);
      if (action === 'update') {
        const restText = text.slice(text.indexOf(second) + second.length);
        const { req, rest } = takeFlags(restText);
        if (rest) return escapeHtml(t('automation.schedule.tg.updateUsage', { rest, id: s.id }));
        guard(req);
        sch.update(s.id, { spec: req.spec, prompt: req.prompt, name: req.name, silent: req.silent, deadline: req.deadline, ...extrasOf(req, sch.view(s)) });
        res.schedule = sch.view(s);
        return escapeHtml(formatResult('update', res));
      }
      if (action === 'remove') sch.remove(s.id);
      else if (action === 'pause') sch.pause(s.id);
      else if (action === 'resume') sch.resume(s.id);
      else if (action === 'run') await sch.runNow(s.id);
      else if (action === 'done') sch.done(s.id, more.join(' '));
      res.schedule = sch.view(s);
      return escapeHtml(formatResult(action, res));
    }
    let spec = '';
    let prompt: string;
    if (text.startsWith('--')) prompt = text; // `/schedule --on-message '…' <prompt>`: no time
    else ({ spec, prompt } = splitSpecPrompt(text, Date.now(), sch.tz));
    let silent = false;
    let newTopic = false;
    let taskTopic = false;
    let dm = false;
    let opts: Req = {};
    for (let changed = true; changed; ) {
      changed = false;
      const kw = prompt.match(/^(靜默|静默|silent|新話題|新话题|專屬話題|专属话题|獨立話題|独立话题|私訊|私信|私聊)\s+/i);
      if (kw) {
        if (/專屬|专属|獨立|独立/.test(kw[1])) taskTopic = true;
        else if (/私/.test(kw[1])) dm = true;
        else if (/新/.test(kw[1])) newTopic = true;
        else silent = true;
        prompt = prompt.slice(kw[0].length);
        changed = true;
      }
      if (prompt.startsWith('--')) {
        const f = takeFlags(prompt);
        opts = { ...opts, ...f.req };
        changed = f.rest !== prompt;
        prompt = f.rest;
      }
    }
    if (!spec && !opts.onMessage) return escapeHtml(t('automation.schedule.tg.missingTime', { examples: specExamples() }));
    if (!prompt.trim()) return t('automation.schedule.tg.missingPrompt', { spec: escapeHtml(spec || t('automation.schedule.tg.exampleSpec')) });
    guard(opts);
    mayCreate(env.policy, userId, target.bot);
    const s = sch.add({
      target: opts.topLevel ? { chatId: target.chatId, bot: target.bot } : target,
      spec,
      prompt,
      name: opts.name,
      silent: silent || opts.silent,
      untilDone: opts.untilDone,
      deadline: opts.deadline ?? undefined,
      retryEvery: opts.retryEvery,
      createdBy: { via: 'telegram', userId },
      ...extrasOf({ ...opts, ...(newTopic ? { newTopic: true } : {}), ...(taskTopic ? { taskTopic: true } : {}), ...(dm ? { dm: true } : {}) }),
    });
    return escapeHtml(formatResult('add', { schedule: sch.view(s), tz: sch.tz })) + `\n${t('automation.schedule.tg.manage', { id: s.id })}`;
  } catch (e: any) {
    return escapeHtml(e?.message || String(e));
  }
}
