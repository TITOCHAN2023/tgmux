// 數據洞察 (botmux #/insights, reduced): tool spans per tool, session and project.
import { api, el, head, table, fmtDur, fmtTime, unavailable } from '../core.js';

let ui;

function stat(label, v) {
  return el('div', { class: 'stat' }, el('div', { class: 'muted small', text: label }), el('div', { class: 'stat-v', text: v }));
}

export default {
  id: 'insights',
  title: '數據洞察',
  group: '分析',
  role: 'admin',
  mount(root) {
    ui = { since: el('select', { onchange: () => this.load() }, ...[['1d', '近 1 天'], ['7d', '近 7 天'], ['30d', '近 30 天']].map(([v, t]) => el('option', { value: v, text: t, selected: v === '7d' }))), body: el('div'), seg: el('div', { class: 'seg' }) };
    ui.h = head('數據洞察', ui.since);
    root.append(ui.h, ui.seg, ui.body);
  },
  async load(_s, ctx) {
    let r;
    try {
      r = await api(`/api/insights?since=${ui.since.value}`);
    } catch (e) {
      if (e.status === 404) return ui.body.replaceChildren(unavailable('數據洞察', '/api/insights'));
      throw e;
    }
    const o = r.overview;
    const tools = table(['工具', '次數', '失敗', '總耗時', '最長']);
    tools.tbody.append(...r.tools.map((t) => el('tr', {}, el('td', { class: 'mono', text: t.tool }), el('td', { text: String(t.count) }), el('td', { class: t.failed ? 'error' : '', text: String(t.failed) }), el('td', { text: fmtDur(t.totalMs) }), el('td', { text: fmtDur(t.maxMs) }))));
    const sess = table(['會話', 'Agent', '專案', 'span', '失敗', '慢', '耗時', '最近']);
    sess.tbody.append(...r.sessions.map((s) => el('tr', {}, el('td', { class: 'mono', text: s.sessionId.slice(0, 8) }), el('td', { text: s.agent || '' }), el('td', { class: 'mono path', text: s.cwd || '' }), el('td', { text: String(s.spans) }), el('td', { text: String(s.failed) }), el('td', { text: String(s.slow) }), el('td', { text: fmtDur(s.totalMs) }), el('td', { text: fmtTime(s.lastAt) }))));
    const hot = table(['反覆失敗的目標', '工具', '失敗', '會話數']);
    hot.tbody.append(...r.hotspots.failingTargets.map((h) => el('tr', {}, el('td', { class: 'mono path', text: h.target }), el('td', { text: h.tool }), el('td', { text: String(h.failures) }), el('td', { text: String(h.sessions) }))));
    const proj = table(['專案', 'span', '失敗', '耗時']);
    proj.tbody.append(...r.hotspots.projects.map((p) => el('tr', {}, el('td', { class: 'mono path', text: p.cwd }), el('td', { text: String(p.spans) }), el('td', { text: String(p.failed) }), el('td', { text: fmtDur(p.totalMs) }))));
    const tabs = {
      總覽: () => el('div', {}, el('div', { class: 'stats' }, stat('會話', String(o.sessions)), stat('span', String(o.spans)), stat('失敗', String(o.failed)), stat('慢（≥30 秒）', String(o.slow)), stat('讀改比', o.readEditRatio == null ? '—' : String(o.readEditRatio)), stat('工具總耗時', fmtDur(o.totalMs))), el('h2', { text: '工具' }), tools.wrap),
      會話: () => sess.wrap,
      熱點: () => el('div', {}, el('h2', { text: '反覆失敗' }), r.hotspots.failingTargets.length ? hot.wrap : el('p', { class: 'muted small', text: '沒有在兩次以上失敗的目標。' }), el('h2', { text: '專案' }), proj.wrap),
    };
    const show = (k) => {
      localStorage.setItem('tgmux-insights-tab', k);
      for (const b of ui.seg.children) b.classList.toggle('on', b.textContent === k);
      ui.body.replaceChildren(tabs[k]());
    };
    ui.seg.replaceChildren(...Object.keys(tabs).map((k) => el('button', { text: k, onclick: () => show(k) })));
    show(tabs[localStorage.getItem('tgmux-insights-tab')] ? localStorage.getItem('tgmux-insights-tab') : '總覽');
    ui.h.meta.textContent = o.spans ? `耗時只算工具執行時間，不含等你回覆的時間` : '這段期間沒有工具紀錄（需要 daemon 送出 tool.finished 事件）';
  },
};
