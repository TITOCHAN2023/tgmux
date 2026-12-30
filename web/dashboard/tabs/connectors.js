// 接入點 (botmux #/webhook): webhook / trigger endpoints and their call logs.
// Backend: package C, /api/connectors (docs/dashboard-api.md).
import { api, el, head, table, where, chatPicker, toast, act, fmtTime, fmtDur, can, has, unavailable, field, copyText } from '../core.js';
import { t } from '../i18n.js';

let ui;

function showSecret(s, path = '') {
  // The address to hand out, complete: webhook paths carry the secret.
  const url = path.includes('<token>') ? location.origin + path.replace('<token>', s) : '';
  ui.secret.replaceChildren(el('div', { class: 'box' }, el('p', { text: t('connectors.secret.showOnce') }), el('code', { class: 'secret', text: url || s }), path && !url ? el('p', { class: 'muted small', text: `${t('connectors.secret.url')} ${location.origin}${path}` }) : null, el('div', { class: 'buttons' }, el('button', { text: t('connectors.secret.copy'), onclick: () => copyText(url || s) }), el('button', { text: t('connectors.secret.saved'), onclick: () => ui.secret.replaceChildren() }))));
}

async function logs(c) {
  const r = await api(`/api/connectors/${c.id}/logs`);
  const tbl = table([t('common.time'), t('common.status'), t('common.duration'), t('common.source'), t('connectors.col.summary')]);
  tbl.tbody.append(...r.logs.map((l) => el('tr', {}, el('td', { text: fmtTime(l.at) }), el('td', { class: l.status >= 400 ? 'error' : '', text: String(l.status) }), el('td', { text: fmtDur(l.ms) }), el('td', { class: 'mono', text: l.remote || '' }), el('td', { class: 'path', text: l.summary || '' }))));
  ui.logs.replaceChildren(el('div', { class: 'box' }, el('div', { class: 'head' }, el('h2', { text: t('connectors.logs.title', { name: c.name }) }), el('button', { class: 'link', text: t('common.collapse'), onclick: () => ui.logs.replaceChildren() })), r.logs.length ? tbl.wrap : el('p', { class: 'muted small', text: t('connectors.logs.empty') })));
}

async function load() {
  if (!has('/api/connectors')) return ui.body.replaceChildren(unavailable(t('connectors.title')));
  const r = await api('/api/connectors');
  const tbl = table([t('common.name'), t('common.type'), t('connectors.col.url'), t('connectors.col.target'), t('common.status'), t('connectors.col.secret'), '']);
  tbl.tbody.append(
    ...r.connectors.map((c) =>
      el('tr', {},
        el('td', { text: c.name }),
        el('td', { text: c.kind === 'trigger' ? t('connectors.kind.trigger') : 'Webhook' }),
        el('td', { class: 'mono path', text: location.origin + c.path }),
        el('td', { class: 'mono', text: where(c.target) }),
        el('td', { text: c.enabled ? t('common.enabled') : t('common.disabled') }),
        el('td', { class: 'mono', text: c.secretHint ? `…${c.secretHint}` : '' }),
        el('td', { class: 'actions' },
          el('button', { class: 'link', text: t('connectors.logs'), onclick: () => logs(c) }),
          el('button', { class: 'link', text: c.enabled ? t('common.disable') : t('common.enable'), disabled: !can.owner(), onclick: async () => (await act(() => api(`/api/connectors/${c.id}/toggle`, { method: 'POST', body: { enabled: !c.enabled } })), load()) }),
          el('button', { class: 'link', text: t('connectors.rotate'), disabled: !can.owner(), onclick: async () => {
            if (!confirm(t('connectors.rotateConfirm'))) return;
            const x = await act(() => api(`/api/connectors/${c.id}/rotate`, { method: 'POST' }));
            if (x) showSecret(x.secret, c.path);
          } }),
          el('button', { class: 'link danger', text: t('common.delete'), disabled: !can.admin(), onclick: async () => confirm(t('connectors.deleteConfirm', { name: c.name })) && (await act(() => api(`/api/connectors/${c.id}/delete`, { method: 'POST' })), load()) }),
        ),
      ),
    ),
  );
  const name = el('input', { placeholder: t('connectors.form.namePlaceholder') });
  const kind = el('select', {}, el('option', { value: 'webhook', text: t('connectors.kind.webhookOption') }), el('option', { value: 'trigger', text: t('connectors.kind.triggerOption') }));
  const chat = chatPicker();
  const thread = el('input', { placeholder: t('connectors.form.optional'), inputmode: 'numeric' });
  const prompt = el('textarea', { rows: 2, placeholder: t('connectors.form.promptPlaceholder') });
  ui.body.replaceChildren(...[
    can.owner() ? el('div', { class: 'box' }, el('h2', { text: t('connectors.form.title') }), el('div', { class: 'grid2' }, field(t('common.name'), name), field(t('common.type'), kind), field(t('connectors.col.target'), chat), field(t('connectors.form.threadId'), thread)), field(t('connectors.form.prompt'), prompt), el('div', { class: 'buttons' }, el('button', { class: 'primary', text: t('connectors.form.add'), onclick: async () => {
      const to = chat.read();
      if (!to) return toast(t('common.pickChat'), 'error');
      const body = { name: name.value.trim(), kind: kind.value, target: { ...to, ...(thread.value ? { threadId: Number(thread.value) } : {}) }, ...(prompt.value.trim() ? { prompt: prompt.value.trim() } : {}) };
      const x = await act(() => api('/api/connectors', { method: 'POST', body }));
      if (x) {
        showSecret(x.secret, x.connector.path);
        load();
      }
    } }))) : null,
    r.connectors.length ? tbl.wrap : el('p', { class: 'muted', text: t('connectors.empty') }),
  ].filter(Boolean));
  ui.h.meta.textContent = t('connectors.count', { n: r.connectors.length });
}

export default {
  id: 'connectors',
  get title() {
    return t('nav.connectors');
  },
  group: 'admin',
  role: 'admin',
  mount(root) {
    ui = { h: head(t('connectors.title')), secret: el('div'), logs: el('div'), body: el('div') };
    root.append(ui.h, ui.secret, ui.logs, ui.body);
  },
  load: () => load(),
};
