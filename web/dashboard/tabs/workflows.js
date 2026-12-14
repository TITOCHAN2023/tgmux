// Workflow: definitions and runs (GET /api/workflows, /api/workflows/runs/:id).
import { api, el, head, table, fmtTime, fmtDur, unavailable } from '../core.js';

let ui;
const STATUS = { running: '執行中', done: '完成', ok: '完成', error: '失敗', failed: '失敗', cancelled: '已取消', waiting: '等待中', pending: '等待中', skipped: '跳過' };

async function openRun(id) {
  const { run } = await api(`/api/workflows/runs/${id}`);
  const steps = run.steps || run.nodes || [];
  ui.detail.hidden = false;
  ui.detail.replaceChildren(
    el('div', { class: 'head' }, el('h2', { text: `${run.workflow || run.name || ''} · ${id}` }), el('span', { class: 'muted small', text: STATUS[run.status] || run.status || '' }), el('button', { class: 'link', text: '收起', onclick: () => (ui.detail.hidden = true) })),
    steps.length
      ? el('ol', { class: 'steps' }, ...steps.map((s) => el('li', { class: `step ${s.status || ''}` }, el('span', { text: s.id || s.name || '' }), el('span', { class: 'muted small', text: ` ${STATUS[s.status] || s.status || ''}${s.bot ? ` · ${s.bot}` : ''}${s.durationMs ? ` · ${fmtDur(s.durationMs)}` : ''}` }), s.error ? el('div', { class: 'error small', text: s.error }) : null)))
      : el('pre', { class: 'block', text: JSON.stringify(run, null, 2) }),
    el('p', { class: 'muted small', text: '取消執行請在聊天室用 /workflow cancel <id>。' }),
  );
}

export default {
  id: 'workflows',
  title: 'Workflow',
  group: '協作',
  role: 'viewer',
  interval: 10000,
  mount(root) {
    ui = { h: head('Workflow'), defs: el('div'), t: table(['執行', 'Workflow', '狀態', '開始', '耗時', '']), detail: el('div', { class: 'box', hidden: true }), body: el('div') };
    root.append(ui.h, ui.body);
  },
  async load() {
    let r;
    try {
      r = await api('/api/workflows');
    } catch (e) {
      if (e.status === 404) return ui.body.replaceChildren(unavailable('Workflow', '/api/workflows'));
      throw e;
    }
    ui.h.meta.textContent = `${r.workflows.length} 個定義 · 目錄 ${r.dir}`;
    ui.t.tbody.replaceChildren(
      ...r.runs.map((x) =>
        el('tr', {},
          el('td', { class: 'mono', text: x.id }),
          el('td', { text: x.workflow || x.name || '' }),
          el('td', { text: STATUS[x.status] || x.status || '' }),
          el('td', { text: fmtTime(x.startedAt || x.createdAt) }),
          el('td', { text: x.endedAt && x.startedAt ? fmtDur(x.endedAt - x.startedAt) : '' }),
          el('td', {}, el('button', { class: 'link', text: '詳情', onclick: () => openRun(x.id) })),
        ),
      ),
    );
    ui.body.replaceChildren(
      el('h2', { text: '定義' }),
      r.workflows.length ? el('ul', { class: 'plain' }, ...r.workflows.map((w) => el('li', {}, el('span', { class: 'mono', text: w.name || w.id || String(w) }), w.description ? el('span', { class: 'muted small', text: ` ${w.description}` }) : null, w.error ? el('span', { class: 'error small', text: ` ${w.error}` }) : null))) : el('p', { class: 'muted small', text: '沒有 workflow 定義。' }),
      el('h2', { text: '執行紀錄' }),
      ui.detail,
      r.runs.length ? ui.t.wrap : el('p', { class: 'muted small', text: '還沒有執行過。在聊天室用 /workflow run <名稱> 發起。' }),
    );
  },
};
