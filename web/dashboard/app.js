// Dashboard shell: login (token cookie or Telegram Mini App), grouped navigation,
// hash router, ⌘K palette. Each page lives in its own module under tabs/.
import { $, api, el, state, toast, showError, can, has, loadChats } from './core.js';
import { enrollPage, offerDeviceLogin } from './device-login.js';
import overview from './tabs/overview.js';
import workbench from './tabs/workbench.js';
import sessions from './tabs/sessions.js';
import closed from './tabs/closed.js';
import groups from './tabs/groups.js';
import groupCreate from './tabs/group-create.js'; // ---- /g: create group form (src/group/dashboard.ts)
import schedules, { runs } from './tabs/schedules.js';
import workflows from './tabs/workflows.js';
import historyTab from './tabs/history.js';
import botconfig from './tabs/botconfig.js';
import agents from './tabs/agents.js';
import roles from './tabs/roles.js';
import skills from './tabs/skills.js';
import customization from './tabs/customization.js';
import hooks from './tabs/hooks.js';
import monitoring from './tabs/monitoring.js';
import monitorRoom from './tabs/monitor-room.js';
import insights from './tabs/insights.js';
import usage from './tabs/usage.js';
import feedback from './tabs/feedback.js';
import terminal from './tabs/terminal.js';
import connectors from './tabs/connectors.js';
import settings from './tabs/settings.js';
import logs from './tabs/logs.js';
import system from './tabs/system.js';
import dispatch from './tabs/dispatch.js';
import listeners from './tabs/listeners.js';
import access from './tabs/access.js';
import whiteboards from './tabs/whiteboards.js';
import hub from './tabs/hub.js'; // ---- hub: nodes, rate limits, certificates, leases
// ---- extensions: plugins, decision board, model proxy
import plugins from './tabs/plugins.js';
import decisions from './tabs/decisions.js';
import modelProxy from './tabs/model-proxy.js';
import { openPalette } from './palette.js';
import { t as tr, applyI18n, choice, initialLocale, locale, LOCALES, LOCALE_NAMES, setLocale, useLocale } from './i18n.js';

/** Navigation order and groups (botmux nav-items: overview / collab / staff / analytics / admin). */
export const TABS = [
  overview, workbench,
  sessions, closed, groups, groupCreate, dispatch, schedules, runs, listeners, workflows, whiteboards, historyTab,
  decisions, // ---- extensions
  botconfig, agents, roles, skills, plugins, customization, hooks,
  monitoring, monitorRoom, insights, usage, modelProxy, feedback,
  terminal, connectors, hub, access, settings, system, logs,
];
const GROUPS = ['overview', 'collab', 'staff', 'analytics', 'admin'];
const RANK = { viewer: 0, admin: 1, owner: 2 };
const byId = new Map(TABS.map((t) => [t.id, t]));

let timer = 0;
let current = null;
const mounted = new Map();

/** Pages about the whole host: every change (or the page itself) is refused to admins of single bots. */
const GLOBAL_ONLY = new Set(['logs', 'settings', 'system', 'customization', 'skills', 'plugins', 'hooks', 'connectors', 'model-proxy', 'hub']);

function allowed(t) {
  if (state.bots && GLOBAL_ONLY.has(t.id)) return false;
  // `needs`: an API that only exists when its feature is set up in config.json.
  return RANK[state.role] >= RANK[t.role || 'admin'] && (!t.needs || has(t.needs));
}

function buildNav() {
  const nav = $('nav');
  nav.replaceChildren();
  for (const g of GROUPS) {
    const items = TABS.filter((t) => t.group === g && !t.hidden && allowed(t));
    if (!items.length) continue;
    nav.append(el('div', { class: 'nav-group', text: tr(`nav.group.${g}`) }));
    for (const t of items) nav.append(el('a', { href: `#${t.id}`, 'data-tab': t.id, text: t.title }));
  }
}

function showLogin(msg) {
  clearInterval(timer);
  current?.leave?.();
  document.body.classList.remove('authed');
  $('login').hidden = false;
  if (msg) $('login-msg').textContent = msg;
  offerDeviceLogin();
  for (const s of document.querySelectorAll('section.tab')) s.hidden = true;
}

function parseHash() {
  const raw = (location.hash || '').slice(1);
  if (raw.startsWith('tgWebApp')) return { id: '', arg: '', params: new URLSearchParams() };
  const [path, query = ''] = raw.split('?');
  const [id, ...rest] = path.split(':');
  return { id, arg: rest.join(':'), params: new URLSearchParams(query) };
}

function sectionFor(t) {
  let s = mounted.get(t.id);
  if (s) return s;
  s = $(`tab-${t.id}`) || el('section', { id: `tab-${t.id}`, class: 'tab' });
  if (!s.parentNode) $('pages').append(s);
  t.mount?.(s);
  mounted.set(t.id, s);
  return s;
}

