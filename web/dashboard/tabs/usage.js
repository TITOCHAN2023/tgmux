// 用量 (usage ledger summary).
import { api, el, head, table, fmtTok } from '../core.js';
import { chart } from '../charts.js';
import { t } from '../i18n.js';

let ui;

const METRICS = {
  total: { get label() { return t('usage.metric.total'); }, of: (r) => r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens + r.outputTokens, fmt: fmtTok },
  output: { get label() { return t('usage.metric.output'); }, of: (r) => r.outputTokens, fmt: fmtTok },
  turns: { get label() { return t('usage.metric.turns'); }, of: (r) => r.turns, fmt: String },
  cost: { get label() { return t('usage.metric.cost'); }, of: (r) => r.costUsd ?? 0, fmt: (v) => `$${v.toFixed(2)}` },
};

/** One column per calendar day, days without use included. */
function days(rows, n) {
  const by = new Map(rows.map((r) => [r.key, r]));
  const now = new Date();
  const today = [...by.keys()].sort().at(-1) ?? '';
  const local = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const end = Date.parse(`${today > local ? today : local}T00:00:00Z`);
  const m = METRICS[ui.metric.value];
  return Array.from({ length: n }, (_, i) => {
    const key = new Date(end - (n - 1 - i) * 86400_000).toISOString().slice(0, 10);
    return { label: key, tick: key.slice(5).replace('-', '/'), y: by.has(key) ? m.of(by.get(key)) : 0 };
  });
}

export default {
  id: 'usage',
  get title() { return t('nav.usage'); },
  group: 'analytics',
  role: 'viewer',
  mount(root) {
    const since = el('select', {}, ...[['1d', t('usage.last24h')], ['7d', t('common.last7d')], ['30d', t('common.last30d')], ['90d', t('usage.last90d')]].map(([v, label]) => el('option', { value: v, text: label, selected: v === '7d' })));
    const by = el('select', {}, ...[['day', t('usage.by.day')], ['agent', t('usage.by.agent')], ['chat', t('usage.by.chat')], ['session', t('usage.by.session')], ['model', t('usage.by.model')]].map(([v, label]) => el('option', { value: v, text: label })));
    const metric = el('select', { onchange: () => this.load() }, ...Object.entries(METRICS).map(([k, m]) => el('option', { value: k, text: m.label })));
    ui = { metric, chart: el('div'), since, by, h: head(t('nav.usage'), since, metric), t: table(['', t('usage.col.turns'), t('common.session'), t('common.input'), t('usage.col.cacheRead'), t('usage.col.cacheWrite'), t('common.output'), t('usage.col.cost')]) };
    for (const s of [since, by]) s.addEventListener('change', () => this.load());
    root.append(ui.h, ui.chart, el('div', { class: 'filters' }, by), ui.t.wrap, el('p', { class: 'muted small' }, t('usage.note.before'), el('code', { text: 'usage/usage-YYYY-MM-DD.jsonl' }), t('usage.note.after')));
  },
  async load() {
    const since = ui.since.value;
    const get = (by) => api(`/api/usage?since=${since}&by=${by}`);
    const s = await get(ui.by.value);
    const daily = ui.by.value === 'day' ? s : await get('day');
    // tgmux ships no prices: without them (config `pricing`) there is no cost to show.
    const priced = s.total.costUsd != null;
    ui.metric.lastElementChild.hidden = !priced;
    if (!priced && ui.metric.value === 'cost') ui.metric.value = 'total';
    const m = METRICS[ui.metric.value];
    ui.chart.replaceChildren(daily.rows.length ? chart(days(daily.rows, Math.max(7, parseInt(since, 10))), { kind: 'bars', title: t('usage.chart', { what: m.label }), fmt: m.fmt }) : '');
    ui.t.wrap.classList.toggle('no-cost', !priced);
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
    ui.t.tbody.replaceChildren(...s.rows.map((r) => row(r)), row({ ...s.total, key: t('usage.total') }, 'total'));
    ui.h.meta.textContent = s.rows.length ? (s.invalid ? t('usage.invalid', { n: s.invalid }) : '') : t('usage.empty');
  },
};
