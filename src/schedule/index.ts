import type { Config } from '../config.js';
import { hostTimeZone, validTimeZone } from './cron.js';
import type { Scheduler, ScheduleView } from './scheduler.js';

/** Time zone for schedules: env TGMUX_TIMEZONE, then config `timezone`, then the host zone. */
export function scheduleTimeZone(cfg: Pick<Config, 'timezone'>): string {
  const tz = process.env.TGMUX_TIMEZONE?.trim() || cfg.timezone?.trim();
  if (!tz) return hostTimeZone();
  if (!validTimeZone(tz)) throw new Error(`unknown time zone "${tz}" (config timezone / TGMUX_TIMEZONE); use an IANA name like Asia/Taipei`);
  return tz;
}

export type ScheduleAction = 'pause' | 'resume' | 'remove' | 'run';

/** What the dashboard needs for its schedules tab. */
export interface ScheduleBackend {
  tz: string;
  list(): ScheduleView[];
  /** Throws a user-facing error (zh-TW) when the action is not possible. */
  action(id: string, action: ScheduleAction): Promise<void>;
  has(id: string): boolean;
}

export function dashboardSchedules(sch: Scheduler): ScheduleBackend {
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
  };
}
