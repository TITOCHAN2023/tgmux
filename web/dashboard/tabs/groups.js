// 群組 (botmux #/groups): chats each bot has seen; per chat × bot settings, admins, member
// grants (package B's /api/grants), recall the bot's own messages (< 48 h), leave.
import { api, el, head, table, act, toast, fmtAgo, fmtTime, can, has, unavailable, field } from '../core.js';

let ui;
let chats = [];

function typeLabel(c) {
  if (c.chatId > 0) return '私聊';
  if (c.isForum) return '論壇群組';
  return c.type === 'channel' ? '頻道' : '群組';
}

function settingInput(p) {
  if (p.type === 'bool') return el('select', {}, el('option', { value: '', text: '預設' }), el('option', { value: 'true', text: '開', selected: p.value === true }), el('option', { value: 'false', text: '關', selected: p.value === false }));
  if (p.type === 'enum') return el('select', {}, el('option', { value: '', text: '預設' }), ...(p.values || []).map((v) => el('option', { value: v, text: v, selected: v === p.value })));
  return el('input', { value: p.value ?? '', placeholder: '預設' });
}

function parse(p, raw) {
  if (raw === '') return null;
  if (p.type === 'bool') return raw === 'true';
  if (p.type === 'int') return Number(raw);
  return raw;
}

async function grantsPane(c) {
  const box = el('div');
  if (!has('/api/grants')) return unavailable('成員授權', '/api/grants');
  const r = await api(`/api/grants?bot=${c.bot}&chatId=${c.chatId}`).catch((e) => ({ error: e.message }));
  if (r.error) return el('p', { class: 'error', text: r.error });
  const ids = el('input', { placeholder: 'user id，逗號分隔（一次最多 50 位）' });
  const quota = el('input', { placeholder: '訊息額度（選填）', inputmode: 'numeric', size: 10 });
  const days = el('input', { placeholder: '有效天數（選填）', inputmode: 'numeric', size: 10 });
  const t = table(['使用者', '額度', '到期', '授權者', '']);
  t.tbody.append(
    ...r.grants.map((g) =>
      el('tr', {},
        el('td', { class: 'mono', text: `${g.userId}${g.name ? ` ${g.name}` : ''}` }),
        el('td', { text: g.quota ? `${g.quota.used ?? 0} / ${g.quota.messages}` : '不限' }),
        el('td', { text: g.expiresAt ? fmtTime(g.expiresAt) : '不過期' }),
        el('td', { class: 'mono', text: g.grantedBy ? String(g.grantedBy) : '' }),
        el('td', { class: 'actions' },
          el('button', { class: 'link danger', text: '撤銷', onclick: async () => (await act(() => api('/api/grants/revoke', { method: 'POST', body: { bot: c.bot, chatId: c.chatId, userId: g.userId } }), '已撤銷'), openChat(c)) }),
          el('button', { class: 'link danger', text: '封鎖', onclick: async () => (await act(() => api('/api/grants/block', { method: 'POST', body: { bot: c.bot, chatId: c.chatId, userId: g.userId, blocked: true } }), '已封鎖'), openChat(c)) }),
        ),
      ),
    ),
  );
  box.append(
    el('div', { class: 'grid2' }, field('授權成員', ids), field('額度', quota), field('有效天數', days)),
    el('div', { class: 'buttons' },
      el('button', { class: 'primary', text: '批次授權', onclick: async () => {
        const userIds = ids.value.split(/[\s,，]+/).filter(Boolean).map(Number);
        if (!userIds.length || userIds.length > 50) return toast('要填 1 到 50 個 user id', 'error');
        const body = { bot: c.bot, chatId: c.chatId, userIds, ...(quota.value ? { quota: Number(quota.value) } : {}), ...(days.value ? { expiresAt: Date.now() + Number(days.value) * 86400_000 } : {}) };
        const res = await act(() => api('/api/grants', { method: 'POST', body }));
        if (res) toast(`授權 ${res.results.filter((x) => x.ok).length} / ${res.results.length} 位`);
        openChat(c);
      } }),
      el('button', { text: '整群授權', title: '群組裡所有成員都能使用（同在群組傳不帶參數的 /grant）', onclick: async () => confirm('讓這個群組的所有成員都能使用這個 bot？') && (await act(() => api('/api/grants', { method: 'POST', body: { bot: c.bot, chatId: c.chatId, all: true } }), '已整群授權'), openChat(c)) }),
    ),
    r.grants.length ? t.wrap : el('p', { class: 'muted small', text: '這個群組沒有個別授權。' }),
    r.blocked?.length ? el('p', { class: 'small' }, '已封鎖：', ...r.blocked.map((b) => el('span', { class: 'tag' }, `${b.userId} `, el('button', { class: 'link', text: '解封', onclick: async () => (await act(() => api('/api/grants/block', { method: 'POST', body: { bot: c.bot, chatId: c.chatId, userId: b.userId, blocked: false } })), openChat(c)) })))) : null,
  );
  return box;
}

