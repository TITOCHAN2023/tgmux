// 數據洞察 (botmux #/insights, reduced): tool spans per tool, session and project.
import { api, el, head, table, fmtDur, fmtTime, unavailable } from '../core.js';
import { t } from '../i18n.js';

let ui;

function stat(label, v) {
  return el('div', { class: 'stat' }, el('div', { class: 'muted small', text: label }), el('div', { class: 'stat-v', text: v }));
}

export default {
  id: 'insights',
  get title() { return t('nav.insights'); },
  group: 'analytics',
  role: 'admin',
  mount(root) {
    ui = { since: el('select', { onchange: () => this.load() }, ...[['1d', t('insights.last1d')], ['7d', t('common.last7d')], ['30d', t('common.last30d')]].map(([v, label]) => el('option', { value: v, text: label, selected: v === '7d' }))), body: el('div'), seg: el('div', { class: 'seg' }) };
    ui.h = head(t('nav.insights'), ui.since);
    root.append(ui.h, ui.seg, ui.body);
  },
  async load(_s, ctx) {
    let r;
    try {
      r = await api(`/api/insights?since=${ui.since.value}`);
    } catch (e) {
      if (e.status === 404) return ui.body.replaceChildren(unavailable(t('nav.insights'), '/api/insights'));
      throw e;
    }
    const o = r.overview;
    const tools = table([t('insights.col.tool'), t('insights.col.count'), t('insights.col.failed'), t('insights.col.totalDuration'), t('insights.col.longest')]);
    tools.tbody.append(...r.tools.map((x) => el('tr', {}, el('td', { class: 'mono', text: x.tool }), el('td', { text: String(x.count) }), el('td', { class: x.failed ? 'error' : '', text: String(x.failed) }), el('td', { text: fmtDur(x.totalMs) }), el('td', { text: fmtDur(x.maxMs) }))));
    const sess = table([t('common.session'), 'Agent', t('insights.col.project'), 'span', t('insights.col.failed'), t('insights.col.slow'), t('common.duration'), t('insights.col.last')]);
    sess.tbody.append(...r.sessions.map((s) => el('tr', {}, el('td', { class: 'mono', text: s.sessionId.slice(0, 8) }), el('td', { text: s.agent || '' }), el('td', { class: 'mono path', text: s.cwd || '' }), el('td', { text: String(s.spans) }), el('td', { text: String(s.failed) }), el('td', { text: String(s.slow) }), el('td', { text: fmtDur(s.totalMs) }), el('td', { text: fmtTime(s.lastAt) }))));
    const hot = table([t('insights.col.failingTarget'), t('insights.col.tool'), t('insights.col.failed'), t('insights.col.sessions')]);
    hot.tbody.append(...r.hotspots.failingTargets.map((h) => el('tr', {}, el('td', { class: 'mono path', text: h.target }), el('td', { text: h.tool }), el('td', { text: String(h.failures) }), el('td', { text: String(h.sessions) }))));
    const proj = table([t('insights.col.project'), 'span', t('insights.col.failed'), t('common.duration')]);
    proj.tbody.append(...r.hotspots.projects.map((p) => el('tr', {}, el('td', { class: 'mono path', text: p.cwd }), el('td', { text: String(p.spans) }), el('td', { text: String(p.failed) }), el('td', { text: fmtDur(p.totalMs) }))));
    const tabs = {
      overview: [t('insights.tab.overview'), () => el('div', {}, el('div', { class: 'stats' }, stat(t('common.session'), String(o.sessions)), stat('span', String(o.spans)), stat(t('insights.col.failed'), String(o.failed)), stat(t('insights.stat.slow'), String(o.slow)), stat(t('insights.stat.readEditRatio'), o.readEditRatio == null ? '—' : String(o.readEditRatio)), stat(t('insights.stat.toolTotal'), fmtDur(o.totalMs))), el('h2', { text: t('insights.col.tool') }), tools.wrap)],
      sessions: [t('common.session'), () => sess.wrap],
      hotspots: [t('insights.tab.hotspots'), () => el('div', {}, el('h2', { text: t('insights.repeatedFailures') }), r.hotspots.failingTargets.length ? hot.wrap : el('p', { class: 'muted small', text: t('insights.noRepeatedFailures') }), el('h2', { text: t('insights.col.project') }), proj.wrap)],
    };
    const show = (k) => {
      localStorage.setItem('tgmux-insights-tab', k);
      for (const b of ui.seg.children) b.classList.toggle('on', b.dataset.tab === k);
      ui.body.replaceChildren(tabs[k][1]());
    };
    ui.seg.replaceChildren(...Object.keys(tabs).map((k) => el('button', { text: tabs[k][0], 'data-tab': k, onclick: () => show(k) })));
    show(tabs[localStorage.getItem('tgmux-insights-tab')] ? localStorage.getItem('tgmux-insights-tab') : 'overview');
    ui.h.meta.textContent = o.spans ? t('insights.meta.note') : t('insights.meta.empty');
  },
};
