// 回饋分析 (botmux #/feedback): rating coverage, recent ratings, failures.
// Backend: package B, /api/feedback (docs/dashboard-api.md).
import { api, el, head, table, fmtTime, has, unavailable, where } from '../core.js';
import { feedbackSwitch } from '../features.js';
import { t } from '../i18n.js';

let ui;

function stat(label, v) {
  return el('div', { class: 'stat' }, el('div', { class: 'muted small', text: label }), el('div', { class: 'stat-v', text: v }));
}

export default {
  id: 'feedback',
  get title() { return t('nav.feedback'); },
  group: 'analytics',
  role: 'admin',
  mount(root) {
    ui = { since: el('select', { onchange: () => this.load() }, ...[['7d', t('common.last7d')], ['30d', t('common.last30d')], ['90d', t('feedback.last90d')]].map(([v, label]) => el('option', { value: v, text: label }))), sw: el('div'), body: el('div') };
    ui.h = head(t('feedback.heading'), ui.since);
    root.append(ui.h, ui.sw, ui.body);
  },
  async load() {
    if (!has('/api/feedback')) return ui.body.replaceChildren(unavailable(t('feedback.heading')));
    if (!ui.sw.firstChild) ui.sw.append(await feedbackSwitch());
    const r = await api(`/api/feedback?since=${ui.since.value}`);
    const c = r.coverage;
    const recent = table([t('common.time'), t('feedback.col.rating'), t('feedback.col.botChat'), t('common.session'), t('feedback.col.comment')]);
    recent.tbody.append(...r.recent.map((x) => el('tr', {}, el('td', { text: fmtTime(x.at) }), el('td', { text: x.rating === 'up' ? '👍' : '👎' }), el('td', { class: 'mono', text: where(x) }), el('td', { class: 'mono', text: x.sessionId ? x.sessionId.slice(0, 8) : '' }), el('td', { class: 'path', text: x.comment || '' }))));
    const fails = table([t('common.time'), t('common.session'), t('common.error')]);
    fails.tbody.append(...r.failures.map((x) => el('tr', {}, el('td', { text: fmtTime(x.at) }), el('td', { class: 'mono', text: x.sessionId ? x.sessionId.slice(0, 8) : '' }), el('td', { class: 'path error', text: x.error }))));
    ui.body.replaceChildren(
      el('div', { class: 'stats' }, stat(t('feedback.stat.turns'), String(c.turns)), stat(t('feedback.stat.rated'), t('feedback.stat.ratedValue', { rated: c.rated, pct: c.turns ? Math.round((c.rated / c.turns) * 100) : 0 })), stat('👍', String(c.up)), stat('👎', String(c.down))),
      el('h2', { text: t('feedback.recent') }),
      r.recent.length ? recent.wrap : el('p', { class: 'muted small', text: t('feedback.noRatings') }),
      el('h2', { text: t('feedback.failures') }),
      r.failures.length ? fails.wrap : el('p', { class: 'muted small', text: t('feedback.noFailures') }),
    );
  },
};
