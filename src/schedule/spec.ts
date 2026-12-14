import { t } from '../i18n/index.js';
import { instantOf, isCron, nextCron, parseCron, wallOf } from './cron.js';

/** How a schedule fires. `every` is a fixed interval anchored at `anchor`. */
export type Rule =
  | { kind: 'cron'; cron: string }
  | { kind: 'every'; everyMs: number; anchor: number }
  | { kind: 'once'; at: number }
  /** No timer: the task only runs on message triggers (`--on-message`), `run`, or the dashboard. */
  | { kind: 'trigger' };

/** Supported time formats (shown with parse errors and usage). Evaluated at call time (locale). */
export function specExamples(): string {
  return t('automation.schedule.spec.examples');
}

const UNIT_MS: Record<string, number> = { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 };

/** "30m", "1h30m", "2d", "90s" → ms; undefined if not a duration. */
export function parseDuration(s: string): number | undefined {
  const t = s.trim().toLowerCase().replace(/\s+/g, '');
  if (!/^(\d+(?:\.\d+)?(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days|w))+$/.test(t)) return undefined;
  let ms = 0;
  for (const m of t.matchAll(/(\d+(?:\.\d+)?)(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days|w)/g)) ms += Number(m[1]) * UNIT_MS[m[2][0]];
  return ms > 0 ? Math.round(ms) : undefined;
}

export function formatDuration(ms: number): string {
  for (const [u, v] of [['d', 86400e3], ['h', 3600e3], ['m', 60e3]] as const) if (ms % v === 0) return `${ms / v}${u}`;
  return `${Math.round(ms / 1000)}s`;
}

const CN_NUM: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 兩: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

/** "9", "09", "十", "十二", "二十三" → number. */
function num(s: string): number | undefined {
  if (/^\d+$/.test(s)) return Number(s);
  if (!/^[零〇一二兩两三四五六七八九十]+$/.test(s)) return undefined;
  if (s === '十') return 10;
  const i = s.indexOf('十');
  if (i < 0) return s.length === 1 ? CN_NUM[s] : undefined;
  const tens = i === 0 ? 1 : CN_NUM[s.slice(0, i)];
  const ones = i === s.length - 1 ? 0 : CN_NUM[s.slice(i + 1)];
  return tens * 10 + ones;
}

const N = '(\\d+|[零〇一二兩两三四五六七八九十]+)';
const TOD_RE = new RegExp(`^(上午|早上|中午|下午|晚上|凌晨)?${N}(?::(\\d{2})|[點点](?:${N}分?|半|整)?|時)$`);

/** "9:30", "9點", "9点30分", "下午3點半" → { h, mi }. */
export function parseTimeOfDay(s: string): { h: number; mi: number } | undefined {
  const m = s.trim().match(TOD_RE);
  if (!m) return undefined;
  let h = num(m[2]);
  const mi = m[3] !== undefined ? Number(m[3]) : m[4] !== undefined ? num(m[4]) : /半$/.test(s) ? 30 : 0;
  if (h === undefined || mi === undefined) return undefined;
  if ((m[1] === '下午' || m[1] === '晚上') && h < 12) h += 12;
  if (m[1] === '中午' && h < 11) h += 12;
  if (h > 23 || mi > 59) return undefined;
  return { h, mi };
}

const WEEKDAY: Record<string, number> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };

