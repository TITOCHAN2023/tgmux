// Shared helpers for the dashboard shell (app.js) and the per-tab modules (tabs/*.js).
// Plain ES modules, no framework, no CDN; CSP allows only same-origin scripts.
import { t, locale } from './i18n.js';

export const state = {
  csrf: '',
  role: '',
  userId: 0,
  bot: '',
  /** Bots this admin manages; null = all (owner, global admin). */
  bots: null,
  apis: new Set(),
  /** Mini App inside Telegram Web (cross-site iframe, no cookies): session sent as a header. */
  session: sessionStorage.getItem('tgmux-session') || '',
  onUnauthorized: () => {},
};

/** Chats this daemon knows ([{ bot, chatId, title, … }]): names instead of ids, and the choices of chatPicker(). */
let chats = [];
export async function loadChats() {
  chats = (await api('/api/chats').catch(() => ({ chats: [] }))).chats.filter((c) => c.title);
}

/** Name of a chat, or its id. Two chats with the same name are told apart by the end of the id. */
export function chatName(bot, chatId) {
  const c = chats.find((x) => x.chatId === chatId && (!bot || x.bot === bot)) || chats.find((x) => x.chatId === chatId);
  if (!c) return String(chatId);
  if (chatId > 0) return t('core.privateChat', { name: c.title });
  return chats.some((x) => x.title === c.title && x.chatId !== chatId) ? `${c.title} (…${String(chatId).slice(-4)})` : c.title;
}

/**
 * Choose a chat by name, of one `bot` or of all. read() → { bot, chatId } or null; set(value) selects. `empty`: label of a "none" choice.
 * The last choice takes an id, for chats tgmux has not seen yet.
 */
export function chatPicker({ value, empty, change, bot: only } = {}) {
  const list = chats.filter((c) => (only ? c.bot === only : !state.bots || state.bots.includes(c.bot)));
  const sel = el('select', { onchange: () => (sync(), change?.(root.read())) });
  const bots = [...new Set(only ? [only] : list.map((c) => c.bot))];
  const bot = el('select', { onchange: () => change?.(root.read()) }, ...bots.map((b) => el('option', { value: b, text: b })));
  const id = el('input', { inputmode: 'numeric', placeholder: '-1001234567890', onchange: () => change?.(root.read()) });
  const manual = el('span', { class: 'picker-id', hidden: true }, bots.length > 1 ? bot : null, id);
  const root = el('span', { class: 'picker' }, sel, manual);
  const sync = () => (manual.hidden = sel.value !== 'id');
  root.read = () => {
    if (sel.value === 'id') return /^-?\d+$/.test(id.value.trim()) ? { bot: bot.value || bots[0], chatId: Number(id.value) } : null;
    const [b, c] = sel.value.split('|');
    return c ? { bot: b, chatId: Number(c) } : null;
  };
  root.set = (v) => {
    const known = v?.chatId && list.find((c) => c.chatId === v.chatId && (!v.bot || c.bot === v.bot));
    sel.value = known ? `${known.bot}|${known.chatId}` : v?.chatId ? 'id' : empty ? '' : sel.options[0].value;
    if (v?.chatId && !known) (id.value = String(v.chatId)), v.bot && (bot.value = v.bot);
    sync();
  };
  root.disable = (off) => [sel, bot, id].forEach((x) => (x.disabled = off));
  sel.append(...[
    empty ? el('option', { value: '', text: empty }) : null,
    ...bots.map((b) => el('optgroup', { label: b }, ...list.filter((c) => c.bot === b).map((c) => el('option', { value: `${b}|${c.chatId}`, text: chatName(b, c.chatId) })))),
    el('option', { value: 'id', text: t('core.picker.other') }),
  ].filter(Boolean));
  root.set(value);
  return root;
}

export const $ = (id) => document.getElementById(id);

let posts = 0;
export async function api(path, opts = {}) {
  const method = opts.method || 'GET';
  if (method === 'POST') posts++;
  const headers = {};
  if (method === 'POST') headers['X-Tgmux-Csrf'] = state.csrf;
  if (state.session) headers['X-Tgmux-Session'] = state.session;
  headers['X-Tgmux-Lang'] = locale;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { method, credentials: 'same-origin', headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) {
    state.onUnauthorized();
    throw new ApiErr('unauthorized', 401, body);
  }
  if (!res.ok) throw new ApiErr(body.error || `HTTP ${res.status}`, res.status, body);
  return body;
}

export class ApiErr extends Error {
  constructor(msg, status, body) {
    super(msg);
    this.status = status;
    this.body = body;
  }
}

export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'style') e.style.cssText = v; // CSSOM: allowed under style-src 'self'
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'checked' || k === 'disabled' || k === 'value' || k === 'selected') e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) e.append(c);
  return e;
}

