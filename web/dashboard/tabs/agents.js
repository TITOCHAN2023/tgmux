// Agents: configured execution profiles (read-only list + which bots use them).
import { api, el, head, table } from '../core.js';
import { t } from '../i18n.js';

let ui;

export default {
  id: 'agents',
  get title() { return t('nav.agents'); },
  group: 'staff',
  role: 'admin',
  mount(root) {
    ui = { h: head('Agents'), t: table(['ID', t('agents.col.driver'), t('agents.col.command'), t('agents.col.binary'), t('agents.col.bots'), t('agents.col.description')]) };
    root.append(ui.h, ui.t.wrap, el('p', { class: 'muted small' }, t('agents.note.before'), el('code', { text: 'agents' }), t('agents.note.after')));
  },
  async load() {
    const [{ agents }, bots] = await Promise.all([api('/api/agents'), api('/api/bots').catch(() => ({ bots: [] }))]);
    ui.t.tbody.replaceChildren(
      ...agents.map((a) => {
        const users = bots.bots.filter((b) => b.defaultAgent === a.id).map((b) => b.name);
        return el('tr', {},
          el('td', { class: 'mono', text: a.default ? t('agents.idDefault', { id: a.id }) : a.id }),
          el('td', { class: 'mono', text: a.driver }),
          el('td', { class: 'mono path', text: a.command }),
          el('td', { class: 'mono path' }, a.path ? a.path : el('span', { class: 'error', text: t('agents.notFound') })),
          el('td', { text: users.join(t('agents.listSep')) || (a.default ? t('agents.globalDefault') : '') }),
          el('td', { text: a.description || '' }),
        );
      }),
    );
    ui.h.meta.textContent = t('agents.count', { n: agents.length });
  },
};
