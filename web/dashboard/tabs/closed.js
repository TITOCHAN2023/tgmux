// 已關閉的會話 + 恢復.
import { api, el, fmtTime, where, head, table, act, can, toast } from '../core.js';

let ui;

async function resume(s) {
  const warn = s.replaces ? `\n那個聊天／話題目前的會話 ${s.replaces.slice(0, 8)} 會先被關閉。` : '';
  if (!confirm(`恢復會話 ${s.id.slice(0, 8)}？${warn}`)) return;
  const r = await act(() => api(`/api/sessions/${s.id}/resume`, { method: 'POST' }));
  if (r) {
    toast('已恢復');
    location.hash = '#sessions';
  }
}

export default {
  id: 'closed',
  title: '已關閉',
  group: '協作',
  role: 'viewer',
  mount(root) {
    ui = { h: head('已關閉的會話'), t: table(['會話', '名稱 / 最後的訊息', 'Agent', '聊天 / 話題', '工作目錄', '關閉', '操作']) };
    root.append(ui.h, ui.t.wrap, el('p', { class: 'muted', text: '恢復會讓會話回到它原本的聊天或話題（同一個 agent、目錄和 CLI 會話）；那裡如果有進行中的會話，會先被關閉。和聊天室裡 /sessions 的 ▶ 按鈕相同。' }));
  },
  async load() {
    const { sessions } = await api('/api/sessions/closed');
    ui.t.tbody.replaceChildren(
      ...sessions.map((s) => {
        const b = el('button', { class: 'link', text: '恢復', onclick: () => resume(s), disabled: !s.resumable || !can.admin(), title: s.resumable ? '' : `agent「${s.agent}」已不在設定中` });
        return el('tr', {},
          el('td', { class: 'mono', text: s.id.slice(0, 8) }),
          el('td', {}, s.title ? el('div', { text: s.title }) : null, s.lastPrompt ? el('div', { class: 'muted small', text: s.lastPrompt }) : null),
          el('td', { text: s.agent + (s.cliSession ? '' : '（未開始）') }),
          el('td', { class: 'mono', text: where(s.target) }),
          el('td', { class: 'mono path', text: s.cwd }),
          el('td', { text: fmtTime(s.closedAt) }),
          el('td', { class: 'actions' }, b),
        );
      }),
    );
    ui.h.meta.textContent = sessions.length ? `${sessions.length} 個（保留最近關閉的會話）` : '沒有已關閉的會話。';
  },
};
