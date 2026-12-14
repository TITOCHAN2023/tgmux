// 模型代理: status of the local model proxy (src/proxy/), upstreams and recent calls.
import { api, el, head, table, fmtTime, fmtTok, has, unavailable } from '../core.js';

let ui;

async function load() {
  if (!has('/api/model-proxy')) return ui.body.replaceChildren(unavailable('模型代理', '/api/model-proxy'));
  const r = await api('/api/model-proxy');
  const ups = table(['上游', '協定', '網址', 'API key']);
  ups.tbody.append(...r.upstreams.map((u) => el('tr', {}, el('td', { class: 'mono', text: u.name }), el('td', { text: u.protocol }), el('td', { class: 'mono path', text: u.baseUrl }), el('td', { text: u.key ? '已設定（加密）' : '沿用 CLI 的登入' }))));
  const calls = table(['時間', '會話', '模型', '上游', '狀態', '耗時', 'tokens']);
  calls.tbody.append(...r.recent.map((c) => el('tr', {},
    el('td', { text: fmtTime(c.at) }), el('td', { class: 'mono', text: c.session }), el('td', { class: 'mono', text: c.model || '—' }),
    el('td', { class: 'mono', text: c.tried.length > 1 ? c.tried.join(' → ') : c.upstream || '—' }),
    el('td', { class: c.status >= 400 ? 'error' : '', text: c.error ? `${c.status} ${c.error}` : String(c.status) }),
    el('td', { text: `${c.ms} ms` }), el('td', { text: c.tokens ? fmtTok(c.tokens) : '—' }))));
  ui.body.replaceChildren(
    el('p', { class: 'muted small', text: `127.0.0.1:${r.port} · 請求 ${r.requests} · 錯誤 ${r.errors} · 改用備援 ${r.fallbacks}。只有 agents.<id>.options.modelProxy 打開的 agent 會走代理；API key 用 tgmux model-proxy key set <上游> 存。` }),
    el('h2', { text: '上游' }), ups.wrap,
    el('h2', { text: '最近的呼叫' }), r.recent.length ? calls.wrap : el('p', { class: 'muted', text: '還沒有呼叫。' }),
  );
}

export default {
  id: 'model-proxy',
  title: '模型代理',
  group: '分析',
  role: 'admin',
  mount(root) {
    ui = { h: head('模型代理'), body: el('div') };
    root.append(ui.h, ui.body);
  },
  load: () => load(),
};
