// 自訂 (botmux #/customization): override built-in prompts / skills, snapshots + rollback,
// export / import a bundle. Backend: package C, /api/customization (docs/dashboard-api.md).
import { api, el, head, act, toast, fmtTime, can, has, unavailable } from '../core.js';

let ui;

function item(it) {
  const ta = el('textarea', { rows: 8, class: 'mono', value: it.value ?? it.default, disabled: !can.admin() });
  return el('details', { class: 'box' },
    el('summary', {}, el('span', { text: it.label }), el('span', { class: 'muted small', text: ` ${it.kind === 'skill' ? 'Skill' : '提示詞'} · ${it.key}` }), it.overridden ? el('span', { class: 'tag', text: '已修改' }) : null),
    ta,
    el('div', { class: 'buttons' },
      el('button', { class: 'primary', text: '儲存', disabled: !can.admin(), onclick: async () => (await act(() => api(`/api/customization/${encodeURIComponent(it.key)}`, { method: 'POST', body: { value: ta.value } }), '已儲存，下一個會話生效'), load()) }),
      it.overridden ? el('button', { text: '恢復出廠', disabled: !can.admin(), onclick: async () => (await act(() => api(`/api/customization/${encodeURIComponent(it.key)}`, { method: 'POST', body: { value: null } }), '已恢復'), load()) }) : null,
    ),
  );
}

async function load() {
  if (!has('/api/customization')) return ui.body.replaceChildren(unavailable('自訂提示詞與 Skill', '/api/customization'));
  const r = await api('/api/customization');
  const file = el('input', { type: 'file', accept: 'application/json' });
  ui.body.replaceChildren(
    el('div', { class: 'buttons' },
      el('button', { text: '匯出 bundle', onclick: async () => {
        const b = await act(() => api('/api/customization/export'));
        if (!b) return;
        const a = el('a', { href: URL.createObjectURL(new Blob([JSON.stringify(b, null, 2)], { type: 'application/json' })), download: 'tgmux-customization.json' });
        a.click();
      } }),
      can.admin() ? file : null,
      can.admin() ? el('button', { text: '匯入 bundle', onclick: async () => {
        const f = file.files?.[0];
        if (!f) return toast('先選擇檔案', 'error');
        let bundle;
        try {
          bundle = JSON.parse(await f.text());
        } catch {
          return toast('不是合法的 JSON', 'error');
        }
        if (await act(() => api('/api/customization/import', { method: 'POST', body: { bundle } }), '已匯入（匯入前已存快照）')) load();
      } }) : null,
      can.admin() ? el('button', { class: 'danger', text: '全部恢復出廠', onclick: async () => confirm('全部恢復出廠？目前的修改會先存成快照。') && (await act(() => api('/api/customization/reset-all', { method: 'POST' }), '已恢復'), load()) }) : null,
    ),
    el('p', { class: 'muted small', text: '修改在下一個會話生效，不用重啟 daemon。刪掉關鍵指令（例如 tgmux send）可能讓 bot 無法回到 Telegram。' }),
    ...r.items.map(item),
    el('h2', { text: '快照' }),
    r.snapshots.length
      ? el('ul', { class: 'plain' }, ...r.snapshots.map((s) => el('li', {}, `${fmtTime(s.at)}${s.by ? ` · ${s.by}` : ''}${s.note ? ` · ${s.note}` : ''} `, can.admin() ? el('button', { class: 'link', text: '回滾到這裡', onclick: async () => confirm('回滾？目前的狀態會先存成快照。') && (await act(() => api('/api/customization/rollback', { method: 'POST', body: { snapshot: s.id } }), '已回滾'), load()) }) : null)))
      : el('p', { class: 'muted small', text: '還沒有快照。' }),
  );
  ui.h.meta.textContent = `${r.items.filter((x) => x.overridden).length} / ${r.items.length} 項已修改`;
}

export default {
  id: 'customization',
  title: '自訂',
  group: '數位員工',
  role: 'admin',
  mount(root) {
    ui = { h: head('自訂提示詞與 Skill'), body: el('div') };
    root.append(ui.h, ui.body);
  },
  load: () => load(),
};
