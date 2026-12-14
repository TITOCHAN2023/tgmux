// Hooks: run a command or call a URL on daemon events. Backend: package C, /api/hooks.
import { api, el, head, table, act, fmtTime, fmtDur, can, has, unavailable, field } from '../core.js';

let ui;

async function load() {
  if (!has('/api/hooks')) return ui.body.replaceChildren(unavailable('Hooks', '/api/hooks'));
  const r = await api('/api/hooks');
  const t = table(['事件', '類型', '目標', '狀態', '最近一次', '']);
  t.tbody.append(
    ...r.hooks.map((h) =>
      el('tr', {},
        el('td', { class: 'mono', text: h.event }),
        el('td', { text: h.kind === 'http' ? 'HTTP' : '指令' }),
        el('td', { class: 'mono path', text: h.target }),
        el('td', { text: h.enabled ? '啟用' : '停用' }),
        el('td', { class: h.lastRun && !h.lastRun.ok ? 'error' : '', text: h.lastRun ? `${fmtTime(h.lastRun.at)} · ${h.lastRun.ok ? '成功' : `失敗${h.lastRun.error ? `：${h.lastRun.error}` : ''}`} · ${fmtDur(h.lastRun.ms)}` : '—' }),
        el('td', { class: 'actions' },
          el('button', { class: 'link', text: '測試', disabled: !can.admin(), onclick: async () => (await act(() => api(`/api/hooks/${h.id}/test`, { method: 'POST' }), (x) => (x.ok ? '測試成功' : `測試失敗：${x.error || ''}`)), load()) }),
          el('button', { class: 'link', text: h.enabled ? '停用' : '啟用', disabled: !can.admin(), onclick: async () => (await act(() => api(`/api/hooks/${h.id}/update`, { method: 'POST', body: { enabled: !h.enabled } })), load()) }),
          el('button', { class: 'link danger', text: '刪除', disabled: !can.admin(), onclick: async () => confirm('刪除這個 hook？') && (await act(() => api(`/api/hooks/${h.id}/delete`, { method: 'POST' })), load()) }),
        ),
      ),
    ),
  );
  const event = el('select', {}, ...r.events.map((e) => el('option', { value: e, text: e })));
  const kind = el('select', {}, el('option', { value: 'command', text: '指令（主機上執行）' }), el('option', { value: 'http', text: 'HTTP POST' }));
  const target = el('input', { placeholder: '/usr/local/bin/notify.sh 或 https://…', size: 48 });
  ui.body.replaceChildren(...[
    can.admin() ? el('div', { class: 'box' }, el('h2', { text: '新增 hook' }), el('div', { class: 'grid2' }, field('事件', event), field('類型', kind), field('目標', target)), el('div', { class: 'buttons' }, el('button', { class: 'primary', text: '新增', onclick: async () => (await act(() => api('/api/hooks', { method: 'POST', body: { event: event.value, kind: kind.value, target: target.value.trim(), enabled: true } }), '已新增')) && load() }))) : null,
    r.hooks.length ? t.wrap : el('p', { class: 'muted', text: '還沒有 hook。' }),
  ].filter(Boolean));
  ui.h.meta.textContent = `${r.hooks.length} 個`;
}

export default {
  id: 'hooks',
  title: 'Hooks',
  group: '數位員工',
  role: 'admin',
  mount(root) {
    ui = { h: head('Hooks'), body: el('div') };
    root.append(ui.h, ui.body);
  },
  load: () => load(),
};
