// 定時任務 + 執行紀錄 (static markup in index.html; logic moved here from the old app.js).
import { $, api, el, fmtTime, fmtDur, showError, can, toast, where, chatPicker } from '../core.js';
import { t } from '../i18n.js';

const SCHED_STATE = () => ({
  active: t('schedules.state.active'),
  finished: t('schedules.state.finished'),
  done: t('schedules.state.done'),
  expired: t('schedules.state.expired'),
  missed: t('schedules.state.missed'),
});

async function scheduleAction(id, what, confirmText) {
  if (confirmText && !confirm(confirmText)) return;
  try {
    await api(`/api/schedules/${id}/${what}`, { method: 'POST' });
    toast(t('common.done'));
  } catch (e) {
    showError(t('schedules.actionFailed', { error: e.message }));
  }
  loadSchedules();
}

async function loadSchedules() {
  const { schedules, tz, meta } = await api('/api/schedules');
  schedMeta = meta || schedMeta;
  schedById = new Map(schedules.map((s) => [s.id, s]));
  const tb = $('schedules');
  tb.replaceChildren();
  schedules.sort((a, b) => (a.nextRun || Infinity) - (b.nextRun || Infinity));
  const done = schedules.filter((s) => s.state !== 'active');
  $('sched-done').parentElement.hidden = !done.length;
  $('sched-done-n').textContent = t('schedules.showDone', { n: done.length });
  for (const s of $('sched-done').checked ? schedules : schedules.filter((x) => x.state === 'active')) {
    const state = s.state !== 'active' ? SCHED_STATE()[s.state] || s.state : s.enabled ? t('schedules.state.enabled') : t('schedules.state.paused');
    const tags = [s.silent ? t('schedules.tag.silent') : '', s.untilDone ? t('schedules.tag.untilDone') : '', s.workdays ? t('schedules.tag.workdays') : '', s.newTopic ? t('schedules.tag.newTopic') : '', s.precondition ? t('schedules.tag.precondition') : '', s.onMessage ? t('schedules.tag.onMessage') : '', s.agent || '', s.model || ''].filter(Boolean).join(t('schedules.listSep'));
    const ops = el('td', { class: 'actions' });
    if (s.state === 'active' && can.admin()) {
      const run = el('button', { class: 'link', text: t('schedules.runNow'), onclick: () => scheduleAction(s.id, 'run') });
      run.disabled = !s.enabled;
      ops.append(
        run,
        s.enabled
          ? el('button', { class: 'link', text: t('schedules.pause'), onclick: () => scheduleAction(s.id, 'pause') })
          : el('button', { class: 'link', text: t('schedules.resume'), onclick: () => scheduleAction(s.id, 'resume') }),
      );
    }
    if (s.state === 'active' && can.admin()) ops.append(el('button', { class: 'link', text: t('common.edit'), onclick: () => openForm(s) }));
    ops.append(el('a', { href: `#runs:${s.id}`, text: t('schedules.history') }));
    if (can.admin()) ops.append(el('button', { class: 'link danger', text: t('common.delete'), onclick: () => scheduleAction(s.id, 'remove', t('schedules.deleteConfirm', { id: s.id })) }));
    const lp = { runs: s.ledger.runs, failures: s.ledger.failures, missed: s.ledger.missed, skipped: s.ledger.skipped };
    const ledger = s.ledger.skipped ? t('schedules.ledgerSkipped', lp) : t('schedules.ledger', lp);

    tb.append(el('tr', {},
      el('td', { class: 'mono', text: s.id }),
      el('td', { class: 'mono', text: s.spec || s.rule, title: s.rule }),
      el('td', { class: 'path', text: s.name ? t('schedules.namedPrompt', { name: s.name, prompt: s.prompt }) : s.prompt, title: s.prompt }),
      el('td', { class: 'mono', text: where(s.target) }),
      el('td', { text: tags ? t('schedules.stateWithTags', { state, tags }) : state, title: s.lastError || '' }),
      el('td', { text: s.nextRun ? fmtTime(s.nextRun) : '—' }),
      el('td', { class: 'muted', text: ledger, title: s.lastError || '' }),
      ops,
    ));
  }
  $('schedules-empty').hidden = schedules.length > done.length;
  $('schedules-meta').textContent = t('schedules.meta', { n: schedules.length - done.length, tz });
}

