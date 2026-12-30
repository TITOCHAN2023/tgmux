// 白板 (botmux #/whiteboards): the shared project status each group's agents keep. /api/whiteboards.
import { api, el, head, act, chatName, can, copyText, fmtAgo } from '../core.js';
import { boardSwitch } from '../features.js';
import { t } from '../i18n.js';

let ui;
let open = '';

async function show(b, reload) {
  open = b.id;
  const r = await act(() => api(`/api/whiteboards/${b.id}`), null);
  if (!r) return;
  ui.detail.replaceChildren(el('div', { class: 'box' },
    el('div', { class: 'head' }, el('h2', { text: name(b) }),
      el('button', { class: 'link', text: t('common.copy'), onclick: () => copyText(r.content) }),
      can.global() ? el('button', { class: 'link danger', text: t('common.delete'), onclick: async () => {
        if (!confirm(t('whiteboards.deleteConfirm', { name: name(b) }))) return;
        await act(() => api(`/api/whiteboards/${b.id}/delete`, { method: 'POST' }));
        open = '';
        reload();
      } }) : null,
      el('button', { class: 'link', text: t('common.collapse'), onclick: () => ((open = ''), ui.detail.replaceChildren()) })),
    el('pre', { class: 'block', text: r.content }),
  ));
}

const name = (b) => b.title || (b.chatId ? chatName(b.bot, b.chatId) : b.dir || b.id);

export default {
  id: 'whiteboards',
  get title() { return t('nav.whiteboards'); },
  group: 'collab',
  role: 'admin',
  mount(root) {
    ui = { h: head(t('nav.whiteboards')), sw: el('div'), detail: el('div'), list: el('div') };
    root.append(ui.h, ui.sw, ui.detail, ui.list);
  },
  async load() {
    const reload = () => this.load();
    const r = await api('/api/whiteboards');
    if (can.global() && !ui.sw.firstChild) ui.sw.append(await boardSwitch(reload));
    ui.h.meta.textContent = t('whiteboards.count', { n: r.boards.length });
    ui.list.replaceChildren(r.boards.length
      ? el('ul', { class: 'plain' }, ...r.boards.map((b) => el('li', {}, el('button', { class: 'link', text: name(b), onclick: () => show(b, reload) }), el('span', { class: 'muted small', text: ` ${fmtAgo(Date.parse(b.updatedAt))}` }))))
      : el('p', { class: 'muted', text: r.enabled ? t('whiteboards.empty') : t('whiteboards.emptyOff') }));
    if (!r.boards.some((b) => b.id === open)) ui.detail.replaceChildren();
  },
};
