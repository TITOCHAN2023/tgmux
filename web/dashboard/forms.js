// Schema-driven settings form (fields come from GET /api/settings, see src/config-writer.ts).
import { el, api, toast, showError, can } from './core.js';
import { restartDaemon } from './features.js';
import { t } from './i18n.js';

const APPLY = () => ({ live: t('forms.apply.live'), 'new-sessions': t('forms.apply.newSessions'), restart: t('forms.apply.restart') });

function widget(f, value) {
  const opt = f.optional;
  const ph = f.placeholder ? t('forms.ph.default', { value: f.placeholder }) : opt ? t('forms.ph.useDefault') : '';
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
      w.disabled = !can.admin();
      const initial = w.value;
      w.addEventListener('input', () => {
        row.classList.toggle('dirty', w.value !== initial);
        status.textContent = panes.querySelector('.dirty') ? t('forms.unsaved') : '';
      });
      w.addEventListener('change', () => w.dispatchEvent(new Event('input')));
      const row = el('div', { class: 'setting', id: `f-${keyOf(f)}` },
        el('div', { class: 'setting-label' }, el('div', { text: f.label }), el('div', { class: 'muted small', text: [f.help, APPLY()[f.apply]].filter(Boolean).join(' · ') }), el('code', { class: 'muted small', text: pathOf(f) })),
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
