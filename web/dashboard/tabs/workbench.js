// 駕駛艙 (botmux workbench): session list grouped by state on the left; on the right the live
// terminal (read-only, "接管輸入" for a writable grant), a box that sends a message to the
// session through the same path as a Telegram message, and the recent conversation.
// Narrow screens (and the Telegram Mini App) get a list → detail flow ("dock").
import { api, el, head, act, toast, fmtAgo, fmtTime, where, statusDot, can, showError } from '../core.js';
import { renameSession } from './sessions.js';
import { t } from '../i18n.js';

let ui;
let sessions = [];
let current = '';
let termFor = '';
let writableUntil = 0;
let lastMsgs = '';

const GROUPS = () => [
  ['needs', t('workbench.group.needs'), (s) => !!s.attention],
  ['running', t('common.running'), (s) => !s.attention && s.status === 'busy'],
  ['recent', t('workbench.group.other'), (s) => !s.attention && s.status !== 'busy'],
];

function list() {
  const q = ui.q.value.trim().toLowerCase();
  const rows = sessions.filter((s) => !q || [s.id, s.title, s.cwd, s.agent, String(s.target.chatId)].some((x) => x && String(x).toLowerCase().includes(q)));
  ui.list.replaceChildren(
    ...GROUPS().flatMap(([id, title, pred]) => {
      const items = rows.filter(pred);
      if (!items.length) return [];
      return [
        el('div', { class: 'wb-group', text: `${title} · ${items.length}` }),
        ...items.map((s) =>
          el('a', { href: `#workbench:${s.id}`, class: `wb-item${s.id === current ? ' on' : ''}${s.attention ? ' needs' : ''}` },
            el('div', { class: 'wb-title', text: s.title || s.id.slice(0, 8) }),
            el('div', { class: 'muted small' }, statusDot(s.status, s.attention ? t('workbench.attention') : undefined), ` · ${s.agent} · ${fmtAgo(s.updatedAt)}`),
          ),
        ),
      ];
    }),
  );
  if (!rows.length) ui.list.append(el('p', { class: 'muted small', text: t('workbench.empty') }));
}

async function openTerm(scope) {
  const s = sessions.find((x) => x.id === current);
  if (!s?.tmux) {
    ui.term.replaceChildren(el('p', { class: 'muted small', text: s ? t('workbench.noTerm') : '' }));
    termFor = '';
    return;
  }
  const r = await act(() => api(`/api/sessions/${s.id}/term-grant`, { method: 'POST', body: { scope } }), null);
  if (!r) return;
  const [p, frag] = r.path.split('#');
  ui.term.replaceChildren(el('iframe', { src: `${p}?embed=1#${frag}`, title: t('workbench.terminal'), class: 'term-frame' }));
  termFor = s.id;
  writableUntil = scope === 'write' ? r.exp : 0;
  renderTermBar();
}

function renderTermBar() {
  const s = sessions.find((x) => x.id === current);
  ui.termBar.replaceChildren(...[
    el('span', { class: 'muted small', text: writableUntil ? t('workbench.writableUntil', { time: fmtTime(writableUntil) }) : t('workbench.readOnly') }),
    s?.tmux && can.admin()
      ? writableUntil
        ? el('button', { class: 'link', text: t('workbench.release'), onclick: () => openTerm('read') })
        : el('button', { class: 'link', text: t('workbench.takeOver'), onclick: () => openTerm('write') })
      : null,
    s?.tmux ? el('a', { href: `/term/${s.id}`, target: '_blank', rel: 'noopener', text: t('workbench.newTab') }) : null,
  ].filter(Boolean));
}

async function loadMessages() {
  if (!current) return;
  const r = await api(`/api/sessions/${current}/messages?limit=20`).catch(() => null);
  if (!r) {
    ui.msgs.replaceChildren(el('p', { class: 'muted small', text: t('workbench.noHistory') }));
    return;
  }
  const key = JSON.stringify(r.messages.map((m) => [m.ts, m.text.length]));
  if (key === lastMsgs) return;
  lastMsgs = key;
  ui.msgs.replaceChildren(
    ...r.messages.map((m) =>
      el('div', { class: `msg ${m.direction}` }, el('div', { class: 'muted small', text: `${m.direction === 'out' ? 'bot' : m.from || t('workbench.user')} · ${fmtTime(m.ts)}` }), el('div', { class: 'msg-text', text: m.text })),
    ),
  );
  ui.msgs.scrollTop = ui.msgs.scrollHeight;
}