// ---------------------------------------------------------------- schedule form (create / edit)

let schedMeta = { bots: [], agents: [], calendars: { names: [], exists: false, file: '', errors: [] } };
let schedById = new Map();
let editing = null;
let previewTimer = 0;
let previewSeq = 0;

function setOptions(sel, items, value) {
  sel.replaceChildren(...items.map(([v, label]) => el('option', { value: v, text: label })));
  sel.value = value;
}

let picker;
function pick(v) {
  $('f-chat').value = v ? String(v.chatId) : '';
  if (v) $('f-bot').value = v.bot;
}

function openForm(s) {
  editing = s ? s.id : null;
  const f = $('sched-form');
  f.hidden = false;
  f.classList.toggle('editing', !!s);
  $('sched-form-title').textContent = s ? t('schedules.form.editTitle', { id: s.id }) : t('schedules.form.newTitle');
  setOptions($('f-bot'), schedMeta.bots.map((b) => [b, b]), s ? s.target.bot || schedMeta.bots[0] : schedMeta.bots[0]);
  setOptions($('f-agent'), [['', t('schedules.form.agentFollowChat')], ...schedMeta.agents.map((a) => [a, a])], s?.agent || '');
  const set = (id, v) => ($(id).value = v == null ? '' : String(v));
  for (const id of ['f-bot', 'f-chat', 'f-thread']) $(id).disabled = !!s;
  picker = chatPicker({ value: s?.target, change: pick });
  picker.disable(!!s);
  $('f-where').replaceChildren(picker);
  pick(picker.read());
  set('f-thread', s?.target.threadId);
  set('f-name', s?.name);
  set('f-spec', s?.spec);
  set('f-prompt', s?.prompt);
  set('f-calendar', s?.workdays && s.workdays !== 'default' ? s.workdays : '');
  set('f-deadline', '');
  set('f-if', s?.precondition);
  for (const id of ['f-if', 'f-iftimeout']) {
    $(id).disabled = !can.owner();
    $(id).title = can.owner() ? '' : t('forms.ownerOnly');
  }
  set('f-iftimeout', s?.ifTimeoutMs ? `${Math.round(s.ifTimeoutMs / 1000)}s` : '');
  set('f-model', s?.model);
  set('f-notify', s ? s.notifyAfter : '');
  set('f-creator', s?.createdBy?.userId);
  set('f-onmsg', s?.onMessage?.pattern);
  set('f-frombot', s?.onMessage?.fromBot);
  set('f-perhour', s?.onMessage?.maxPerHour);
  set('f-debounce', s?.onMessage ? `${Math.round((s.onMessage.debounceMs ?? 30000) / 1000)}s` : '');
  $('f-silent').checked = !!s?.silent;
  $('f-newtopic').checked = !!s?.newTopic;
  $('f-workdays').checked = !!s?.workdays;
  $('f-untildone').checked = false;
  const c = schedMeta.calendars;
  const calNames = c.names.length ? c.names.join(t('schedules.listSep')) : t('schedules.calendars.noneUsable');
  $('f-calendars').textContent = c.exists
    ? c.errors.length
      ? t('schedules.calendars.fileWithErrors', { file: c.file, names: calNames, errors: c.errors.join(t('schedules.clauseSep')) })
      : t('schedules.calendars.file', { file: c.file, names: calNames })
    : t('schedules.calendars.missing', { file: c.file });
  formError('');
  for (const e of f.querySelectorAll('.invalid')) e.classList.remove('invalid');
  schedulePreview();
  $('f-spec').focus();
}

function closeForm() {
  $('sched-form').hidden = true;
  editing = null;
}