export const can = {
  admin: () => state.role === 'admin' || state.role === 'owner',
  owner: () => state.role === 'owner',
  /** Not only an admin of single bots. */
  global: () => can.admin() && !state.bots,
};

/** Optional API present (registered by the daemon or another package)? */
export const has = (prefix) => state.apis.has(prefix);

const pad = (n) => String(n).padStart(2, '0');

export function fmtTime(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtAgo(ms) {
  if (!ms) return '—';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return t('core.ago.s', { n: s });
  if (s < 3600) return t('core.ago.m', { n: Math.floor(s / 60) });
  if (s < 86400) return t('core.ago.h', { n: Math.floor(s / 3600) });
  return t('core.ago.d', { n: Math.floor(s / 86400) });
}

export function fmtDur(ms) {
  if (ms == null) return '';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60000) return t('core.dur.s', { s: (ms / 1000).toFixed(ms < 10000 ? 1 : 0) });
  if (ms < 3600000) return t('core.dur.ms', { m: Math.floor(ms / 60000), s: Math.round((ms % 60000) / 1000) });
  return t('core.dur.hm', { h: Math.floor(ms / 3600000), m: Math.round((ms % 3600000) / 60000) });
}

export function fmtBytes(n) {
  if (n == null) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`;
}

export function fmtTok(n) {
  if (n == null) return '—';
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(n < 1e7 ? 2 : 1)}M`;
}

export function where(t) {
  if (!t) return '';
  return (t.bot ? `${t.bot} · ` : '') + chatName(t.bot, t.chatId) + (t.threadId ? ` / ${t.threadId}` : '');
}

/** Session status labels (looked up at call time, in the current locale). */
export const STATUS = {
  get busy() {
    return t('core.status.busy');
  },
  get idle() {
    return t('core.status.idle');
  },
  get stopped() {
    return t('core.status.stopped');
  },
};

export function statusDot(status, label) {
  return el('span', { class: `status ${status}`, text: label || STATUS[status] || status });
}

let toastTimer = 0;
/** One-line notice at the bottom of the page. kind: '' | 'error'. */
export function toast(msg, kind = '') {
  const t = $('toast');
  if (!t) return;
  t.textContent = msg || '';
  t.className = `toast ${kind}`;
  t.hidden = !msg;
  clearTimeout(toastTimer);
  if (msg) toastTimer = setTimeout(() => (t.hidden = true), kind === 'error' ? 8000 : 3500);
}

export function showError(msg) {
  toast(msg, 'error');
}

/** Standard page header: title, meta text, extra controls. */
export function head(title, ...extras) {
  const meta = el('span', { class: 'muted meta' });
  const h = el('div', { class: 'head' }, el('h1', { text: title }), meta, ...extras);
  h.meta = meta;
  return h;
}

/** Table with a header row; returns { wrap, tbody }. */
export function table(headers) {
  const tbody = el('tbody');
  const wrap = el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, ...headers.map((h) => el('th', { text: h })))), tbody));
  return { wrap, tbody };
}

/** Placeholder for an optional API that is not there (another package has not landed, or disabled). */
export function unavailable(what) {
  return el('div', { class: 'empty' },
    el('p', { text: t('core.unavailable.title', { what }) }),
    el('p', { class: 'muted small' }, t('core.unavailable.off'), ' ', el('a', { href: '#system', text: t('nav.system') })),
  );
}

export function button(text, onclick, cls = 'link', attrs = {}) {
  return el('button', { class: cls, text, onclick, ...attrs });
}

/** Run an action with error reporting; returns its result or undefined. A change without its own message says 已完成; okMsg null = say nothing. */
export async function act(fn, okMsg) {
  const before = posts;
  try {
    const r = await fn();
    if (okMsg === undefined && posts > before) toast(t('common.done'));
    if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg);
    return r;
  } catch (e) {
    if (e.message !== 'unauthorized') showError(t('core.actFailed', { error: e.message }));
    return undefined;
  }
}

/** A labelled form field. */
export function field(label, input, help) {
  return el('label', { class: 'field' }, el('span', { class: 'lbl', text: label }), input, help ? el('span', { class: 'muted small', text: help }) : null);
}

export function copyText(text) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text).then(() => toast(t('common.copied')), () => window.prompt(t('core.copyPrompt'), text));
  window.prompt(t('core.copyPrompt'), text);
}

export function telegramLink(t, botUsername) {
  const s = String(t.chatId);
  if (s.startsWith('-100')) return `https://t.me/c/${s.slice(4)}${t.threadId ? `/${t.threadId}` : ''}`;
  if (t.chatId > 0 && botUsername) return `https://t.me/${botUsername}`;
  return '';
}
