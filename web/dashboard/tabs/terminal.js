// 終端 (botmux #/terminal): owner-only host shells (tmux sessions tgmux-host-*).
import { api, el, head, act, fmtTime } from '../core.js';

let ui;
let open = '';

export default {
  id: 'terminal',
  title: '終端',
  group: '管理',
  role: 'owner',
  mount(root) {
    ui = { tabs: el('div', { class: 'seg' }), frame: el('div', { class: 'host-term' }) };
    const add = el('button', { class: 'link', text: '新增 Shell', onclick: async () => {
      const t = await act(() => api('/api/host-terminals', { method: 'POST' }));
      if (t) {
        open = t.name;
        this.load();
      }
    } });
    const h = head('主機終端', add);
    h.meta.textContent = '這台主機的登入 shell，權限等同 daemon 的使用者；只有 token 登入的主機管理者看得到。';
    root.append(h, ui.tabs, ui.frame);
  },
  async load() {
    const { terminals } = await api('/api/host-terminals');
    if (!terminals.some((t) => t.name === open)) open = terminals[0]?.name || '';
    ui.tabs.replaceChildren(
      ...terminals.map((t) =>
        el('span', { class: `tabchip${t.name === open ? ' on' : ''}` },
          el('button', { text: `${t.name.slice(11)} · ${fmtTime(t.createdAt)}`, onclick: () => ((open = t.name), this.load()) }),
          el('button', { class: 'link danger', text: '✕', title: '結束這個 shell（裡面的程式也會結束）', onclick: async () => {
            if (!confirm('結束這個 shell？裡面還在跑的程式也會結束。')) return;
            await act(() => api(`/api/host-terminals/${t.name}/kill`, { method: 'POST' }));
            this.load();
          } }),
        ),
      ),
    );
    const cur = ui.frame.firstChild?.dataset?.name;
    if (!open) ui.frame.replaceChildren(el('p', { class: 'muted', text: '還沒有 shell。按「新增 Shell」。' }));
    else if (cur !== open) {
      const f = el('iframe', { src: `/host/${open}?embed=1`, class: 'term-frame tall', title: '主機終端' });
      f.dataset.name = open;
      ui.frame.replaceChildren(f);
    }
  },
};
