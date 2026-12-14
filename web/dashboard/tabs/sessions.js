// 會話 v2: kanban / table, filters, search, batch close, clean idle, lock, restart,
// open in Telegram, terminals, copy repro command, add to monitor room.
import { api, el, head, can, act, toast, fmtAgo, fmtTime, where, statusDot, copyText, showError } from '../core.js';
import { addToRoom } from './monitor-room.js';

const COLUMNS = [
  ['needs_you', '需要你'],
  ['running', '執行中'],
  ['idle', '閒置'],
  ['closed', '最近關閉'],
];
const ATTENTION = { ask: '等你回答' };
const CLEAN = [[1, '1 小時'], [24, '24 小時'], [72, '72 小時'], [168, '7 天'], [336, '14 天'], [720, '30 天'], [0, '全部']];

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
    showError(`無法取得可寫連結：${e.message}`);
  }
}

async function post(path, body, ok) {
  const r = await act(() => api(path, { method: 'POST', body }), ok);
  load();
  return r;
}

function actions(s, compact) {
  const out = [];
  if (s.column === 'closed') {
    if (can.admin()) out.push(el('button', { class: 'link', text: '恢復', onclick: () => confirm(`恢復會話 ${s.id.slice(0, 8)}？`) && post(`/api/sessions/${s.id}/resume`, undefined, '已恢復') }));
    if (s.link) out.push(el('a', { href: s.link, target: '_blank', rel: 'noopener', text: '開啟聊天' }));
    return out;
  }
  if (s.link) out.push(el('a', { href: s.link, target: '_blank', rel: 'noopener', text: '開啟聊天' }));
  if (can.admin()) {
    if (s.tmux) {
      out.push(el('a', { href: `#workbench:${s.id}`, text: '駕駛艙' }));
      if (!compact) {
        out.push(el('a', { href: `/term/${s.id}`, target: '_blank', rel: 'noopener', text: '唯讀終端' }));
        out.push(el('button', { class: 'link', text: '可寫終端', onclick: () => openWritable(s.id) }));
      }
    }
    if (s.status === 'busy') out.push(el('button', { class: 'link', text: '中斷', onclick: () => post(`/api/sessions/${s.id}/interrupt`) }));
    if (!compact) {
      out.push(el('button', { class: 'link', text: '重啟 CLI', title: '保留上下文重新啟動 CLI（同 /restart）', onclick: () => confirm('重新啟動這個會話的 CLI？') && post(`/api/sessions/${s.id}/restart`, undefined, (r) => r.message || '已重啟') }));
      out.push(el('button', { class: 'link', text: s.locked ? '解鎖' : '鎖定', title: '鎖定的會話不會被「清理閒置」關閉', onclick: () => post(`/api/sessions/${s.id}/lock`, { locked: !s.locked }) }));
      out.push(el('button', { class: 'link', text: '複製復現指令', onclick: async () => {
        const r = await act(() => api(`/api/sessions/${s.id}/repro`));
        if (r) copyText(r.command);
      } }));
    }
    out.push(el('button', { class: 'link danger', text: '關閉', onclick: () => confirm(`關閉會話 ${s.id.slice(0, 8)}？CLI 行程會結束，聊天室的下一則訊息會開新會話。`) && post(`/api/sessions/${s.id}/close`) }));
  }
  return out;
}

function filtered() {
  const q = ui.q.value.trim().toLowerCase();
  const f = { bot: ui.bot.value, agent: ui.agent.value, status: ui.status.value, chat: ui.chat.value.trim() };
  const match = (s) =>
    (!f.bot || (s.target.bot || '') === f.bot) &&
    (!f.agent || s.agent === f.agent) &&
    (!f.status || (f.status === 'needs_you' ? s.column === 'needs_you' : f.status === 'closed' ? s.column === 'closed' : s.status === f.status && s.column !== 'closed')) &&
    (!f.chat || String(s.target.chatId).includes(f.chat)) &&
    (!q || [s.id, s.title, s.cwd, s.agent, String(s.target.chatId), s.lastPrompt].some((x) => x && String(x).toLowerCase().includes(q)));
  return [...data.sessions, ...data.closed].filter(match);
}

