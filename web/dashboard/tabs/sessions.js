// 會話 v2: kanban / table, filters, search, batch close, clean idle, lock, restart,
// open in Telegram, terminals, copy repro command, add to monitor room.
import { api, el, head, can, act, toast, chatPicker, field, fmtAgo, fmtTime, where, statusDot, copyText, showError } from '../core.js';
import { addToRoom } from './monitor-room.js';
import { t } from '../i18n.js';

const COLUMNS = () => [
  ['needs_you', t('sessions.col.needsYou')],
  ['running', t('common.running')],
  ['idle', t('sessions.col.idle')],
  ['closed', t('sessions.col.recentlyClosed')],
];
const ATTENTION = () => ({ ask: t('sessions.attention.ask') });
const CLEAN = () => [[1, t('sessions.clean.1h')], [24, t('sessions.clean.24h')], [72, t('sessions.clean.72h')], [168, t('sessions.clean.7d')], [336, t('sessions.clean.14d')], [720, t('sessions.clean.30d')], [0, t('common.all')]];

let ui;
let data = { sessions: [], closed: [], bots: [], agents: [] };
const selected = new Set();

function view() {
  return localStorage.getItem('tgmux-sessions-view') || 'board';
}

async function openWritable(id) {
  const w = window.open('about:blank', '_blank');
  try {
    const r = await api(`/api/sessions/${id}/term-grant`, { method: 'POST', body: { scope: 'write' } });
    if (w) w.location.href = r.path;
    else location.href = r.path;
  } catch (e) {
    if (w) w.close();
    showError(t('sessions.writableError', { error: e.message }));
  }
}

async function post(path, body, ok) {
  const r = await act(() => api(path, { method: 'POST', body }), ok);
  load();
  return r;
}

/** Ask for a new name; true when it was changed. */
export async function renameSession(s) {
  const title = prompt(t('sessions.renamePrompt'), s.title || '')?.trim();
  return !!title && title !== s.title && !!(await act(() => api(`/api/sessions/${s.id}/rename`, { method: 'POST', body: { title } }), t('sessions.renamed')));
}

function startForm() {
  const where = chatPicker();
  const text = el('textarea', { rows: 3, maxlength: 8000, placeholder: t('sessions.start.placeholder') });
  const box = el('div', { class: 'box', hidden: true },
    el('h2', { text: t('sessions.start.title') }),
    el('p', { class: 'muted small' }, t('sessions.start.help'), ' ', el('a', { href: '#group-create', text: t('nav.group-create') })),
    field(t('sessions.start.where'), where),
    field(t('sessions.start.text'), text),
    el('div', { class: 'buttons' },
      el('button', { class: 'primary', text: t('sessions.start.go'), onclick: async (e) => {
        const to = where.read();
        if (!to || !text.value.trim()) return toast(t('sessions.start.missing'), 'error');
        e.target.disabled = true;
        const r = await act(() => api('/api/sessions/start', { method: 'POST', body: { ...to, text: text.value } }), t('sessions.start.done'));
        e.target.disabled = false;
        if (!r) return;
        text.value = '';
        box.hidden = true;
        // Starting takes a few seconds; leave the page alone when the person went elsewhere.
        if (r.sessionId && box.closest('section').hidden === false) location.hash = `#workbench:${r.sessionId}`;
      } }),
      el('button', { text: t('common.cancel'), onclick: () => (box.hidden = true) })),
  );
  return box;
}

function actions(s, compact) {
  const out = [];
  if (s.column === 'closed') {
    if (can.admin()) out.push(el('button', { class: 'link', text: t('sessions.resume'), onclick: () => confirm(t('sessions.resumeConfirm', { id: s.id.slice(0, 8) })) && post(`/api/sessions/${s.id}/resume`, undefined, t('sessions.resumed')) }));
    if (s.link) out.push(el('a', { href: s.link, target: '_blank', rel: 'noopener', text: t('common.openChat') }));
    return out;
  }
  if (s.link) out.push(el('a', { href: s.link, target: '_blank', rel: 'noopener', text: t('common.openChat') }));
  if (can.admin()) {
    if (s.tmux) {
      out.push(el('a', { href: `#workbench:${s.id}`, text: t('sessions.cockpit') }));
      if (!compact) {
        out.push(el('a', { href: `/term/${s.id}`, target: '_blank', rel: 'noopener', text: t('sessions.termRead') }));
        out.push(el('button', { class: 'link', text: t('sessions.termWrite'), onclick: () => openWritable(s.id) }));
      }
    }
    out.push(el('button', { class: 'link', text: t('common.rename'), onclick: async () => (await renameSession(s)) && load() }));
    if (s.status === 'busy') out.push(el('button', { class: 'link', text: t('sessions.interrupt'), onclick: () => post(`/api/sessions/${s.id}/interrupt`) }));
    if (!compact) {
      out.push(el('button', { class: 'link', text: t('sessions.restart'), title: t('sessions.restartTitle'), onclick: () => confirm(t('sessions.restartConfirm')) && post(`/api/sessions/${s.id}/restart`, undefined, (r) => r.message || t('sessions.restarted')) }));
      out.push(el('button', { class: 'link', text: s.locked ? t('sessions.unlock') : t('sessions.lock'), title: t('sessions.lockTitle'), onclick: () => post(`/api/sessions/${s.id}/lock`, { locked: !s.locked }) }));
      out.push(el('button', { class: 'link', text: t('sessions.copyRepro'), onclick: async () => {
        const r = await act(() => api(`/api/sessions/${s.id}/repro`));
        if (r) copyText(r.command);
      } }));
    }
    out.push(el('button', { class: 'link danger', text: t('common.close'), onclick: () => confirm(t('sessions.closeConfirm', { id: s.id.slice(0, 8) })) && post(`/api/sessions/${s.id}/close`) }));
  }
  return out;
}

