// Agents: the CLIs bots can run. The dashboard owner can change them, copy one under a new name,
// choose the default (/api/agents, src/dashboard/agents-api.ts).
import { api, el, head, table, act, button, can, field } from '../core.js';
import { restartDaemon } from '../features.js';
import { t } from '../i18n.js';

let ui;
let agents = [];
const list = (s) => s.split(/[\n,\uff0c]/).map((x) => x.trim()).filter(Boolean);

function envEditor(names) {
  const rows = el('div');
  const add = (name = '', kept = false) => {
    const k = el('input', { value: name, placeholder: 'ANTHROPIC_BASE_URL', disabled: kept, class: 'mono' });
    const v = el('input', { type: 'password', autocomplete: 'off', placeholder: kept ? t('agents.env.kept') : t('agents.env.value') });
    const row = el('div', { class: 'env-row' }, k, v, button(t('common.delete'), () => (row.hidden = true), 'link danger', { type: 'button' }));
    row.read = () => (row.hidden ? (kept ? [name, null] : null) : k.value.trim() && (v.value || !kept) ? [k.value.trim(), v.value] : null);
    rows.append(row);
  };
  names.forEach((n) => add(n, true));
  const root = el('div', { class: 'field' }, el('span', { class: 'lbl', text: t('agents.env') }), rows, el('div', {}, button(t('agents.env.add'), () => add(), 'link', { type: 'button' })), el('span', { class: 'muted small', text: t('agents.env.help') }));
  root.read = () => Object.fromEntries([...rows.children].map((r) => r.read()).filter(Boolean));
  return root;
}

/** Edit `a`, or (from set) make a new agent that starts as a copy of it. */
async function openForm(a, isNew, reload) {
  const s = await act(() => api(`/api/agents/${a.id}`), null);
  if (!s) return;
  const id = el('input', { maxlength: 32, placeholder: 'claude-work' });
  const f = {
    command: el('textarea', { rows: Math.max(2, s.command.length), class: 'mono', value: s.command.join('\n') }),
    description: el('input', { maxlength: 200, value: isNew ? '' : s.description }),
    model: el('input', { maxlength: 100, value: s.model, placeholder: t('agents.modelPh') }),
    models: el('input', { value: s.models.join(', '), placeholder: t('agents.modelsPh') }),
    efforts: el('input', { value: s.efforts.join(', '), placeholder: 'low, medium, high' }),
  };
  const was = Object.fromEntries(Object.entries(f).map(([k, i]) => [k, i.value]));
  const flags = { sandbox: el('input', { type: 'checkbox', checked: s.sandbox }), modelProxy: el('input', { type: 'checkbox', checked: s.modelProxy }) };
  const env = envEditor(s.envNames);
  const save = async () => {
    const body = isNew ? { id: id.value.trim(), from: a.id } : {};
    for (const [k, i] of Object.entries(f)) if (i.value !== was[k]) body[k] = k === 'command' ? i.value.split('\n').map((x) => x.trim()).filter(Boolean) : k === 'models' || k === 'efforts' ? list(i.value) : i.value.trim();
    for (const [k, i] of Object.entries(flags)) if (i.checked !== s[k]) body[k] = i.checked;
    const e = env.read();
    if (Object.keys(e).length) body.env = e;
    if (!isNew && !Object.keys(body).length) return (ui.form.hidden = true);
    const r = await act(() => api(isNew ? '/api/agents' : `/api/agents/${a.id}`, { method: 'POST', body }), t('agents.saved'));
    if (!r) return;
    ui.form.hidden = true;
    reload();
    if (r.restart) restartDaemon();
  };
  ui.form.replaceChildren(
    el('h2', { text: isNew ? t('agents.newFrom', { id: a.id }) : t('agents.editTitle', { id: a.id }) }),
    ...(isNew ? [field(t('agents.id'), id, t('agents.idHelp'))] : []),
    field(t('agents.col.command'), f.command, t('agents.commandHelp')),
    el('div', { class: 'grid2' }, field(t('agents.model'), f.model), field(t('agents.models'), f.models), field(t('agents.efforts'), f.efforts), field(t('agents.col.description'), f.description)),
    env,
    el('div', { class: 'checks' }, el('label', { class: 'switch' }, flags.sandbox, t('agents.sandbox')), isNew ? null : el('label', { class: 'switch' }, flags.modelProxy, t('agents.modelProxy'))),
    el('p', { class: 'muted small', text: t('agents.applies') }),
    el('div', { class: 'buttons' }, el('button', { class: 'primary', text: t('common.save'), onclick: save }), el('button', { text: t('common.cancel'), onclick: () => (ui.form.hidden = true) }),
      !isNew && s.custom ? button(s.shipped ? t('agents.reset') : t('common.delete'), async () => {
        if (!confirm(t(s.shipped ? 'agents.resetConfirm' : 'agents.deleteConfirm', { id: a.id }))) return;
        if (await act(() => api(`/api/agents/${a.id}/delete`, { method: 'POST' }))) (ui.form.hidden = true), reload();
      }, 'link danger') : null));
  ui.form.hidden = false;
  ui.form.scrollIntoView({ block: 'nearest' });
}