function route() {
  const { id, arg, params } = parseHash();
  let t = byId.get(id);
  if (!t || !allowed(t)) t = state.role === 'viewer' ? overview : byId.get(localStorage.getItem('tgmux-home') || '') && allowed(byId.get(localStorage.getItem('tgmux-home'))) ? byId.get(localStorage.getItem('tgmux-home')) : overview;
  const s = sectionFor(t);
  for (const x of document.querySelectorAll('section.tab')) x.hidden = x !== s;
  const navId = t.navAs || t.id;
  for (const a of document.querySelectorAll('#nav a')) a.classList.toggle('active', a.dataset.tab === navId);
  document.body.classList.remove('nav-open');
  if (current && current !== t) current.leave?.();
  current = t;
  document.body.dataset.tab = t.id;
  clearInterval(timer);
  const run = () => Promise.resolve(t.load?.(s, { arg, params })).catch((e) => e.message !== 'unauthorized' && !state.restarting && showError(e.message));
  run();
  if (t.interval) timer = setInterval(() => (document.hidden || t.paused?.() ? undefined : run()), t.interval);
}

/** Telegram Mini App: initData arrives in the URL fragment (tgWebAppData), or from telegram-web-app.js when present. */
function miniAppInitData() {
  const tg = window.Telegram?.WebApp?.initData;
  if (tg) return tg;
  const m = /(?:^#|&)tgWebAppData=([^&]*)/.exec(location.hash);
  return m ? decodeURIComponent(m[1]) : '';
}

async function miniAppLogin(initData) {
  const embedded = window.top !== window.self;
  const res = await fetch('/api/auth/telegram', {
    method: 'POST',
    credentials: 'same-origin',
    // The session of the page before a reload: it shows that this is still the same client.
    headers: { 'Content-Type': 'application/json', 'X-Tgmux-Lang': locale, ...(state.session ? { 'X-Tgmux-Session': state.session } : {}) },
    body: JSON.stringify({ initData, embedded }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  if (body.session) {
    state.session = body.session;
    sessionStorage.setItem('tgmux-session', body.session);
  }
  return body;
}

/** Header language switch: stores the choice and reloads (every page and the API pick it up). */
function langSwitch() {
  const sel = $('lang');
  if (!sel) return;
  sel.prepend(...LOCALES.map((l) => el('option', { value: l, text: LOCALE_NAMES[l] })));
  sel.value = choice() || 'auto';
  sel.addEventListener('change', () => {
    setLocale(sel.value);
    location.reload();
  });
}

/** Pick the UI language before anything renders: stored choice, else the server's (/api/me), else the browser. */
async function initLocale() {
  let server = '';
  if (!choice()) {
    const headers = state.session ? { 'X-Tgmux-Session': state.session } : {};
    const me = await fetch('/api/me', { credentials: 'same-origin', headers }).then((r) => r.json()).catch(() => ({}));
    server = me.locale || me.defaultLocale || '';
  }
  await useLocale(initialLocale(server));
  applyI18n();
  langSwitch();
}

async function main() {
  await initLocale();
  if (enrollPage()) return;
  state.onUnauthorized = () => showLogin();
  const initData = miniAppInitData();
  let loginError = '';
  if (initData) {
    document.body.classList.add('miniapp');
    history.replaceState(null, '', location.pathname + location.search);
    try {
      await miniAppLogin(initData);
    } catch (e) {
      // Fall back to an existing login (cookie / session) if there is one.
      loginError = tr('app.miniAppLoginFailed', { error: e.message });
    }
  }
  const headers = { 'X-Tgmux-Lang': locale, ...(state.session ? { 'X-Tgmux-Session': state.session } : {}) };
  const me = await fetch('/api/me', { credentials: 'same-origin', headers }).then((r) => r.json()).catch(() => ({}));
  if (!me.authed) return showLogin(loginError);
  state.csrf = me.csrf;
  state.role = me.role || 'owner';
  state.userId = me.userId || 0;
  state.bot = me.bot || '';
  state.bots = me.bots || null;
  state.apis = new Set(me.apis || []);
  document.body.classList.add('authed', `role-${state.role}`);
  $('login').hidden = true;
  $('who').textContent = state.role === 'owner' ? tr('app.who.owner') : state.role === 'admin' ? tr('app.who.admin', { id: state.userId }) : tr('app.who.viewer', { id: state.userId });
  buildNav();
  $('logout').addEventListener('click', async () => {
    await api('/api/logout', { method: 'POST' }).catch(() => {});
    sessionStorage.removeItem('tgmux-session');
    state.session = '';
    showLogin();
  });
  $('menu').addEventListener('click', () => document.body.classList.toggle('nav-open'));
  $('search').addEventListener('click', () => openPalette(TABS.filter(allowed)));
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openPalette(TABS.filter(allowed));
    }
  });
  window.addEventListener('hashchange', route);
  // Chat names are asked from Telegram once; a slow answer does not hold the page up.
  if (can.admin()) await Promise.race([loadChats(), new Promise((r) => setTimeout(r, 1200))]);
  route();
  if (loginError) toast(tr('app.keepLogin', { error: loginError }));
  else if (!can.admin()) toast(tr('app.viewerNotice'));
}

main();
