// 插件 (botmux #/plugins): installed plugins, scopes, host services, install / remove.
// Backend: src/plugins/wiring.ts, /api/plugins (docs/dashboard-api.md).
import { api, el, head, table, act, fmtTime, fmtAgo, can, has, unavailable, field } from '../core.js';

let ui;
const SVC = { running: '執行中', starting: '啟動中', backoff: '等待重啟', failed: '多次崩潰，已停止重試', exited: '已結束', stopped: '未啟動' };

function scopeCell(p, bots, reload) {
  const all = el('label', { class: 'small' },
    el('input', { type: 'checkbox', checked: p.enabled, disabled: !can.admin(), onchange: async (e) => (await act(() => api(`/api/plugins/${encodeURIComponent(p.id)}/enable`, { method: 'POST', body: { enabled: e.target.checked } }), e.target.checked ? '已對所有 bot 啟用' : '已停用'), reload()) }),
    ' 所有 bot');
  const per = bots.length > 1 && !p.enabled
    ? bots.map((b) => el('label', { class: 'small', style: 'margin-left:8px' },
        el('input', { type: 'checkbox', checked: p.bots.includes(b), disabled: !can.admin(), onchange: async (e) => (await act(() => api(`/api/plugins/${encodeURIComponent(p.id)}/enable`, { method: 'POST', body: { enabled: e.target.checked, bot: b } })), reload()) }),
        ` ${b}`))
    : [];
  return el('td', {}, all, ...per);
}

async function showLogs(p) {
  const r = await act(() => api(`/api/plugins/${encodeURIComponent(p.id)}/logs`));
  if (!r) return;
  ui.logs.replaceChildren(
    el('h2', { text: `${p.id} 服務日誌` }),
    el('pre', { class: 'scroll small', text: `── stdout\n${r.out.join('\n') || '（空）'}\n── stderr\n${r.err.join('\n') || '（空）'}` }),
  );
  ui.logs.hidden = false;
}

function serviceCell(p, reload) {
  if (!p.service) return el('td', { class: 'muted', text: '—' });
  const s = p.service;
  const svc = (action) => async () => (await act(() => api(`/api/plugins/${encodeURIComponent(p.id)}/service`, { method: 'POST', body: { action } }), '已送出')) && reload();
  const up = ['running', 'starting', 'backoff'].includes(s.state);
  return el('td', {},
    el('div', { class: s.state === 'failed' ? 'error' : '', text: `${SVC[s.state] || s.state}${s.port ? ` · :${s.port}` : ''}${s.startedAt ? ` · ${fmtAgo(s.startedAt)}啟動` : ''}${s.restarts ? ` · 重啟 ${s.restarts}` : ''}` }),
    el('div', { class: 'muted small', text: s.mode === 'auto' ? '自動啟動' : '手動啟動' }),
    el('div', { class: 'actions' },
      up ? el('button', { class: 'link', text: '停止', disabled: !can.admin(), onclick: svc('stop') }) : el('button', { class: 'link', text: '啟動', disabled: !can.admin(), onclick: svc('start') }),
      el('button', { class: 'link', text: '重啟', disabled: !can.admin() || !up, onclick: svc('restart') }),
      el('button', { class: 'link', text: '日誌', onclick: () => showLogs(p) }),
    ),
  );
}

async function load() {
  if (!has('/api/plugins')) return ui.body.replaceChildren(unavailable('插件管理', '/api/plugins'));
  const r = await api('/api/plugins');
  const t = table(['插件', '能力', '啟用範圍', 'Host service', '安裝', '']);
  t.tbody.append(
    ...r.plugins.map((p) =>
      el('tr', {},
        el('td', {},
          el('div', {}, el('span', { class: 'mono', text: p.id }), el('span', { class: 'tag', text: p.version }), p.linked ? el('span', { class: 'tag', text: 'link' }) : null, p.broken ? el('span', { class: 'tag error', text: '損壞' }) : null),
          p.displayName && p.displayName !== p.id ? el('div', { text: p.displayName }) : null,
          p.description ? el('div', { class: 'muted small', text: p.description }) : null,
          p.dependencies.length ? el('div', { class: 'muted small', text: `依賴：${p.dependencies.join('、')}` }) : null,
        ),
        el('td', {},
          ...p.capabilities.map((c) => el('span', { class: 'tag', text: c })),
          p.commands.length ? el('div', { class: 'muted small mono', text: p.commands.map((c) => c.name).join(' ') }) : null,
          p.skills.length ? el('div', { class: 'muted small', text: p.skills.map((s) => s.name).join('、') }) : null,
        ),
        scopeCell(p, r.bots, load),
        serviceCell(p, load),
        el('td', { class: 'small', title: p.source, text: fmtTime(p.updatedAt || p.installedAt) }),
        el('td', { class: 'actions' },
          can.owner() ? el('button', { class: 'link danger', text: '解除安裝', onclick: async () => confirm(`解除安裝 ${p.id}？會刪除它的設定與日誌。`) && (await act(() => api(`/api/plugins/${encodeURIComponent(p.id)}/remove`, { method: 'POST' }), '已解除安裝')) && load() }) : null,
        ),
      ),
    ),
  );
  const src = el('input', { placeholder: '/abs/path/to/plugin、/abs/plugin.tgz 或 npm 套件名稱@版本', size: 56 });
  const link = el('input', { type: 'checkbox' });
  ui.body.replaceChildren(...[
    can.owner()
      ? el('div', { class: 'box' },
          el('h2', { text: '安裝插件' }),
          el('p', { class: 'muted small', text: '安裝只會檢查 manifest 並複製檔案，不會執行插件程式碼或啟動服務；裝好後再選擇對哪些 bot 啟用。安裝第三方插件等於信任它的作者。' }),
          el('div', { class: 'grid2' }, field('來源', src), field('開發模式', el('label', { class: 'small' }, link, ' 連結本機目錄（--link）'))),
          el('div', { class: 'buttons' }, el('button', { class: 'primary', text: '安裝', onclick: async () => (await act(() => api('/api/plugins/install', { method: 'POST', body: { source: src.value.trim(), link: link.checked } }), (x) => `已安裝 ${x.id} ${x.version}`)) && load() })))
      : null,
    r.plugins.length ? t.wrap : el('p', { class: 'muted', text: '還沒有安裝插件。也可以在主機上執行 tgmux plugin install <目錄|.tgz|npm 套件>。' }),
    el('p', { class: 'muted small', text: '啟用、停用或更新後，新開的會話才會載入插件的 skill 與 MCP；插件指令（Telegram /指令）下一則訊息就生效。' }),
    ui.logs,
  ].filter(Boolean));
  ui.h.meta.textContent = `${r.plugins.length} 個`;
}

export default {
  id: 'plugins',
  title: '插件',
  group: '數位員工',
  role: 'admin',
  mount(root) {
    ui = { h: head('插件'), body: el('div'), logs: el('div', { class: 'box', hidden: true }) };
    root.append(ui.h, ui.body);
  },
  load: () => load(),
};
