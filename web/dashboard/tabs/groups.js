// 群組 (botmux #/groups): chats each bot has seen; per chat × bot settings, admins, member
// grants (package B's /api/grants), recall the bot's own messages (< 48 h), leave.
import { api, el, head, table, act, toast, fmtAgo, fmtTime, can, has, unavailable, field } from '../core.js';
import { t } from '../i18n.js';

let ui;
let chats = [];

function typeLabel(c) {
  if (c.chatId > 0) return t('groups.type.private');
  if (c.isForum) return t('groups.type.forum');
  return c.type === 'channel' ? t('groups.type.channel') : t('common.group');
}

function settingInput(p) {
  if (p.type === 'bool') return el('select', {}, el('option', { value: '', text: t('common.default') }), el('option', { value: 'true', text: t('groups.setting.on'), selected: p.value === true }), el('option', { value: 'false', text: t('groups.setting.off'), selected: p.value === false }));
  if (p.type === 'enum') return el('select', {}, el('option', { value: '', text: t('common.default') }), ...(p.values || []).map((v) => el('option', { value: v, text: v, selected: v === p.value })));
  return el('input', { value: p.value ?? '', placeholder: t('common.default') });
}

function parse(p, raw) {
  if (raw === '') return null;
  if (p.type === 'bool') return raw === 'true';
  if (p.type === 'int') return Number(raw);
  return raw;
}

async function grantsPane(c) {
  const box = el('div');
  if (!has('/api/grants')) return unavailable(t('groups.tab.grants'));
  const r = await api(`/api/grants?bot=${c.bot}&chatId=${c.chatId}`).catch((e) => ({ error: e.message }));
  if (r.error) return el('p', { class: 'error', text: r.error });
  const ids = el('input', { placeholder: t('groups.grants.idsPlaceholder') });
  const quota = el('input', { placeholder: t('groups.grants.quotaPlaceholder'), inputmode: 'numeric', size: 10 });
  const days = el('input', { placeholder: t('groups.grants.daysPlaceholder'), inputmode: 'numeric', size: 10 });
  const tbl = table([t('groups.grants.col.user'), t('groups.grants.col.quota'), t('groups.grants.col.expires'), t('groups.grants.col.grantedBy'), '']);
  tbl.tbody.append(
    ...r.grants.map((g) =>
      el('tr', {},
        el('td', { class: 'mono', text: `${g.userId}${g.name ? ` ${g.name}` : ''}` }),
        el('td', { text: g.quota ? `${g.quota.used ?? 0} / ${g.quota.messages}` : t('groups.grants.unlimited') }),
        el('td', { text: g.expiresAt ? fmtTime(g.expiresAt) : t('groups.grants.noExpiry') }),
        el('td', { class: 'mono', text: g.grantedBy ? String(g.grantedBy) : '' }),
        el('td', { class: 'actions' },
          el('button', { class: 'link danger', text: t('groups.grants.revoke'), onclick: async () => (await act(() => api('/api/grants/revoke', { method: 'POST', body: { bot: c.bot, chatId: c.chatId, userId: g.userId } }), t('groups.grants.revoked')), openChat(c)) }),
          el('button', { class: 'link danger', text: t('groups.grants.block'), onclick: async () => (await act(() => api('/api/grants/block', { method: 'POST', body: { bot: c.bot, chatId: c.chatId, userId: g.userId, blocked: true } }), t('groups.grants.blocked')), openChat(c)) }),
        ),
      ),
    ),
  );
  box.append(
    el('div', { class: 'grid2' }, field(t('groups.grants.members'), ids), field(t('groups.grants.col.quota'), quota), field(t('groups.grants.days'), days)),
    el('div', { class: 'buttons' },
      el('button', { class: 'primary', text: t('groups.grants.batch'), onclick: async () => {
        const userIds = ids.value.split(/[\s,，]+/).filter(Boolean).map(Number);
        if (!userIds.length || userIds.length > 50) return toast(t('groups.grants.idsRange'), 'error');
        const body = { bot: c.bot, chatId: c.chatId, userIds, ...(quota.value ? { quota: { messages: Number(quota.value) } } : {}), ...(days.value ? { expiresAt: Date.now() + Number(days.value) * 86400_000 } : {}) };
        const res = await act(() => api('/api/grants', { method: 'POST', body }));
        if (res) toast(t('groups.grants.done', { ok: res.results.filter((x) => x.ok).length, total: res.results.length }));
        openChat(c);
      } }),
      el('button', { text: t('groups.grants.all'), title: t('groups.grants.allTitle'), onclick: async () => confirm(t('groups.grants.allConfirm')) && (await act(() => api('/api/grants', { method: 'POST', body: { bot: c.bot, chatId: c.chatId, all: true } }), t('groups.grants.allDone')), openChat(c)) }),
    ),
    r.grants.length ? tbl.wrap : el('p', { class: 'muted small', text: t('groups.grants.empty') }),
    r.blocked?.length ? el('p', { class: 'small' }, t('groups.grants.blockedLabel'), ...r.blocked.map((b) => el('span', { class: 'tag' }, `${b.userId} `, el('button', { class: 'link', text: t('groups.grants.unblock'), onclick: async () => (await act(() => api('/api/grants/block', { method: 'POST', body: { bot: c.bot, chatId: c.chatId, userId: b.userId, blocked: false } })), openChat(c)) })))) : null,
  );
  return box;
}