function filtered() {
  const q = ui.q.value.trim().toLowerCase();
  const f = { bot: ui.bot.value, agent: ui.agent.value, status: ui.status.value, chat: ui.chat.read()?.chatId };
  const match = (s) =>
    (!f.bot || (s.target.bot || '') === f.bot) &&
    (!f.agent || s.agent === f.agent) &&
    (!f.status || (f.status === 'needs_you' ? s.column === 'needs_you' : f.status === 'closed' ? s.column === 'closed' : s.status === f.status && s.column !== 'closed')) &&
    (!f.chat || s.target.chatId === f.chat) &&
    (!q || [s.id, s.title, s.cwd, s.agent, String(s.target.chatId), s.lastPrompt].some((x) => x && String(x).toLowerCase().includes(q)));
  return [...data.sessions, ...data.closed].filter(match);
}

function card(s) {
  return el('div', { class: `card ${s.column}` },
    el('div', { class: 'card-title' },
      el('span', { class: 'mono small muted', text: s.id.slice(0, 8) }),
      el('span', { text: s.title || s.lastPrompt || t('sessions.untitled') }),
      s.locked ? el('span', { class: 'tag', text: t('sessions.locked') }) : null,
    ),
    el('div', { class: 'muted small' }, `${s.agent} · ${where(s.target)}`),
    el('div', { class: 'small' },
      s.column === 'closed' ? el('span', { class: 'muted', text: t('sessions.closedAt', { time: fmtTime(s.closedAt) }) }) : statusDot(s.status, s.attention ? ATTENTION()[s.attention] || s.attention : undefined),
      el('span', { class: 'muted', text: ` · ${fmtAgo(s.updatedAt)}` }),
    ),
    el('div', { class: 'card-actions small' }, ...actions(s, true)),
  );
}

function renderBoard(rows) {
  ui.body.replaceChildren(
    el('div', { class: 'board' },
      ...COLUMNS().map(([id, title]) => {
        const items = rows.filter((s) => s.column === id);
        return el('div', { class: 'col' }, el('div', { class: 'col-head' }, el('span', { text: title }), el('span', { class: 'muted', text: String(items.length) })), ...items.map(card));
      }),
    ),
  );
}

function renderTable(rows) {
  const all = el('input', { type: 'checkbox', title: t('sessions.selectAll'), onchange: (e) => {
    for (const s of rows) if (s.column !== 'closed') e.target.checked ? selected.add(s.id) : selected.delete(s.id);
    render();
  } });
  const tbody = el('tbody', {},
    ...rows.map((s) =>
      el('tr', { class: s.column === 'closed' ? 'dim' : '' },
        el('td', {}, s.column === 'closed' || !can.admin() ? null : el('input', { type: 'checkbox', checked: selected.has(s.id), onchange: (e) => (e.target.checked ? selected.add(s.id) : selected.delete(s.id), updateBatch()) })),
        el('td', { class: 'mono' }, s.id.slice(0, 8), s.attach ? el('code', { class: 'attach', text: s.attach, title: t('sessions.attachTitle') }) : null),
        el('td', {}, s.title || '', s.locked ? el('span', { class: 'tag', text: t('sessions.locked') }) : null),
        el('td', { text: s.agent }),
        el('td', { class: 'mono', text: where(s.target) }),
        el('td', { class: 'mono path', text: s.cwd }),
        el('td', {}, s.column === 'closed' ? el('span', { class: 'muted', text: t('sessions.closed') }) : statusDot(s.status, s.attention ? ATTENTION()[s.attention] || s.attention : undefined)),
        el('td', { text: fmtAgo(s.updatedAt) }),
        el('td', { class: 'actions' }, ...actions(s, false)),
      ),
    ),
  );
  ui.body.replaceChildren(
    el('div', { class: 'scroll' },
      el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, can.admin() ? all : null), ...[t('common.session'), t('common.name'), 'Agent', t('sessions.th.chat'), t('sessions.th.cwd'), t('common.status'), t('common.update'), t('common.actions')].map((h) => el('th', { text: h })))), tbody),
    ),
  );
}