function formError(msg, field) {
  $('f-error').textContent = msg;
  $('f-error').hidden = !msg;
  if (field) {
    $(field).classList.add('invalid');
    $(field).focus();
  }
}

/** Client-side checks; the server validates everything again. */
function readForm() {
  for (const e of $('sched-form').querySelectorAll('.invalid')) e.classList.remove('invalid');
  const v = (id) => $(id).value.trim();
  const int = (id, label, lo, hi) => {
    const raw = v(id);
    if (!raw) return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < lo || n > hi) throw [t('schedules.err.intRange', { label, lo, hi }), id];
    return n;
  };
  const body = {
    name: v('f-name'),
    spec: v('f-spec'),
    prompt: $('f-prompt').value.trim(),
    silent: $('f-silent').checked,
    newTopic: $('f-newtopic').checked,
    workdays: $('f-workdays').checked,
    calendar: v('f-calendar'),
    ...(can.owner() ? { precondition: v('f-if'), ifTimeout: v('f-iftimeout') } : {}),
    agent: $('f-agent').value,
    model: v('f-model'),
    onMessage: v('f-onmsg'),
    fromBot: v('f-frombot'),
    debounce: v('f-debounce'),
  };
  if (!editing) {
    const chat = Number(v('f-chat'));
    if (!v('f-chat') || !Number.isSafeInteger(chat) || chat === 0) throw [t('schedules.err.chatId'), 'f-chat'];
    body.bot = $('f-bot').value;
    body.chatId = chat;
    body.threadId = int('f-thread', t('schedules.label.threadId'), 1, Number.MAX_SAFE_INTEGER);
    body.untilDone = $('f-untildone').checked;
    body.deadline = v('f-deadline');
  }
  if (!body.prompt) throw [t('schedules.err.promptEmpty'), 'f-prompt'];
  if (!body.spec && !body.onMessage) throw [t('schedules.err.specOrTrigger'), 'f-spec'];
  if (body.onMessage) {
    try {
      new RegExp(body.onMessage, 'i');
    } catch (e) {
      throw [t('schedules.err.badRegex', { error: e.message }), 'f-onmsg'];
    }
    if (!v('f-creator')) throw [t('schedules.err.triggerNeedsCreator'), 'f-creator'];
  }
  if (body.ifTimeout && !body.precondition) throw [t('schedules.err.timeoutNeedsPrecondition'), 'f-iftimeout'];
  const notify = int('f-notify', t('schedules.label.notifyAfter'), 0, 100);
  if (notify !== undefined) body.notifyAfter = notify;
  const creator = int('f-creator', t('schedules.label.creator'), 1, Number.MAX_SAFE_INTEGER);
  if (creator !== undefined) body.creatorId = creator;
  const perHour = int('f-perhour', t('schedules.label.maxPerHour'), 1, 60);
  if (perHour !== undefined) body.maxPerHour = perHour;
  return body;
}

async function saveForm(ev) {
  ev.preventDefault();
  let body;
  try {
    body = readForm();
  } catch (e) {
    return Array.isArray(e) ? formError(e[0], e[1]) : formError(String(e));
  }
  $('f-save').disabled = true;
  try {
    if (editing) await api(`/api/schedules/${editing}/update`, { method: 'POST', body });
    else await api('/api/schedules', { method: 'POST', body });
    closeForm();
    toast(t('common.saved'));
    loadSchedules();
  } catch (e) {
    formError(e.message);
  } finally {
    $('f-save').disabled = false;
  }
}

