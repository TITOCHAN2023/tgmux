// 已關閉的會話 + 恢復.
import { api, el, fmtTime, where, head, table, act, can, toast } from '../core.js';
import { t } from '../i18n.js';

let ui;

async function resume(s) {
  const msg = s.replaces
    ? t('closed.resume.confirmReplaces', { id: s.id.slice(0, 8), old: s.replaces.slice(0, 8) })
    : t('closed.resume.confirm', { id: s.id.slice(0, 8) });
  if (!confirm(msg)) return;
  const r = await act(() => api(`/api/sessions/${s.id}/resume`, { method: 'POST' }));
  if (r) {
    toast(t('closed.resume.done'));
    location.hash = '#sessions';
  }
}

export default {
  id: 'closed',
  get title() { return t('nav.closed'); },
  group: 'collab',
  role: 'viewer',
  mount(root) {
    ui = { h: head(t('closed.heading')), t: table([t('common.session'), t('closed.col.title'), 'Agent', t('closed.col.chat'), t('closed.col.cwd'), t('closed.col.closed'), t('common.actions')]) };
    root.append(ui.h, ui.t.wrap, el('p', { class: 'muted', text: t('closed.help') }));
  },
  async load() {
    const { sessions } = await api('/api/sessions/closed');
    ui.t.tbody.replaceChildren(
      ...sessions.map((s) => {
        const b = el('button', { class: 'link', text: t('closed.resume.button'), onclick: () => resume(s), disabled: !s.resumable || !can.admin(), title: s.resumable ? '' : t('closed.agentGone', { agent: s.agent }) });
        return el('tr', {},
          el('td', { class: 'mono', text: s.id.slice(0, 8) }),
          el('td', {}, s.title ? el('div', { text: s.title }) : null, s.lastPrompt ? el('div', { class: 'muted small', text: s.lastPrompt }) : null),
          el('td', { text: s.cliSession ? s.agent : t('closed.agentNotStarted', { agent: s.agent }) }),
          el('td', { class: 'mono', text: where(s.target) }),
          el('td', { class: 'mono path', text: s.cwd }),
          el('td', { text: fmtTime(s.closedAt) }),
          el('td', { class: 'actions' }, b),
        );
      }),
    );
    ui.h.meta.textContent = sessions.length ? t('closed.meta', { n: sessions.length }) : t('closed.empty');
  },
};
