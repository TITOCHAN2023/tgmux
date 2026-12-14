// 用量 (usage ledger summary).
import { api, el, head, table, fmtTok } from '../core.js';

let ui;

export default {
  id: 'usage',
  title: '用量',
  group: '分析',
  role: 'viewer',
  mount(root) {
    const since = el('select', {}, ...[['1d', '近 24 小時'], ['7d', '近 7 天'], ['30d', '近 30 天'], ['90d', '近 90 天']].map(([v, t]) => el('option', { value: v, text: t, selected: v === '7d' })));
    const by = el('select', {}, ...[['day', '依日期'], ['agent', '依 Agent'], ['chat', '依聊天'], ['session', '依會話'], ['model', '依模型']].map(([v, t]) => el('option', { value: v, text: t })));
    ui = { since, by, h: head('用量', since, by), t: table(['', '回合', '會話', '輸入', '快取讀', '快取寫', '輸出', '費用 USD']) };
    for (const s of [since, by]) s.addEventListener('change', () => this.load());
    root.append(ui.h, ui.t.wrap, el('p', { class: 'muted small' }, '只計 CLI 回報的數字，不從文字估算；沒有回報用量的 agent 不會出現。資料來源：', el('code', { text: 'usage/usage-YYYY-MM-DD.jsonl' }), '。'));
  },
  async load() {
    const s = await api(`/api/usage?since=${encodeURIComponent(ui.since.value)}&by=${encodeURIComponent(ui.by.value)}`);
    const row = (r, cls) => el('tr', cls ? { class: cls } : {},
      el('td', { class: 'mono', text: r.key }),
      el('td', { text: String(r.turns) }),
      el('td', { text: String(r.sessions) }),
      el('td', { text: fmtTok(r.inputTokens) }),
      el('td', { text: fmtTok(r.cacheReadTokens) }),
      el('td', { text: fmtTok(r.cacheWriteTokens) }),
      el('td', { text: fmtTok(r.outputTokens) }),
      el('td', { text: r.costUsd != null ? r.costUsd.toFixed(3) : '-' }),
    );
    ui.t.tbody.replaceChildren(...s.rows.map((r) => row(r)), row({ ...s.total, key: '合計' }, 'total'));
    ui.h.meta.textContent = s.rows.length ? (s.invalid ? `${s.invalid} 行格式無效，未計入` : '') : '這段期間沒有用量紀錄';
  },
};
