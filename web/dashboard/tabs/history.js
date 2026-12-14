// 訊息紀錄: full-text search over the local history (GET /api/history/search).
import { api, el, head, table, fmtTime } from '../core.js';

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
  ui.h.meta.textContent = `${r.events.length} 筆`;
}

export default {
  id: 'history',
  title: '訊息紀錄',
  group: '協作',
  role: 'admin',
  mount(root) {
    ui = { q: el('input', { type: 'search', placeholder: '關鍵字', size: 28 }), chat: el('input', { placeholder: '聊天 ID（選填）', size: 16 }), t: table(['時間', '聊天 / 話題', '誰', '內容', '會話']) };
    const go = el('button', { class: 'primary', text: '搜尋', onclick: () => search() });
    for (const i of [ui.q, ui.chat]) i.addEventListener('keydown', (e) => e.key === 'Enter' && search());
    ui.h = head('訊息紀錄', ui.q, ui.chat, go);
    root.append(ui.h, ui.t.wrap, el('p', { class: 'muted small', text: '搜尋這台主機保存的 Telegram 訊息（history.enabled）。' }));
  },
  load(_s, { params }) {
    if (params.get('q')) {
      ui.q.value = params.get('q');
      return search();
    }
  },
};
