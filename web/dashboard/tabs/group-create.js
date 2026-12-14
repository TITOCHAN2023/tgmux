// Create group (botmux #/groups "new group"): the /g form. Backend: src/group/dashboard.ts,
// /api/group-create; it runs the same code as /g sent in your private chat with the bot.
import { api, el, head, act, has, unavailable, field, can } from '../core.js';
import { t } from '../i18n.js';

let ui;

/** The receipt is Telegram HTML built by the daemon: show its text and its t.me links only. */
function receiptView(html) {
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
  const links = [...doc.querySelectorAll('a')].map((a) => a.getAttribute('href') || '').filter((h) => /^https:\/\/t\.me\//.test(h));
  for (const br of doc.querySelectorAll('br')) br.replaceWith('\n');
  return el('div', { class: 'box' },
    el('pre', { text: doc.body.textContent || '' }),
    ...links.map((h) => el('p', {}, el('a', { href: h, target: '_blank', rel: 'noopener', text: h }))),
  );
}

function check(label, checked = false) {
  const input = el('input', { type: 'checkbox', checked });
  return { input, row: el('label', {}, input, label) };
}

async function load() {
  if (!has('/api/group-create')) return ui.body.replaceChildren(unavailable(t('groupCreate.title'), '/api/group-create'));
  const info = await api('/api/group-create');
  const bot = el('select', {}, ...info.bots.map((b) => el('option', { value: b.name, text: `${b.name}${b.username ? ` (@${b.username})` : ''}${b.online ? '' : ` · ${t('groupCreate.offline')}`}` })));
  const space = el('select', {},
    el('option', { value: '', text: t('groupCreate.space.default', { backend: t(`groupCreate.space.${info.backend}`) }) }),
    ...info.backends.map((b) => el('option', { value: b, text: t(`groupCreate.space.${b}`) })),
  );
  const spaceHelp = el('span', { class: 'muted small' });
  const explain = () => {
    const b = space.value || info.backend;
    spaceHelp.textContent = t(`groupCreate.help.${b}`) + (b === 'mtproto' && !info.loggedIn ? ` ${t('groupCreate.help.notLoggedIn')}` : '') + (b === 'topic' && !info.workspaceChatId ? ` ${t('groupCreate.help.noWorkspace')}` : '');
  };
  space.onchange = explain;
  explain();
  const name = el('input', { placeholder: t('groupCreate.namePlaceholder'), maxlength: 128 });
  const task = el('textarea', { rows: 3, placeholder: t('groupCreate.taskPlaceholder') });
  const start = check(t('groupCreate.start'));
  const agentBox = el('div', { class: 'checks' });
  const agentChecks = new Map();
  const renderAgents = () => {
    agentChecks.clear();
    agentBox.replaceChildren(...info.bots.filter((b) => b.name !== bot.value).map((b) => {
      const c = check(b.name);
      agentChecks.set(b.name, c.input);
      return c.row;
    }));
    if (!agentChecks.size) agentBox.append(el('span', { class: 'muted small', text: t('groupCreate.noOtherBots') }));
  };
  bot.onchange = renderAgents;
  renderAgents();
  const dir = el('input', { placeholder: '~/repo' });
  const branch = el('input', { placeholder: 'feat/x' });
  const tag = el('input', { placeholder: t('groupCreate.tagPlaceholder', { colors: info.colors.join(' ') }), maxlength: 60 });
  const avatar = el('input', { placeholder: t('groupCreate.avatarPlaceholder') });
  const profile = el('select', {}, el('option', { value: '', text: t('groupCreate.noProfile') }), ...info.profiles.map((p) => el('option', { value: p, text: p })));
  const card = check(t('groupCreate.card'));
  const out = el('div');
  const submit = el('button', { class: 'primary', text: t('groupCreate.submit'), disabled: !can.admin(), onclick: async () => {
    const body = {
      bot: bot.value,
      name: name.value.trim(),
      task: task.value.trim(),
      start: start.input.checked,
      agents: [...agentChecks].filter(([, c]) => c.checked).map(([n]) => n),
      dir: dir.value.trim(),
      branch: branch.value.trim(),
      ...(space.value ? { backend: space.value } : {}),
      tag: tag.value.trim(),
      avatar: avatar.value.trim(),
      card: card.input.checked,
      roleProfile: profile.value,
    };
    if (body.start && !body.task) return out.replaceChildren(el('p', { class: 'error', text: t('groupCreate.needTask') }));
    submit.disabled = true;
    const r = await act(() => api('/api/group-create', { method: 'POST', body }));
    submit.disabled = false;
    if (!r) return;
    out.replaceChildren(
      el('p', { class: 'muted small', text: r.pending ? t('groupCreate.pending', { userId: r.userId }) : t('groupCreate.done', { userId: r.userId }) }),
      r.receipt ? receiptView(r.receipt) : null,
    );
  } });
  ui.body.replaceChildren(
    el('div', { class: 'box form' },
      el('div', { class: 'grid2' }, field('Bot', bot), field(t('groupCreate.space'), space, '')),
      spaceHelp,
      el('div', { class: 'grid2' }, field(t('groupCreate.name'), name), field(t('groupCreate.agents'), agentBox)),
      field(t('groupCreate.task'), task),
      el('div', { class: 'checks' }, start.row),
      el('div', { class: 'grid2' }, field(t('groupCreate.dir'), dir), field(t('groupCreate.branch'), branch, t('groupCreate.branchHelp'))),
      el('div', { class: 'grid2' }, field(t('groupCreate.tag'), tag), field(t('groupCreate.avatar'), avatar)),
      el('div', { class: 'grid2' }, field(t('groupCreate.profile'), profile), el('div', { class: 'checks' }, card.row)),
      el('div', { class: 'buttons' }, submit),
    ),
    out,
  );
}

export default {
  id: 'group-create',
  get title() { return t('nav.group-create'); },
  group: 'collab',
  role: 'admin',
  mount(root) {
    ui = { body: el('div') };
    root.append(head(t('groupCreate.title')), el('p', { class: 'muted small', text: t('groupCreate.intro') }), ui.body);
  },
  load,
};
