import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { t } from '../i18n/index.js';
import { validTimeZone, wallOf } from './cron.js';

/**
 * Work calendars for `--workdays`: which dates are working days. tgmux ships no country
 * data; users keep their own holiday list in a JSON file (config `workCalendar`, default
 * `$TGMUX_HOME/work-calendar.json`). The file is re-read when it changes (no restart).
 *
 * {
 *   "version": 1,
 *   "calendars": {
 *     "default": {
 *       "timeZone": "Asia/Taipei",          // optional; default: the schedule time zone
 *       "workWeek": [1, 2, 3, 4, 5],         // optional; 0 = Sunday; default Mon-Fri
 *       "restDates": ["2027-01-01"],         // extra days off (holidays)
 *       "workDates": ["2027-02-20"],         // extra working days (make-up days on a weekend)
 *       "coverage": { "start": "2027-01-01", "end": "2027-12-31" }  // optional
 *     }
 *   }
 * }
 *
 * With `coverage`, dates outside the range are refused (the task does not run and the run
 * is recorded as an error) instead of silently assuming a plain week.
 */

export interface CalendarDef {
  timeZone?: string;
  workWeek: number[];
  restDates: Set<string>;
  workDates: Set<string>;
  coverage?: { start: string; end: string };
}

export type DayReason = 'work_date' | 'work_week' | 'rest_date' | 'rest_week';

export type DayCheck =
  | { ok: true; workday: boolean; reason: DayReason; date: string; note?: string }
  | { ok: false; error: 'calendar_missing' | 'calendar_invalid' | 'calendar_out_of_coverage'; detail: string };

export const DEFAULT_CALENDAR = 'default';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_BYTES = 1024 * 1024;

export const CALENDAR_EXAMPLE = `{
  "version": 1,
  "calendars": {
    "default": {
      "timeZone": "Asia/Taipei",
      "workWeek": [1, 2, 3, 4, 5],
      "restDates": ["2027-01-01", "2027-02-05"],
      "workDates": ["2027-02-20"],
      "coverage": { "start": "2027-01-01", "end": "2027-12-31" }
    }
  }
}`;