/** Parse a schedule spec. Throws (with examples) when it is not understood. */
export function parseSpec(spec: string, now: number, tz: string): Rule {
  const s = spec.trim().replace(/\s+/g, ' ');
  if (!s) throw new Error(t('automation.schedule.spec.missingTime', { examples: specExamples() }));

  if (isCron(s)) {
    nextCron(parseCron(s), now, tz); // throws if it never fires
    return { kind: 'cron', cron: s };
  }

  // every <duration>
  const every = s.match(/^every (.+)$/i);
  if (every) {
    const ms = parseDuration(every[1]);
    if (!ms) throw new Error(t('automation.schedule.spec.badIntervalEx', { value: every[1], examples: specExamples() }));
    return intervalRule(ms, now);
  }

  // [in] <duration>  → once
  const inDur = s.match(/^(?:in )?(\S+)$/i);
  if (inDur) {
    const ms = parseDuration(inDur[1]);
    if (ms) return { kind: 'once', at: now + ms };
  }

  // ISO date / date-time
  if (/^\d{4}-\d{2}-\d{2}([ T]\d{1,2}:\d{2}(:\d{2})?)?(Z|[+-]\d{2}:?\d{2})?$/.test(s)) {
    const at = parseIsoInZone(s, tz);
    if (at <= now) throw new Error(t('automation.schedule.spec.past', { value: s }));
    return { kind: 'once', at };
  }

  const c = s.replace(/\s/g, '');
  let m: RegExpMatchArray | null;

  // N分鐘後 / N小時後 / N天後
  if ((m = c.match(new RegExp(`^${N}(秒|分鐘|分钟|分|小時|小时|個小時|个小时|天|週|周)[後后]$`)))) {
    const n = num(m[1]);
    const unit = /秒/.test(m[2]) ? 1e3 : /分/.test(m[2]) ? 60e3 : /時|时/.test(m[2]) ? 3600e3 : /天/.test(m[2]) ? 86400e3 : 604800e3;
    if (n) return { kind: 'once', at: now + n * unit };
  }

  // 今天/明天/後天 HH:MM, or bare HH:MM (next occurrence)
  if ((m = c.match(/^(今天|今日|明天|明日|後天|后天|today|tomorrow)?(.+)$/i))) {
    const tod = parseTimeOfDay(m[2]);
    if (tod) {
      const add = !m[1] ? 0 : /今|today/i.test(m[1]) ? 0 : /明|tomorrow/i.test(m[1]) ? 1 : 2;
      const w = wallOf(now, tz);
      const base = new Date(Date.UTC(w.y, w.mo - 1, w.d + add));
      let at = instantOf(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), tod.h, tod.mi, tz);
      if (!m[1] && at !== undefined && at <= now) {
        const b2 = new Date(Date.UTC(w.y, w.mo - 1, w.d + 1));
        at = instantOf(b2.getUTCFullYear(), b2.getUTCMonth() + 1, b2.getUTCDate(), tod.h, tod.mi, tz);
      }
      if (at === undefined) throw new Error(t('automation.schedule.spec.dstGap', { tz, value: s }));
      if (at <= now) throw new Error(t('automation.schedule.spec.past', { value: s }));
      return { kind: 'once', at };
    }
  }

  // 每小時 / 每N小時 / 每N分鐘
  if ((m = c.match(new RegExp(`^每(?:${N}個?|${N}个)?(小時|小时|分鐘|分钟)$`)))) {
    const raw = m[1] ?? m[2];
    const n = raw ? num(raw) : 1;
    if (!n) throw new Error(t('automation.schedule.spec.badInterval', { value: s }));
    return intervalRule(n * (/分/.test(m[3]) ? 60e3 : 3600e3), now);
  }

  // 每天/每日/工作日每天/每個工作日 + 時間
  if ((m = c.match(/^(每天|每日|工作日每天|工作日每日|每個工作日|每个工作日|每工作日|工作日)(.+)$/))) {
    const tod = parseTimeOfDay(m[2]);
    if (tod) return cronRule(`${tod.mi} ${tod.h} * * ${/工作日/.test(m[1]) ? '1-5' : '*'}`, now, tz);
  }

  // daily 9:00 / weekdays 9:00 (English forms of the above)
  if ((m = c.match(/^(daily|everyday|weekdays)(?:at)?(\d.*)$/i))) {
    const tod = parseTimeOfDay(m[2]);
    if (tod) return cronRule(`${tod.mi} ${tod.h} * * ${/weekdays/i.test(m[1]) ? '1-5' : '*'}`, now, tz);
  }

  // 每週X / 每周X / 每星期X + 時間
  if ((m = c.match(/^每(?:週|周|星期|禮拜|礼拜)([日天一二三四五六])(.+)$/))) {
    const tod = parseTimeOfDay(m[2]);
    if (tod) return cronRule(`${tod.mi} ${tod.h} * * ${WEEKDAY[m[1]]}`, now, tz);
  }

  // 每月N號 + 時間
  if ((m = c.match(new RegExp(`^每月${N}[號号日](.+)$`)))) {
    const d = num(m[1]);
    const tod = parseTimeOfDay(m[2]);
    if (d && d <= 31 && tod) return cronRule(`${tod.mi} ${tod.h} ${d} * *`, now, tz);
  }

  throw new Error(t('automation.schedule.spec.badTimeEx', { value: spec, examples: specExamples() }));
}

function cronRule(expr: string, now: number, tz: string): Rule {
  nextCron(parseCron(expr), now, tz);
  return { kind: 'cron', cron: expr };
}

