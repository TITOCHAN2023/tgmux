// 授權人員 (botmux global grants): who may use the bots. Users and admins live in config.json,
// guests, requests and blocks in /api/grants.
import { api, el, head, table, act, button, can, chatPicker, chatName, field, fmtTime, toast, state } from '../core.js';
import { restartDaemon } from '../features.js';
import { t } from '../i18n.js';

let ui;
let names = new Map();
const who = (id, name) => name || names.get(id) || String(id);
const person = (id, name) => el('td', {}, el('div', { text: who(id, name) }), who(id, name) !== String(id) ? el('div', { class: 'muted small mono', text: String(id) }) : null);
const post = (path, body) => api(path, { method: 'POST', body });

/** Write the two lists; a restart only follows for a new user of a list the daemon does not hold yet. */
async function setLists(g, users, admins, reload, ask) {
  if (ask && !confirm(ask)) return;
  const same = (a, b) => JSON.stringify(a ?? []) === JSON.stringify(b);
  const ops = [];
  if (!same(g.admins, admins)) ops.push({ path: 'admins', value: admins });
  if (!same(g.allowedUsers, users)) ops.push({ path: 'allowedUsers', value: users });
  const r = ops.length ? await act(() => post('/api/settings/patch', { ops }), t('common.saved')) : null;
  reload();
  if (r && users.some((u) => !(g.allowedUsers ?? []).includes(u))) restartDaemon();
}

function members(g, reload) {
  const users = g.allowedUsers ?? [];
  const admins = g.admins ?? [];
  const tb = table([t('access.col.person'), t('access.col.role'), '']);
  tb.tbody.append(...[...new Set([...admins, ...users])].map((id) => {
    const isAdmin = admins.includes(id);
    const me = id === state.userId;
    return el('tr', {}, person(id), el('td', { text: isAdmin ? t('access.role.admin') : t('access.role.user') }), el('td', { class: 'actions' }, ...(!can.owner() ? [] : [
      isAdmin
        ? admins.length > 1 && !me ? button(t('access.unadmin'), () => setLists(g, users.includes(id) ? users : [...users, id], admins.filter((x) => x !== id), reload)) : null
        : button(t('access.makeAdmin'), () => setLists(g, users, [...admins, id], reload, t('access.adminConfirm', { who: who(id) }))),
      me || (isAdmin && admins.length < 2) ? null : button(t('access.remove'), () => setLists(g, users.filter((x) => x !== id), admins.filter((x) => x !== id), reload, t('access.removeConfirm', { who: who(id) })), 'link danger')])));
  }));
  if (!can.owner()) return el('div', { class: 'box' }, el('h2', { text: t('access.members') }), el('p', { class: 'muted small', text: t('forms.ownerOnly') }), tb.wrap);
  const id = el('input', { inputmode: 'numeric', placeholder: '123456789' });
  return el('div', { class: 'box' }, el('h2', { text: t('access.members') }), el('p', { class: 'muted small', text: t('access.membersHelp') }), tb.wrap,
    field(t('access.addId'), id, t('access.addIdHelp')),
    el('div', { class: 'buttons' }, el('button', { text: t('access.add'), onclick: () => {
      const n = Number(id.value.trim());
      if (!Number.isSafeInteger(n) || n <= 0) return toast(t('access.badId'), 'error');
      setLists(g, [...new Set([...users, n])], admins, reload);
    } })));
}

function guestForm(bots, reload) {
  const id = el('input', { placeholder: '123456789, 987654321' });
  const scope = el('select', { onchange: () => (picker.hidden = scope.value === 'global') }, el('option', { value: 'chat', text: t('access.scope.chat') }), el('option', { value: 'global', text: t('access.scope.global') }));
  const bot = el('select', {}, ...bots.map((b) => el('option', { value: b, text: b })));
  const picker = chatPicker({ change: (v) => v && (bot.value = v.bot) });
  if (picker.read()) bot.value = picker.read().bot;
  const quota = el('input', { type: 'number', min: 1, max: 1000, placeholder: t('access.unlimited') });
  const days = el('input', { type: 'number', min: 1, max: 365, placeholder: t('access.forever') });
  return [
    el('div', { class: 'grid2' }, field(t('access.ids'), id), field('Bot', bot), field(t('access.scope'), el('span', { class: 'picker' }, scope, picker)), field(t('access.quota'), quota), field(t('access.days'), days)),
    el('div', { class: 'buttons' }, el('button', { text: t('access.grant'), onclick: async () => {
      const userIds = id.value.split(/[\s,\uff0c]+/).filter(Boolean).map(Number);
      const to = scope.value === 'global' ? { bot: bot.value, chatId: 'global' } : picker.read();
      if (!userIds.length || userIds.some((n) => !(n > 0))) return toast(t('access.badId'), 'error');
      if (!to) return toast(t('common.pickChat'), 'error');
      const r = await act(() => post('/api/grants', { ...to, userIds, ...(quota.value ? { quota: { messages: Number(quota.value) } } : {}), ...(days.value ? { expiresAt: Date.now() + Number(days.value) * 86400_000 } : {}) }), t('access.granted'));
      if (r) (id.value = ''), reload();
    } })),
  ];
}

