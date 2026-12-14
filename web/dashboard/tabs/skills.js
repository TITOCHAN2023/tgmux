// Skill (botmux #/skills): install from git / a host directory, enable, remove.
// Backend: package C, /api/skills (docs/dashboard-api.md).
import { api, el, head, table, act, fmtTime, can, has, unavailable, field } from '../core.js';

let ui;

async function load() {
  if (!has('/api/skills')) return ui.body.replaceChildren(unavailable('Skill 管理', '/api/skills'));
  const r = await api('/api/skills');
  const t = table(['名稱', '來源', '適用 agent', '安裝', '狀態', '']);
  t.tbody.append(
    ...r.skills.map((s) =>
      el('tr', {},
        el('td', {}, el('div', { class: 'mono', text: s.name }), s.description ? el('div', { class: 'muted small', text: s.description }) : null),
        el('td', { class: 'mono path', text: s.source.kind === 'git' ? `${s.source.url}${s.source.ref ? `@${s.source.ref}` : ''}` : s.source.path }),
        el('td', { text: (s.agents || []).join('、') || '全部' }),
        el('td', { text: fmtTime(s.installedAt) }),
        el('td', { text: s.enabled ? '啟用' : '停用' }),
        el('td', { class: 'actions' },
          el('button', { class: 'link', text: s.enabled ? '停用' : '啟用', disabled: !can.admin(), onclick: async () => (await act(() => api(`/api/skills/${encodeURIComponent(s.name)}/toggle`, { method: 'POST', body: { enabled: !s.enabled } })), load()) }),
          s.source.kind === 'git' ? el('button', { class: 'link', text: '更新', disabled: !can.admin(), onclick: async () => (await act(() => api(`/api/skills/${encodeURIComponent(s.name)}/update`, { method: 'POST' }), '已更新'), load()) }) : null,
          el('button', { class: 'link danger', text: '移除', disabled: !can.admin(), onclick: async () => confirm(`移除 ${s.name}？`) && (await act(() => api(`/api/skills/${encodeURIComponent(s.name)}/remove`, { method: 'POST' }), '已移除'), load()) }),
        ),
      ),
    ),
  );
  const kind = el('select', {}, el('option', { value: 'git', text: 'Git 網址' }), el('option', { value: 'dir', text: '主機目錄' }));
  const src = el('input', { placeholder: 'https://github.com/org/skill.git 或 /abs/path', size: 48 });
  const ref = el('input', { placeholder: '分支 / tag（選填）', size: 16 });
  ui.body.replaceChildren(...[
    can.admin() ? el('div', { class: 'box' }, el('h2', { text: '安裝 Skill' }), el('div', { class: 'grid2' }, field('來源', kind), field('位置', src), field('版本', ref)), el('div', { class: 'buttons' }, el('button', { class: 'primary', text: '安裝', onclick: async () => {
      const source = kind.value === 'git' ? { kind: 'git', url: src.value.trim(), ...(ref.value.trim() ? { ref: ref.value.trim() } : {}) } : { kind: 'dir', path: src.value.trim() };
      if (await act(() => api('/api/skills/install', { method: 'POST', body: { source } }), '已安裝')) load();
    } }))) : null,
    r.skills.length ? t.wrap : el('p', { class: 'muted', text: '還沒有安裝 Skill。' }),
  ].filter(Boolean));
  ui.h.meta.textContent = `${r.skills.length} 個`;
}

export default {
  id: 'skills',
  title: 'Skill',
  group: '數位員工',
  role: 'admin',
  mount(root) {
    ui = { h: head('Skill'), body: el('div') };
    root.append(ui.h, ui.body);
  },
  load: () => load(),
};
