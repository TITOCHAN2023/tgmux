// 訊息監聽 (botmux #/message-listeners): scheduled tasks that start on a message instead of a time.
// Same store and API as 定時任務; this page has only what a listener needs, and a place to try it.
import { api, el, head, table, act, button, chatPicker, field, fmtTime, toast, where, state } from '../core.js';
import { t } from '../i18n.js';

let ui;
let editing = null;

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lines = (s) => s.split('\n').map((x) => x.trim()).filter(Boolean);
/** Keywords back from a pattern this page wrote; null when it is a hand-written expression. */
function wordsOf(pattern) {
  const parts = pattern.split(/(?<!\\)\|/);
  return parts.every((p) => esc(p.replace(/\\(.)/g, '$1')) === p) ? parts.map((p) => p.replace(/\\(.)/g, '$1')) : null;
}
const pattern = () => (ui.mode.value === 'words' ? lines(ui.words.value).map(esc).join('|') : ui.words.value.trim());

function check() {
  const p = pattern();
  const sample = ui.sample.value;
  ui.result.className = 'small muted';
  if (!p || !sample) return (ui.result.textContent = '');
  try {
    const hit = new RegExp(p, 'i').exec(sample);
    ui.result.textContent = hit ? t('listeners.hit', { text: hit[0] }) : t('listeners.miss');
    ui.result.className = `small ${hit ? 'ok' : 'muted'}`;
  } catch (e) {
    ui.result.textContent = t('schedules.err.badRegex', { error: e.message });
    ui.result.className = 'small error';
  }
}

function openForm(s) {
  editing = s?.id ?? null;
  const m = s?.onMessage;
  const words = m ? wordsOf(m.pattern) : [];
  ui.formTitle.textContent = s ? t('listeners.edit') : t('listeners.new');
  ui.name.value = s?.name ?? '';
  ui.mode.value = words ? 'words' : 'regex';
  ui.words.value = words ? words.join('\n') : m.pattern;
  ui.from.value = m?.fromBot ?? '';
  ui.prompt.value = s?.prompt ?? '';
  ui.perHour.value = m?.maxPerHour ?? '';
  ui.debounce.value = m?.debounceMs !== undefined ? Math.round(m.debounceMs / 1000) : '';
  ui.creator.value = String(s?.createdBy?.userId ?? ui.creator.options[0]?.value ?? '');
  ui.picker = chatPicker({ value: s?.target });
  ui.picker.disable(!!s);
  ui.where.replaceChildren(ui.picker);
  ui.sample.value = '';
  check();
  ui.form.hidden = false;
  ui.form.scrollIntoView({ block: 'nearest' });
}

async function save(reload) {
  const p = pattern();
  const to = ui.picker.read();
  if (!to) return toast(t('common.pickChat'), 'error');
  if (!p) return toast(t('listeners.needWords'), 'error');
  if (!ui.prompt.value.trim()) return toast(t('schedules.err.promptEmpty'), 'error');
  try {
    new RegExp(p, 'i');
  } catch (e) {
    return toast(t('schedules.err.badRegex', { error: e.message }), 'error');
  }
  const body = {
    name: ui.name.value.trim(), prompt: ui.prompt.value.trim(), onMessage: p, fromBot: ui.from.value.trim(), creatorId: Number(ui.creator.value) || undefined,
    ...(ui.perHour.value ? { maxPerHour: Number(ui.perHour.value) } : {}), ...(ui.debounce.value ? { debounce: `${Number(ui.debounce.value)}s` } : {}),
    ...(editing ? {} : { ...to, spec: '' }),
  };
  if (await act(() => api(editing ? `/api/schedules/${editing}/update` : '/api/schedules', { method: 'POST', body }), t('common.saved'))) {
    ui.form.hidden = true;
    reload();
  }
}