function validDate(s: unknown): s is string {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** Parse and validate a calendar file. Returns the valid calendars and per-calendar errors. */
export function parseCalendars(raw: string): { calendars: Map<string, CalendarDef>; errors: Map<string, string>; fatal?: string } {
  const calendars = new Map<string, CalendarDef>();
  const errors = new Map<string, string>();
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch (e: any) {
    return { calendars, errors, fatal: t('automation.schedule.calendar.badJson', { error: e?.message || e }) };
  }
  if (!data || typeof data !== 'object' || data.version !== 1 || !data.calendars || typeof data.calendars !== 'object') {
    return { calendars, errors, fatal: t('automation.schedule.calendar.needShape') };
  }
  for (const [name, c] of Object.entries<any>(data.calendars)) {
    const bad = (msg: string) => errors.set(name, msg);
    if (!NAME_RE.test(name)) {
      bad(t('automation.schedule.calendar.badName'));
      continue;
    }
    if (!c || typeof c !== 'object') {
      bad(t('automation.schedule.calendar.notObject'));
      continue;
    }
    if (c.timeZone !== undefined && (typeof c.timeZone !== 'string' || !validTimeZone(c.timeZone))) {
      bad(t('automation.schedule.calendar.badTz', { tz: c.timeZone }));
      continue;
    }
    const workWeek = c.workWeek ?? [1, 2, 3, 4, 5];
    if (!Array.isArray(workWeek) || !workWeek.every((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)) {
      bad(t('automation.schedule.calendar.badWorkWeek'));
      continue;
    }
    const rest = c.restDates ?? [];
    const work = c.workDates ?? [];
    if (!Array.isArray(rest) || !rest.every(validDate) || !Array.isArray(work) || !work.every(validDate)) {
      bad(t('automation.schedule.calendar.badDates'));
      continue;
    }
    const restSet = new Set<string>(rest);
    const workSet = new Set<string>(work);
    if (restSet.size !== rest.length || workSet.size !== work.length) {
      bad(t('automation.schedule.calendar.dupDates'));
      continue;
    }
    const both = [...restSet].find((d) => workSet.has(d));
    if (both) {
      bad(t('automation.schedule.calendar.bothRestWork', { date: both }));
      continue;
    }
    let coverage: CalendarDef['coverage'];
    if (c.coverage !== undefined) {
      if (!c.coverage || !validDate(c.coverage.start) || !validDate(c.coverage.end) || c.coverage.start > c.coverage.end) {
        bad(t('automation.schedule.calendar.badCoverage'));
        continue;
      }
      coverage = { start: c.coverage.start, end: c.coverage.end };
    }
    calendars.set(name, { timeZone: c.timeZone, workWeek: [...new Set<number>(workWeek)], restDates: restSet, workDates: workSet, coverage });
  }
  return { calendars, errors };
}

/** Classify one calendar date (YYYY-MM-DD + weekday). */
export function classifyDay(cal: CalendarDef, date: string, dow: number): DayCheck {
  if (cal.coverage && (date < cal.coverage.start || date > cal.coverage.end)) {
    return { ok: false, error: 'calendar_out_of_coverage', detail: t('automation.schedule.calendar.outOfCoverage', { date, start: cal.coverage.start, end: cal.coverage.end }) };
  }
  if (cal.workDates.has(date)) return { ok: true, workday: true, reason: 'work_date', date };
  if (cal.restDates.has(date)) return { ok: true, workday: false, reason: 'rest_date', date };
  return cal.workWeek.includes(dow) ? { ok: true, workday: true, reason: 'work_week', date } : { ok: true, workday: false, reason: 'rest_week', date };
}

const p2 = (n: number) => String(n).padStart(2, '0');

/** Loads the calendar file lazily and re-reads it when its mtime/size changes. */
export class WorkCalendars {
  private cache?: { key: string; parsed: ReturnType<typeof parseCalendars> };

  constructor(
    readonly file: string,
    private defaultTz: string,
  ) {}

  private load(): ReturnType<typeof parseCalendars> | 'missing' {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file);
    } catch {
      return 'missing';
    }
    if (!st.isFile()) return { calendars: new Map(), errors: new Map(), fatal: t('automation.schedule.calendar.notFile') };
    if (st.size > MAX_BYTES) return { calendars: new Map(), errors: new Map(), fatal: t('automation.schedule.calendar.tooBig') };
    const key = `${st.mtimeMs}:${st.size}`;
    if (this.cache?.key === key) return this.cache.parsed;
    const parsed = parseCalendars(fs.readFileSync(this.file, 'utf8'));
    this.cache = { key, parsed };
    return parsed;
  }

  /** Calendar names in the file (valid ones), plus problems for `tgmux schedule calendars` / doctor. */
  list(): { file: string; exists: boolean; names: string[]; errors: string[] } {
    const p = this.load();
    if (p === 'missing') return { file: this.file, exists: false, names: [], errors: [] };
    return { file: this.file, exists: true, names: [...p.calendars.keys()], errors: [...(p.fatal ? [p.fatal] : []), ...[...p.errors].map(([n, e]) => t('automation.schedule.calendar.namedError', { name: n, error: e }))] };
  }

  /** Is `ms` a working day in calendar `name`? */
  check(name: string, ms: number): DayCheck {
    const p = this.load();
    if (p === 'missing') {
      // Without a file the default calendar is a plain Mon-Fri week (no holidays).
      if (name === DEFAULT_CALENDAR) {
        const w = wallOf(ms, this.defaultTz);
        const r = classifyDay({ workWeek: [1, 2, 3, 4, 5], restDates: new Set(), workDates: new Set() }, `${w.y}-${p2(w.mo)}-${p2(w.d)}`, w.dow);
        return r.ok ? { ...r, note: t('automation.schedule.calendar.noFileNote', { file: path.basename(this.file) }) } : r;
      }
      return { ok: false, error: 'calendar_missing', detail: t('automation.schedule.calendar.missingFile', { file: this.file }) };
    }
    if (p.fatal) return { ok: false, error: 'calendar_invalid', detail: t('automation.schedule.calendar.fileInvalid', { error: p.fatal }) };
    const cal = p.calendars.get(name);
    if (!cal) {
      const err = p.errors.get(name);
      return err ? { ok: false, error: 'calendar_invalid', detail: t('automation.schedule.calendar.calInvalid', { name, error: err }) } : { ok: false, error: 'calendar_missing', detail: t('automation.schedule.calendar.calMissing', { name }) };
    }
    const w = wallOf(ms, cal.timeZone || this.defaultTz);
    return classifyDay(cal, `${w.y}-${p2(w.mo)}-${p2(w.d)}`, w.dow);
  }
}

export function calendarFile(home: string, configured?: string): string {
  if (!configured) return path.join(home, 'work-calendar.json');
  if (configured.startsWith('~/')) return path.join(os.homedir(), configured.slice(2));
  return path.resolve(home, configured);
}
