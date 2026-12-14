/**
 * Message formatting: `{name}` interpolation and a small ICU-style plural:
 *
 *   "{n, plural, one {# file} other {# files}}"
 *
 * Branch selectors are Intl.PluralRules categories (zero, one, two, few, many, other) or
 * exact matches `=0`, `=1`. `#` inside a branch is the number. Branches may contain
 * `{name}` placeholders. Unknown placeholders are left as `{name}` so a missing
 * parameter is visible instead of silently empty.
 */
export type Params = Record<string, string | number | boolean | null | undefined>;

const rulesCache = new Map<string, Intl.PluralRules>();
function rules(locale: string): Intl.PluralRules {
  let r = rulesCache.get(locale);
  if (!r) rulesCache.set(locale, (r = new Intl.PluralRules(locale)));
  return r;
}

/** Index of the `}` closing the `{` at `open`, honouring nesting. -1 when unbalanced. */
function closing(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}' && --depth === 0) return i;
  }
  return -1;
}

function plural(body: string, value: unknown, locale: string, params: Params): string {
  const branches = new Map<string, string>();
  let i = 0;
  while (i < body.length) {
    const m = /\s*(=?\w+)\s*\{/y;
    m.lastIndex = i;
    const hit = m.exec(body);
    if (!hit) break;
    const open = m.lastIndex - 1;
    const close = closing(body, open);
    if (close < 0) break;
    branches.set(hit[1], body.slice(open + 1, close));
    i = close + 1;
  }
  const n = Number(value);
  const pick = branches.get(`=${n}`) ?? branches.get(Number.isFinite(n) ? rules(locale).select(n) : 'other') ?? branches.get('other') ?? '';
  return format(pick.replace(/#/g, Number.isFinite(n) ? String(n) : String(value)), params, locale);
}

export function format(tpl: string, params: Params | undefined, locale: string): string {
  if (!params || !tpl.includes('{')) return tpl;
  let out = '';
  let i = 0;
  while (i < tpl.length) {
    const open = tpl.indexOf('{', i);
    if (open < 0) {
      out += tpl.slice(i);
      break;
    }
    out += tpl.slice(i, open);
    const simple = /\{(\w+)\}/y;
    simple.lastIndex = open;
    const s = simple.exec(tpl);
    if (s) {
      const v = params[s[1]];
      out += v === undefined || v === null ? s[0] : String(v);
      i = simple.lastIndex;
      continue;
    }
    const pl = /\{(\w+),\s*plural,/y;
    pl.lastIndex = open;
    const p = pl.exec(tpl);
    const close = p ? closing(tpl, open) : -1;
    if (p && close > 0) {
      out += plural(tpl.slice(pl.lastIndex, close), params[p[1]], locale, params);
      i = close + 1;
      continue;
    }
    out += '{';
    i = open + 1;
  }
  return out;
}

/** Placeholder names used by a template (simple and plural), sorted; for the catalog tests. */
export function placeholders(tpl: string): string[] {
  const names = new Set<string>();
  for (const m of tpl.matchAll(/\{(\w+)(?:\}|,\s*plural,)/g)) names.add(m[1]);
  return [...names].sort();
}
