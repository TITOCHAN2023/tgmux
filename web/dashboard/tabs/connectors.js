// 接入點 (botmux #/webhook): webhook / trigger endpoints and their call logs.
// Backend: package C, /api/connectors (docs/dashboard-api.md).
import { api, el, head, table, act, fmtTime, fmtDur, can, has, unavailable, field, copyText } from '../core.js';

let ui;

function showSecret(s) {
  ui.secret.replaceChildren(el('div', { class: 'box' }, el('p', { text: '密鑰只顯示這一次，請立刻複製保存：' }), el('code', { class: 'secret', text: s }), el('div', { class: 'buttons' }, el('button', { text: '複製', onclick: () => copyText(s) }), el('button', { text: '我已保存', onclick: () => ui.secret.replaceChildren() }))));
}

async function logs(c) {
  const r = await api(`/api/connectors/${c.id}/logs`);
  const t = table(['時間', '狀態', '耗時', '來源', '摘要']);
  t.tbody.append(...r.logs.map((l) => el('tr', {}, el('td', { text: fmtTime(l.at) }), el('td', { class: l.status >= 400 ? 'error' : '', text: String(l.status) }), el('td', { text: fmtDur(l.ms) }), el('td', { class: 'mono', text: l.remote || '' }), el('td', { class: 'path', text: l.summary || '' }))));
  ui.logs.replaceChildren(el('div', { class: 'box' }, el('div', { class: 'head' }, el('h2', { text: `呼叫紀錄 · ${c.name}` }), el('button', { class: 'link', text: '收起', onclick: () => ui.logs.replaceChildren() })), r.logs.length ? t.wrap : el('p', { class: 'muted small', text: '還沒有呼叫。' })));
}

async function load() {
  if (!has('/api/connectors')) return ui.body.replaceChildren(unavailable('接入點', '/api/connectors'));
  const [r, b] = await Promise.all([api('/api/connectors'), api('/api/bots')]);
  const t = table(['名稱', '類型', '網址', '送到', '狀態', '密鑰', '']);
  t.tbody.append(
    ...r.connectors.map((c) =>
      el('tr', {},
        el('td', { text: c.name }),
        el('td', { text: c.kind === 'trigger' ? '任務觸發' : 'Webhook' }),
        el('td', { class: 'mono path', text: c.path }),
        el('td', { class: 'mono', text: `${c.target.bot} · ${c.target.chatId}${c.target.threadId ? ` / ${c.target.threadId}` : ''}` }),
        el('td', { text: c.enabled ? '啟用' : '停用' }),
        el('td', { class: 'mono', text: c.secretHint ? `…${c.secretHint}` : '' }),
        el('td', { class: 'actions' },
          el('button', { class: 'link', text: '紀錄', onclick: () => logs(c) }),
          el('button', { class: 'link', text: c.enabled ? '停用' : '啟用', disabled: !can.admin(), onclick: async () => (await act(() => api(`/api/connectors/${c.id}/toggle`, { method: 'POST', body: { enabled: !c.enabled } })), load()) }),
          el('button', { class: 'link', text: '換密鑰', disabled: !can.admin(), onclick: async () => {
            if (!confirm('換新密鑰？舊密鑰立即失效。')) return;
            const x = await act(() => api(`/api/connectors/${c.id}/rotate`, { method: 'POST' }));
            if (x) showSecret(x.secret);
          } }),
          el('button', { class: 'link danger', text: '刪除', disabled: !can.admin(), onclick: async () => confirm(`刪除 ${c.name}？`) && (await act(() => api(`/api/connectors/${c.id}/delete`, { method: 'POST' })), load()) }),
        ),
      ),
    ),
  );
  const name = el('input', { placeholder: '例如 CI 失敗通知' });
  const kind = el('select', {}, el('option', { value: 'webhook', text: 'Webhook（內容轉成訊息）' }), el('option', { value: 'trigger', text: '任務觸發（API 開工）' }));
  const bot = el('select', {}, ...b.bots.map((x) => el('option', { value: x.name, text: x.name })));
  const chat = el('input', { placeholder: '-1001234567890', inputmode: 'numeric' });
  const thread = el('input', { placeholder: '選填', inputmode: 'numeric' });
  const prompt = el('textarea', { rows: 2, placeholder: '選填：提示範本，例如「CI 失敗了，請分析：{{body}}」' });
  ui.body.replaceChildren(...[
    can.admin() ? el('div', { class: 'box' }, el('h2', { text: '新增接入點' }), el('div', { class: 'grid2' }, field('名稱', name), field('類型', kind), field('Bot', bot), field('聊天 ID', chat), field('話題 ID', thread)), field('提示範本', prompt), el('div', { class: 'buttons' }, el('button', { class: 'primary', text: '新增', onclick: async () => {
      const body = { name: name.value.trim(), kind: kind.value, target: { bot: bot.value, chatId: Number(chat.value), ...(thread.value ? { threadId: Number(thread.value) } : {}) }, ...(prompt.value.trim() ? { prompt: prompt.value.trim() } : {}) };
      const x = await act(() => api('/api/connectors', { method: 'POST', body }));
      if (x) {
        showSecret(x.secret);
        load();
      }
    } }))) : null,
    r.connectors.length ? t.wrap : el('p', { class: 'muted', text: '還沒有接入點。' }),
  ].filter(Boolean));
  ui.h.meta.textContent = `${r.connectors.length} 個`;
}

export default {
  id: 'connectors',
  title: '接入點',
  group: '管理',
  role: 'admin',
  mount(root) {
    ui = { h: head('接入點'), secret: el('div'), logs: el('div'), body: el('div') };
    root.append(ui.h, ui.secret, ui.logs, ui.body);
  },
  load: () => load(),
};
