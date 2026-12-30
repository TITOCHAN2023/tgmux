// 訊息紀錄: full-text search over the local history (GET /api/history/search).
import { api, el, head, table, act, fmtTime, where, chatPicker, state } from '../core.js';
import { t } from '../i18n.js';

let ui;

async function search() {
  const q = ui.q.value.trim();
  const chat = ui.chat.read();
  const params = new URLSearchParams({ limit: '100' });
  if (q) params.set('q', q);
  if (chat) params.set('chat', String(chat.chatId)), params.set('bot', chat.bot);
  else if (state.bots) params.set('bot', state.bot);
  const r = await api(`/api/history/search?${params}`);
  ui.t.tbody.replaceChildren(
    ...[...r.events].reverse().map((e) =>
      el('tr', {},
        el('td', { text: fmtTime(e.ts) }),
        el('td', { class: 'mono', text: where(e) }),
        el('td', { text: e.direction === 'out' ? 'bot' : e.sender?.name || e.sender?.username || String(e.sender?.id || '') }),
        el('td', { class: 'path', text: e.text }),
        el('td', { class: 'mono' }, e.sessionId ? el('a', { href: `#workbench:${e.sessionId}`, text: e.sessionId.slice(0, 8) }) : null),
      ),
    ),
  );
  ui.h.meta.textContent = r.events.length ? t(q ? 'history.meta' : 'history.recent', { n: r.events.length }) : t('history.none');
}

export default {
  id: 'history',
  get title() { return t('nav.history'); },
  group: 'collab',
  role: 'admin',
  mount(root) {
    ui = { q: el('input', { type: 'search', placeholder: t('history.keyword'), size: 28 }), chat: chatPicker({ empty: t('history.allChats'), change: () => act(search, null) }), t: table([t('common.time'), t('history.col.chat'), t('history.col.who'), t('history.col.text'), t('common.session')]) };
    const go = el('button', { class: 'primary', text: t('history.search'), onclick: () => act(search, null) });
    ui.q.addEventListener('keydown', (e) => e.key === 'Enter' && act(search, null));
    ui.h = head(t('history.heading'), ui.q, ui.chat, go);
    root.append(ui.h, ui.t.wrap, el('p', { class: 'muted small', text: t('history.help') }));
  },
  load(_s, { params }) {
    if (params.get('q')) ui.q.value = params.get('q');
    return search();
  },
};
