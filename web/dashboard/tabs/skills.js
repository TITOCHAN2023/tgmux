// Skill (botmux #/skills): install from git / a host directory, enable, remove.
// Backend: package C, /api/skills (docs/dashboard-api.md).
import { api, el, head, table, act, fmtTime, can, has, unavailable, field } from '../core.js';
import { t } from '../i18n.js';

let ui;

async function load() {
  if (!has('/api/skills')) return ui.body.replaceChildren(unavailable(t('skills.manage'), '/api/skills'));
  const r = await api('/api/skills');
  const tbl = table([t('common.name'), t('common.source'), t('skills.col.agents'), t('skills.col.installed'), t('common.status'), '']);
  tbl.tbody.append(
    ...r.skills.map((s) =>
      el('tr', {},
        el('td', {}, el('div', { class: 'mono', text: s.name }), s.description ? el('div', { class: 'muted small', text: s.description }) : null),
        el('td', { class: 'mono path', text: s.source.kind === 'git' ? `${s.source.url}${s.source.ref ? `@${s.source.ref}` : ''}` : s.source.path }),
        el('td', { text: (s.agents || []).join(t('skills.listSep')) || t('common.all') }),
        el('td', { text: fmtTime(s.installedAt) }),
        el('td', { text: s.enabled ? t('skills.state.enabled') : t('skills.state.disabled') }),
        el('td', { class: 'actions' },
          el('button', { class: 'link', text: s.enabled ? t('common.disable') : t('common.enable'), disabled: !can.admin(), onclick: async () => (await act(() => api(`/api/skills/${encodeURIComponent(s.name)}/toggle`, { method: 'POST', body: { enabled: !s.enabled } })), load()) }),
          s.source.kind === 'git' ? el('button', { class: 'link', text: t('common.update'), disabled: !can.admin(), onclick: async () => (await act(() => api(`/api/skills/${encodeURIComponent(s.name)}/update`, { method: 'POST' }), t('skills.updated')), load()) }) : null,
          el('button', { class: 'link danger', text: t('skills.remove'), disabled: !can.admin(), onclick: async () => confirm(t('skills.removeConfirm', { name: s.name })) && (await act(() => api(`/api/skills/${encodeURIComponent(s.name)}/remove`, { method: 'POST' }), t('skills.removed')), load()) }),
        ),
      ),
    ),
  );
  const kind = el('select', {}, el('option', { value: 'git', text: t('skills.kind.git') }), el('option', { value: 'dir', text: t('skills.kind.dir') }));
  const src = el('input', { placeholder: t('skills.src.placeholder'), size: 48 });
  const ref = el('input', { placeholder: t('skills.ref.placeholder'), size: 16 });
  ui.body.replaceChildren(...[
    can.admin() ? el('div', { class: 'box' }, el('h2', { text: t('skills.installTitle') }), el('div', { class: 'grid2' }, field(t('common.source'), kind), field(t('skills.field.location'), src), field(t('skills.field.version'), ref)), el('div', { class: 'buttons' }, el('button', { class: 'primary', text: t('common.install'), onclick: async () => {
      const source = kind.value === 'git' ? { kind: 'git', url: src.value.trim(), ...(ref.value.trim() ? { ref: ref.value.trim() } : {}) } : { kind: 'dir', path: src.value.trim() };
      if (await act(() => api('/api/skills/install', { method: 'POST', body: { source } }), t('skills.installed'))) load();
    } }))) : null,
    r.skills.length ? tbl.wrap : el('p', { class: 'muted', text: t('skills.empty') }),
  ].filter(Boolean));
  ui.h.meta.textContent = t('skills.count', { n: r.skills.length });
}

export default {
  id: 'skills',
  get title() { return t('nav.skills'); },
  group: 'staff',
  role: 'admin',
  mount(root) {
    ui = { h: head('Skill'), body: el('div') };
    root.append(ui.h, ui.body);
  },
  load: () => load(),
};
