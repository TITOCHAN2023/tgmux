// 模型代理: status of the local model proxy (src/proxy/), upstreams and recent calls.
import { api, el, head, table, fmtTime, fmtTok, has, unavailable } from '../core.js';
import { t } from '../i18n.js';

let ui;

async function load() {
  if (!has('/api/model-proxy')) return ui.body.replaceChildren(unavailable(t('nav.model-proxy')));
  const r = await api('/api/model-proxy');
  const ups = table([t('modelProxy.col.upstream'), t('modelProxy.col.protocol'), t('modelProxy.col.url'), 'API key']);
  ups.tbody.append(...r.upstreams.map((u) => el('tr', {}, el('td', { class: 'mono', text: u.name }), el('td', { text: u.protocol }), el('td', { class: 'mono path', text: u.baseUrl }), el('td', { text: u.key ? t('modelProxy.key.set') : t('modelProxy.key.cliLogin') }))));
  const calls = table([t('common.time'), t('common.session'), t('modelProxy.col.model'), t('modelProxy.col.upstream'), t('common.status'), t('common.duration'), 'tokens']);
  calls.tbody.append(...r.recent.map((c) => el('tr', {},
    el('td', { text: fmtTime(c.at) }), el('td', { class: 'mono', text: c.session }), el('td', { class: 'mono', text: c.model || '—' }),
    el('td', { class: 'mono', text: c.tried.length > 1 ? c.tried.join(' → ') : c.upstream || '—' }),
    el('td', { class: c.status >= 400 ? 'error' : '', text: c.error ? `${c.status} ${c.error}` : String(c.status) }),
    el('td', { text: `${c.ms} ms` }), el('td', { text: c.tokens ? fmtTok(c.tokens) : '—' }))));
  ui.body.replaceChildren(
    el('p', { class: 'muted small', text: t('modelProxy.summary', { port: r.port, requests: r.requests, errors: r.errors, fallbacks: r.fallbacks }) }),
    el('h2', { text: t('modelProxy.col.upstream') }), ups.wrap,
    el('h2', { text: t('modelProxy.recent') }), r.recent.length ? calls.wrap : el('p', { class: 'muted', text: t('modelProxy.empty') }),
  );
}

export default {
  id: 'model-proxy',
  get title() { return t('nav.model-proxy'); },
  group: 'analytics',
  role: 'admin',
  needs: '/api/model-proxy',
  mount(root) {
    ui = { h: head(t('nav.model-proxy')), body: el('div') };
    root.append(ui.h, ui.body);
  },
  load: () => load(),
};
