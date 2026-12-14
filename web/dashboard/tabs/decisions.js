// 決策看板 (botmux decision board): decisions sessions asked with `tgmux decide ask`.
// Answer with an option and a note; the answer goes back into the asking session as a message.
// Backend: src/decide/service.ts, /api/decisions (docs/dashboard-api.md).
import { api, el, head, act, fmtTime, fmtAgo, can, has, unavailable } from '../core.js';

let ui;
let view = 'pending';
const STATE = { pending: '待拍板', answered: '已拍板', cancelled: '已取消' };

function card(d) {
  const answerable = d.state === 'pending' && can.admin();
  let choice = d.recommend || '';
  const note = el('textarea', { rows: 3, style: 'width:100%', placeholder: '說明（選填；只寫說明不選選項也可以）' });
  const opts = el('div', {},
    ...d.options.map((o) => el('label', { class: 'field', style: 'display:block;margin:4px 0' },
      el('input', { type: 'radio', name: `dc-${d.id}`, value: o.key, checked: choice === o.key, disabled: !answerable, onchange: () => (choice = o.key) }),
      ' ', el('b', { text: `${o.key}. ` }), o.label, d.recommend === o.key ? el('span', { class: 'tag', text: '推薦' }) : null,
    )),
  );
  const ans = d.answer;
  const chosen = ans?.choice ? d.options.find((o) => o.key === ans.choice) : undefined;
  return el('div', { class: 'box' },
    el('div', { class: 'muted small' },
      `#${d.id} · ${STATE[d.state] || d.state} · ${d.bot}${d.sessionTitle ? ` · ${d.sessionTitle}` : d.agent ? ` · ${d.agent}` : ''} · ${fmtAgo(d.createdAt)}`,
      d.activeSession ? null : el('span', { class: 'tag', text: '會話已關閉' }),
    ),
    el('h2', { text: d.question }),
    d.context ? el('p', { class: 'small', style: 'white-space:pre-wrap', text: d.context }) : null,
    opts,
    d.reason ? el('p', { class: 'muted small', text: `推薦理由：${d.reason}` }) : null,
    answerable
      ? el('div', {},
          note,
          el('div', { class: 'buttons' },
            el('button', { class: 'primary', text: '提交決定', onclick: async () => (await act(() => api(`/api/decisions/${d.id}/answer`, { method: 'POST', body: { choice: choice || undefined, text: note.value.trim() || undefined } }), '已提交，交回會話')) && load() }),
            el('button', { class: 'link danger', text: '取消這個決策', onclick: async () => confirm('取消這個決策？不會通知會話。') && (await act(() => api(`/api/decisions/${d.id}/cancel`, { method: 'POST' }), '已取消')) && load() }),
          ))
      : null,
    ans
      ? el('div', { class: 'small' },
          el('div', {}, '👉 決定：', el('b', { text: chosen ? `${chosen.key}. ${chosen.label}` : d.state === 'cancelled' ? '略過' : '（只有說明）' })),
          ans.text ? el('div', { style: 'white-space:pre-wrap', text: `📝 ${ans.text}` }) : null,
          el('div', { class: 'muted', text: `${fmtTime(ans.at)} · ${{ telegram: 'Telegram', dashboard: '看板', cli: '本機' }[ans.via] || ans.via}` }),
          d.delivery
            ? el('div', { class: d.delivery.ok ? 'muted' : 'error' },
                d.delivery.ok ? '已交回會話' : `交回會話失敗：${d.delivery.error || ''} `,
                !d.delivery.ok && can.admin() ? el('button', { class: 'link', text: '重新投遞', onclick: async () => (await act(() => api(`/api/decisions/${d.id}/redeliver`, { method: 'POST' }), '已重新投遞')) && load() }) : null)
            : null)
      : null,
  );
}

async function load() {
  if (!has('/api/decisions')) return ui.body.replaceChildren(unavailable('決策看板', '/api/decisions'));
  const r = await api(`/api/decisions?state=${view}`);
  const tabs = el('div', { class: 'buttons' },
    ...[['pending', '待拍板'], ['answered', '已拍板'], ['all', '全部']].map(([k, t]) => el('button', { class: view === k ? 'primary' : 'link', text: t, onclick: () => ((view = k), load()) })));
  ui.body.replaceChildren(
    r.steward ? el('p', { class: 'muted small', text: `管家：${r.steward.bot}${r.steward.chatId ? `（決策卡發到聊天 ${r.steward.chatId}）` : '（決策卡發回提問的聊天）'}` }) : el('p', { class: 'muted small', text: '決策看板沒有啟用：在 config.json 加上 "steward": { "enabled": true, "chatId": <你的 user id> }。' }),
    tabs,
    ...(r.decisions.length ? r.decisions.map(card) : [el('p', { class: 'muted', text: view === 'pending' ? '沒有待拍板的決策。' : '沒有決策。' })]),
  );
  ui.h.meta.textContent = `${r.decisions.length} 項`;
}

export default {
  id: 'decisions',
  title: '決策看板',
  group: '協作',
  role: 'viewer',
  mount(root) {
    ui = { h: head('決策看板'), body: el('div') };
    root.append(ui.h, ui.body);
  },
  load: () => load(),
};