export default {
  id: 'access',
  get title() { return t('nav.access'); },
  group: 'admin',
  role: 'admin',
  interval: 15000,
  // Not while something is being typed: the lists are rebuilt on refresh.
  paused: () => ui?.root.contains(document.activeElement) && /INPUT|SELECT/.test(document.activeElement.tagName),
  mount(root) {
    ui = { root, h: head(t('nav.access')), requests: el('div'), members: el('div'), form: el('div'), guests: el('div'), blocked: el('div') };
    root.append(ui.h, ui.requests, ui.members, el('div', { class: 'box' }, el('h2', { text: t('access.guests') }), el('p', { class: 'muted small', text: t('access.guestsHelp') }), ui.guests, ui.form), ui.blocked);
  },
  async load() {
    const reload = () => this.load();
    const [s, g, c] = await Promise.all([api('/api/settings'), api('/api/grants'), api('/api/chats')]);
    names = new Map([...g.grants.filter((x) => x.name).map((x) => [x.userId, x.name]), ...c.chats.filter((x) => x.chatId > 0 && x.title).map((x) => [x.chatId, x.title])]);
    ui.requests.replaceChildren(...(g.requests.length ? [el('div', { class: 'box' }, el('h2', { text: t('access.requests', { n: g.requests.length }) }), ...g.requests.map((r) => el('div', { class: 'request' },
      el('p', {}, el('b', { text: who(r.userId, r.name) }), el('span', { class: 'muted small', text: ` · ${r.bot} · ${chatName(r.bot, r.chatId)} · ${fmtTime(r.at)}` })),
      r.text ? el('p', { class: 'small', text: r.text }) : null,
      el('p', { class: 'muted small', text: t('access.requestTerms', { quota: r.quota ? t('access.messages', { n: r.quota }) : t('access.unlimited'), time: r.minutes ? t('access.hours', { n: Math.round(r.minutes / 60) }) : t('access.forever') }) }),
      el('div', { class: 'buttons' }, ...[[true, 'access.approve', 'primary'], [false, 'access.deny', '']].map(([ok, key, cls]) => el('button', { class: cls, text: t(key), onclick: () => act(() => post(`/api/grants/requests/${r.tok}`, { approve: ok }), (x) => x.message || t('common.done')).then(reload) }))))))] : []));
    ui.members.replaceChildren(can.global() ? members(s.values.global, reload) : el('div', {}, el('div')));
    const own = Object.entries(s.values.bots).filter(([, v]) => v.allowedUsers?.length || v.admins?.length);
    if (own.length) ui.members.firstChild.append(el('p', { class: 'muted small' }, t('access.ownLists'), ' ', ...own.map(([b]) => el('a', { href: `#bot-config:${b}?f=allowedUsers`, text: `${b} ` }))));
    if (!ui.form.firstChild) ui.form.append(...guestForm(Object.keys(s.values.bots), reload));
    const tb = table([t('access.col.person'), t('access.col.where'), t('access.quota'), t('access.col.until'), '']);
    tb.tbody.append(
      ...g.grants.map((x) => el('tr', {}, person(x.userId, x.name),
        el('td', { text: `${x.bot} · ${x.chatId === 'global' ? t('access.scope.global') : chatName(x.bot, x.chatId)}` }),
        el('td', { text: x.quota ? `${x.quota.used} / ${x.quota.messages}` : t('access.unlimited') }), el('td', { text: x.expiresAt ? fmtTime(x.expiresAt) : t('access.forever') }),
        el('td', { class: 'actions' }, button(t('access.revoke'), () => act(() => post('/api/grants/revoke', { bot: x.bot, chatId: x.chatId, userId: x.userId })).then(reload), 'link danger'),
          button(t('access.block'), () => confirm(t('access.blockConfirm', { who: who(x.userId, x.name), bot: x.bot })) && act(() => post('/api/grants/block', { bot: x.bot, userId: x.userId, blocked: true })).then(reload), 'link danger')))),
      ...g.chatAll.map((x) => el('tr', {}, el('td', { text: t('access.everyone') }), el('td', { text: `${x.bot} · ${chatName(x.bot, x.chatId)}` }), el('td', { text: t('access.unlimited') }), el('td', { text: t('access.forever') }),
        el('td', { class: 'actions' }, button(t('access.revoke'), () => act(() => post('/api/grants/revoke', { bot: x.bot, chatId: x.chatId, all: true })).then(reload), 'link danger')))));
    ui.guests.replaceChildren(tb.tbody.children.length ? tb.wrap : el('p', { class: 'muted small', text: t('access.noGuests') }));
    ui.blocked.replaceChildren(...(g.blocked.length ? [el('div', { class: 'box' }, el('h2', { text: t('access.blocked') }), ...g.blocked.map((x) => el('p', {}, `${who(x.userId)} `, el('span', { class: 'muted small', text: `${x.bot} · ${x.chatId ? chatName(x.bot, x.chatId) : t('access.scope.global')} ` }), button(t('access.unblock'), () => act(() => post('/api/grants/block', { bot: x.bot, chatId: x.chatId, userId: x.userId, blocked: false })).then(reload)))))] : []));
  },
};