/** Intervals that divide an hour / a day are aligned to the clock (as cron); others anchor at `now`. */
function intervalRule(ms: number, now: number): Rule {
  if (ms < 60e3) throw new Error(t('automation.schedule.spec.minInterval'));
  const min = ms / 60e3;
  if (Number.isInteger(min) && min < 60 && 60 % min === 0) return { kind: 'cron', cron: min === 1 ? '* * * * *' : `*/${min} * * * *` };
  const h = ms / 3600e3;
  if (Number.isInteger(h) && h <= 24 && 24 % h === 0) return { kind: 'cron', cron: h === 24 ? '0 0 * * *' : h === 1 ? '0 * * * *' : `0 */${h} * * *` };
  return { kind: 'every', everyMs: ms, anchor: now };
}

/** ISO date-time; without an explicit offset it is read as wall time in `tz`. */
export function parseIsoInZone(s: string, tz: string): number {
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const ms = Date.parse(s.replace(' ', 'T'));
    if (!Number.isFinite(ms)) throw new Error(t('automation.schedule.spec.badTime', { value: s }));
    return ms;
  }
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (!m) throw new Error(t('automation.schedule.spec.badTime', { value: s }));
  const at = instantOf(+m[1], +m[2], +m[3], m[4] ? +m[4] : 0, m[5] ? +m[5] : 0, tz);
  if (at === undefined) throw new Error(t('automation.schedule.spec.noSuchTime', { tz, value: s }));
  return at;
}

/** Deadline: ISO, relative duration from now ("7d"), or a Chinese one-shot ("明天18:00"). */
export function parseDeadline(s: string, now: number, tz: string): number {
  const d = parseDuration(s);
  if (d) return now + d;
  const r = parseSpec(s, now, tz);
  if (r.kind !== 'once') throw new Error(t('automation.schedule.spec.deadlineNotPoint', { value: s }));
  return r.at;
}

/** Next fire time strictly after `after`, or undefined if the rule is exhausted. */
export function nextAfter(rule: Rule, after: number, tz: string): number | undefined {
  if (rule.kind === 'cron') return nextCron(parseCron(rule.cron), after, tz);
  if (rule.kind === 'trigger') return undefined;
  if (rule.kind === 'every') {
    const k = Math.floor((after - rule.anchor) / rule.everyMs) + 1;
    return rule.anchor + Math.max(1, k) * rule.everyMs;
  }
  return rule.at > after ? rule.at : undefined;
}

export function describeRule(rule: Rule): string {
  if (rule.kind === 'cron') return `cron ${rule.cron}`;
  if (rule.kind === 'every') return t('automation.schedule.rule.every', { d: formatDuration(rule.everyMs) });
  if (rule.kind === 'trigger') return t('automation.schedule.rule.trigger');
  return t('automation.schedule.rule.once');
}

/**
 * Split "/schedule <spec> <prompt>" into its spec and prompt. The spec may be quoted,
 * a 5-field cron, two words ("every 2h", "in 30m", "明天 9:00"), or one word; a
 * Chinese spec may run straight into the prompt ("每日17:50幫我看新聞").
 */
export function splitSpecPrompt(text: string, now: number, tz: string): { spec: string; prompt: string } {
  const txt = text.trim();
  const q = txt.match(/^["“「']([^"”」']+)["”」']\s*([\s\S]*)$/);
  if (q) {
    parseSpec(q[1], now, tz);
    return { spec: q[1], prompt: q[2].trim() };
  }
  const words = [...txt.matchAll(/\S+/g)];
  for (const n of [5, 2, 1]) {
    if (words.length < n) continue;
    const spec = words.slice(0, n).map((w) => w[0]).join(' ');
    try {
      parseSpec(spec, now, tz);
      const end = words[n - 1].index! + words[n - 1][0].length;
      return { spec, prompt: txt.slice(end).trim() };
    } catch {}
  }
  const first = words[0]?.[0] ?? '';
  for (let i = first.length - 1; i >= 2; i--) {
    const spec = first.slice(0, i);
    try {
      parseSpec(spec, now, tz);
      return { spec, prompt: txt.slice(i).trim() };
    } catch {}
  }
  // Re-throw the error for the whole first word, with examples.
  parseSpec(first, now, tz);
  throw new Error(t('automation.schedule.spec.badTimeEx', { value: first, examples: specExamples() }));
}
