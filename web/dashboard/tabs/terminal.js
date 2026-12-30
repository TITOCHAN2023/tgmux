// 終端 (botmux #/terminal): shells on the host (tmux sessions tgmux-host-*), behind the lock in
// src/dashboard/shell-gate.ts: ask here, press the shown number in Telegram.
import { api, el, head, act, fmtTime } from '../core.js';
import { t } from '../i18n.js';

let ui;
let open = '';
let clock = 0;
let until = 0;

/** What is on screen: redrawn only when it changes, or a poll would swallow clicks and focus. */
let shown = '';
/** Number of the last load() asked for / shown: an older answer, or one after leaving the page, is dropped. */
let turn = 0;
let done = 0;

const post = (path, body, msg) => act(() => api(`/api/host-terminals${path}`, { method: 'POST', body }), msg);

/** Shell width that fits the frame, so that lines are not cut on a phone. */
function columns() {
  const probe = el('pre', { class: 'screen', text: '0'.repeat(100), style: 'position:absolute;visibility:hidden;width:auto;height:auto' });
  ui.frame.append(probe);
  const box = getComputedStyle(probe);
  const char = (probe.clientWidth - parseFloat(box.paddingLeft) - parseFloat(box.paddingRight)) / 100;
  probe.remove();
  return Math.max(40, Math.min(200, Math.floor((ui.frame.clientWidth - 48) / (char || 8))));
}

function tick(key) {
  const s = Math.max(0, Math.round((until - Date.now()) / 1000));
  ui.left.textContent = until ? t(key, { left: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }) : '';
}

export default {
  id: 'terminal',
  get title() {
    return t('nav.terminal');
  },
  group: 'admin',
  role: 'owner',
  interval: 3000,
  mount(root) {
    ui = { gate: el('div', { class: 'shell-gate' }), tabs: el('div', { class: 'seg shell-tabs' }), frame: el('div', { class: 'host-term' }), left: el('span', { class: 'muted small' }) };
    ui.add = el('button', { class: 'link', text: t('terminal.newShell'), onclick: async () => {
      const term = await post('', { cols: columns() });
      if (term) open = term.name;
      this.load();
    } });
    ui.lock = el('button', { class: 'link danger', text: t('terminal.lock'), onclick: async () => (await post('/lock'), this.load()) });
    const h = head(t('terminal.title'), ui.left, ui.add, ui.lock);
    h.meta.textContent = t('terminal.meta');
    root.append(h, ui.gate, ui.tabs, ui.frame);
  },
  leave() {
    done = ++turn;
    clearInterval(clock);
  },
  async load() {
    const mine = ++turn;
    const r = await api('/api/host-terminals');
    if (mine < done) return;
    done = mine;
    const on = r.state === 'open';
    ui.add.hidden = ui.lock.hidden = !on;
    ui.gate.hidden = on;
    ui.tabs.hidden = !r.terminals.length;
    until = r.left ? Date.now() + r.left : 0;
    clearInterval(clock);
    const key = on ? 'terminal.left' : 'terminal.leftPending';
    tick(key);
    if (until) clock = setInterval(() => tick(key), 1000);
    if (!r.terminals.some((x) => x.name === open)) open = r.terminals[0]?.name || '';
    const now = JSON.stringify([r.state, r.code, r.last, r.terminals.map((x) => x.name), open]);
    if (now === shown) return;
    shown = now;
    if (!on) {
      ui.tabs.replaceChildren();
      ui.frame.replaceChildren();
      return this.gate(r);
    }
    ui.gate.replaceChildren();
    ui.tabs.replaceChildren(
      ...r.terminals.map((term) =>
        el('span', { class: `tabchip${term.name === open ? ' on' : ''}` },
          el('button', { text: `${term.name.slice(11)} · ${fmtTime(term.createdAt)}`, onclick: () => ((open = term.name), this.load()) }),
          el('button', { class: 'link danger', text: '✕', title: t('terminal.killTitle'), onclick: async () => {
            if (!confirm(t('terminal.killConfirm'))) return;
            await post(`/${term.name}/kill`);
            this.load();
          } }),
        ),
      ),
    );
    const cur = ui.frame.firstChild?.dataset?.name;
    if (!open) ui.frame.replaceChildren(el('p', { class: 'muted', text: t('terminal.empty') }));
    else if (cur !== open) {
      const f = el('iframe', { src: `/host/${open}?embed=1`, class: 'term-frame tall', title: t('terminal.title') });
      f.dataset.name = open;
      ui.frame.replaceChildren(f);
    }
  },
  /** What stands in the way of the shell, and the next step. */
  gate(r) {
    if (r.state === 'off') return ui.gate.replaceChildren(el('p', { text: t('terminal.off') }));
    if (r.state === 'pending') return ui.gate.replaceChildren(el('p', { text: t('terminal.pending') }), el('p', { class: 'shell-code', text: r.code }));
    ui.gate.replaceChildren(
      el('p', { text: [r.last && t(`terminal.last.${r.last}`), t('terminal.lockedHint')].filter(Boolean).join(' ') }),
      el('button', { class: 'primary', text: t('terminal.unlock'), onclick: async (e) => {
        e.target.disabled = true;
        await post('/unlock', undefined, null);
        shown = '';
        this.load();
      } }),
    );
  },
};