function updateBatch() {
  for (const id of [...selected]) if (!data.sessions.some((s) => s.id === id)) selected.delete(id);
  ui.batch.hidden = !selected.size;
  ui.batchCount.textContent = t('sessions.selected', { n: selected.size });
}

function render() {
  const rows = filtered();
  if (view() === 'board') renderBoard(rows);
  else renderTable(rows);
  for (const b of ui.views.children) b.classList.toggle('on', b.dataset.v === view());
  updateBatch();
  const n = data.sessions.length;
  ui.h.meta.textContent = t('sessions.meta', { n, m: data.sessions.filter((s) => s.column === 'needs_you').length });
}

async function load() {
  data = await api('/api/sessions/board');
  const fill = (sel, items, all) => {
    const cur = sel.value;
    sel.replaceChildren(el('option', { value: '', text: all }), ...items.map((x) => el('option', { value: x, text: x })));
    sel.value = items.includes(cur) ? cur : '';
  };
  fill(ui.bot, data.bots, t('sessions.allBots'));
  // Only agents that have a session: the full list is mostly CLIs nobody installed.
  fill(ui.agent, data.agents.filter((a) => [...data.sessions, ...data.closed].some((s) => s.agent === a)), t('sessions.allAgents'));
  render();
}

async function cleanup(hours) {
  const dry = await act(() => api('/api/sessions/cleanup', { method: 'POST', body: { hours, dryRun: true } }), null);
  if (!dry) return;
  if (!dry.matched) return toast(t('sessions.clean.none'));
  if (!confirm(hours ? t('sessions.clean.confirmOver', { n: dry.matched, age: CLEAN().find((c) => c[0] === hours)[1] }) : t('sessions.clean.confirmAll', { n: dry.matched }))) return;
  await post('/api/sessions/cleanup', { hours }, (r) => (r.failed ? t('sessions.clean.doneFailed', { n: r.closed, failed: r.failed }) : t('sessions.clean.done', { n: r.closed })));
}

export default {
  id: 'sessions',
  get title() { return t('nav.sessions'); },
  group: 'collab',
  role: 'viewer',
  interval: 5000,
  mount(root) {
    const sel = (opts) => el('select', { onchange: render }, ...opts);
    const views = el('span', { class: 'seg' },
      el('button', { 'data-v': 'board', text: t('sessions.view.board'), onclick: () => (localStorage.setItem('tgmux-sessions-view', 'board'), render()) }),
      el('button', { 'data-v': 'table', text: t('sessions.view.table'), onclick: () => (localStorage.setItem('tgmux-sessions-view', 'table'), render()) }),
    );
    const cleanSel = el('select', { onchange: (e) => {
      const v = e.target.value;
      e.target.value = '';
      if (v !== '') cleanup(Number(v));
    } }, el('option', { value: '', text: t('sessions.clean.menu') }), ...CLEAN().map(([h, age]) => el('option', { value: String(h), text: h ? t('sessions.clean.over', { age }) : t('sessions.clean.allIdle') })));
    ui = {
      views,
      q: el('input', { type: 'search', placeholder: t('sessions.searchPlaceholder'), oninput: render }),
      bot: sel([]),
      agent: sel([]),
      status: sel([['', t('sessions.allStatuses')], ['needs_you', t('sessions.col.needsYou')], ['busy', t('common.running')], ['idle', t('sessions.col.idle')], ['stopped', t('sessions.status.stopped')], ['closed', t('sessions.closed')]].map(([v, label]) => el('option', { value: v, text: label }))),
      chat: chatPicker({ empty: t('history.allChats'), change: render }),
      batchCount: el('span', { class: 'muted' }),
      body: el('div'),
    };
    ui.batch = el('div', { class: 'batch', hidden: true },
      ui.batchCount,
      el('button', { class: 'link danger', text: t('sessions.batch.close'), onclick: async () => {
        if (!confirm(t('sessions.batch.closeConfirm', { n: selected.size }))) return;
        await post('/api/sessions/batch-close', { ids: [...selected] }, (r) => t('sessions.batch.closed', { n: r.results.filter((x) => x.ok).length }));
        selected.clear();
      } }),
      el('button', { class: 'link', text: t('sessions.batch.addToRoom'), onclick: () => {
        const n = addToRoom([...selected].filter((id) => data.sessions.find((s) => s.id === id)?.tmux));
        toast(n ? t('sessions.batch.added', { n }) : t('sessions.batch.noTerm'));
      } }),
      el('a', { href: '#monitor-room', text: t('sessions.batch.openRoom') }),
      el('button', { class: 'link', text: t('sessions.batch.clear'), onclick: () => (selected.clear(), render()) }),
    );
    const start = can.admin() ? startForm() : null;
    ui.h = head(t('sessions.heading'), views, start ? el('button', { class: 'primary', text: t('sessions.start.title'), onclick: () => (start.hidden = !start.hidden) }) : null, can.global() ? cleanSel : null);
    root.append(ui.h, start ?? '', el('div', { class: 'filters' }, ui.q, ui.bot, ui.agent, ui.status, ui.chat), ui.batch, ui.body);
  },
  load,
};
