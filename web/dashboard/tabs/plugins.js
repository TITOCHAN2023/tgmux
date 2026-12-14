// 插件 (botmux #/plugins): installed plugins, scopes, host services, install / remove.
// Backend: src/plugins/wiring.ts, /api/plugins (docs/dashboard-api.md).
import { api, el, head, table, act, fmtTime, fmtAgo, can, has, unavailable, field } from '../core.js';
import { t } from '../i18n.js';

let ui;
const SVC = () => ({
  running: t('common.running'),
  starting: t('plugins.svc.starting'),
  backoff: t('plugins.svc.backoff'),
  failed: t('plugins.svc.failed'),
  exited: t('plugins.svc.exited'),
  stopped: t('plugins.svc.stopped'),
});

function scopeCell(p, bots, reload) {
  const all = el('label', { class: 'small' },
    el('input', { type: 'checkbox', checked: p.enabled, disabled: !can.admin(), onchange: async (e) => (await act(() => api(`/api/plugins/${encodeURIComponent(p.id)}/enable`, { method: 'POST', body: { enabled: e.target.checked } }), e.target.checked ? t('plugins.scope.enabledAll') : t('common.disabled')), reload()) }),
    ` ${t('plugins.scope.allBots')}`);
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
    el('h2', { text: t('plugins.logs.title', { id: p.id }) }),
    el('pre', { class: 'scroll small', text: `── stdout\n${r.out.join('\n') || t('plugins.logs.empty')}\n── stderr\n${r.err.join('\n') || t('plugins.logs.empty')}` }),
  );
  ui.logs.hidden = false;
}

function serviceCell(p, reload) {
  if (!p.service) return el('td', { class: 'muted', text: '—' });
  const s = p.service;
  const svc = (action) => async () => (await act(() => api(`/api/plugins/${encodeURIComponent(p.id)}/service`, { method: 'POST', body: { action } }), t('plugins.svc.sent'))) && reload();
  const up = ['running', 'starting', 'backoff'].includes(s.state);
  return el('td', {},
    el('div', { class: s.state === 'failed' ? 'error' : '', text: `${SVC()[s.state] || s.state}${s.port ? ` · :${s.port}` : ''}${s.startedAt ? ` · ${t('plugins.svc.startedAgo', { ago: fmtAgo(s.startedAt) })}` : ''}${s.restarts ? ` · ${t('plugins.svc.restarts', { n: s.restarts })}` : ''}` }),
    el('div', { class: 'muted small', text: s.mode === 'auto' ? t('plugins.svc.modeAuto') : t('plugins.svc.modeManual') }),
    el('div', { class: 'actions' },
      up ? el('button', { class: 'link', text: t('plugins.svc.stop'), disabled: !can.admin(), onclick: svc('stop') }) : el('button', { class: 'link', text: t('plugins.svc.start'), disabled: !can.admin(), onclick: svc('start') }),
      el('button', { class: 'link', text: t('plugins.svc.restart'), disabled: !can.admin() || !up, onclick: svc('restart') }),
      el('button', { class: 'link', text: t('plugins.svc.logs'), onclick: () => showLogs(p) }),
    ),
  );
}

async function load() {
  if (!has('/api/plugins')) return ui.body.replaceChildren(unavailable(t('plugins.manage'), '/api/plugins'));
  const r = await api('/api/plugins');
  const tbl = table([t('plugins.col.plugin'), t('plugins.col.capabilities'), t('plugins.col.scope'), 'Host service', t('common.install'), '']);
  tbl.tbody.append(
    ...r.plugins.map((p) =>
      el('tr', {},
        el('td', {},
          el('div', {}, el('span', { class: 'mono', text: p.id }), el('span', { class: 'tag', text: p.version }), p.linked ? el('span', { class: 'tag', text: 'link' }) : null, p.broken ? el('span', { class: 'tag error', text: t('plugins.broken') }) : null),
          p.displayName && p.displayName !== p.id ? el('div', { text: p.displayName }) : null,
          p.description ? el('div', { class: 'muted small', text: p.description }) : null,
          p.dependencies.length ? el('div', { class: 'muted small', text: t('plugins.dependencies', { list: p.dependencies.join(t('plugins.listSep')) }) }) : null,
        ),
        el('td', {},
          ...p.capabilities.map((c) => el('span', { class: 'tag', text: c })),
          p.commands.length ? el('div', { class: 'muted small mono', text: p.commands.map((c) => c.name).join(' ') }) : null,
          p.skills.length ? el('div', { class: 'muted small', text: p.skills.map((s) => s.name).join(t('plugins.listSep')) }) : null,
        ),
        scopeCell(p, r.bots, load),
        serviceCell(p, load),
        el('td', { class: 'small', title: p.source, text: fmtTime(p.updatedAt || p.installedAt) }),
        el('td', { class: 'actions' },
          can.owner() ? el('button', { class: 'link danger', text: t('plugins.uninstall'), onclick: async () => confirm(t('plugins.uninstallConfirm', { id: p.id })) && (await act(() => api(`/api/plugins/${encodeURIComponent(p.id)}/remove`, { method: 'POST' }), t('plugins.uninstalled'))) && load() }) : null,
        ),
      ),
    ),
  );
  const src = el('input', { placeholder: t('plugins.install.sourcePlaceholder'), size: 56 });
  const link = el('input', { type: 'checkbox' });
  ui.body.replaceChildren(...[
    can.owner()
      ? el('div', { class: 'box' },
          el('h2', { text: t('plugins.install.title') }),
          el('p', { class: 'muted small', text: t('plugins.install.note') }),
          el('div', { class: 'grid2' }, field(t('common.source'), src), field(t('plugins.install.devMode'), el('label', { class: 'small' }, link, ` ${t('plugins.install.link')}`))),
          el('div', { class: 'buttons' }, el('button', { class: 'primary', text: t('common.install'), onclick: async () => (await act(() => api('/api/plugins/install', { method: 'POST', body: { source: src.value.trim(), link: link.checked } }), (x) => t('plugins.installed', { id: x.id, version: x.version }))) && load() })))
      : null,
    r.plugins.length ? tbl.wrap : el('p', { class: 'muted', text: t('plugins.empty') }),
    el('p', { class: 'muted small', text: t('plugins.reloadNote') }),
    ui.logs,
  ].filter(Boolean));
  ui.h.meta.textContent = t('plugins.count', { n: r.plugins.length });
}

export default {
  id: 'plugins',
  get title() {
    return t('nav.plugins');
  },
  group: 'staff',
  role: 'admin',
  mount(root) {
    ui = { h: head(t('plugins.title')), body: el('div'), logs: el('div', { class: 'box', hidden: true }) };
    root.append(ui.h, ui.body);
  },
  load: () => load(),
};
