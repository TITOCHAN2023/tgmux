// Schema-driven settings form (fields come from GET /api/settings, see src/config-writer.ts).
import { el, api, toast, showError, can, button, chatPicker } from './core.js';
import { restartDaemon } from './features.js';
import { t } from './i18n.js';

const APPLY = () => ({ live: t('forms.apply.live'), 'new-sessions': t('forms.apply.newSessions'), restart: t('forms.apply.restart') });

/** Settings stored as an object, by the last part of their path: what to ask for instead of JSON. */
const SHAPES = {
  feedback: { enabled: 'bool', reasons: 'lines' },
  idleAutoCompact: { enabled: 'bool', minutes: 'number' },
  defaultOncall: { enabled: 'bool', workingDir: 'text' },
};

/** Make `root` act like an input: .value is the setting as JSON text ('' = not set), .disabled reaches every control. */
function composite(root, get) {
  Object.defineProperty(root, 'value', { get: () => { const v = get(); return v === undefined ? '' : JSON.stringify(v); } });
  Object.defineProperty(root, 'disabled', { set: (off) => root.querySelectorAll('input,select,textarea,button').forEach((x) => (x.disabled = off)) });
  return root;
}
const labelled = (label, input) => el('label', { class: 'sub' }, el('span', { class: 'muted small', text: label }), input);
const changed = (root) => root.dispatchEvent(new Event('input'));

function objectWidget(key, shape, value) {
  const v = value ?? {};
  const inputs = Object.entries(shape).map(([k, type]) => [k, type,
    type === 'bool' ? el('input', { type: 'checkbox', checked: !!v[k] })
      : type === 'lines' ? el('textarea', { rows: 3, value: (v[k] ?? []).join('\n'), placeholder: t('forms.ph.onePerLine') })
        : el('input', { value: v[k] ?? '', inputmode: type === 'number' ? 'numeric' : undefined })]);
  return composite(el('div', { class: 'subform' }, ...inputs.map(([k, type, i]) => (type === 'bool' ? el('label', { class: 'switch' }, i, t(`forms.${key}.${k}`)) : labelled(t(`forms.${key}.${k}`), i)))), () => {
    // Keys this form does not know stay as they are.
    const out = { ...v };
    for (const [k, type, i] of inputs) {
      const x = type === 'bool' ? i.checked : type === 'lines' ? i.value.split('\n').map((s) => s.trim()).filter(Boolean) : i.value.trim();
      if (x === '' || x === false || x.length === 0) type === 'bool' && value ? (out[k] = false) : delete out[k];
      else out[k] = type === 'number' ? Number(x) : x;
    }
    return Object.keys(out).length ? out : undefined;
  });
}

/** Rows that can be added and removed; make(item) → element with .read() → item or null. */
function rowsWidget(items, make, addText, max = Infinity) {
  const rows = el('div');
  const root = el('div', { class: 'subform' }, rows);
  const add = (item) => {
    const cell = make(item);
    const row = el('div', { class: 'subrow' }, cell, button(t('common.delete'), () => (row.remove(), sync(), changed(root)), 'link danger', { type: 'button' }));
    row.read = cell.read;
    rows.append(row);
    sync();
  };
  const more = button(addText, () => (add(), changed(root)), 'link', { type: 'button' });
  const sync = () => (more.hidden = rows.children.length >= max);
  root.append(more);
  items.forEach((i) => add(i));
  root.read = () => [...rows.children].map((r) => r.read()).filter(Boolean);
  return root;
}

function commandButtons(value) {
  const root = rowsWidget(value ?? [], (b) => {
    const label = el('input', { value: b?.label ?? '', placeholder: t('forms.buttons.label') });
    const command = el('input', { value: b?.command ?? '', placeholder: '/compact', class: 'mono' });
    const cell = el('span', { class: 'picker' }, label, command);
    cell.read = () => (label.value.trim() && command.value.trim() ? { label: label.value.trim(), command: command.value.trim() } : null);
    return cell;
  }, t('forms.buttons.add'), 4);
  return composite(root, () => (root.read().length ? root.read() : undefined));
}

