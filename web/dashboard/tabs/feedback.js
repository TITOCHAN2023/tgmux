// 回饋分析 (botmux #/feedback): rating coverage, recent ratings, failures.
// Backend: package B, /api/feedback (docs/dashboard-api.md).
import { api, el, head, table, fmtTime, has, unavailable } from '../core.js';

let ui;

function stat(label, v) {
  return el('div', { class: 'stat' }, el('div', { class: 'muted small', text: label }), el('div', { class: 'stat-v', text: v }));
}

export default {
  id: 'feedback',
  title: '回饋',
  group: '分析',
  role: 'admin',
  mount(root) {
    ui = { since: el('select', { onchange: () => this.load() }, ...[['7d', '近 7 天'], ['30d', '近 30 天'], ['90d', '近 90 天']].map(([v, t]) => el('option', { value: v, text: t }))), body: el('div') };
    ui.h = head('回饋分析', ui.since);
    root.append(ui.h, ui.body);
  },
  async load() {
    if (!has('/api/feedback')) return ui.body.replaceChildren(unavailable('回饋分析', '/api/feedback'));
    const r = await api(`/api/feedback?since=${ui.since.value}`);
    const c = r.coverage;
    const recent = table(['時間', '評價', 'Bot · 聊天', '會話', '意見']);
    recent.tbody.append(...r.recent.map((x) => el('tr', {}, el('td', { text: fmtTime(x.at) }), el('td', { text: x.rating === 'up' ? '👍' : '👎' }), el('td', { class: 'mono', text: `${x.bot} · ${x.chatId}` }), el('td', { class: 'mono', text: x.sessionId ? x.sessionId.slice(0, 8) : '' }), el('td', { class: 'path', text: x.comment || '' }))));
    const fails = table(['時間', '會話', '錯誤']);
    fails.tbody.append(...r.failures.map((x) => el('tr', {}, el('td', { text: fmtTime(x.at) }), el('td', { class: 'mono', text: x.sessionId ? x.sessionId.slice(0, 8) : '' }), el('td', { class: 'path error', text: x.error }))));
    ui.body.replaceChildren(
      el('div', { class: 'stats' }, stat('回合', String(c.turns)), stat('有評價', `${c.rated}（${c.turns ? Math.round((c.rated / c.turns) * 100) : 0}%）`), stat('👍', String(c.up)), stat('👎', String(c.down))),
      el('h2', { text: '最新評價' }),
      r.recent.length ? recent.wrap : el('p', { class: 'muted small', text: '沒有評價。' }),
      el('h2', { text: '失敗' }),
      r.failures.length ? fails.wrap : el('p', { class: 'muted small', text: '沒有失敗紀錄。' }),
    );
  },
};