function card(s) {
  return el('div', { class: `card ${s.column}` },
    el('div', { class: 'card-title' },
      el('span', { class: 'mono small muted', text: s.id.slice(0, 8) }),
      el('span', { text: s.title || s.lastPrompt || '（未命名）' }),
      s.locked ? el('span', { class: 'tag', text: '已鎖定' }) : null,
    ),
    el('div', { class: 'muted small' }, `${s.agent} · ${where(s.target)}`),
    el('div', { class: 'small' },
      s.column === 'closed' ? el('span', { class: 'muted', text: `關閉於 ${fmtTime(s.closedAt)}` }) : statusDot(s.status, s.attention ? ATTENTION[s.attention] || s.attention : undefined),
      el('span', { class: 'muted', text: ` · ${fmtAgo(s.updatedAt)}` }),
    ),
    el('div', { class: 'card-actions small' }, ...actions(s, true)),
  );
}

function renderBoard(rows) {
  ui.body.replaceChildren(
    el('div', { class: 'board' },
      ...COLUMNS.map(([id, title]) => {
        const items = rows.filter((s) => s.column === id);
        return el('div', { class: 'col' }, el('div', { class: 'col-head' }, el('span', { text: title }), el('span', { class: 'muted', text: String(items.length) })), ...items.map(card));
      }),
    ),
  );
}

function renderTable(rows) {
  const all = el('input', { type: 'checkbox', title: '全選', onchange: (e) => {
    for (const s of rows) if (s.column !== 'closed') e.target.checked ? selected.add(s.id) : selected.delete(s.id);
    render();
  } });
  const tbody = el('tbody', {},
    ...rows.map((s) =>
      el('tr', { class: s.column === 'closed' ? 'dim' : '' },
        el('td', {}, s.column === 'closed' || !can.admin() ? null : el('input', { type: 'checkbox', checked: selected.has(s.id), onchange: (e) => (e.target.checked ? selected.add(s.id) : selected.delete(s.id), updateBatch()) })),
        el('td', { class: 'mono' }, s.id.slice(0, 8), s.attach ? el('code', { class: 'attach', text: s.attach, title: '在主機上執行以進入 tmux' }) : null),
        el('td', {}, s.title || '', s.locked ? el('span', { class: 'tag', text: '已鎖定' }) : null),
        el('td', { text: s.agent }),
        el('td', { class: 'mono', text: where(s.target) }),
        el('td', { class: 'mono path', text: s.cwd }),
        el('td', {}, s.column === 'closed' ? el('span', { class: 'muted', text: '已關閉' }) : statusDot(s.status, s.attention ? ATTENTION[s.attention] || s.attention : undefined)),
        el('td', { text: fmtAgo(s.updatedAt) }),
        el('td', { class: 'actions' }, ...actions(s, false)),
      ),
    ),
  );
  ui.body.replaceChildren(
    el('div', { class: 'scroll' },
      el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, can.admin() ? all : null), ...['會話', '名稱', 'Agent', '聊天 / 話題', '工作目錄', '狀態', '更新', '操作'].map((t) => el('th', { text: t })))), tbody),
    ),
  );
}

function updateBatch() {
  for (const id of [...selected]) if (!data.sessions.some((s) => s.id === id)) selected.delete(id);
  ui.batch.hidden = !selected.size;
  ui.batchCount.textContent = `已選 ${selected.size} 個`;
}

function render() {
  const rows = filtered();
  if (view() === 'board') renderBoard(rows);
  else renderTable(rows);
  for (const b of ui.views.children) b.classList.toggle('on', b.dataset.v === view());
  updateBatch();
  const n = data.sessions.length;
  ui.h.meta.textContent = `${n} 個進行中 · ${data.sessions.filter((s) => s.column === 'needs_you').length} 個需要你 · 每 5 秒更新`;
}

