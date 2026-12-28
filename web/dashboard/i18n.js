// Dashboard i18n: JSON catalogs (/assets/i18n/<locale>.json), t(key, params), ICU-style plurals,
// and an applier for static HTML (data-i18n, data-i18n-placeholder, data-i18n-title, data-i18n-aria-label).
// Same template syntax as src/i18n/format.ts: `{name}` and `{n, plural, =0 {…} one {# x} other {# xs}}`.

export const LANG_KEY = 'tgmux_lang';
/** Shipped languages, each named in itself (same list as src/i18n/types.ts; test/i18n.test.ts compares them). */
export const LOCALE_NAMES = { en: 'English', 'zh-TW': '繁體中文', 'zh-CN': '简体中文', ja: '日本語', ko: '한국어', es: 'Español' };
export const LOCALES = Object.keys(LOCALE_NAMES);

/** Resolved UI locale. */
export let locale = 'zh-TW';
let catalog = {};

/** Stored choice: a locale, 'auto' or '' (not chosen). */
export function choice() {
  try {
    const v = localStorage.getItem(LANG_KEY) || '';
    return LOCALES.includes(v) || v === 'auto' ? v : '';
  } catch {
    return '';
  }
}

/** The shipped locale for a language tag, or ''. Hans / mainland China / Singapore / Malaysia → zh-CN, other Chinese → zh-TW. */
function match(tag) {
  const v = String(tag || '').toLowerCase().replace(/_/g, '-');
  const lang = v.split('-')[0];
  if (lang === 'zh') return /-(hans|cn|sg|my)\b/.test(v) && !/-hant\b/.test(v) ? 'zh-CN' : 'zh-TW';
  return LOCALES.find((l) => l === lang) || '';
}

/** The first of the browser's languages that tgmux has, else en. */
export function browserLocale() {
  const all = navigator.languages?.length ? navigator.languages : [navigator.language];
  return all.map(match).find(Boolean) || 'en';
}

/** A tag or 'auto' → a supported locale; anything else → ''. */
export function normalize(v) {
  return v === 'auto' ? browserLocale() : match(v);
}

const rulesCache = new Map();
function rules(loc) {
  let r = rulesCache.get(loc);
  if (!r) rulesCache.set(loc, (r = new Intl.PluralRules(loc)));
  return r;
}

function closing(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}' && --depth === 0) return i;
  }
  return -1;
}

function pluralBranch(body, value, params, loc) {
  const branches = new Map();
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
  const pick = branches.get(`=${n}`) ?? branches.get(Number.isFinite(n) ? rules(loc).select(n) : 'other') ?? branches.get('other') ?? '';
  return format(pick.replace(/#/g, Number.isFinite(n) ? String(n) : String(value)), params, loc);
}

/** Interpolate `{name}` and plurals. Unknown placeholders stay visible as `{name}`. */
export function format(tpl, params, loc = locale) {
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
      out += pluralBranch(tpl.slice(pl.lastIndex, close), params[p[1]], params, loc);
      i = close + 1;
      continue;
    }
    out += '{';
    i = open + 1;
  }
  return out;
}

/** Translate a key. A missing key shows the key itself (visible, never empty). */
export function t(key, params) {
  const v = catalog[key];
  return format(v === undefined ? key : v, params);
}

/** Has the catalog got this key? (for runtime-built keys with a fallback) */
export const hasKey = (key) => Object.prototype.hasOwnProperty.call(catalog, key);

/** Plural helper: plural(n, 'common.items') = t(key, { n }). */
export function plural(n, key, params = {}) {
  return t(key, { ...params, n });
}

/** Translate static HTML under root via data-i18n* attributes. */
export function applyI18n(root = document) {
  for (const e of root.querySelectorAll('[data-i18n]')) e.textContent = t(e.dataset.i18n);
  for (const e of root.querySelectorAll('[data-i18n-html]')) e.innerHTML = t(e.dataset.i18nHtml); // catalog text only (trusted, same-origin)
  for (const [attr, data] of [['placeholder', 'i18nPlaceholder'], ['title', 'i18nTitle'], ['aria-label', 'i18nAriaLabel']]) {
    for (const e of root.querySelectorAll(`[data-i18n-${attr}]`)) e.setAttribute(attr, t(e.dataset[data]));
  }
}

function setCookie(loc) {
  document.cookie = `${LANG_KEY}=${encodeURIComponent(loc)}; path=/; SameSite=Strict`;
}

/** Load a catalog and make it current; sets <html lang> and the cookie for the term page / websockets. */
export async function useLocale(loc) {
  const l = LOCALES.includes(loc) ? loc : 'en';
  try {
    const get = (x) => fetch(`/assets/i18n/${x}.json`, { credentials: 'same-origin' }).then((r) => (r.ok ? r.json() : {}));
    // Texts a language does not have yet are shown in English.
    const [base, own] = await Promise.all([l === 'en' || l === 'zh-TW' ? {} : get('en'), get(l)]);
    catalog = { ...base, ...own };
  } catch {
    catalog = {};
  }
  locale = l;
  document.documentElement.lang = ({ 'zh-TW': 'zh-Hant-TW', 'zh-CN': 'zh-Hans-CN' })[l] || l;
  setCookie(l);
  return l;
}

/**
 * Initial locale: stored choice, 'auto' → browser; nothing stored → the server's
 * locale (serverLocale, from /api/me) when given, else the browser language.
 */
export function initialLocale(serverLocale) {
  const c = choice();
  if (c === 'auto') return browserLocale();
  if (c) return c;
  return normalize(serverLocale) || browserLocale();
}

/** Store the user's choice (a locale or 'auto'). */
export function setLocale(v) {
  try {
    if (LOCALES.includes(v) || v === 'auto') localStorage.setItem(LANG_KEY, v);
    else localStorage.removeItem(LANG_KEY);
  } catch {
    /* storage disabled */
  }
  setCookie(normalize(v) || browserLocale());
}

/** Number formatting in the current locale. */
export const fmtNum = (n, opts) => new Intl.NumberFormat(locale, opts).format(n);
