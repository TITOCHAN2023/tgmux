// 用量 (usage ledger summary).
import { api, el, head, table, fmtTok } from '../core.js';
import { t } from '../i18n.js';

let ui;

export default {
  id: 'usage',
  get title() { return t('nav.usage'); },
  group: 'analytics',
  role: 'viewer',
  mount(root) {
    const since = el('select', {}, ...[['1d', t('usage.last24h')], ['7d', t('common.last7d')], ['30d', t('common.last30d')], ['90d', t('usage.last90d')]].map(([v, label]) => el('option', { value: v, text: label, selected: v === '7d' })));
    const by = el('select', {}, ...[['day', t('usage.by.day')], ['agent', t('usage.by.agent')], ['chat', t('usage.by.chat')], ['session', t('usage.by.session')], ['model', t('usage.by.model')]].map(([v, label]) => el('option', { value: v, text: label })));
    ui = { since, by, h: head(t('nav.usage'), since, by), t: table(['', t('usage.col.turns'), t('common.session'), t('common.input'), t('usage.col.cacheRead'), t('usage.col.cacheWrite'), t('common.output'), t('usage.col.cost')]) };
    for (const s of [since, by]) s.addEventListener('change', () => this.load());
    root.append(ui.h, ui.t.wrap, el('p', { class: 'muted small' }, t('usage.note.before'), el('code', { text: 'usage/usage-YYYY-MM-DD.jsonl' }), t('usage.note.after')));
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
    ui.t.tbody.replaceChildren(...s.rows.map((r) => row(r)), row({ ...s.total, key: t('usage.total') }, 'total'));
    ui.h.meta.textContent = s.rows.length ? (s.invalid ? t('usage.invalid', { n: s.invalid }) : '') : t('usage.empty');
  },
};
