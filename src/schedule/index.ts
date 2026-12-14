import type { Config } from '../config.js';
import { t } from '../i18n/index.js';
import { hostTimeZone, validTimeZone } from './cron.js';
import type { RunRecord } from './runs.js';
import { parseChats } from './commands.js';
import { ScheduleError, type ExtraInput, type Scheduler, type ScheduleView } from './scheduler.js';

/** Time zone for schedules: env TGMUX_TIMEZONE, then config `timezone`, then the host zone. */
export function scheduleTimeZone(cfg: Pick<Config, 'timezone'>): string {
  const tz = process.env.TGMUX_TIMEZONE?.trim() || cfg.timezone?.trim();
  if (!tz) return hostTimeZone();
  if (!validTimeZone(tz)) throw new Error(`unknown time zone "${tz}" (config timezone / TGMUX_TIMEZONE); use an IANA name like Asia/Taipei`);
  return tz;
}

export type ScheduleAction = 'pause' | 'resume' | 'remove' | 'run';

/** Dashboard form fields for create / edit (all strings / booleans as the browser sends them). */
export interface ScheduleForm {
  name?: string;
  spec?: string;
  prompt?: string;
  silent?: boolean;
  /** Create only. */
  bot?: string;
  chatId?: number;
  threadId?: number;
  untilDone?: boolean;
  deadline?: string;
  workdays?: boolean;
  calendar?: string;
  precondition?: string;
  ifTimeout?: string;
  newTopic?: boolean;
  agent?: string;
  model?: string;
  notifyAfter?: number;
  onMessage?: string;
  fromBot?: string;
  maxPerHour?: number;
  debounce?: string;
  creatorId?: number;
  // ---- data
  runAs?: number | string;
  dm?: boolean;
  taskTopic?: boolean;
  /** "-100123,-100456/7" */
  chats?: string;
  effort?: string;
  triggerInclude?: string;
  triggerExclude?: string;
  maxPerDay?: number | string;
}

/** What the dashboard needs for its schedules tab. */
export interface ScheduleBackend {
  tz: string;
  list(): ScheduleView[];
  /** Throws a user-facing error (zh-TW) when the action is not possible. */
  action(id: string, action: ScheduleAction): Promise<void>;
  has(id: string): boolean;
  // ---- create / edit / preview / run history (optional: older backends lack them)
  meta?(): { bots: string[]; agents: string[]; calendars: { file: string; exists: boolean; names: string[]; errors: string[] } };
  create?(f: ScheduleForm): ScheduleView;
  update?(id: string, f: ScheduleForm): ScheduleView;
  preview?(spec: string, workdays?: boolean | string): ReturnType<Scheduler['preview']>;
  runs?(id: string): RunRecord[];
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

/** Form → extras; empty strings clear optional fields on update. */
function formExtras(f: ScheduleForm, creating: boolean): ExtraInput {
  const x: ExtraInput = {};
  const clear = (v: string | undefined) => (v && v.trim() ? v.trim() : creating ? undefined : null);
  if (f.workdays !== undefined || f.calendar !== undefined) x.workdays = f.workdays ? str(f.calendar)?.trim() || true : creating ? undefined : null;
  if (f.precondition !== undefined) x.precondition = clear(str(f.precondition));
  if (x.precondition && str(f.ifTimeout)?.trim()) x.ifTimeout = str(f.ifTimeout)!.trim();
  if (f.newTopic !== undefined) x.newTopic = !!f.newTopic;
  if (f.agent !== undefined) x.agent = clear(str(f.agent));
  if (f.model !== undefined) x.model = clear(str(f.model));
  if (f.notifyAfter !== undefined && f.notifyAfter !== null && String(f.notifyAfter) !== '') x.notifyAfter = Number(f.notifyAfter);
  if (f.creatorId !== undefined && f.creatorId !== null && String(f.creatorId) !== '') x.creatorId = Number(f.creatorId);
  if (f.onMessage !== undefined) {
    const p = str(f.onMessage)?.trim();
    if (p) {
      x.onMessage = {
        pattern: p,
        fromBot: str(f.fromBot)?.trim() || undefined,
        maxPerHour: f.maxPerHour !== undefined && String(f.maxPerHour) !== '' ? Number(f.maxPerHour) : undefined,
        debounce: str(f.debounce)?.trim() || undefined,
        include: str(f.triggerInclude)?.trim() || undefined,
        exclude: str(f.triggerExclude)?.trim() || undefined,
        maxPerDay: f.maxPerDay !== undefined && String(f.maxPerDay) !== '' ? Number(f.maxPerDay) : undefined,
      };
    } else if (!creating) x.onMessage = null;
  }
  // ---- data
  if (f.runAs !== undefined) x.runAs = String(f.runAs).trim() ? Number(f.runAs) : creating ? undefined : null;
  if (f.dm !== undefined) x.dm = !!f.dm;
  if (f.taskTopic !== undefined) x.taskTopic = !!f.taskTopic;
  if (f.chats !== undefined) x.alsoTo = str(f.chats)?.trim() ? parseChats(str(f.chats)!) : creating ? undefined : null;
  if (f.effort !== undefined) x.effort = clear(str(f.effort));
  return x;
}

export function dashboardSchedules(sch: Scheduler, info: { bots?: string[]; agents?: string[]; primaryBot?: string } = {}): ScheduleBackend {
  return {
    tz: sch.tz,
    list: () => sch.all().map((s) => sch.view(s)),
    has: (id) => !!sch.get(id),
    action: async (id, action) => {
      if (action === 'pause') sch.pause(id);
      else if (action === 'resume') sch.resume(id);
      else if (action === 'remove') sch.remove(id);
      else await sch.runNow(id);
    },
    meta: () => ({ bots: info.bots ?? [], agents: info.agents ?? [], calendars: sch.calendars.list() }),
    create: (f) => {
      const bot = str(f.bot) || info.primaryBot || 'main';
      if (info.bots?.length && !info.bots.includes(bot)) throw new ScheduleError(t('automation.schedule.dash.noBot', { bot }));
      const chatId = Number(f.chatId);
      if (!Number.isSafeInteger(chatId) || chatId === 0) throw new ScheduleError(t('automation.schedule.dash.badChatId'));
      const threadId = f.threadId !== undefined && String(f.threadId) !== '' ? Number(f.threadId) : undefined;
      if (threadId !== undefined && (!Number.isSafeInteger(threadId) || threadId <= 0)) throw new ScheduleError(t('automation.schedule.dash.badThreadId'));
      const s = sch.add({
        target: { chatId, ...(threadId ? { threadId } : {}), bot },
        spec: str(f.spec) ?? '',
        prompt: str(f.prompt) ?? '',
        name: str(f.name),
        silent: !!f.silent,
        untilDone: !!f.untilDone,
        deadline: f.untilDone ? str(f.deadline)?.trim() || undefined : undefined,
        createdBy: { via: 'dashboard' },
        ...formExtras(f, true),
      });
      return sch.view(s);
    },
    update: (id, f) => {
      const s = sch.update(id, {
        spec: str(f.spec),
        prompt: str(f.prompt),
        name: str(f.name) ?? undefined,
        silent: f.silent === undefined ? undefined : !!f.silent,
        ...formExtras(f, false),
      });
      return sch.view(s);
    },
    preview: (spec, workdays) => sch.preview(spec, { workdays }),
    runs: (id) => sch.runs.list(id),
  };
}