export default {
  id: 'listeners',
  get title() { return t('nav.listeners'); },
  group: 'collab',
  role: 'admin',
  interval: 10000,
  mount(root) {
    const reload = () => this.load();
    const num = (ph, max) => el('input', { type: 'number', min: 1, max, placeholder: ph });
    ui = {
      name: el('input', { maxlength: 60, placeholder: t('listeners.namePh') }), where: el('span'),
      mode: el('select', { onchange: () => check() }, el('option', { value: 'words', text: t('listeners.mode.words') }), el('option', { value: 'regex', text: t('listeners.mode.regex') })),
      words: el('textarea', { rows: 3, placeholder: t('listeners.wordsPh'), oninput: () => check() }),
      from: el('input', { placeholder: t('listeners.fromPh') }), creator: el('select'),
      prompt: el('textarea', { rows: 4, placeholder: t('listeners.promptPh') }), perHour: num('6', 60), debounce: num('30', 3600),
      sample: el('textarea', { rows: 2, placeholder: t('listeners.samplePh'), oninput: () => check() }), result: el('p', { class: 'small' }),
      formTitle: el('h2'), list: el('div'),
    };
    ui.h = head(t('nav.listeners'), el('button', { class: 'primary', text: t('listeners.new'), onclick: () => openForm() }));
    ui.form = el('div', { class: 'box', hidden: true }, ui.formTitle,
      el('div', { class: 'grid2' }, field(t('common.name'), ui.name), field(t('common.chat'), ui.where)),
      field(t('listeners.when'), ui.mode), field(t('listeners.words'), ui.words),
      field(t('listeners.sample'), ui.sample), ui.result,
      field(t('listeners.prompt'), ui.prompt, t('listeners.promptHelp')),
      el('div', { class: 'grid2' }, field(t('listeners.from'), ui.from, t('listeners.fromHelp')), field(t('listeners.creator'), ui.creator, t('listeners.creatorHelp')), field(t('listeners.perHour'), ui.perHour), field(t('listeners.debounce'), ui.debounce, t('listeners.debounceHelp'))),
      el('div', { class: 'buttons' }, el('button', { class: 'primary', text: t('common.save'), onclick: () => save(reload) }), el('button', { text: t('common.cancel'), onclick: () => (ui.form.hidden = true) })));
    root.append(ui.h, el('p', { class: 'muted', text: t('listeners.help') }), ui.form, ui.list);
  },
  async load() {
    const reload = () => this.load();
    const [{ schedules }, s, people] = await Promise.all([api('/api/schedules'), ui.creator.options.length ? null : api('/api/settings'), ui.creator.options.length ? null : api('/api/chats')]);
    if (s) {
      const g = s.values.global;
      const ids = [...new Set([state.userId, ...(g.admins ?? []), ...(g.allowedUsers ?? [])].filter(Boolean))];
      ui.creator.append(...ids.map((id) => el('option', { value: String(id), text: people.chats.find((c) => c.chatId === id)?.title ?? String(id) })));
    }
    const all = schedules.filter((x) => x.onMessage);
    ui.h.meta.textContent = t('listeners.count', { n: all.length });
    const tb = table([t('common.name'), t('listeners.words'), t('common.chat'), t('listeners.prompt'), t('common.status'), '']);
    const post = (x, what, msg) => act(() => api(`/api/schedules/${x.id}/${what}`, { method: 'POST' }), msg).then(reload);
    tb.tbody.append(...all.map((x) => el('tr', {},
      el('td', { text: x.name || x.id }),
      el('td', { class: 'path' }, ...(wordsOf(x.onMessage.pattern) ?? [`/${x.onMessage.pattern}/`]).map((w) => el('span', { class: 'tag', text: w })), x.onMessage.fromBot ? el('div', { class: 'muted small', text: t('listeners.fromOnly', { who: x.onMessage.fromBot }) }) : null),
      el('td', { text: where(x.target) }), el('td', { class: 'path', text: x.prompt }),
      el('td', {}, el('div', { text: x.state !== 'active' ? t('listeners.ended') : x.enabled ? t('common.enabled') : t('common.disabled') }), x.lastFiredAt ? el('div', { class: 'muted small', text: t('listeners.last', { time: fmtTime(x.lastFiredAt) }) }) : null, x.lastError ? el('div', { class: 'error small', text: x.lastError }) : null),
      el('td', { class: 'actions' }, button(x.enabled ? t('common.disable') : t('common.enable'), () => post(x, x.enabled ? 'pause' : 'resume')), button(t('common.edit'), () => openForm(x)),
        button(t('common.delete'), () => confirm(t('listeners.deleteConfirm', { name: x.name || x.id })) && post(x, 'remove'), 'link danger')))));
    ui.list.replaceChildren(all.length ? tb.wrap : el('p', { class: 'muted', text: t('listeners.empty') }));
  },
};
