// 角色 (botmux #/roles): persona per bot (default) and per chat (override), append / replace,
// versions with rollback. Backend: package B, /api/roles (docs/dashboard-api.md).
import { api, el, head, table, chatName, chatPicker, act, toast, fmtTime, can, has, unavailable, field } from '../core.js';
import { t } from '../i18n.js';

let ui;
const TEMPLATES = ['reviewer', 'researcher', 'writer', 'ops'];

function editor(role, bots, done) {
  const bot = el('select', { disabled: !!role }, ...bots.map((b) => el('option', { value: b, text: b, selected: role?.scope.bot === b })));
  const chat = chatPicker({ value: role?.scope, empty: t('roles.form.chatPlaceholder'), change: (v) => v && (bot.value = v.bot) });
  chat.disable(!!role);
  const mode = el('select', {}, el('option', { value: 'append', text: t('roles.mode.appendOption'), selected: role?.mode !== 'replace' }), el('option', { value: 'replace', text: t('roles.mode.replaceOption'), selected: role?.mode === 'replace' }));
  const text = el('textarea', { rows: 10, value: role?.text ?? '', maxlength: 20000 });
  const box = el('div', { class: 'box' },
    el('h2', { text: role ? (role.scope.chatId ? t('roles.form.editTitleChat', { bot: role.scope.bot, chat: role.scope.chatId }) : t('roles.form.editTitle', { bot: role.scope.bot })) : t('roles.new') }),
    el('div', { class: 'grid2' }, field('Bot', bot), field(t('roles.form.chat'), chat), field(t('roles.col.mode'), mode)),
    role ? null : el('div', { class: 'buttons' }, el('span', { class: 'muted small', text: t('common.templates') }), ...TEMPLATES.map((k) => el('button', { type: 'button', text: t(`roles.tpl.${k}`), onclick: () => ((text.value = t(`roles.tpl.${k}.text`)), text.focus()) }))),
    field(t('roles.form.text'), text, t('roles.form.textHelp')),
    el('div', { class: 'buttons' },
      el('button', { class: 'primary', text: t('common.save'), disabled: !can.admin(), onclick: async () => {
        const body = { bot: bot.value, mode: mode.value, text: text.value, ...(chat.read() ? { chatId: chat.read().chatId } : {}) };
        const r = await act(() => api(role ? `/api/roles/${role.id}` : '/api/roles', { method: 'POST', body }), t('roles.saved'));
        if (r) done();
      } }),
      el('button', { text: t('common.cancel'), onclick: () => box.remove() }),
    ),
  );
  return box;
}

async function versions(role) {
  const r = await api(`/api/roles/${role.id}/versions`);
  ui.side.replaceChildren(
    el('div', { class: 'box' },
      el('h2', { text: role.scope.chatId ? t('roles.versions.titleChat', { bot: role.scope.bot, chat: role.scope.chatId }) : t('roles.versions.title', { bot: role.scope.bot }) }),
      ...r.versions.map((v) =>
        el('details', {},
          el('summary', {}, `v${v.version} · ${fmtTime(v.at)}${v.by ? ` · ${v.by}` : ''}${v.version === role.version ? t('roles.versions.current') : ''} `,
            v.version !== role.version && can.admin() ? el('button', { class: 'link', text: t('roles.versions.rollback'), onclick: async () => (await act(() => api(`/api/roles/${role.id}/rollback`, { method: 'POST', body: { version: v.version } }), t('roles.versions.rolledBack')), load()) }) : null),
          el('pre', { class: 'block', text: v.text }),
        ),
      ),
    ),
  );
}

async function load() {
  if (!has('/api/roles')) return ui.body.replaceChildren(unavailable(t('roles.manage')));
  const [r, b] = await Promise.all([api('/api/roles'), api('/api/bots')]);
  const bots = b.bots.map((x) => x.name);
  const tbl = table(['Bot', t('roles.col.scope'), t('roles.col.mode'), t('roles.col.text'), t('roles.col.version'), t('common.update'), '']);
  tbl.tbody.append(
    ...r.roles.map((role) =>
      el('tr', {},
        el('td', { class: 'mono', text: role.scope.bot }),
        el('td', { text: role.scope.chatId ? chatName(role.scope.bot, role.scope.chatId) : t('common.default') }),
        el('td', { text: role.mode === 'replace' ? t('roles.mode.replace') : t('roles.mode.append') }),
        el('td', { class: 'path', text: role.text.length > 120 ? role.text.slice(0, 120) + '…' : role.text }),
        el('td', { text: `v${role.version}` }),
        el('td', { text: fmtTime(role.updatedAt) }),
        el('td', { class: 'actions' },
          el('button', { class: 'link', text: t('common.edit'), disabled: !can.admin(), onclick: () => ui.edit.replaceChildren(editor(role, bots, load)) }),
          el('button', { class: 'link', text: t('roles.versions.button'), onclick: () => versions(role) }),
          el('button', { class: 'link danger', text: t('common.delete'), disabled: !can.admin(), onclick: async () => confirm(t('roles.deleteConfirm')) && (await act(() => api(`/api/roles/${role.id}/delete`, { method: 'POST' }), t('roles.deleted')), load()) }),
        ),
      ),
    ),
  );
  ui.newBtn.onclick = () => ui.edit.replaceChildren(editor(null, bots, load));
  ui.body.replaceChildren(r.roles.length ? tbl.wrap : el('p', { class: 'muted', text: t('roles.emptyHelp') }));
  ui.h.meta.textContent = t('roles.count', { n: r.roles.length });
}

export default {
  id: 'roles',
  get title() {
    return t('nav.roles');
  },
  group: 'staff',
  role: 'admin',
  mount(root) {
    ui = { newBtn: el('button', { class: 'link', text: t('roles.new') }), edit: el('div'), body: el('div'), side: el('div') };
    ui.h = head(t('roles.title'), ui.newBtn);
    root.append(ui.h, ui.edit, ui.body, ui.side);
  },
  load: () => load(),
};
