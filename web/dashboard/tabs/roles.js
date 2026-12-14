// 角色 (botmux #/roles): persona per bot (default) and per chat (override), append / replace,
// versions with rollback. Backend: package B, /api/roles (docs/dashboard-api.md).
import { api, el, head, table, act, toast, fmtTime, can, has, unavailable, field } from '../core.js';

let ui;

function editor(role, bots, done) {
  const bot = el('select', { disabled: !!role }, ...bots.map((b) => el('option', { value: b, text: b, selected: role?.scope.bot === b })));
  const chat = el('input', { value: role?.scope.chatId ?? '', placeholder: '留空 = 這個 bot 的預設角色', disabled: !!role, inputmode: 'numeric' });
  const mode = el('select', {}, el('option', { value: 'append', text: '附加在內建提示之後', selected: role?.mode !== 'replace' }), el('option', { value: 'replace', text: '取代內建人設', selected: role?.mode === 'replace' }));
  const text = el('textarea', { rows: 10, value: role?.text ?? '', maxlength: 20000 });
  const box = el('div', { class: 'box' },
    el('h2', { text: role ? `編輯角色 ${role.scope.bot}${role.scope.chatId ? ` · ${role.scope.chatId}` : ''}` : '新增角色' }),
    el('div', { class: 'grid2' }, field('Bot', bot), field('聊天 ID', chat), field('方式', mode)),
    field('角色內容', text, '新會話開始時生效；每次儲存都會留下一個版本。'),
    el('div', { class: 'buttons' },
      el('button', { class: 'primary', text: '儲存', disabled: !can.admin(), onclick: async () => {
        const body = { bot: bot.value, mode: mode.value, text: text.value, ...(chat.value.trim() ? { chatId: Number(chat.value) } : {}) };
        const r = await act(() => api(role ? `/api/roles/${role.id}` : '/api/roles', { method: 'POST', body }), '已儲存');
        if (r) done();
      } }),
      el('button', { text: '取消', onclick: () => box.remove() }),
    ),
  );
  return box;
}

async function versions(role) {
  const r = await api(`/api/roles/${role.id}/versions`);
  ui.side.replaceChildren(
    el('div', { class: 'box' },
      el('h2', { text: `版本 · ${role.scope.bot}${role.scope.chatId ? ` · ${role.scope.chatId}` : ''}` }),
      ...r.versions.map((v) =>
        el('details', {},
          el('summary', {}, `v${v.version} · ${fmtTime(v.at)}${v.by ? ` · ${v.by}` : ''}${v.version === role.version ? '（目前）' : ''} `,
            v.version !== role.version && can.admin() ? el('button', { class: 'link', text: '回復到這版', onclick: async () => (await act(() => api(`/api/roles/${role.id}/rollback`, { method: 'POST', body: { version: v.version } }), '已回復'), load()) }) : null),
          el('pre', { class: 'block', text: v.text }),
        ),
      ),
    ),
  );
}

async function load() {
  if (!has('/api/roles')) return ui.body.replaceChildren(unavailable('角色管理', '/api/roles'));
  const [r, b] = await Promise.all([api('/api/roles'), api('/api/bots')]);
  const bots = b.bots.map((x) => x.name);
  const t = table(['Bot', '範圍', '方式', '內容', '版本', '更新', '']);
  t.tbody.append(
    ...r.roles.map((role) =>
      el('tr', {},
        el('td', { class: 'mono', text: role.scope.bot }),
        el('td', { text: role.scope.chatId ? `聊天 ${role.scope.chatId}` : '預設' }),
        el('td', { text: role.mode === 'replace' ? '取代' : '附加' }),
        el('td', { class: 'path', text: role.text.length > 120 ? role.text.slice(0, 120) + '…' : role.text }),
        el('td', { text: `v${role.version}` }),
        el('td', { text: fmtTime(role.updatedAt) }),
        el('td', { class: 'actions' },
          el('button', { class: 'link', text: '編輯', disabled: !can.admin(), onclick: () => ui.edit.replaceChildren(editor(role, bots, load)) }),
          el('button', { class: 'link', text: '版本', onclick: () => versions(role) }),
          el('button', { class: 'link danger', text: '刪除', disabled: !can.admin(), onclick: async () => confirm('刪除這個角色？（版本紀錄保留）') && (await act(() => api(`/api/roles/${role.id}/delete`, { method: 'POST' }), '已刪除'), load()) }),
        ),
      ),
    ),
  );
  ui.newBtn.onclick = () => ui.edit.replaceChildren(editor(null, bots, load));
  ui.body.replaceChildren(r.roles.length ? t.wrap : el('p', { class: 'muted', text: '還沒有角色。' }));
  ui.h.meta.textContent = `${r.roles.length} 個`;
}

export default {
  id: 'roles',
  title: '角色',
  group: '數位員工',
  role: 'admin',
  mount(root) {
    ui = { newBtn: el('button', { class: 'link', text: '新增角色' }), edit: el('div'), body: el('div'), side: el('div') };
    ui.h = head('角色', ui.newBtn);
    root.append(ui.h, ui.edit, ui.body, ui.side);
  },
  load: () => load(),
};
