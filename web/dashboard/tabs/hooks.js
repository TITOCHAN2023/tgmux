// Hooks: run a command or call a URL on daemon events. Backend: package C, /api/hooks.
import { api, el, head, table, act, fmtTime, fmtDur, can, has, unavailable, field } from '../core.js';
import { t } from '../i18n.js';

let ui;

async function load() {
  if (!has('/api/hooks')) return ui.body.replaceChildren(unavailable('Hooks'));
  const r = await api('/api/hooks');
  const tbl = table([t('hooks.col.event'), t('common.type'), t('hooks.col.target'), t('common.status'), t('hooks.col.lastRun'), '']);
  tbl.tbody.append(
    ...r.hooks.map((h) =>
      el('tr', {},
        el('td', {}, el('div', { text: t(`hooks.ev.${h.event}`) }), el('div', { class: 'muted small mono', text: h.event })),
        el('td', { text: h.kind === 'http' ? 'HTTP' : t('hooks.kind.command') }),
        el('td', { class: 'mono path', text: h.target }),
        el('td', { text: h.enabled ? t('hooks.state.enabled') : t('hooks.state.disabled') }),
        el('td', { class: h.lastRun && !h.lastRun.ok ? 'error' : '', text: h.lastRun ? `${fmtTime(h.lastRun.at)} · ${h.lastRun.ok ? t('hooks.run.ok') : h.lastRun.error ? t('hooks.run.failedWith', { error: h.lastRun.error }) : t('common.failed')} · ${fmtDur(h.lastRun.ms)}` : '—' }),
        el('td', { class: 'actions' },
          el('button', { class: 'link', text: t('hooks.test'), disabled: !can.owner(), onclick: async () => (await act(() => api(`/api/hooks/${h.id}/test`, { method: 'POST' }), (x) => (x.ok ? t('hooks.testOk') : t('hooks.testFailed', { error: x.error || '' }))), load()) }),
          el('button', { class: 'link', text: h.enabled ? t('common.disable') : t('common.enable'), disabled: !can.owner(), onclick: async () => (await act(() => api(`/api/hooks/${h.id}/update`, { method: 'POST', body: { enabled: !h.enabled } })), load()) }),
          el('button', { class: 'link danger', text: t('common.delete'), disabled: !can.owner(), onclick: async () => confirm(t('hooks.deleteConfirm')) && (await act(() => api(`/api/hooks/${h.id}/delete`, { method: 'POST' })), load()) }),
        ),
      ),
    ),
  );
  const event = el('select', {}, ...r.events.map((e) => el('option', { value: e, text: `${t(`hooks.ev.${e}`)} (${e})`, selected: e === 'session.requires_attention' })));
  const kind = el('select', {}, el('option', { value: 'command', text: t('hooks.kind.commandHost') }), el('option', { value: 'http', text: 'HTTP POST' }));
  const target = el('input', { placeholder: t('hooks.target.placeholder'), size: 48 });
  ui.body.replaceChildren(...[
    can.owner() ? el('div', { class: 'box' }, el('h2', { text: t('hooks.addTitle') }), el('div', { class: 'grid2' }, field(t('hooks.col.event'), event), field(t('common.type'), kind), field(t('hooks.col.target'), target)), el('div', { class: 'buttons' }, el('button', { class: 'primary', text: t('hooks.add'), onclick: async () => (await act(() => api('/api/hooks', { method: 'POST', body: { event: event.value, kind: kind.value, target: target.value.trim(), enabled: true } }), t('hooks.added'))) && load() }))) : el('p', { class: 'muted small', text: t('forms.ownerOnly') }),
    r.hooks.length ? tbl.wrap : el('p', { class: 'muted', text: t('hooks.emptyHelp') }),
  ].filter(Boolean));
  ui.h.meta.textContent = t('hooks.count', { n: r.hooks.length });
}

export default {
  id: 'hooks',
  get title() { return t('nav.hooks'); },
  group: 'staff',
  role: 'admin',
  mount(root) {
    ui = { h: head('Hooks'), body: el('div') };
    root.append(ui.h, ui.body);
  },
  load: () => load(),
};