async function recallPane(c) {
  const r = await api(`/api/chats/${c.bot}/${c.chatId}/messages`).catch((e) => ({ error: e.message }));
  if (r.error) return el('p', { class: 'muted small', text: r.error });
  const picked = new Set();
  const t = table(['', '時間', '話題', '內容']);
  t.tbody.append(
    ...r.messages.map((m) =>
      el('tr', { class: m.recallable ? '' : 'dim' },
        el('td', {}, m.recallable ? el('input', { type: 'checkbox', onchange: (e) => (e.target.checked ? picked.add(m.messageId) : picked.delete(m.messageId)) }) : null),
        el('td', { text: fmtTime(m.ts) }),
        el('td', { class: 'mono', text: m.threadId ? String(m.threadId) : '' }),
        el('td', { class: 'path', text: m.text }),
      ),
    ),
  );
  return el('div', {},
    el('p', { class: 'muted small', text: '只列這個 bot 自己發的訊息；Telegram 只允許刪除 48 小時內的訊息，每次最多 50 則。' }),
    el('div', { class: 'buttons' }, el('button', { class: 'danger', text: '撤回選取', disabled: !can.admin(), onclick: async () => {
      if (!picked.size || picked.size > 50) return toast('選 1 到 50 則', 'error');
      if (!confirm(`撤回 ${picked.size} 則訊息？`)) return;
      const res = await act(() => api(`/api/chats/${c.bot}/${c.chatId}/recall`, { method: 'POST', body: { messageIds: [...picked] } }));
      if (res) toast(`撤回 ${res.results.filter((x) => x.ok).length} / ${res.results.length} 則`);
      openChat(c);
    } })),
    r.messages.length ? t.wrap : el('p', { class: 'muted small', text: '沒有紀錄。' }),
  );
}

