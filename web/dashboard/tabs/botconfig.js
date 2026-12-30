// Bot 設定: per-bot config (schema fields bots.*.x), Telegram profile (setMyName / description /
// short description / photo), add a bot (owner: paste a BotFather token).
import { api, el, head, can, act, toast, field, state } from '../core.js';
import { settingsForm } from '../forms.js';
import { t } from '../i18n.js';

let ui;
let bot = '';

function profileBox(name) {
  const box = el('div', { class: 'box' }, el('h2', { text: t('botconfig.profile.title') }), el('p', { class: 'muted small', text: t('botconfig.profile.loading') }));
  api(`/api/bots/${name}/profile`).then(
    (p) => {
      const n = el('input', { value: p.name, maxlength: 64 });
      const short = el('input', { value: p.shortDescription, maxlength: 120 });
      const desc = el('textarea', { rows: 3, value: p.description, maxlength: 512 });
      const photo = el('input', { type: 'file', accept: 'image/jpeg' });
      const save = el('button', { class: 'primary', text: t('botconfig.profile.save'), disabled: !can.admin(), onclick: async () => {
        const body = {};
        if (n.value !== p.name) body.name = n.value;
        if (short.value !== p.shortDescription) body.shortDescription = short.value;
        if (desc.value !== p.description) body.description = desc.value;
        if (Object.keys(body).length) await act(() => api(`/api/bots/${name}/profile`, { method: 'POST', body }), t('botconfig.profile.saved'));
        const file = photo.files?.[0];
        if (file) {
          const buf = new Uint8Array(await file.arrayBuffer());
          let bin = '';
          for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          await act(() => api(`/api/bots/${name}/photo`, { method: 'POST', body: { jpegBase64: btoa(bin) } }), t('botconfig.profile.photoSaved'));
        }
      } });
      box.replaceChildren(
        el('h2', { text: t('botconfig.profile.title') }),
        el('div', { class: 'grid2' },
          field(t('botconfig.profile.name'), n),
          field(t('botconfig.profile.short'), short),
          field(t('botconfig.profile.desc'), desc),
          field(t('botconfig.profile.photo'), photo),
        ),
        el('div', { class: 'buttons' }, save),
      );
    },
    (e) => box.replaceChildren(el('h2', { text: t('botconfig.profile.title') }), el('p', { class: 'muted small', text: e.message })),
  );
  return box;
}

function addBotBox(agents) {
  const name = el('input', { placeholder: 'helper', maxlength: 32 });
  const token = el('input', { type: 'password', placeholder: '123456789:AAH…', autocomplete: 'off' });
  const agent = el('select', {}, el('option', { value: '', text: t('botconfig.add.agentDefault') }), ...agents.map((a) => el('option', { value: a, text: a })));
  const go = el('button', { class: 'primary', text: t('botconfig.add.submit'), onclick: async () => {
    const r = await act(() => api('/api/bots', { method: 'POST', body: { name: name.value.trim(), token: token.value.trim(), agent: agent.value || undefined } }));
    token.value = '';
    if (r) {
      toast(r.username ? t('botconfig.add.doneWithUser', { name: r.name, username: r.username, secret: r.secret }) : t('botconfig.add.done', { name: r.name, secret: r.secret }));
      box.hidden = true;
    }
  } });
  const box = el('div', { class: 'box', hidden: true },
    el('h2', { text: t('botconfig.add.title') }),
    el('p', { class: 'muted small', text: t('botconfig.add.help') }),
    el('div', { class: 'grid2' }, field(t('botconfig.add.name'), name), field('Bot token', token), field(t('botconfig.add.agent'), agent)),
    el('div', { class: 'buttons' }, go, el('button', { text: t('common.cancel'), onclick: () => (box.hidden = true) })),
  );
  return box;
}

export default {
  id: 'bot-config',
  get title() { return t('nav.bot-config'); },
  group: 'staff',
  role: 'admin',
  mount(root) {
    ui = { pick: el('select', { onchange: (e) => (location.hash = `#bot-config:${e.target.value}`) }), body: el('div'), add: el('div') };
    ui.addBtn = el('button', { class: 'link', text: t('botconfig.add.title'), hidden: true, onclick: () => (ui.add.firstChild.hidden = false) });
    ui.h = head(t('nav.bot-config'), ui.pick, ui.addBtn);
    root.append(ui.h, ui.add, ui.body);
  },
  async load(_s, { arg, params }) {
    const [{ bots: all, canAdd }, s] = await Promise.all([api('/api/bots'), api('/api/settings')]);
    const bots = all.filter((b) => !state.bots || state.bots.includes(b.name));
    bot = bots.some((b) => b.name === arg) ? arg : bots[0]?.name;
    ui.pick.replaceChildren(...bots.map((b) => el('option', { value: b.name, text: `${b.name}${b.username ? ` @${b.username}` : ''}${b.online ? '' : t('botconfig.offlineSuffix')}`, selected: b.name === bot })));
    ui.addBtn.hidden = !canAdd;
    if (canAdd && !ui.add.firstChild) ui.add.append(addBotBox(s.agents));
    const b = bots.find((x) => x.name === bot);
    ui.h.meta.textContent = b ? `${b.primary ? t('botconfig.primaryPrefix') : ''}${b.online ? t('botconfig.online') : t('botconfig.offline')}` : '';
    const fields = s.fields.filter((f) => f.path.startsWith('bots.*.'));
    const key = (f) => f.path.slice('bots.*.'.length);
    ui.body.replaceChildren(
      settingsForm({ fields, values: s.values.bots[bot] || {}, pathOf: (f) => `bots.${bot}.${key(f)}`, keyOf: key, rev: s.rev, onSaved: () => this.load(_s, { arg: bot, params: new URLSearchParams() }), highlight: params.get('f') }),
      b?.online ? profileBox(bot) : el('p', { class: 'muted small', text: t('botconfig.profile.offline') }),
    );
  },
};
