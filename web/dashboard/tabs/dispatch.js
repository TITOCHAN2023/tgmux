// 任務分派 (botmux #/assign): write a task, see which bot fits, hand it over. /api/dispatch.
import { api, el, head, table, act, button, chatPicker, field, fmtTime, toast, where, STATUS } from '../core.js';
import { t } from '../i18n.js';

let ui;
let bots = [];

function choose(name) {
  ui.bot.value = name;
  ui.where.replaceChildren(ui.picker = chatPicker({ bot: name }));
}

async function recommend() {
  if (!ui.text.value.trim()) return toast(t('dispatch.needText'), 'error');
  const r = await act(() => api('/api/dispatch/recommend', { method: 'POST', body: { text: ui.text.value } }), null);
  if (!r) return;
  if (!r.ranked.length) return ui.rank.replaceChildren(el('p', { class: 'error', text: t('dispatch.noneOnline') }));
  choose(r.ranked[0].bot);
  ui.rank.replaceChildren(el('ol', { class: 'small' }, ...r.ranked.map((x) => el('li', {},
    button(x.bot, () => choose(x.bot)),
    el('span', { class: 'muted', text: ` ${[x.matched.length ? t('dispatch.matched', { words: x.matched.slice(0, 6).join(t('dispatch.sep')) }) : t('dispatch.noMatch'), x.busy ? t('dispatch.busy', { n: x.busy }) : t('dispatch.free')].join(' · ')}` })))));
}

async function send(reload) {
  const to = ui.picker?.read();
  if (!ui.text.value.trim()) return toast(t('dispatch.needText'), 'error');
  if (!to) return toast(t('common.pickChat'), 'error');
  ui.go.disabled = true;
  const r = await act(() => api('/api/dispatch', { method: 'POST', body: { ...to, bot: ui.bot.value, text: ui.text.value } }), t('dispatch.sent', { bot: ui.bot.value }));
  ui.go.disabled = false;
  if (!r) return;
  ui.text.value = '';
  ui.rank.replaceChildren();
  reload();
}

export default {
  id: 'dispatch',
  get title() { return t('nav.dispatch'); },
  group: 'collab',
  role: 'admin',
  interval: 10000,
  mount(root) {
    const reload = () => this.load();
    ui = {
      h: head(t('nav.dispatch')),
      text: el('textarea', { rows: 4, maxlength: 8000, placeholder: t('dispatch.placeholder') }),
      rank: el('div'), bot: el('select', { onchange: () => choose(ui.bot.value) }), where: el('span'),
      bots: table(['Bot', 'Agent', t('dispatch.col.good'), t('common.status'), '']),
      log: table([t('common.time'), t('dispatch.col.to'), t('dispatch.col.task'), t('common.status')]),
      empty: el('p', { class: 'muted small', text: t('dispatch.empty') }),
    };
    ui.go = el('button', { class: 'primary', text: t('dispatch.go'), onclick: () => send(reload) });
    root.append(ui.h,
      el('div', { class: 'box' }, el('p', { class: 'muted small', text: t('dispatch.help') }), field(t('dispatch.task'), ui.text),
        el('div', { class: 'buttons' }, el('button', { text: t('dispatch.recommend'), onclick: recommend })), ui.rank,
        el('div', { class: 'grid2' }, field('Bot', ui.bot), field(t('common.chat'), ui.where)),
        el('div', { class: 'buttons' }, ui.go)),
      el('h2', { text: t('dispatch.bots') }), ui.bots.wrap,
      el('h2', { text: t('dispatch.recent') }), ui.log.wrap, ui.empty);
  },
  async load() {
    const r = await api('/api/dispatch');
    bots = r.bots;
    if (!ui.bot.options.length) {
      ui.bot.append(...bots.map((b) => el('option', { value: b.name, text: b.name, disabled: !b.online })));
      if (bots.length) choose((bots.find((b) => b.online) ?? bots[0]).name);
    }
    ui.bots.tbody.replaceChildren(...bots.map((b) => el('tr', {},
      el('td', { text: b.name }), el('td', { class: 'mono', text: b.agent || t('dispatch.agentDefault') }),
      el('td', {}, b.description ? el('div', { text: b.description }) : null, ...b.capabilities.map((c) => el('span', { class: 'tag', text: c })), !b.description && !b.capabilities.length ? el('span', { class: 'muted small', text: t('dispatch.noProfile') }) : null),
      el('td', { text: !b.online ? t('dispatch.offline') : b.busy ? t('dispatch.busy', { n: b.busy }) : t('dispatch.free') }),
      el('td', {}, el('a', { href: `#bot-config:${b.name}?f=${b.description ? 'capabilities' : 'description'}`, text: t('dispatch.profile') })))));
    ui.log.tbody.replaceChildren(...r.records.map((x) => el('tr', {},
      el('td', { text: fmtTime(x.at) }), el('td', { text: where(x.target) }), el('td', { class: 'path', text: x.text }),
      el('td', {}, x.sessionId && x.status !== 'closed' ? el('a', { href: `#workbench:${x.sessionId}`, text: STATUS[x.status] || x.status }) : el('span', { class: 'muted', text: t('dispatch.closed') })))));
    ui.log.wrap.hidden = !r.records.length;
    ui.empty.hidden = !!r.records.length;
  },
};