async function openChat(c) {
  ui.detail.hidden = false;
  ui.detail.replaceChildren(el('p', { class: 'muted', text: '讀取中…' }));
  const d = await api(`/api/chats/${c.bot}/${c.chatId}`).catch((e) => ({ error: e.message }));
  if (d.error) return ui.detail.replaceChildren(el('p', { class: 'error', text: d.error }));
  const inputs = new Map();
  const settings = el('div', { class: 'grid2' }, ...d.settings.map((p) => {
    const w = settingInput(p);
    w.disabled = !can.admin();
    inputs.set(p, w);
    return field(p.label, w, p.help);
  }));
  const tabs = {
    設定: () => el('div', {}, settings, el('div', { class: 'buttons' }, el('button', { class: 'primary', text: '儲存', disabled: !can.admin(), onclick: async () => {
      const body = {};
      for (const [p, w] of inputs) {
        const cur = p.value === undefined || p.value === null ? '' : String(p.value);
        if (w.value !== cur) body[p.key] = parse(p, w.value);
      }
      if (!Object.keys(body).length) return toast('沒有修改');
      await act(() => api(`/api/chats/${c.bot}/${c.chatId}/settings`, { method: 'POST', body }), '已儲存，立即生效');
      openChat(c);
    } })), el('p', { class: 'muted small', text: '提及模式、Oncall、預設模型、閒置自動關閉等其他設定由對應的功能註冊後會出現在這裡。' })),
    管理員: () =>
      d.admins
        ? el('ul', { class: 'plain' }, ...d.admins.map((a) => el('li', {}, el('span', { class: 'mono', text: String(a.id) }), ` ${a.name || ''} `, el('span', { class: 'muted small', text: `${a.status === 'creator' ? '擁有者' : '管理員'}${a.isBot ? ' · bot' : ''}` }))))
        : el('p', { class: 'muted small', text: c.chatId > 0 ? '私聊沒有管理員。' : '無法讀取（bot 不在群組或沒有權限）。' }),
    成員授權: () => grantsPane(c),
    撤回訊息: () => recallPane(c),
    退出: () =>
      c.chatId > 0
        ? el('p', { class: 'muted small', text: '私聊不能退出。' })
        : el('div', {}, el('p', { text: `讓 ${c.bot} 退出這個群組。之後要再加回來，需要群組管理員重新邀請。` }), el('button', { class: 'danger', text: '退出群組', disabled: !can.admin(), onclick: async () => confirm(`讓 ${c.bot} 退出「${d.title || c.chatId}」？`) && (await act(() => api(`/api/chats/${c.bot}/${c.chatId}/leave`, { method: 'POST' }), '已退出'), load()) })),
  };
  const pane = el('div');
  const seg = el('div', { class: 'seg' });
  const show = async (k) => {
    for (const b of seg.children) b.classList.toggle('on', b.textContent === k);
    pane.replaceChildren(await tabs[k]());
  };
  for (const k of Object.keys(tabs)) seg.append(el('button', { text: k, onclick: () => show(k) }));
  ui.detail.replaceChildren(
    el('div', { class: 'head' },
      el('h2', { text: d.title || String(c.chatId) }),
      el('span', { class: 'muted small', text: `${c.bot} · ${typeLabel({ ...c, ...d })} · ${c.chatId}${d.botStatus ? ` · bot 身分：${d.botStatus === 'administrator' ? '管理員' : d.botStatus === 'creator' ? '擁有者' : '成員'}` : ''}` }),
      d.link ? el('a', { href: d.link, target: '_blank', rel: 'noopener', text: '開啟聊天' }) : null,
      el('button', { class: 'link', text: '收起', onclick: () => (ui.detail.hidden = true) }),
    ),
    seg,
    pane,
  );
  show('設定');
}

async function load() {
  const r = await api('/api/chats');
  chats = r.chats;
  render();
}

function render() {
  const q = ui.q.value.trim().toLowerCase();
  const kind = ui.kind.value;
  const rows = chats.filter((c) => (!q || `${c.title || ''} ${c.chatId} ${c.username || ''}`.toLowerCase().includes(q)) && (!kind || (kind === 'private' ? c.chatId > 0 : c.chatId < 0)));
  ui.t.tbody.replaceChildren(
    ...rows.map((c) =>
      el('tr', {},
        el('td', {}, el('button', { class: 'link', text: c.title || String(c.chatId), onclick: () => openChat(c) }), c.reachable === false ? el('span', { class: 'muted small', text: '（無法存取）' }) : null),
        el('td', { text: typeLabel(c) }),
        el('td', { class: 'mono', text: c.bot }),
        el('td', { class: 'mono', text: String(c.chatId) }),
        el('td', { text: String(c.activeSessions || 0) }),
        el('td', { text: c.threads?.length ? String(c.threads.length) : '' }),
        el('td', { text: fmtAgo(c.lastAt) }),
        el('td', {}, c.link ? el('a', { href: c.link, target: '_blank', rel: 'noopener', text: '開啟' }) : null),
      ),
    ),
  );
  ui.h.meta.textContent = `${rows.length} 個聊天（從會話、定時任務和訊息紀錄找到的）`;
}

export default {
  id: 'groups',
  title: '群組',
  group: '協作',
  role: 'admin',
  mount(root) {
    ui = {
      q: el('input', { type: 'search', placeholder: '搜尋群名、ID', oninput: () => render() }),
      kind: el('select', { onchange: () => render() }, el('option', { value: '', text: '全部' }), el('option', { value: 'group', text: '群組' }), el('option', { value: 'private', text: '私聊' })),
      t: table(['聊天', '類型', 'Bot', 'ID', '進行中會話', '話題', '最近活動', '']),
      detail: el('div', { class: 'box', hidden: true }),
    };
    ui.h = head('群組', ui.q, ui.kind);
    root.append(ui.h, ui.detail, ui.t.wrap, el('p', { class: 'muted small', text: 'Telegram Bot API 不能列出 bot 所在的全部群組，這裡列的是 tgmux 看過的聊天。建群請在聊天室用 /g。' }));
  },
  load,
};