async function load() {
  data = await api('/api/sessions/board');
  const fill = (sel, items, all) => {
    const cur = sel.value;
    sel.replaceChildren(el('option', { value: '', text: all }), ...items.map((x) => el('option', { value: x, text: x })));
    sel.value = items.includes(cur) ? cur : '';
  };
  fill(ui.bot, data.bots, '所有 bot');
  fill(ui.agent, data.agents, '所有 agent');
  render();
}

async function cleanup(hours) {
  const dry = await act(() => api('/api/sessions/cleanup', { method: 'POST', body: { hours, dryRun: true } }));
  if (!dry) return;
  if (!dry.matched) return toast('沒有符合條件的閒置會話（執行中、等你回答和鎖定的會話不會被清理）。');
  if (!confirm(`關閉 ${dry.matched} 個閒置${hours ? `超過 ${CLEAN.find((c) => c[0] === hours)[1]}` : ''}的會話？\n執行中、等你回答和鎖定的會話不會被清理。`)) return;
  await post('/api/sessions/cleanup', { hours }, (r) => `已關閉 ${r.closed} 個${r.failed ? `，${r.failed} 個失敗` : ''}`);
}

export default {
  id: 'sessions',
  title: '會話',
  group: '協作',
  role: 'viewer',
  interval: 5000,
  mount(root) {
    const sel = (opts) => el('select', { onchange: render }, ...opts);
    const views = el('span', { class: 'seg' },
      el('button', { 'data-v': 'board', text: '看板', onclick: () => (localStorage.setItem('tgmux-sessions-view', 'board'), render()) }),
      el('button', { 'data-v': 'table', text: '表格', onclick: () => (localStorage.setItem('tgmux-sessions-view', 'table'), render()) }),
    );
    const cleanSel = el('select', { onchange: (e) => {
      const v = e.target.value;
      e.target.value = '';
      if (v !== '') cleanup(Number(v));
    } }, el('option', { value: '', text: '清理閒置…' }), ...CLEAN.map(([h, t]) => el('option', { value: String(h), text: h ? `閒置超過 ${t}` : '所有閒置會話' })));
    ui = {
      views,
      q: el('input', { type: 'search', placeholder: '搜尋標題、目錄、ID、聊天', oninput: render }),
      bot: sel([]),
      agent: sel([]),
      status: sel([['', '所有狀態'], ['needs_you', '需要你'], ['busy', '執行中'], ['idle', '閒置'], ['stopped', '未啟動'], ['closed', '已關閉']].map(([v, t]) => el('option', { value: v, text: t }))),
      chat: el('input', { type: 'search', placeholder: '聊天 ID', size: 14, oninput: render }),
      batchCount: el('span', { class: 'muted' }),
      body: el('div'),
    };
    ui.batch = el('div', { class: 'batch', hidden: true },
      ui.batchCount,
      el('button', { class: 'link danger', text: '關閉選取', onclick: async () => {
        if (!confirm(`關閉 ${selected.size} 個會話？`)) return;
        await post('/api/sessions/batch-close', { ids: [...selected] }, (r) => `已關閉 ${r.results.filter((x) => x.ok).length} 個`);
        selected.clear();
      } }),
      el('button', { class: 'link', text: '加入監控室', onclick: () => {
        const n = addToRoom([...selected].filter((id) => data.sessions.find((s) => s.id === id)?.tmux));
        toast(n ? `已加入 ${n} 個到監控室` : '選取的會話沒有終端');
      } }),
      el('a', { href: '#monitor-room', text: '開啟監控室' }),
      el('button', { class: 'link', text: '取消選取', onclick: () => (selected.clear(), render()) }),
    );
    ui.h = head('會話', views, can.admin() ? cleanSel : null);
    root.append(ui.h, el('div', { class: 'filters' }, ui.q, ui.bot, ui.agent, ui.status, ui.chat), ui.batch, ui.body);
  },
  load,
};