function budgets(value) {
  const v = value ?? {};
  const limit = (l) => {
    const usd = el('input', { value: l?.usd ?? '', inputmode: 'decimal' });
    const tokens = el('input', { value: l?.tokens ?? '', inputmode: 'numeric' });
    const cell = el('span', { class: 'picker limits' }, usd, el('span', { class: 'muted small', text: t('forms.budgets.usd') }), tokens, el('span', { class: 'muted small', text: t('forms.budgets.tokens') }));
    cell.read = () => {
      const out = { ...(usd.value.trim() ? { usd: Number(usd.value) } : {}), ...(tokens.value.trim() ? { tokens: Number(tokens.value) } : {}) };
      return Object.keys(out).length ? out : undefined;
    };
    return cell;
  };
  const chatDaily = limit(v.chatDaily);
  const botDaily = limit(v.botDaily);
  const warn = el('input', { value: v.warnAt !== undefined ? Math.round(v.warnAt * 100) : '', inputmode: 'numeric', placeholder: '80' });
  const chats = rowsWidget(Object.entries(v.chats ?? {}), (e) => {
    const l = limit(e?.[1]);
    const where = chatPicker({ value: e ? { chatId: Number(e[0]) } : undefined, change: () => changed(root) });
    const cell = el('span', { class: 'picker' }, where, l);
    cell.read = () => (where.read() && l.read() ? [String(where.read().chatId), l.read()] : null);
    return cell;
  }, t('forms.budgets.addChat'));
  const bots = rowsWidget(Object.entries(v.bots ?? {}), (e) => {
    const l = limit(e?.[1]);
    const name = el('input', { value: e?.[0] ?? '', placeholder: 'main' });
    const cell = el('span', { class: 'picker' }, name, l);
    cell.read = () => (name.value.trim() && l.read() ? [name.value.trim(), l.read()] : null);
    return cell;
  }, t('forms.budgets.addBot'));
  for (const r of [chats, bots]) r.addEventListener('input', () => changed(root));
  const root = el('div', { class: 'subform' }, labelled(t('forms.budgets.chatDaily'), chatDaily), labelled(t('forms.budgets.botDaily'), botDaily), labelled(t('forms.budgets.warnAt'), warn),
    el('div', { class: 'sub' }, el('span', { class: 'muted small', text: t('forms.budgets.chats') }), chats), el('div', { class: 'sub' }, el('span', { class: 'muted small', text: t('forms.budgets.bots') }), bots));
  return composite(root, () => {
    const out = { chatDaily: chatDaily.read(), botDaily: botDaily.read(), chats: Object.fromEntries(chats.read()), bots: Object.fromEntries(bots.read()), warnAt: warn.value.trim() ? Number(warn.value) / 100 : undefined };
    for (const k of Object.keys(out)) if (out[k] === undefined || (typeof out[k] === 'object' && !Object.keys(out[k]).length)) delete out[k];
    return Object.keys(out).length ? out : undefined;
  });
}

function widget(f, value) {
  const key = f.path.split('.').at(-1);
  if (f.type === 'json' && SHAPES[key]) return objectWidget(key, SHAPES[key], value);
  if (f.type === 'json' && key === 'cardCommandButtons') return commandButtons(value);
  if (f.type === 'json' && key === 'budgets') return budgets(value);
  const opt = f.optional;
  const shown = f.type === 'bool' ? t(f.placeholder === 'true' ? 'forms.on' : 'forms.off') : f.placeholder;
  const ph = f.placeholder ? t('forms.ph.default', { value: shown }) : opt ? t('forms.ph.useDefault') : '';
  switch (f.type) {
    case 'bool':
      return el('select', {},
        opt ? el('option', { value: '', text: ph || t('forms.ph.useDefault') }) : null,
        el('option', { value: 'true', text: t('forms.on'), selected: value === true }),
        el('option', { value: 'false', text: t('forms.off'), selected: value === false }),
      );
    case 'enum':
      return el('select', {},
        opt ? el('option', { value: '', text: ph || t('forms.ph.useDefault') }) : null,
        ...(f.values || []).map((v) => el('option', { value: v, text: v, selected: v === value })),
      );
    case 'ids':
      return el('input', { value: Array.isArray(value) ? value.join(', ') : '', placeholder: opt ? t('forms.ph.inherit') : '123456789, 987654321', inputmode: 'numeric' });
    case 'strings':
      return el('textarea', { rows: 3, value: Array.isArray(value) ? value.join('\n') : '', placeholder: t('forms.ph.onePerLine') });
    case 'json':
      return el('textarea', { rows: 5, class: 'mono', value: value === undefined ? '' : JSON.stringify(value, null, 2), placeholder: f.help || '{}' });
    default:
      return el('input', { value: value ?? '', placeholder: ph, inputmode: f.type === 'int' || f.type === 'number' ? 'decimal' : undefined });
  }
}

/** Read a widget; returns { unset } or { value } or throws [message]. */
function read(f, w) {
  const raw = w.value.trim();
  if (raw === '') {
    if (f.type === 'strings' || (f.type === 'ids' && !f.optional)) return { value: [] };
    return f.optional ? { unset: true } : { value: f.type === 'bool' ? false : raw };
  }
  switch (f.type) {
    case 'bool':
      return { value: raw === 'true' };
    case 'int':
    case 'number':
      return { value: Number(raw) };
    case 'ids':
      return { value: raw.split(/[\s,，]+/).filter(Boolean).map(Number) };
    case 'strings':
      return { value: w.value.split('\n').map((x) => x.trim()).filter(Boolean) };
    case 'json':
      try {
        return { value: JSON.parse(raw) };
      } catch (e) {
        throw [t('forms.jsonError', { label: f.label, error: e.message })];
      }
    default:
      return { value: raw };
  }
}

