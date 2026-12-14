// 訊息紀錄: full-text search over the local history (GET /api/history/search).
import { api, el, head, table, fmtTime } from '../core.js';
import { t } from '../i18n.js';

let ui;

async function search() {
  const q = ui.q.value.trim();
  const chat = ui.chat.value.trim();
  if (!q && !chat) return;
  const params = new URLSearchParams({ limit: '100' });
  if (q) params.set('q', q);
  if (chat) params.set('chat', chat);
  const r = await api(`/api/history/search?${params}`);
  ui.t.tbody.replaceChildren(
    ...r.events.map((e) =>
      el('tr', {},
        el('td', { text: fmtTime(e.ts) }),
        el('td', { class: 'mono', text: `${e.chatId}${e.threadId ? ` / ${e.threadId}` : ''}` }),
        el('td', { text: e.direction === 'out' ? 'bot' : e.sender?.name || e.sender?.username || String(e.sender?.id || '') }),
        el('td', { class: 'path', text: e.text }),
        el('td', { class: 'mono', text: e.sessionId ? e.sessionId.slice(0, 8) : '' }),
      ),
    ),
  );
  ui.h.meta.textContent = t('history.meta', { n: r.events.length });
}

export default {
  id: 'history',
  get title() { return t('nav.history'); },
  group: 'collab',
  role: 'admin',
  mount(root) {
    ui = { q: el('input', { type: 'search', placeholder: t('history.keyword'), size: 28 }), chat: el('input', { placeholder: t('history.chatId'), size: 16 }), t: table([t('common.time'), t('history.col.chat'), t('history.col.who'), t('history.col.text'), t('common.session')]) };
    const go = el('button', { class: 'primary', text: t('history.search'), onclick: () => search() });
    for (const i of [ui.q, ui.chat]) i.addEventListener('keydown', (e) => e.key === 'Enter' && search());
    ui.h = head(t('history.heading'), ui.q, ui.chat, go);
    root.append(ui.h, ui.t.wrap, el('p', { class: 'muted small', text: t('history.help') }));
  },
  load(_s, { params }) {
    if (params.get('q')) {
      ui.q.value = params.get('q');
      return search();
    }
  },
};
