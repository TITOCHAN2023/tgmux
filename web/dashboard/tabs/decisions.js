// 決策看板 (botmux decision board): decisions sessions asked with `tgmux decide ask`.
// Answer with an option and a note; the answer goes back into the asking session as a message.
// Backend: src/decide/service.ts, /api/decisions (docs/dashboard-api.md).
import { api, el, head, act, fmtTime, fmtAgo, can, has, unavailable } from '../core.js';
import { stewardSwitch } from '../features.js';
import { t } from '../i18n.js';

let ui;
let view = 'pending';
const STATE = () => ({ pending: t('decisions.state.pending'), answered: t('decisions.state.answered'), cancelled: t('common.cancelled') });

function card(d) {
  const answerable = d.state === 'pending' && can.admin();
  let choice = d.recommend || '';
  const note = el('textarea', { rows: 3, style: 'width:100%', placeholder: t('decisions.note.placeholder') });
  const opts = el('div', {},
    ...d.options.map((o) => el('label', { class: 'field', style: 'display:block;margin:4px 0' },
      el('input', { type: 'radio', name: `dc-${d.id}`, value: o.key, checked: choice === o.key, disabled: !answerable, onchange: () => (choice = o.key) }),
      ' ', el('b', { text: `${o.key}. ` }), o.label, d.recommend === o.key ? el('span', { class: 'tag', text: t('decisions.recommended') }) : null,
    )),
  );
  const ans = d.answer;
  const chosen = ans?.choice ? d.options.find((o) => o.key === ans.choice) : undefined;
  return el('div', { class: 'box' },
    el('div', { class: 'muted small' },
      `#${d.id} · ${STATE()[d.state] || d.state} · ${d.bot}${d.sessionTitle ? ` · ${d.sessionTitle}` : d.agent ? ` · ${d.agent}` : ''} · ${fmtAgo(d.createdAt)}`,
      d.activeSession ? null : el('span', { class: 'tag', text: t('decisions.sessionClosed') }),
    ),
    el('h2', { text: d.question }),
    d.context ? el('p', { class: 'small', style: 'white-space:pre-wrap', text: d.context }) : null,
    opts,
    d.reason ? el('p', { class: 'muted small', text: t('decisions.reason', { reason: d.reason }) }) : null,
    answerable
      ? el('div', {},
          note,
          el('div', { class: 'buttons' },
            el('button', { class: 'primary', text: t('decisions.submit'), onclick: async () => (await act(() => api(`/api/decisions/${d.id}/answer`, { method: 'POST', body: { choice: choice || undefined, text: note.value.trim() || undefined } }), t('decisions.submitted'))) && load() }),
            el('button', { class: 'link danger', text: t('decisions.cancel'), onclick: async () => confirm(t('decisions.cancelConfirm')) && (await act(() => api(`/api/decisions/${d.id}/cancel`, { method: 'POST' }), t('common.cancelled'))) && load() }),
          ))
      : null,
    ans
      ? el('div', { class: 'small' },
          el('div', {}, t('decisions.decision'), el('b', { text: chosen ? `${chosen.key}. ${chosen.label}` : d.state === 'cancelled' ? t('decisions.skipped') : t('decisions.noteOnly') })),
          ans.text ? el('div', { style: 'white-space:pre-wrap', text: `📝 ${ans.text}` }) : null,
          el('div', { class: 'muted', text: `${fmtTime(ans.at)} · ${{ telegram: 'Telegram', dashboard: t('decisions.via.dashboard'), cli: t('decisions.via.cli') }[ans.via] || ans.via}` }),
          d.delivery
            ? el('div', { class: d.delivery.ok ? 'muted' : 'error' },
                d.delivery.ok ? t('decisions.delivered') : t('decisions.deliveryFailed', { error: d.delivery.error || '' }),
                !d.delivery.ok && can.admin() ? el('button', { class: 'link', text: t('decisions.redeliver'), onclick: async () => (await act(() => api(`/api/decisions/${d.id}/redeliver`, { method: 'POST' }), t('decisions.redelivered'))) && load() }) : null)
            : null)
      : null,
  );
}

async function load() {
  if (!has('/api/decisions')) return ui.body.replaceChildren(unavailable(t('nav.decisions')));
  const r = await api(`/api/decisions?state=${view}`);
  const tabs = el('div', { class: 'buttons' },
    ...[['pending', STATE().pending], ['answered', STATE().answered], ['all', t('common.all')]].map(([k, label]) => el('button', { class: view === k ? 'primary' : 'link', text: label, onclick: () => ((view = k), load()) })));
  if (can.owner() && !ui.sw.firstChild) ui.sw.append(await stewardSwitch(load));
  ui.body.replaceChildren(...[
    // The owner sees the same in the switch above.
    r.steward && !can.owner() ? el('p', { class: 'muted small', text: r.steward.chatId ? t('decisions.steward.chat', { bot: r.steward.bot, chatId: r.steward.chatId }) : t('decisions.steward.origin', { bot: r.steward.bot }) }) : null,
    tabs,
    ...(r.decisions.length ? r.decisions.map(card) : [el('p', { class: 'muted', text: view === 'pending' ? t('decisions.emptyPending') : t('decisions.empty') })]),
  ].filter(Boolean));
  ui.h.meta.textContent = t('decisions.count', { n: r.decisions.length });
}

export default {
  id: 'decisions',
  get title() { return t('nav.decisions'); },
  group: 'collab',
  role: 'viewer',
  mount(root) {
    ui = { h: head(t('nav.decisions')), sw: el('div'), body: el('div') };
    root.append(ui.h, ui.sw, ui.body);
  },
  load: () => load(),
};