export default {
  id: 'agents',
  get title() { return t('nav.agents'); },
  group: 'staff',
  role: 'admin',
  mount(root) {
    const cols = ['ID', ...(can.global() ? [t('agents.col.command'), t('agents.col.binary')] : []), t('agents.col.bots'), t('agents.col.description'), ''];
    ui = { h: head('Agents'), form: el('div', { class: 'box', hidden: true }), t: table(cols), more: table(cols) };
    ui.absent = el('details', { class: 'raw' }, el('summary'), ui.more.wrap);
    root.append(ui.h, ui.form, ui.t.wrap, ui.absent, el('p', { class: 'muted small', text: can.owner() ? t('agents.noteOwner') : t('agents.noteAdmin') }));
  },
  async load() {
    const reload = () => this.load();
    let bots;
    [{ agents }, bots] = await Promise.all([api('/api/agents'), api('/api/bots').catch(() => ({ bots: [] }))]);
    const row = (a) => {
      const users = bots.bots.filter((b) => b.defaultAgent === a.id).map((b) => b.name);
      return el('tr', {},
        el('td', {}, el('div', { class: 'mono', text: a.id }), a.default ? el('span', { class: 'tag', text: t('common.default') }) : null, a.modelProxy ? el('span', { class: 'tag', text: t('nav.model-proxy') }) : null),
        ...(can.global() ? [el('td', { class: 'mono path', text: a.command }), el('td', { class: 'mono path' }, a.path ? a.path : el('span', { class: 'error', text: t('agents.notFound') }))] : []),
        el('td', { text: users.join(t('agents.listSep')) || (a.default ? t('agents.globalDefault') : '') }),
        el('td', { text: a.description || '' }),
        el('td', { class: 'actions' },
          can.owner() ? button(t('common.edit'), () => openForm(a, false, reload)) : null,
          can.owner() ? button(t('agents.copy'), () => openForm(a, true, reload)) : null,
          !a.default && a.path && can.global() ? button(t('agents.setDefault'), () => act(() => api('/api/settings/patch', { method: 'POST', body: { ops: [{ path: 'defaultAgent', value: a.id }] } })).then(reload)) : null),
      );
    };
    // Admins of single bots get names only.
    const here = agents.filter((a) => a.path || !can.global());
    const absent = agents.filter((a) => !here.includes(a));
    ui.t.tbody.replaceChildren(...here.map(row));
    ui.more.tbody.replaceChildren(...absent.map(row));
    ui.absent.hidden = !absent.length;
    ui.absent.firstChild.textContent = t('agents.absent', { n: absent.length });
    if (can.global()) ui.h.meta.textContent = t('agents.installed', { n: here.length });
  },
};