function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(async () => {
    const spec = $('f-spec').value.trim();
    const out = $('f-preview');
    const seq = ++previewSeq;
    if (!spec) {
      out.textContent = $('f-onmsg').value.trim() ? t('schedules.preview.messageOnly') : '';
      return;
    }
    try {
      const r = await api('/api/schedules/preview', { method: 'POST', body: { spec, workdays: $('f-workdays').checked, calendar: $('f-calendar').value.trim() } });
      if (seq !== previewSeq) return;
      $('f-spec').classList.remove('invalid');
      const times = r.times.map((x) => `  ${new Date(x).toLocaleString()}`).join('\n');
      out.textContent = `${t('schedules.preview.head', { rule: r.rule, tz: r.tz, n: r.times.length })}\n${times || `  ${t('schedules.preview.none')}`}${r.skipped ? `\n  ${t('schedules.preview.skipped', { n: r.skipped })}` : ''}${r.note ? `\n  ${r.note}` : ''}`;
    } catch (e) {
      if (seq !== previewSeq) return;
      $('f-spec').classList.add('invalid');
      out.textContent = e.message;
    }
  }, 300);
}

// ---------------------------------------------------------------- run history

const RUN_STATUS = () => ({
  running: t('common.running'),
  ok: t('schedules.run.status.ok'),
  error: t('common.failed'),
  skipped: t('schedules.run.status.skipped'),
  interrupted: t('schedules.run.status.interrupted'),
});
const RUN_TRIGGER = () => ({
  schedule: t('schedules.run.trigger.schedule'),
  catchup: t('schedules.run.trigger.catchup'),
  manual: t('schedules.run.trigger.manual'),
  message: t('schedules.run.trigger.message'),
});
let runsId = '';


async function loadRuns() {
  const { runs, tz } = await api(`/api/schedules/${runsId}/runs`);
  const s = schedById.get(runsId);
  const tb = $('runs');
  tb.replaceChildren();
  const status = RUN_STATUS();
  const trigger = RUN_TRIGGER();
  for (const r of runs) {
    tb.append(el('tr', {},
      el('td', { text: fmtTime(r.at) }),
      el('td', { text: trigger[r.trigger] || r.trigger }),
      el('td', {}, el('span', { class: `run ${r.status}`, text: status[r.status] || r.status })),
      el('td', { text: fmtDur(r.durationMs) }),
      el('td', { class: 'mono', text: r.chatId != null ? where(r) : '' }),
      el('td', { class: 'path', text: [r.reason, r.precondition ? (r.precondition.output ? t('schedules.run.preconditionOutput', { code: r.precondition.code ?? '—', output: r.precondition.output }) : t('schedules.run.precondition', { code: r.precondition.code ?? '—' })) : ''].filter(Boolean).join(t('schedules.clauseSep')) }),
      el('td', {}, r.link ? el('a', { href: r.link, target: '_blank', rel: 'noopener noreferrer', text: t('schedules.run.open') }) : document.createTextNode(r.messageId ? `#${r.messageId}` : '')),
    ));
  }
  $('runs-empty').hidden = runs.length > 0;
  $('runs-meta').textContent = s?.name ? t('schedules.runs.metaNamed', { id: runsId, name: s.name, n: runs.length, tz }) : t('schedules.runs.meta', { id: runsId, n: runs.length, tz });
}


let wired = false;

function wire() {
  if (wired) return;
  wired = true;
  $('sched-new').addEventListener('click', () => openForm(null));
  $('sched-done').addEventListener('change', loadSchedules);
  $('f-cancel').addEventListener('click', closeForm);
  $('sched-form').addEventListener('submit', saveForm);
  for (const id of ['f-spec', 'f-calendar', 'f-onmsg']) $(id).addEventListener('input', schedulePreview);
  $('f-workdays').addEventListener('change', schedulePreview);
}

export default {
  id: 'schedules',
  get title() {
    return t('nav.schedules');
  },
  group: 'collab',
  role: 'viewer',
  interval: 5000,
  mount: wire,
  load: () => loadSchedules(),
  /** The list does not auto-refresh while the form is open. */
  paused: () => !$('sched-form').hidden,
};

export const runs = {
  id: 'runs',
  get title() {
    return t('nav.runs');
  },
  group: 'collab',
  role: 'viewer',
  hidden: true,
  navAs: 'schedules',
  interval: 5000,
  load: (_s, { arg }) => {
    runsId = arg;
    return loadRuns();
  },
};
