// 監控室 (botmux monitor room): several session terminals side by side (read-only).
// The list lives in this browser (localStorage); add sessions from 會話 → 選取 → 加入監控室.
import { api, el, head, act } from '../core.js';
import { t } from '../i18n.js';

const KEY = 'tgmux-room';
let ui;
let shown = '';

export function roomIds() {
  try {
    return JSON.parse(localStorage.getItem(KEY) || '[]').filter((x) => /^[0-9a-f-]{36}$/.test(x));
  } catch {
    return [];
  }
}

export function addToRoom(ids) {
  const cur = roomIds();
  let n = 0;
  for (const id of ids) if (!cur.includes(id)) (cur.push(id), n++);
  localStorage.setItem(KEY, JSON.stringify(cur.slice(-12)));
  return n;
}

function remove(id) {
  localStorage.setItem(KEY, JSON.stringify(roomIds().filter((x) => x !== id)));
  shown = '';
}

export default {
  id: 'monitor-room',
  get title() { return t('nav.monitor-room'); },
  group: 'analytics',
  role: 'admin',
  interval: 10000,
  mount(root) {
    ui = { h: head(t('nav.monitor-room'), el('button', { class: 'link', text: t('monitorRoom.clear'), onclick: () => (localStorage.setItem(KEY, '[]'), (shown = ''), this.load()) })), grid: el('div', { class: 'room' }) };
    root.append(ui.h, ui.grid);
  },
  async load() {
    const { sessions } = await api('/api/sessions/board');
    const live = new Set(sessions.filter((s) => s.tmux).map((s) => s.id));
    const ids = roomIds().filter((id) => live.has(id));
    ui.h.meta.textContent = ids.length ? t('monitorRoom.count', { n: ids.length }) : '';
    const key = ids.join(',');
    if (key === shown) return;
    shown = key;
    if (!ids.length) {
      ui.grid.replaceChildren(el('p', { class: 'muted', text: t('monitorRoom.empty') }));
      return;
    }
    const cells = [];
    for (const id of ids) {
      const s = sessions.find((x) => x.id === id);
      const r = await act(() => api(`/api/sessions/${id}/term-grant`, { method: 'POST', body: { scope: 'read' } }));
      const [p, frag] = (r?.path || '').split('#');
      cells.push(
        el('div', { class: 'room-cell' },
          el('div', { class: 'room-head' }, el('a', { href: `#workbench:${id}`, text: s.title || id.slice(0, 8) }), el('span', { class: 'muted small', text: ` ${s.agent}` }), el('button', { class: 'link', text: t('monitorRoom.remove'), onclick: () => (remove(id), this.load()) })),
          r ? el('iframe', { src: `${p}?embed=1#${frag}`, class: 'term-frame', title: s.title || id }) : el('p', { class: 'muted small', text: t('monitorRoom.openFailed') }),
        ),
      );
    }
    ui.grid.replaceChildren(...cells);
  },
};
