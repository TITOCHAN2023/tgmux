// Bot 設定: per-bot config (schema fields bots.*.x), Telegram profile (setMyName / description /
// short description / photo), add a bot (owner: paste a BotFather token).
import { api, el, head, can, act, toast, field } from '../core.js';
import { settingsForm } from '../forms.js';

let ui;
let bot = '';

function profileBox(name) {
  const box = el('div', { class: 'box' }, el('h2', { text: 'Telegram 名片' }), el('p', { class: 'muted small', text: '讀取中…' }));
  api(`/api/bots/${name}/profile`).then(
    (p) => {
      const n = el('input', { value: p.name, maxlength: 64 });
      const short = el('input', { value: p.shortDescription, maxlength: 120 });
      const desc = el('textarea', { rows: 3, value: p.description, maxlength: 512 });
      const photo = el('input', { type: 'file', accept: 'image/jpeg' });
      const save = el('button', { class: 'primary', text: '更新名片', disabled: !can.admin(), onclick: async () => {
        const body = {};
        if (n.value !== p.name) body.name = n.value;
        if (short.value !== p.shortDescription) body.shortDescription = short.value;
        if (desc.value !== p.description) body.description = desc.value;
        if (Object.keys(body).length) await act(() => api(`/api/bots/${name}/profile`, { method: 'POST', body }), '已更新（Telegram 端立即生效）');
        const file = photo.files?.[0];
        if (file) {
          const buf = new Uint8Array(await file.arrayBuffer());
          let bin = '';
          for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          await act(() => api(`/api/bots/${name}/photo`, { method: 'POST', body: { jpegBase64: btoa(bin) } }), '已更新頭像');
        }
      } });
      box.replaceChildren(
        el('h2', { text: 'Telegram 名片' }),
        el('div', { class: 'grid2' },
          field('名稱（setMyName，64 字）', n),
          field('簡短說明（個人頁 / 分享連結，120 字）', short),
          field('說明（空白聊天時顯示，512 字）', desc),
          field('頭像（JPEG，setMyProfilePhoto）', photo),
        ),
        el('div', { class: 'buttons' }, save),
      );
    },
    (e) => box.replaceChildren(el('h2', { text: 'Telegram 名片' }), el('p', { class: 'muted small', text: e.message })),
  );
  return box;
}

function addBotBox(agents) {
  const name = el('input', { placeholder: 'helper', maxlength: 32 });
  const token = el('input', { type: 'password', placeholder: '123456789:AAH…', autocomplete: 'off' });
  const agent = el('select', {}, el('option', { value: '', text: '沿用全域預設' }), ...agents.map((a) => el('option', { value: a, text: a })));
  const go = el('button', { class: 'primary', text: '驗證並加入', onclick: async () => {
    const r = await act(() => api('/api/bots', { method: 'POST', body: { name: name.value.trim(), token: token.value.trim(), agent: agent.value || undefined } }));
    token.value = '';
    if (r) {
      toast(`已加入 ${r.name}${r.username ? `（@${r.username}）` : ''}，token 存在 secret ${r.secret}。執行 tgmux restart 讓它上線。`);
      box.hidden = true;
    }
  } });
  const box = el('div', { class: 'box', hidden: true },
    el('h2', { text: '新增 bot' }),
    el('p', { class: 'muted small', text: '在 @BotFather 用 /newbot 建立 bot，把 token 貼在這裡。token 只送到 daemon（getMe 驗證後加密存入 secret store），不會再顯示。' }),
    el('div', { class: 'grid2' }, field('名稱（小寫英數）', name), field('Bot token', token), field('預設 Agent', agent)),
    el('div', { class: 'buttons' }, go, el('button', { text: '取消', onclick: () => (box.hidden = true) })),
  );
  return box;
}

export default {
  id: 'bot-config',
  title: 'Bot 設定',
  group: '數位員工',
  role: 'admin',
  mount(root) {
    ui = { pick: el('select', { onchange: (e) => (location.hash = `#bot-config:${e.target.value}`) }), body: el('div'), add: el('div') };
    ui.addBtn = el('button', { class: 'link', text: '新增 bot', hidden: true, onclick: () => (ui.add.firstChild.hidden = false) });
    ui.h = head('Bot 設定', ui.pick, ui.addBtn);
    root.append(ui.h, ui.add, ui.body);
  },
  async load(_s, { arg, params }) {
    const [{ bots, canAdd }, s] = await Promise.all([api('/api/bots'), api('/api/settings')]);
    bot = bots.some((b) => b.name === arg) ? arg : bots[0]?.name;
    ui.pick.replaceChildren(...bots.map((b) => el('option', { value: b.name, text: `${b.name}${b.username ? ` @${b.username}` : ''}${b.online ? '' : '（離線）'}`, selected: b.name === bot })));
    ui.addBtn.hidden = !canAdd;
    if (canAdd && !ui.add.firstChild) ui.add.append(addBotBox(s.agents));
    const b = bots.find((x) => x.name === bot);
    ui.h.meta.textContent = b ? `${b.primary ? '主 bot · ' : ''}${b.online ? '在線' : '離線'}` : '';
    const fields = s.fields.filter((f) => f.path.startsWith('bots.*.'));
    const key = (f) => f.path.slice('bots.*.'.length);
    ui.body.replaceChildren(
      settingsForm({ fields, values: s.values.bots[bot] || {}, pathOf: (f) => `bots.${bot}.${key(f)}`, keyOf: key, rev: s.rev, onSaved: () => this.load(_s, { arg: bot, params: new URLSearchParams() }), highlight: params.get('f') }),
      b?.online ? profileBox(bot) : el('p', { class: 'muted small', text: '這個 bot 沒有連上 Telegram，名片無法讀取或修改。' }),
    );
  },
};