function detail() {
  const s = sessions.find((x) => x.id === current);
  document.body.classList.toggle('wb-detail', !!s);
  if (!s) {
    ui.title.textContent = current ? t('workbench.gone') : t('workbench.pick');
    ui.info.replaceChildren();
    return;
  }
  ui.title.textContent = s.title || s.id.slice(0, 8);
  ui.info.replaceChildren(...[
    el('span', { class: 'mono small', text: s.id.slice(0, 8) }),
    el('span', { class: 'muted small', text: `${s.agent} · ${where(s.target)} · ${s.cwd}` }),
    statusDot(s.status, s.attention ? t('workbench.attention') : undefined),
    can.admin() ? el('button', { class: 'link', text: t('common.rename'), onclick: async () => (await renameSession(s)) && ui.reload() }) : null,
    s.link ? el('a', { href: s.link, target: '_blank', rel: 'noopener', text: t('common.openChat') }) : null,
    s.status === 'busy' && can.admin() ? el('button', { class: 'link', text: t('workbench.interrupt'), onclick: () => act(() => api(`/api/sessions/${s.id}/interrupt`, { method: 'POST' }), t('workbench.interrupted')) }) : null,
  ].filter(Boolean));
  if (termFor !== s.id) {
    writableUntil = 0;
    openTerm('read');
  } else renderTermBar();
}

async function send(e) {
  e.preventDefault();
  const text = ui.input.value.trim();
  if (!text || !current) return;
  ui.sendBtn.disabled = true;
  try {
    await api(`/api/sessions/${current}/send`, { method: 'POST', body: { text } });
    ui.input.value = '';
    toast(t('workbench.sent'));
    setTimeout(loadMessages, 1500);
  } catch (err) {
    showError(t('workbench.sendFailed', { error: err.message }));
  } finally {
    ui.sendBtn.disabled = false;
  }
}

export default {
  id: 'workbench',
  get title() { return t('nav.workbench'); },
  group: 'overview',
  role: 'admin',
  interval: 4000,
  mount(root) {
    ui = {
      q: el('input', { type: 'search', placeholder: t('workbench.search') }),
      list: el('div', { class: 'wb-list' }),
      title: el('h2'),
      info: el('div', { class: 'wb-info' }),
      termBar: el('div', { class: 'wb-termbar' }),
      term: el('div', { class: 'wb-term' }),
      msgs: el('div', { class: 'wb-msgs' }),
      input: el('textarea', { rows: 2, placeholder: t('workbench.inputPlaceholder'), maxlength: 8000 }),
      sendBtn: el('button', { type: 'submit', class: 'primary', text: t('workbench.send') }),
    };
    ui.q.addEventListener('input', list);
    ui.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) send(e);
    });
    const back = el('a', { href: '#workbench', class: 'wb-back', text: t('workbench.back') });
    root.append(
      el('div', { class: 'workbench' },
        el('aside', { class: 'wb-side' }, head(t('workbench.heading')), ui.q, ui.list),
        el('div', { class: 'wb-main' },
          back,
          ui.title,
          ui.info,
          ui.termBar,
          ui.term,
          el('form', { class: 'wb-send', onsubmit: send }, ui.input, ui.sendBtn),
          el('div', { class: 'muted small', text: t('workbench.recent') }),
          ui.msgs,
        ),
      ),
    );
    document.addEventListener('keydown', (e) => {
      if (document.body.dataset.tab !== 'workbench' || /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '')) return;
      if (e.key === '/') {
        e.preventDefault();
        ui.q.focus();
      }
      if (e.key === 'j' || e.key === 'k') {
        const items = [...ui.list.querySelectorAll('.wb-item')];
        const i = items.findIndex((a) => a.classList.contains('on'));
        const next = items[Math.max(0, Math.min(items.length - 1, i + (e.key === 'j' ? 1 : -1)))];
        if (next) location.hash = next.getAttribute('href');
      }
    });
  },
  async load(_s, { arg }) {
    const r = await api('/api/sessions/board');
    sessions = r.sessions;
    if (arg !== current) lastMsgs = '';
    current = arg || '';
    ui.reload = () => this.load(_s, { arg });
    // Wide screens open the session that matters most right away; narrow ones start with the list.
    if (!current && innerWidth > 820 && sessions.length) {
      const rank = (s) => (s.attention ? 0 : s.status === 'busy' ? 1 : s.tmux ? 2 : 3);
      const best = [...sessions].sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt)[0];
      return location.replace(`#workbench:${best.id}`);
    }
    list();
    detail();
    loadMessages();
  },
  leave() {
    document.body.classList.remove('wb-detail');
  },
};
