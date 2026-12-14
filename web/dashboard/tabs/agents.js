// Agents: configured execution profiles (read-only list + which bots use them).
import { api, el, head, table } from '../core.js';

let ui;

export default {
  id: 'agents',
  title: 'Agents',
  group: '數位員工',
  role: 'admin',
  mount(root) {
    ui = { h: head('Agents'), t: table(['ID', '驅動', '指令', '執行檔', '使用中的 bot', '說明']) };
    root.append(ui.h, ui.t.wrap, el('p', { class: 'muted small' }, 'Agent 定義在 config.json 的 ', el('code', { text: 'agents' }), '（和內建的合併）。每個 bot 的預設 agent 在「Bot 設定」修改。'));
  },
  async load() {
    const [{ agents }, bots] = await Promise.all([api('/api/agents'), api('/api/bots').catch(() => ({ bots: [] }))]);
    ui.t.tbody.replaceChildren(
      ...agents.map((a) => {
        const users = bots.bots.filter((b) => b.defaultAgent === a.id).map((b) => b.name);
        return el('tr', {},
          el('td', { class: 'mono', text: a.id + (a.default ? '（預設）' : '') }),
          el('td', { class: 'mono', text: a.driver }),
          el('td', { class: 'mono path', text: a.command }),
          el('td', { class: 'mono path' }, a.path ? a.path : el('span', { class: 'error', text: '找不到' })),
          el('td', { text: users.join('、') || (a.default ? '（全域預設）' : '') }),
          el('td', { text: a.description || '' }),
        );
      }),
    );
    ui.h.meta.textContent = `${agents.length} 個`;
  },
};
