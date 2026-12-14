// 終端 (botmux #/terminal): owner-only host shells (tmux sessions tgmux-host-*).
import { api, el, head, act, fmtTime } from '../core.js';
import { t } from '../i18n.js';

let ui;
let open = '';

export default {
  id: 'terminal',
  get title() {
    return t('nav.terminal');
  },
  group: 'admin',
  role: 'owner',
  mount(root) {
    ui = { tabs: el('div', { class: 'seg' }), frame: el('div', { class: 'host-term' }) };
    const add = el('button', { class: 'link', text: t('terminal.newShell'), onclick: async () => {
      const term = await act(() => api('/api/host-terminals', { method: 'POST' }));
      if (term) {
        open = term.name;
        this.load();
      }
    } });
    const h = head(t('terminal.title'), add);
    h.meta.textContent = t('terminal.meta');
    root.append(h, ui.tabs, ui.frame);
  },
  async load() {
    const { terminals } = await api('/api/host-terminals');
    if (!terminals.some((x) => x.name === open)) open = terminals[0]?.name || '';
    ui.tabs.replaceChildren(
      ...terminals.map((term) =>
        el('span', { class: `tabchip${term.name === open ? ' on' : ''}` },
          el('button', { text: `${term.name.slice(11)} · ${fmtTime(term.createdAt)}`, onclick: () => ((open = term.name), this.load()) }),
          el('button', { class: 'link danger', text: '✕', title: t('terminal.killTitle'), onclick: async () => {
            if (!confirm(t('terminal.killConfirm'))) return;
            await act(() => api(`/api/host-terminals/${term.name}/kill`, { method: 'POST' }));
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
};
