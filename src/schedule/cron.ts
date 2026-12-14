/**
 * Minimal 5-field cron (minute hour day-of-month month day-of-week), evaluated
 * in an IANA time zone. No dependencies.
 *
 * Supported: `*`, numbers, ranges `a-b`, steps `*\/n` and `a-b/n`, lists `a,b`,
 * month names (jan..dec), weekday names (sun..sat; 0 and 7 are Sunday), and the
 * macros @yearly @annually @monthly @weekly @daily @midnight @hourly.
 * Day matching follows Vixie cron: when both day-of-month and day-of-week are
 * restricted, a day matches if EITHER matches.
 */

export interface Cron {
  expr: string;
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domStar: boolean;
  dowStar: boolean;
}

const MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function field(src: string, lo: number, hi: number, names?: string[], nameBase = 0): { set: Set<number>; star: boolean } {
  const set = new Set<number>();
  const num = (s: string): number => {
    const i = names?.indexOf(s.toLowerCase()) ?? -1;
    if (i >= 0) return i + nameBase;
    if (!/^\d+$/.test(s)) throw new Error(`bad cron value "${s}"`);
    return Number(s);
  };
  for (const part of src.split(',')) {
    const m = part.match(/^([^/]+)(?:\/(\d+))?$/);
    if (!m) throw new Error(`bad cron field "${src}"`);
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1) throw new Error(`bad cron step in "${src}"`);
    let a: number;
    let b: number;
    if (m[1] === '*') [a, b] = [lo, hi];
    else if (m[1].includes('-')) {
      const [x, y] = m[1].split('-');
      [a, b] = [num(x), num(y)];
    } else {
      a = num(m[1]);
      b = m[2] ? hi : a;
    }
    if (a < lo || b > hi || a > b) throw new Error(`cron value out of range in "${src}" (${lo}-${hi})`);
    for (let v = a; v <= b; v += step) set.add(v);
  }
  return { set, star: src === '*' || src === `*/1` };
}

export function parseCron(expr: string): Cron {
  const e = MACROS[expr.trim().toLowerCase()] ?? expr.trim();
  const parts = e.split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron needs 5 fields (minute hour day month weekday): "${expr}"`);
  const dow = field(parts[4], 0, 7, DAYS);
  if (dow.set.has(7)) {
    dow.set.delete(7);
    dow.set.add(0);
  }
  const dom = field(parts[2], 1, 31);
  return {
    expr: expr.trim(),
    minute: field(parts[0], 0, 59).set,
    hour: field(parts[1], 0, 23).set,
    dom: dom.set,
    month: field(parts[3], 1, 12, MONTHS, 1).set,
    dow: dow.set,
    domStar: dom.star,
    dowStar: dow.star,
  };
}

export function isCron(s: string): boolean {
  try {
    parseCron(s);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- time zones

export function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function hostTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export interface Wall {
  y: number;
  mo: number; // 1-12
  d: number;
  h: number;
  mi: number;
  s: number;
  dow: number; // 0 = Sunday
}

/** Wall-clock fields of instant `ms` in `tz`. */
export function wallOf(ms: number, tz: string): Wall {
  const p: Record<string, string> = {};
  for (const x of fmt(tz).formatToParts(new Date(ms))) p[x.type] = x.value;
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, s: +p.second, dow: DAYS.indexOf(p.weekday.slice(0, 3).toLowerCase()) };
}

/** UTC offset (ms) of `tz` at instant `ms`. */
function offsetAt(ms: number, tz: string): number {
  const w = wallOf(ms, tz);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(ms / 1000) * 1000;
}

/**
 * Instant for a wall-clock time in `tz`. Returns undefined when the wall time does
 * not exist (DST gap). For ambiguous times (DST overlap) returns the earlier one.
 */
export function instantOf(y: number, mo: number, d: number, h: number, mi: number, tz: string): number | undefined {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const candidates = new Set<number>();
  for (const probe of [guess - 36e5 * 3, guess, guess + 36e5 * 3]) candidates.add(guess - offsetAt(probe, tz));
  const ok = [...candidates].filter((t) => {
    const w = wallOf(t, tz);
    return w.y === y && w.mo === mo && w.d === d && w.h === h && w.mi === mi;
  });
  return ok.length ? Math.min(...ok) : undefined;
}

function daysIn(y: number, mo: number): number {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/** Next instant strictly after `after` (ms) matching `c` in `tz`. Throws if none within ~5 years. */
export function nextCron(c: Cron, after: number, tz: string): number {
  const w = wallOf(after, tz);
  // Work on a naive wall-clock cursor (stored as a UTC Date), starting at the next whole minute.
  const cur = new Date(Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi + 1));
  const limit = w.y + 5;
  while (cur.getUTCFullYear() <= limit) {
    const y = cur.getUTCFullYear();
    const mo = cur.getUTCMonth() + 1;
    if (!c.month.has(mo)) {
      cur.setUTCMonth(cur.getUTCMonth() + 1, 1);
      cur.setUTCHours(0, 0, 0, 0);
      continue;
    }
    const d = cur.getUTCDate();
    const dow = cur.getUTCDay();
    const domOk = c.dom.has(d) && d <= daysIn(y, mo);
    const dowOk = c.dow.has(dow);
    const dayOk = c.domStar && c.dowStar ? true : c.domStar ? dowOk : c.dowStar ? domOk : domOk || dowOk;
    if (!dayOk) {
      cur.setUTCDate(d + 1);
      cur.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!c.hour.has(cur.getUTCHours())) {
      cur.setUTCHours(cur.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    if (!c.minute.has(cur.getUTCMinutes())) {
      cur.setUTCMinutes(cur.getUTCMinutes() + 1, 0, 0);
      continue;
    }
    const t = instantOf(y, mo, d, cur.getUTCHours(), cur.getUTCMinutes(), tz);
    if (t !== undefined && t > after) return t;
    cur.setUTCMinutes(cur.getUTCMinutes() + 1, 0, 0);
  }
  throw new Error(`cron "${c.expr}" never fires`);
}