async function recallPane(c) {
  const r = await api(`/api/chats/${c.bot}/${c.chatId}/messages`).catch((e) => ({ error: e.message }));
  if (r.error) return el('p', { class: 'muted small', text: r.error });
  const picked = new Set();
  const tbl = table(['', t('common.time'), t('common.topic'), t('groups.recall.col.text')]);
  tbl.tbody.append(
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
    el('p', { class: 'muted small', text: t('groups.recall.help') }),
    el('div', { class: 'buttons' }, el('button', { class: 'danger', text: t('groups.recall.button'), disabled: !can.admin(), onclick: async () => {
      if (!picked.size || picked.size > 50) return toast(t('groups.recall.range'), 'error');
      if (!confirm(t('groups.recall.confirm', { n: picked.size }))) return;
      const res = await act(() => api(`/api/chats/${c.bot}/${c.chatId}/recall`, { method: 'POST', body: { messageIds: [...picked] } }));
      if (res) toast(t('groups.recall.done', { ok: res.results.filter((x) => x.ok).length, total: res.results.length }));
      openChat(c);
    } })),
    r.messages.length ? tbl.wrap : el('p', { class: 'muted small', text: t('groups.recall.empty') }),
  );
}

async function openChat(c) {
  ui.detail.hidden = false;
  ui.detail.replaceChildren(el('p', { class: 'muted', text: t('groups.detail.loading') }));
  const d = await api(`/api/chats/${c.bot}/${c.chatId}`).catch((e) => ({ error: e.message }));
  if (d.error) return ui.detail.replaceChildren(el('p', { class: 'error', text: d.error }));
  const inputs = new Map();
  const settings = el('div', { class: 'grid2' }, ...d.settings.map((p) => {
    const w = settingInput(p);
    w.disabled = p.global ? !can.global() : !can.admin();
    inputs.set(p, w);
    return field(p.label, w, p.help);
  }));
  const tabs = {
    settings: () => el('div', {}, settings, el('div', { class: 'buttons' }, el('button', { class: 'primary', text: t('common.save'), disabled: !can.admin(), onclick: async () => {
      const body = {};
      for (const [p, w] of inputs) {
        const cur = p.value === undefined || p.value === null ? '' : String(p.value);
        if (w.value !== cur) body[p.key] = parse(p, w.value);
      }
      if (!Object.keys(body).length) return toast(t('groups.settings.noChanges'));
      await act(() => api(`/api/chats/${c.bot}/${c.chatId}/settings`, { method: 'POST', body }), t('groups.settings.saved'));
      openChat(c);
    } })), el('p', { class: 'muted small', text: t('groups.settings.help') })),
    admins: () =>
      d.admins
        ? el('ul', { class: 'plain' }, ...d.admins.map((a) => el('li', {}, el('span', { class: 'mono', text: String(a.id) }), ` ${a.name || ''} `, el('span', { class: 'muted small', text: `${a.status === 'creator' ? t('groups.role.creator') : t('groups.role.admin')}${a.isBot ? ' · bot' : ''}` }))))
        : el('p', { class: 'muted small', text: c.chatId > 0 ? t('groups.admins.private') : t('groups.admins.unavailable') }),
    grants: () => grantsPane(c),
    recall: () => recallPane(c),
    leave: () =>
      c.chatId > 0
        ? el('p', { class: 'muted small', text: t('groups.leave.private') })
        : el('div', {}, el('p', { text: t('groups.leave.help', { bot: c.bot }) }), el('button', { class: 'danger', text: t('groups.leave.button'), disabled: !can.admin(), onclick: async () => confirm(t('groups.leave.confirm', { bot: c.bot, chat: d.title || c.chatId })) && (await act(() => api(`/api/chats/${c.bot}/${c.chatId}/leave`, { method: 'POST' }), t('groups.leave.done')), load()) })),
  };
  const pane = el('div');
  const seg = el('div', { class: 'seg' });
  const labels = { settings: t('groups.tab.settings'), admins: t('groups.tab.admins'), grants: t('groups.tab.grants'), recall: t('groups.tab.recall'), leave: t('groups.tab.leave') };
  const show = async (k) => {
    for (const b of seg.children) b.classList.toggle('on', b.dataset.k === k);
    pane.replaceChildren(await tabs[k]());
  };
  for (const k of Object.keys(tabs)) seg.append(el('button', { 'data-k': k, text: labels[k], onclick: () => show(k) }));
  ui.detail.replaceChildren(
    el('div', { class: 'head' },
      el('h2', { text: d.title || String(c.chatId) }),
      el('span', { class: 'muted small', text: `${c.bot} · ${typeLabel({ ...c, ...d })} · ${c.chatId}${d.botStatus ? t('groups.detail.botRole', { role: d.botStatus === 'administrator' ? t('groups.role.admin') : d.botStatus === 'creator' ? t('groups.role.creator') : t('groups.role.member') }) : ''}` }),
      d.link ? el('a', { href: d.link, target: '_blank', rel: 'noopener', text: t('common.openChat') }) : null,
      el('button', { class: 'link', text: t('common.collapse'), onclick: () => (ui.detail.hidden = true) }),
    ),
    seg,
    pane,
  );
  show('settings');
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
        el('td', {}, el('button', { class: 'link', text: c.title || String(c.chatId), onclick: () => openChat(c) }), c.reachable === false ? el('span', { class: 'muted small', text: t('groups.unreachable') }) : null),
        el('td', { text: typeLabel(c) }),
        el('td', { class: 'mono', text: c.bot }),
        el('td', { class: 'mono', text: String(c.chatId) }),
        el('td', { text: String(c.activeSessions || 0) }),
        el('td', { text: c.threads?.length ? String(c.threads.length) : '' }),
        el('td', { text: fmtAgo(c.lastAt) }),
        el('td', {}, c.link ? el('a', { href: c.link, target: '_blank', rel: 'noopener', text: t('groups.open') }) : null),
      ),
    ),
  );
  ui.h.meta.textContent = t('groups.meta', { n: rows.length });
}

export default {
  id: 'groups',
  get title() { return t('nav.groups'); },
  group: 'collab',
  role: 'admin',
  mount(root) {
    ui = {
      q: el('input', { type: 'search', placeholder: t('groups.searchPlaceholder'), oninput: () => render() }),
      kind: el('select', { onchange: () => render() }, el('option', { value: '', text: t('common.all') }), el('option', { value: 'group', text: t('common.group') }), el('option', { value: 'private', text: t('groups.type.private') })),
      t: table([t('groups.col.chat'), t('common.type'), 'Bot', 'ID', t('groups.col.active'), t('common.topic'), t('groups.col.lastActive'), '']),
      detail: el('div', { class: 'box', hidden: true }),
    };
    ui.h = head(t('groups.heading'), ui.q, ui.kind);
    root.append(ui.h, ui.detail, ui.t.wrap, el('p', { class: 'muted small', text: t('groups.help') }));
  },
  load,
};
