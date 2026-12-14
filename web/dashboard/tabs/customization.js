// 自訂 (botmux #/customization): override built-in prompts / skills, snapshots + rollback,
// export / import a bundle. Backend: package C, /api/customization (docs/dashboard-api.md).
import { api, el, head, act, toast, fmtTime, can, has, unavailable } from '../core.js';
import { t } from '../i18n.js';

let ui;

function item(it) {
  const ta = el('textarea', { rows: 8, class: 'mono', value: it.value ?? it.default, disabled: !can.admin() });
  return el('details', { class: 'box' },
    el('summary', {}, el('span', { text: it.label }), el('span', { class: 'muted small', text: ` ${it.kind === 'skill' ? 'Skill' : t('customization.kind.prompt')} · ${it.key}` }), it.overridden ? el('span', { class: 'tag', text: t('customization.modified') }) : null),
    ta,
    el('div', { class: 'buttons' },
      el('button', { class: 'primary', text: t('common.save'), disabled: !can.admin(), onclick: async () => (await act(() => api(`/api/customization/${encodeURIComponent(it.key)}`, { method: 'POST', body: { value: ta.value } }), t('customization.saved')), load()) }),
      it.overridden ? el('button', { text: t('customization.reset'), disabled: !can.admin(), onclick: async () => (await act(() => api(`/api/customization/${encodeURIComponent(it.key)}`, { method: 'POST', body: { value: null } }), t('customization.restored')), load()) }) : null,
    ),
  );
}

async function load() {
  if (!has('/api/customization')) return ui.body.replaceChildren(unavailable(t('customization.heading'), '/api/customization'));
  const r = await api('/api/customization');
  const file = el('input', { type: 'file', accept: 'application/json' });
  ui.body.replaceChildren(
    el('div', { class: 'buttons' },
      el('button', { text: t('customization.export'), onclick: async () => {
        const b = await act(() => api('/api/customization/export'));
        if (!b) return;
        const a = el('a', { href: URL.createObjectURL(new Blob([JSON.stringify(b, null, 2)], { type: 'application/json' })), download: 'tgmux-customization.json' });
        a.click();
      } }),
      can.admin() ? file : null,
      can.admin() ? el('button', { text: t('customization.import'), onclick: async () => {
        const f = file.files?.[0];
        if (!f) return toast(t('customization.pickFile'), 'error');
        let bundle;
        try {
          bundle = JSON.parse(await f.text());
        } catch {
          return toast(t('customization.badJson'), 'error');
        }
        if (await act(() => api('/api/customization/import', { method: 'POST', body: { bundle } }), t('customization.imported'))) load();
      } }) : null,
      can.admin() ? el('button', { class: 'danger', text: t('customization.resetAll'), onclick: async () => confirm(t('customization.resetAllConfirm')) && (await act(() => api('/api/customization/reset-all', { method: 'POST' }), t('customization.restored')), load()) }) : null,
    ),
    el('p', { class: 'muted small', text: t('customization.note') }),
    ...r.items.map(item),
    el('h2', { text: t('customization.snapshots') }),
    r.snapshots.length
      ? el('ul', { class: 'plain' }, ...r.snapshots.map((s) => el('li', {}, `${fmtTime(s.at)}${s.by ? ` · ${s.by}` : ''}${s.note ? ` · ${s.note}` : ''} `, can.admin() ? el('button', { class: 'link', text: t('customization.rollback'), onclick: async () => confirm(t('customization.rollbackConfirm')) && (await act(() => api('/api/customization/rollback', { method: 'POST', body: { snapshot: s.id } }), t('customization.rolledBack')), load()) }) : null)))
      : el('p', { class: 'muted small', text: t('customization.noSnapshots') }),
  );
  ui.h.meta.textContent = t('customization.meta', { n: r.items.filter((x) => x.overridden).length, total: r.items.length });
}

export default {
  id: 'customization',
  get title() { return t('nav.customization'); },
  group: 'staff',
  role: 'admin',
  mount(root) {
    ui = { h: head(t('customization.heading')), body: el('div') };
    root.append(ui.h, ui.body);
  },
  load: () => load(),
};