/**
 * Render a settings form.
 *  fields: schema fields (already filtered), keyOf(f) → op path, values: { [fieldKey]: value }
 *  opts.categories: true = tabs per field.group
 */
export function settingsForm({ fields, values, pathOf, keyOf, rev, onSaved, highlight }) {
  const groups = [...new Set(fields.map((f) => f.group))];
  const state = new Map();
  const status = el('span', { class: 'muted small' });
  const err = el('p', { class: 'error', hidden: true });
  const tabs = el('div', { class: 'seg' });
  const panes = el('div');
  let current = groups[0];
  const showGroup = (g) => {
    current = g;
    for (const b of tabs.children) b.classList.toggle('on', b.dataset.g === g);
    for (const p of panes.children) p.hidden = p.dataset.g !== g;
  };
  for (const g of groups) {
    tabs.append(el('button', { type: 'button', 'data-g': g, text: g, onclick: () => showGroup(g) }));
    const pane = el('div', { class: 'form-pane', 'data-g': g });
    for (const f of fields.filter((x) => x.group === g)) {
      const v = values[keyOf(f)];
      const w = widget(f, v);
      const locked = f.owner && !can.owner();
      w.disabled = locked || !can.admin();
      const initial = w.value;
      w.addEventListener('input', () => {
        row.classList.toggle('dirty', w.value !== initial);
        status.textContent = panes.querySelector('.dirty') ? t('forms.unsaved') : '';
      });
      w.addEventListener('change', () => w.dispatchEvent(new Event('input')));
      const row = el('div', { class: 'setting', id: `f-${keyOf(f)}` },
        el('div', { class: 'setting-label' }, el('div', { text: f.label }), el('div', { class: 'muted small', text: [f.type === 'json' && /[[{]\s*[{"]/.test(f.help ?? '') ? '' : f.help, locked ? t('forms.ownerOnly') : APPLY()[f.apply]].filter(Boolean).join(' · ') }), el('code', { class: 'muted small', text: pathOf(f) })),
        el('div', { class: 'setting-input' }, w),
      );
      state.set(f, { w, initial, row });
      pane.append(row);
    }
    panes.append(pane);
  }
  const save = el('button', { type: 'button', class: 'primary', text: t('common.save'), disabled: !can.admin() });
  save.addEventListener('click', async () => {
    err.hidden = true;
    const ops = [];
    try {
      for (const [f, s] of state) {
        if (s.w.value === s.initial) continue;
        const r = read(f, s.w);
        ops.push(r.unset ? { path: pathOf(f), unset: true } : { path: pathOf(f), value: r.value });
      }
    } catch (e) {
      err.textContent = Array.isArray(e) ? e[0] : String(e);
      err.hidden = false;
      return;
    }
    if (!ops.length) return toast(t('forms.noEdits'));
    save.disabled = true;
    try {
      const r = await api('/api/settings/patch', { method: 'POST', body: { ops, rev } });
      const parts = [];
      if (r.live.length) parts.push(t('forms.saved.live', { n: r.live.length }));
      if (r.newSessions.length) parts.push(t('forms.saved.newSessions', { n: r.newSessions.length }));
      if (r.restart.length) parts.push(t('forms.saved.restart', { n: r.restart.length }));
      toast(r.changed.length ? t('forms.saved', { parts: parts.join(t('forms.saved.sep')) }) : t('forms.noChanges'));
      onSaved?.(r);
      if (r.restart.length) restartDaemon();
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
      const fld = e.body?.field;
      if (fld) document.getElementById(`f-${fld.replace(/^bots\.[^.]+\./, '')}`)?.classList.add('invalid');
      if (e.status === 409) showError(t('forms.conflict'));
    } finally {
      save.disabled = !can.admin();
    }
  });
  const root = el('div', { class: 'settings' }, groups.length > 1 ? tabs : null, panes, err, el('div', { class: 'buttons' }, save, status));
  // Switching category keeps unsaved input (all panes stay in the DOM).
  showGroup(current);
  if (highlight) {
    const f = fields.find((x) => keyOf(x) === highlight);
    if (f) {
      showGroup(f.group);
      const row = state.get(f).row;
      row.classList.add('hl');
      setTimeout(() => row.scrollIntoView({ block: 'center' }), 50);
    }
  }
  return root;
}
