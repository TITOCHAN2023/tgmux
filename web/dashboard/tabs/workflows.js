// Workflow tab: runs (DAG, timeline, node log), drafts, and the definition library.
// API: /api/workflows (see src/workflow/api.ts). Viewers get a redacted, read-only view.
import { api, el, head, table, fmtTime, fmtDur, button, act, field, can, unavailable, where, toast, telegramLink, chatPicker } from '../core.js';
import { t } from '../i18n.js';

// ---------------------------------------------------------------- labels (same words as src/workflow/board.ts)

const NODE_LABEL = () => ({ pending: t('workflows.node.st.pending'), gate: t('workflows.node.st.gate'), queued: t('workflows.node.st.queued'), running: t('workflows.node.st.running'), ok: t('workflows.node.st.ok'), error: t('workflows.node.st.error'), blocked: t('workflows.node.st.blocked'), skipped: t('workflows.node.st.skipped'), rejected: t('workflows.node.st.rejected'), cancelled: t('workflows.node.st.cancelled') });
const NODE_ICON = { pending: '⬜', gate: '🛂', queued: '⏳', running: '🔄', ok: '✅', error: '❌', blocked: '⚠️', skipped: '⏭', rejected: '🚫', cancelled: '⏹' };
const RUN_LABEL = () => ({ running: t('workflows.run.st.running'), ok: t('workflows.run.st.ok'), failed: t('workflows.run.st.failed'), aborted: t('workflows.run.st.aborted'), cancelled: t('workflows.run.st.cancelled'), interrupted: t('workflows.run.st.interrupted') });
const KIND_LABEL = () => ({ agent: 'agent', send: t('workflows.kind.send'), gate: t('workflows.kind.gate'), loop: t('workflows.kind.loop') });
const DRAFT_LABEL = () => ({ drafting: t('workflows.draft.st.drafting'), ready: t('workflows.draft.st.ready'), started: t('workflows.draft.st.started'), saved: t('workflows.draft.st.saved'), cancelled: t('workflows.draft.st.cancelled') });
const VIA_LABEL = () => ({ telegram: 'Telegram', session: 'session', host: t('workflows.via.host'), dashboard: 'Dashboard' });
const TERMINAL = new Set(['ok', 'error', 'skipped', 'rejected', 'cancelled']);
const REVIVABLE = new Set(['failed', 'interrupted', 'cancelled']);

const SVGNS = 'http://www.w3.org/2000/svg';
function svg(tag, attrs = {}, ...children) {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c) e.append(c);
  return e;
}

const pad = (n) => String(n).padStart(2, '0');
const clock = (ms) => {
  if (!ms) return '—';
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
const cut = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s || '');
const runLabel = (s) => RUN_LABEL()[s] || s || '';
const nodeLabel = (s) => NODE_LABEL()[s] || s || '';
const json = (v) => JSON.stringify(v, null, 2);
const pre = (text, cls = 'block wf-pre') => el('pre', { class: cls, text });

// ---------------------------------------------------------------- definition helpers (mirror spec.ts)

function nodeKind(n) {
  if (n.type) return n.type;
  if (n.body) return 'loop';
  if (n.send !== undefined) return 'send';
  if (n.prompt !== undefined) return 'agent';
  return 'gate';
}
const edgesOf = (n) => (n.depends || []).map((d) => (typeof d === 'string' ? { from: d } : d));
const allNodes = (def) => (def?.nodes || []).flatMap((n) => [n, ...(n.body || [])]);
const gateOf = (n) => (!n?.gate ? undefined : n.gate === true ? {} : n.gate);

function condText(c) {
  if (!c || typeof c !== 'object') return '';
  const subj = c.param ? t('workflows.cond.param', { param: c.param }) : `${c.node ?? c.step ?? ''}${c.field ? `.${c.field}` : ''}`;
  const sym = { contains: t('workflows.cond.contains'), matches: t('workflows.cond.matches'), equals: '=', notEquals: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤', status: t('workflows.cond.status') };
  const op = Object.keys(sym).find((k) => c[k] !== undefined);
  if (!op) return t('workflows.cond.generic');
  return `${c.not ? t('workflows.cond.not') : ''}${subj.trim() ? `${subj} ` : ''}${sym[op]} ${JSON.stringify(c[op])}`;
}

// ---------------------------------------------------------------- DAG (layered, left to right)

const NW = 150; // node width
const NH = 46; // node height
const GX = 64; // gap between layers
const GY = 16; // gap within a layer
const LPAD = 12; // loop box padding
const LHEAD = 26; // loop box header

/** Lay out one scope (top level or a loop body). Returns { w, h, pos: Map<id, {x,y,w,h,node,inner?}>, edges }. */
function layoutScope(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const layer = new Map();
  const depth = (id, seen = new Set()) => {
    if (layer.has(id)) return layer.get(id);
    if (seen.has(id)) return 0; // cycle guard (validated defs have none)
    seen.add(id);
    const deps = edgesOf(byId.get(id)).map((e) => e.from).filter((f) => byId.has(f));
    const d = deps.length ? 1 + Math.max(...deps.map((f) => depth(f, seen))) : 0;
    layer.set(id, d);
    return d;
  };
  for (const n of nodes) depth(n.id);
  const size = new Map();
  for (const n of nodes) {
    if (n.body?.length) {
      const inner = layoutScope(n.body);
      size.set(n.id, { w: Math.max(NW, inner.w + LPAD * 2), h: inner.h + LHEAD + LPAD, inner });
    } else size.set(n.id, { w: NW, h: NH });
  }
  const cols = [];
  for (const n of nodes) (cols[layer.get(n.id)] ||= []).push(n);
  // One barycenter pass: order each layer by the mean index of its parents.
  const idx = new Map();
  cols.forEach((col, li) => {
    if (li > 0) {
      const key = (n) => {
        const ps = edgesOf(n).map((e) => idx.get(e.from)).filter((v) => v !== undefined);
        return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : Infinity;
      };
      col.sort((a, b) => key(a) - key(b));
    }
    col.forEach((n, i) => idx.set(n.id, i));
  });
  const colW = cols.map((c) => Math.max(...c.map((n) => size.get(n.id).w)));
  const colH = cols.map((c) => c.reduce((a, n) => a + size.get(n.id).h, 0) + GY * (c.length - 1));
  const H = Math.max(NH, ...colH);
  const pos = new Map();
  let x = 0;
  cols.forEach((col, li) => {
    let y = (H - colH[li]) / 2;
    for (const n of col) {
      const s = size.get(n.id);
      pos.set(n.id, { x: x + (colW[li] - s.w) / 2, y, w: s.w, h: s.h, node: n, inner: s.inner });
      y += s.h + GY;
    }
    x += colW[li] + GX;
  });
  const edges = [];
  for (const n of nodes) for (const e of edgesOf(n)) if (pos.has(e.from)) edges.push({ from: e.from, to: n.id, when: e.when });
  return { w: Math.max(NW, x - GX), h: H, pos, edges };
}

/**
 * SVG of a definition, colored by node runs when given.
 * opts: { runs: Map<id, NodeRun>, selected, onSelect(id) }
 */
function dagSvg(def, opts = {}) {
  const runs = opts.runs || new Map();
  const L = layoutScope(def.nodes || []);
  const M = 16;
  const root = svg('g', { transform: `translate(${M},${M})` });
  const s = svg('svg', { class: 'wf-dag', width: L.w + M * 2, height: L.h + M * 2, viewBox: `0 0 ${L.w + M * 2} ${L.h + M * 2}` },
    svg('defs', {}, svg('marker', { id: 'wf-arrow', viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, svg('path', { d: 'M0,0 L8,4 L0,8 z', class: 'wf-arrowhead' }))),
    root);
  drawScope(root, L, runs, opts);
  return s;
}

function drawScope(g, L, runs, opts) {
  for (const e of L.edges) {
    const a = L.pos.get(e.from);
    const b = L.pos.get(e.to);
    const x1 = a.x + a.w;
    const y1 = a.y + a.h / 2;
    const x2 = b.x - 2;
    const y2 = b.y + b.h / 2;
    const mx = (x1 + x2) / 2;
    g.append(svg('path', { d: `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`, class: `wf-edge${e.when ? ' cond' : ''}`, 'marker-end': 'url(#wf-arrow)' }, e.when ? svg('title', { text: condText(e.when) }) : null));
    if (e.when) g.append(svg('text', { x: mx, y: (y1 + y2) / 2 - 4, class: 'wf-edge-label', 'text-anchor': 'middle', text: cut(condText(e.when), 16) }));
  }
  for (const p of L.pos.values()) drawNode(g, p, runs, opts);
}

function drawNode(g, p, runs, opts) {
  const n = p.node;
  const r = runs.get(n.id);
  const status = r?.status || 'pending';
  const kind = nodeKind(n);
  const sel = opts.selected === n.id;
  const cls = `wf-node st-${r ? status : 'none'}${sel ? ' sel' : ''}${opts.onSelect ? ' clickable' : ''}`;
  const tip = [n.title ? t('workflows.node.titled', { id: n.id, title: n.title }) : n.id, KIND_LABEL()[kind] || kind, r ? nodeLabel(status) : '', gateOf(n) && kind !== 'gate' ? t('workflows.node.needsApproval') : ''].filter(Boolean).join(' · ');
  const grp = svg('g', { class: cls, transform: `translate(${p.x},${p.y})`, onclick: opts.onSelect ? (ev) => (ev.stopPropagation(), opts.onSelect(n.id)) : undefined }, svg('title', { text: tip }));
  grp.append(svg('rect', { width: p.w, height: p.h, rx: 6, ry: 6, class: 'wf-box' }));
  const icon = r ? NODE_ICON[status] || '' : '';
  const iter = r?.maxIterations ? ` ↻ ${r.iteration || 0}/${r.maxIterations}` : r?.loop && r.iteration ? t('workflows.iterSuffix', { n: r.iteration }) : '';
  if (p.inner) {
    grp.append(svg('text', { x: 10, y: 17, class: 'wf-id', text: `${icon ? `${icon} ` : ''}${cut(n.id, 18)}${iter || (n.maxIterations ? t('workflows.maxIterSuffix', { n: n.maxIterations }) : '')}` }));
    const inner = svg('g', { transform: `translate(${(p.w - p.inner.w) / 2},${LHEAD})` });
    drawScope(inner, p.inner, runs, opts);
    grp.append(inner);
  } else {
    grp.append(svg('text', { x: 10, y: 19, class: 'wf-id', text: `${icon ? `${icon} ` : ''}${cut(n.id, 16)}` }));
    const sub = [n.title ? cut(n.title, 12) : KIND_LABEL()[kind] || kind, gateOf(n) && kind !== 'gate' ? '🛂' : ''].filter(Boolean).join(' ') + iter;
    grp.append(svg('text', { x: 10, y: 36, class: 'wf-sub', text: cut(sub, 22) }));
  }
  g.append(grp);
}

/** DAG in a horizontally scrollable box; falls back to a list when there is no definition. */
function dagView(def, opts) {
  const wrap = el('div', { class: 'wf-dag-wrap' });
  if (def?.nodes?.length) {
    try {
      wrap.append(dagSvg(def, opts));
      return wrap;
    } catch (e) {
      wrap.append(el('p', { class: 'muted small', text: t('workflows.dag.drawFailed', { error: e.message }) }));
    }
  }
  const nodes = opts.runList || allNodes(def).map((n) => ({ id: n.id }));
  wrap.append(el('ul', { class: 'plain' }, ...nodes.map((n) => el('li', {}, opts.onSelect ? button(n.id, () => opts.onSelect(n.id)) : el('span', { class: 'mono', text: n.id }), n.status ? el('span', { class: 'muted small', text: ` ${NODE_ICON[n.status] || ''} ${nodeLabel(n.status)}` }) : null))));
  return wrap;
}

// ---------------------------------------------------------------- timeline

function timeline(run, onSelect, selected) {
  const rows = run.nodes.filter((n) => n.attempts?.length).sort((a, b) => a.attempts[0].startedAt - b.attempts[0].startedAt);
  if (!rows.length) return el('p', { class: 'muted small', text: t('workflows.timeline.empty') });
  const now = Date.now();
  const t0 = run.startedAt;
  const ends = rows.flatMap((n) => n.attempts.map((a) => a.finishedAt || (a.status === 'running' || a.status === 'queued' ? now : a.startedAt)));
  const t1 = Math.max(run.finishedAt || 0, ...ends, run.status === 'running' ? now : 0, t0 + 1000);
  const span = t1 - t0;
  const LW = 130;
  const W = 640;
  const RH = 22;
  const top = 20;
  const H = top + rows.length * RH + 6;
  const X = (t) => LW + ((t - t0) / span) * W;
  const s = svg('svg', { class: 'wf-gantt', width: LW + W + 16, height: H, viewBox: `0 0 ${LW + W + 16} ${H}` });
  for (let i = 0; i <= 4; i++) {
    const x = LW + (W * i) / 4;
    s.append(svg('line', { x1: x, y1: top - 4, x2: x, y2: H, class: 'wf-grid' }), svg('text', { x, y: 11, class: 'wf-axis', 'text-anchor': i === 0 ? 'start' : i === 4 ? 'end' : 'middle', text: i === 0 ? '0' : fmtDur(Math.round((span * i) / 4)) }));
  }
  rows.forEach((n, i) => {
    const y = top + i * RH;
    const row = svg('g', { class: `wf-row${selected === n.id ? ' sel' : ''}`, onclick: () => onSelect(n.id) });
    row.append(svg('rect', { x: 0, y, width: LW + W, height: RH, class: 'wf-row-bg' }));
    row.append(svg('text', { x: n.loop ? 12 : 0, y: y + 15, class: 'wf-row-label', text: cut(n.id, n.loop ? 15 : 17) }));
    for (const a of n.attempts) {
      const end = a.finishedAt || (a.status === 'running' || a.status === 'queued' ? now : a.startedAt);
      const x = X(a.startedAt);
      const w = Math.max(3, X(end) - x);
      row.append(svg('rect', { x, y: y + 6, width: w, height: RH - 12, rx: 2, class: `wf-bar st-${a.status}` }, svg('title', { text: `${t('workflows.timeline.attempt', { id: n.id, n: a.n })}${a.iteration ? t('workflows.roundParen', { n: a.iteration }) : ''} · ${nodeLabel(a.status)} · ${clock(a.startedAt)} → ${a.finishedAt ? clock(a.finishedAt) : '…'}${a.finishedAt ? t('workflows.paren', { text: fmtDur(a.finishedAt - a.startedAt) }) : ''}` })));
    }
    s.append(row);
  });
  return el('div', { class: 'wf-dag-wrap' }, s);
}

function eventList(events) {
  const list = el('div', { class: 'wf-events' }, ...events.map((e) => el('div', { class: 'wf-ev' },
    el('span', { class: 'mono muted', text: clock(e.at) }),
    el('span', { class: 'mono', text: e.node || '—' }),
    el('span', { class: 'mono muted', text: e.kind }),
    el('span', { text: e.text || '' }),
  )));
  if (!events.length) list.append(el('p', { class: 'muted small', text: t('workflows.events.empty') }));
  return list;
}

// ---------------------------------------------------------------- state

let ui;
let data = { workflows: [], runs: [], drafts: [], bots: [] };
const sel = { runId: '', run: null, node: '', log: null, seq: 0 };
const openDetails = new Set();

function collapsible(key, summary, text) {
  const d = el('details', { class: 'wf-details', open: openDetails.has(key) }, el('summary', { text: summary }), pre(text || t('workflows.empty')));
  d.addEventListener('toggle', () => (d.open ? openDetails.add(key) : openDetails.delete(key)));
  return d;
}

/** POST with error toast; routes without `body: true` get no body. */
function post(path, body, okMsg) {
  return act(() => api(`/api/workflows${path}`, { method: 'POST', body: body ?? {} }), okMsg ?? ((x) => x?.message || t('workflows.done')));
}

// ---------------------------------------------------------------- runs table

function attentionMark(x) {
  return x.attention === 'gate' ? ' 🛂' : x.attention === 'blocked' ? ' ⚠️' : '';
}

function renderRuns() {
  ui.runsT.tbody.replaceChildren(...data.runs.map((x) => el('tr', { class: x.id === sel.runId ? 'wf-on' : '' },
    el('td', { class: 'mono', text: x.id }),
    el('td', {}, el('span', { text: x.workflow }), x.version === 1 ? el('span', { class: 'tag', text: 'v1' }) : null, x.draft ? el('span', { class: 'tag', text: t('common.draft') }) : null),
    el('td', {}, el('span', { class: `wf-st st-${x.status}`, text: runLabel(x.status) }), x.attention ? el('span', { title: x.attention === 'gate' ? t('workflows.runs.attentionGate') : t('workflows.runs.attentionBlocked'), text: attentionMark(x) }) : null),
    el('td', { class: 'mono', text: `${x.done}/${x.nodes}` }),
    el('td', { text: fmtTime(x.startedAt) }),
    el('td', { text: fmtDur((x.finishedAt || Date.now()) - x.startedAt) }),
    el('td', { class: 'mono small', text: `${where(x.target)}${x.via ? ` · ${VIA_LABEL()[x.via] || x.via}` : ''}` }),
    el('td', {}, button(t('workflows.runs.details'), () => openRun(x.id))),
  )));
  ui.runsEmpty.hidden = data.runs.length > 0;
  ui.runsT.wrap.hidden = !data.runs.length;
}

// ---------------------------------------------------------------- run detail

async function openRun(id, keepNode = false) {
  if (sel.runId !== id) {
    sel.node = '';
    sel.log = null;
    openDetails.clear();
  }
  sel.runId = id;
  if (!keepNode) sel.node = '';
  await refreshRun();
  renderRuns();
  ui.detail.scrollIntoView({ block: 'nearest' });
}

async function refreshRun() {
  if (!sel.runId) return;
  const seq = ++sel.seq;
  const { run } = await api(`/api/workflows/runs/${encodeURIComponent(sel.runId)}`);
  if (seq !== sel.seq) return;
  sel.run = run;
  if (sel.node && can.admin()) sel.log = await api(`/api/workflows/runs/${encodeURIComponent(run.id)}/nodes/${encodeURIComponent(sel.node)}`).catch(() => null);
  if (seq !== sel.seq) return;
  renderDetail();
}

function closeRun() {
  sel.runId = '';
  sel.run = null;
  sel.node = '';
  sel.log = null;
  ui.detail.hidden = true;
  renderRuns();
}

async function selectNode(id) {
  sel.node = sel.node === id ? '' : id;
  sel.log = null;
  if (sel.node && can.admin()) {
    sel.log = await api(`/api/workflows/runs/${encodeURIComponent(sel.runId)}/nodes/${encodeURIComponent(id)}`).catch((e) => (toast(t('workflows.node.logFailed', { error: e.message }), 'error'), null));
  }
  renderDetail();
}

async function runAction(op, body, confirmText) {
  if (confirmText && !confirm(confirmText)) return;
  const r = await post(`/runs/${encodeURIComponent(sel.runId)}/${op}`, body);
  if (r) await Promise.all([refreshRun(), reloadList()]);
}

async function saveRun() {
  const name = prompt(t('workflows.save.namePrompt'), sel.run?.workflow || '');
  if (!name) return;
  try {
    const r = await api(`/api/workflows/runs/${encodeURIComponent(sel.runId)}/save`, { method: 'POST', body: { name } });
    toast(r.message || t('workflows.save.done'));
  } catch (e) {
    if (!/已經存在|already exists/.test(e.message) || !confirm(t('workflows.save.overwriteConfirm', { error: e.message }))) return toast(t('workflows.actionFailed', { error: e.message }), 'error');
    if (!(await post(`/runs/${encodeURIComponent(sel.runId)}/save`, { name, overwrite: true }))) return;
  }
  reloadList();
}

function renderDetail() {
  const run = sel.run;
  if (!run) return;
  const admin = can.global();
  const prevDag = ui.detail.querySelector('.wf-dag-wrap');
  const scrollLeft = prevDag ? prevDag.scrollLeft : 0;
  const prevEv = ui.detail.querySelector('.wf-events');
  const evAtBottom = !prevEv || prevEv.scrollTop + prevEv.clientHeight >= prevEv.scrollHeight - 4;
  const prevEvTop = prevEv ? prevEv.scrollTop : 0;

  const runs = new Map(run.nodes.map((n) => [n.id, n]));
  const top = run.nodes.filter((n) => !n.loop);
  const done = top.filter((n) => TERMINAL.has(n.status)).length;
  const dur = fmtDur((run.finishedAt || Date.now()) - run.startedAt);
  const link = telegramLink(run.target);

  const ops = el('span', { class: 'actions' });
  if (admin && run.status === 'running') ops.append(button(t('common.cancel'), () => runAction('cancel', {}, t('workflows.run.cancelConfirm', { id: run.id })), 'link danger'));
  if (admin && REVIVABLE.has(run.status)) ops.append(button(t('workflows.run.retryFailed'), () => runAction('retry', {})));
  if (admin && run.status !== 'running') ops.append(button(t('workflows.saveToLibrary'), saveRun));
  ops.append(button(t('common.collapse'), closeRun));

  const meta = [
    `${runLabel(run.status)}${run.status === 'running' ? ` · ${done}/${top.length}` : ''}`,
    t('workflows.run.startedAt', { time: fmtTime(run.startedAt) }),
    t('workflows.run.duration', { dur }),
    `${t('workflows.run.startedBy', { via: VIA_LABEL()[run.startedBy?.via] || run.startedBy?.via || '—' })}${run.startedBy?.userId ? ` ${run.startedBy.userId}` : ''}`,
    where(run.target),
  ].join(' · ');

  const params = Object.entries(run.params || {});
  const info = el('div', { class: 'wf-info' },
    el('p', { class: 'muted small' }, meta, link ? el('a', { href: link, target: '_blank', rel: 'noopener noreferrer', text: t('workflows.run.openTopic') }) : null),
    run.reason ? el('p', { class: run.status === 'ok' ? 'small' : 'small error', text: run.reason }) : null,
    params.length ? el('p', { class: 'small' }, el('span', { class: 'muted', text: t('workflows.run.params') }), el('span', { class: 'mono', text: params.map(([k, v]) => `${k}=${v}`).join('  ') })) : null,
    run.input ? collapsible(`${run.id}:input`, t('common.input'), run.input) : null,
  );

  const graph = dagView(run.def, { runs, selected: sel.node, onSelect: selectNode, runList: run.nodes });
  const tl = timeline(run, selectNode, sel.node);
  const ev = eventList(run.events || []);

  ui.detail.hidden = false;
  ui.detail.replaceChildren(...[
    el('div', { class: 'head' }, el('h2', { text: `${run.workflow} · ${run.id}` }), el('span', { class: `wf-st st-${run.status}`, text: runLabel(run.status) }), ops),
    info,
    el('h3', { class: 'wf-h3', text: t('workflows.detail.graph') }),
    el('p', { class: 'muted small', text: t('workflows.detail.graphHint') }),
    graph,
    el('h3', { class: 'wf-h3', text: t('workflows.detail.timeline') }),
    tl,
    ev,
    sel.node ? nodePanel(run, runs.get(sel.node)) : null,
  ].filter(Boolean));
  graph.scrollLeft = scrollLeft;
  ev.scrollTop = evAtBottom ? ev.scrollHeight : prevEvTop;
}

// ---------------------------------------------------------------- node log

function nodeActions(run, n, def) {
  if (!can.global() || !n) return null;
  const node = n.id;
  const b = [];
  const running = run.status === 'running';
  if (running && n.status === 'gate') {
    const g = gateOf(def) || {};
    if (g.options?.length) g.options.forEach((o, i) => b.push(button(o, () => runAction('approve', { node, option: i }), 'primary')));
    else b.push(button(t('workflows.gate.approve'), () => runAction('approve', { node }), 'primary'));
    b.push(button(t('workflows.gate.reject'), () => runAction('reject', { node }, t('workflows.gate.rejectConfirm', { node })), 'danger'));
    if (n.kind !== 'gate' && g.edit !== false) {
      b.push(button(t('workflows.gate.edit'), () => {
        const text = prompt(n.kind === 'send' ? t('workflows.gate.editSendPrompt') : t('workflows.gate.editAgentPrompt'), n.gate?.edit || '');
        if (text) runAction('edit', { node, text });
      }));
    }
  }
  if (running && n.status === 'blocked') {
    b.push(button(t('workflows.node.retry'), () => runAction('retry', { node }), 'primary'));
    if (n.block?.kind === 'loop' || n.block?.kind === 'revisit') {
      b.push(button(n.block.kind === 'loop' ? t('workflows.node.grantLoop') : t('workflows.node.grantRevisit'), () => runAction('grant', { node })));
      b.push(button(t('workflows.node.accept'), () => runAction('accept', { node })));
    }
    b.push(button(t('workflows.node.skip'), () => runAction('skip', { node }, t('workflows.node.skipConfirm', { node }))));
  }
  if ((running && n.status === 'error') || (REVIVABLE.has(run.status) && ['error', 'cancelled', 'rejected', 'blocked'].includes(n.status))) {
    b.push(button(t('workflows.node.retry'), () => runAction('retry', { node }), 'primary'));
  }
  return b.length ? el('div', { class: 'buttons' }, ...b) : null;
}

function nodePanel(run, n) {
  if (!n) return el('div', { class: 'box wf-node-log' }, el('p', { class: 'muted small', text: t('workflows.node.noRecord', { id: sel.node }) }));
  const admin = can.admin();
  const log = admin && sel.log?.node?.id === n.id ? sel.log : null;
  const nr = log?.node || n;
  const def = log?.def || allNodes(run.def).find((x) => x.id === n.id);
  const rows = [
    [t('common.status'), `${NODE_ICON[nr.status] || ''} ${nodeLabel(nr.status)}`],
    [t('common.type'), `${KIND_LABEL()[nr.kind] || nr.kind}${nr.loop ? t('workflows.node.inLoop', { loop: nr.loop }) : ''}`],
    def?.title ? [t('workflows.node.title'), def.title] : null,
    nr.bot ? ['bot', nr.bot] : null,
    nr.maxIterations ? [t('workflows.node.iteration'), `${nr.iteration || 0}/${nr.maxIterations}`] : nr.iteration ? [t('workflows.node.iteration'), t('workflows.round', { n: nr.iteration })] : null,
    [t('workflows.node.attempt'), String(nr.attempt || 0)],
    [t('common.time'), `${clock(nr.startedAt)} → ${nr.finishedAt ? clock(nr.finishedAt) : '…'}${nr.startedAt && nr.finishedAt ? t('workflows.paren', { text: fmtDur(nr.finishedAt - nr.startedAt) }) : ''}`],
    nr.choice ? [t('workflows.node.choice'), nr.choice] : null,
    nr.gate?.decision ? [t('workflows.node.gate'), `${nr.gate.decision === 'approved' ? t('workflows.gate.approved') : t('workflows.gate.rejected')}${nr.gate.by ? t('workflows.paren', { text: nr.gate.by }) : ''}${nr.gate.at ? ` ${clock(nr.gate.at)}` : ''}`] : null,
    nr.gate?.edit ? [t('workflows.node.editText'), nr.gate.edit] : null,
    nr.threadId ? [t('common.topic'), String(nr.threadId)] : null,
  ].filter(Boolean);
  const reason = nr.status === 'blocked' && nr.block ? t('workflows.node.blockedReason', { kind: { error: t('common.error'), loop: t('workflows.block.loop'), revisit: t('workflows.block.revisit') }[nr.block.kind] || nr.block.kind, reason: nr.block.reason }) : nr.error && nr.status !== 'ok' ? (nr.status === 'skipped' ? t('workflows.node.skipReason', { error: nr.error }) : t('workflows.node.errorReason', { error: nr.error })) : '';
  const attempts = [...(nr.attempts || [])].reverse();
  return el('div', { class: 'box wf-node-log' },
    el('div', { class: 'head' }, el('h2', { text: t('workflows.node.heading', { id: nr.id }) }), button(t('common.close'), () => selectNode(nr.id))),
    el('table', { class: 'kv' }, el('tbody', {}, ...rows.map(([k, v]) => el('tr', {}, el('th', { text: k }), el('td', { text: v }))))),
    reason ? el('p', { class: 'error small wf-pre-line', text: reason }) : null,
    nodeActions(run, nr, def),
    admin && nr.result ? collapsible(`${nr.id}:result`, t('workflows.node.resultJson'), json(nr.result)) : null,
    admin && nr.output ? collapsible(`${nr.id}:output`, t('common.output'), nr.output) : null,
    admin && def ? collapsible(`${nr.id}:def`, t('workflows.node.def'), json(def)) : null,
    el('h3', { class: 'wf-h3', text: t('workflows.node.attemptsHeading', { n: attempts.length }) }),
    attempts.length ? el('div', {}, ...attempts.map((a) => attemptView(nr, a))) : el('p', { class: 'muted small', text: t('workflows.node.noAttempts') }),
    !admin ? el('p', { class: 'muted small', text: t('workflows.node.adminOnly') }) : null,
    log?.events?.length ? el('div', {}, el('h3', { class: 'wf-h3', text: t('workflows.node.events') }), eventList(log.events)) : null,
  );
}

function attemptView(nr, a) {
  const key = `${nr.id}:${a.n}:${a.iteration || 0}`;
  return el('div', { class: `wf-attempt st-${a.status}` },
    el('div', { class: 'small' },
      el('b', { text: t('workflows.attempt.n', { n: a.n }) }),
      a.iteration ? el('span', { class: 'muted', text: t('workflows.iterSuffix', { n: a.iteration }) }) : null,
      el('span', { class: `wf-st st-${a.status}`, text: ` ${nodeLabel(a.status)}` }),
      el('span', { class: 'muted', text: ` · ${clock(a.startedAt)} → ${a.finishedAt ? clock(a.finishedAt) : '…'}${a.finishedAt ? t('workflows.paren', { text: fmtDur(a.finishedAt - a.startedAt) }) : ''}` }),
      a.bot ? el('span', { class: 'muted', text: ` · ${a.bot}` }) : null,
      a.sessionId ? el('span', { class: 'muted mono', text: ` · session ${a.sessionId}` }) : null,
    ),
    a.note ? el('div', { class: 'muted small', text: a.note }) : null,
    a.error ? el('div', { class: 'error small wf-pre-line', text: a.error }) : null,
    a.prompt ? collapsible(`${key}:prompt`, 'prompt', a.prompt) : null,
    a.output ? collapsible(`${key}:output`, t('common.output'), a.output) : null,
  );
}

// ---------------------------------------------------------------- drafts

function renderDrafts() {
  const ds = data.drafts || [];
  ui.drafts.hidden = !ds.length;
  if (!ds.length) return;
  const tb = table([t('common.draft'), t('common.status'), t('common.name'), t('workflows.drafts.goal'), t('workflows.drafts.revisions'), t('common.update'), '']);
  tb.tbody.append(...ds.map((d) => {
    const ops = el('td', { class: 'actions' });
    if (d.runId) ops.append(button(`run ${d.runId}`, () => openRun(d.runId)));
    if (!can.global()) return draftRow(d, ops);
    if (d.status === 'ready') {
      ops.append(
        button(t('workflows.start.go'), () => draftOp(d.id, 'start')),
        button(t('workflows.saveToLibrary'), () => draftOp(d.id, 'save')),
      );
    }
    if (d.status === 'ready' || d.status === 'drafting') ops.append(button(t('common.cancel'), () => draftOp(d.id, 'cancel', t('workflows.drafts.cancelConfirm', { id: d.id })), 'link danger'));
    return draftRow(d, ops);
  }));
  ui.drafts.replaceChildren(el('h2', { text: t('common.draft') }), tb.wrap);
}

function draftRow(d, ops) {
  return el('tr', {},
    el('td', { class: 'mono', text: d.id }),
    el('td', { text: DRAFT_LABEL()[d.status] || d.status }),
    el('td', { class: 'mono', text: d.name || '—' }),
    el('td', { class: 'path', text: d.goal, title: `${d.goal}\n${where(d.target)}` }),
    el('td', { text: String(d.revisions) }),
    el('td', { text: fmtTime(d.updatedAt) }),
    ops,
  );
}

async function draftOp(id, op, confirmText) {
  if (confirmText && !confirm(confirmText)) return;
  let body;
  if (op === 'save') {
    const name = prompt(t('workflows.drafts.namePrompt'), '');
    if (name === null) return;
    body = name.trim() ? { name: name.trim() } : {};
  }
  if (await post(`/drafts/${encodeURIComponent(id)}/${op}`, body)) reloadList();
}

// ---------------------------------------------------------------- library

function renderLibrary() {
  const admin = can.global();
  const tb = table([t('common.name'), t('workflows.lib.description'), t('workflows.lib.nodes'), '', t('workflows.lib.mtime'), '']);
  tb.tbody.append(...data.workflows.map((w) => {
    const ops = el('td', { class: 'actions' });
    if (admin) {
      ops.append(...[
        button(t('workflows.lib.view'), () => viewDef(w.name)),
        w.error ? null : button(t('workflows.lib.run'), () => openStart(w)),
        button(t('common.edit'), () => editDef(w.name)),
        button(t('workflows.lib.clone'), () => cloneDef(w.name)),
        button(t('common.delete'), () => deleteDef(w.name), 'link danger'),
      ].filter(Boolean));
    }
    return el('tr', {},
      el('td', { class: 'mono', text: w.name }),
      el('td', { class: 'path' }, w.description ? el('span', { text: w.description }) : null, w.error ? el('div', { class: 'error small', text: w.error }) : null),
      el('td', { text: w.nodes != null ? String(w.nodes) : '—' }),
      el('td', {},
        w.version === 1 ? el('span', { class: 'tag', text: 'v1' }) : null,
        w.gates ? el('span', { class: 'tag', text: t('workflows.lib.gates', { n: w.gates }) }) : null,
        w.loops ? el('span', { class: 'tag', text: t('workflows.lib.loops', { n: w.loops }) }) : null,
        w.params?.length ? el('span', { class: 'tag', title: w.params.join(', '), text: t('workflows.lib.params', { n: w.params.length }) }) : null,
      ),
      el('td', { text: fmtTime(w.mtime) }),
      ops,
    );
  }));
  ui.libList.replaceChildren(
    data.workflows.length ? tb.wrap : el('p', { class: 'muted small', text: t('workflows.lib.emptyHelp') }),
  );
}

function panel(title, ...body) {
  return [el('div', { class: 'head' }, el('h2', { text: title }), button(t('common.collapse'), () => (ui.panel.hidden = true))), ...body.filter(Boolean)];
}

async function viewDef(name) {
  const r = await act(() => api(`/api/workflows/library/${encodeURIComponent(name)}`));
  if (!r) return;
  ui.panel.hidden = false;
  ui.panel.replaceChildren(...panel(t('workflows.lib.viewTitle', { name }),
    r.error ? el('p', { class: 'error small wf-pre-line', text: r.error }) : null,
    r.def ? dagView(r.def, {}) : null,
    r.summary ? pre(r.summary) : null,
    collapsible(`lib:${name}:raw`, 'JSON', json(r.raw)),
  ));
  ui.panel.scrollIntoView({ block: 'nearest' });
}

function openStart(w) {
  const chat = chatPicker();
  const thread = el('input', { type: 'text', placeholder: t('workflows.start.optional'), class: 'mono' });
  const specs = w.paramSpecs || (w.params || []).map((name) => ({ name }));
  const params = specs.map((p) => [p.name, el('input', { type: 'text', placeholder: p.default !== undefined ? t('workflows.start.defaultHint', { value: p.default }) : p.required ? t('workflows.start.required') : t('workflows.start.optional'), title: p.description || '', required: !!p.required && p.default === undefined })]);
  const input = el('textarea', { rows: 3, placeholder: t('workflows.start.inputPlaceholder', { tpl: '{{input}}' }) });
  const err = el('p', { class: 'error small', hidden: true });
  const go = el('button', { class: 'primary', type: 'submit', text: t('workflows.start.go') });
  const form = el('form', { class: 'wf-form', onsubmit: async (ev) => {
    ev.preventDefault();
    err.hidden = true;
    const to = chat.read();
    if (!to) return ((err.textContent = t('common.pickChat')), (err.hidden = false));
    const body = { name: w.name, ...to, threadId: thread.value.trim() || undefined, params: Object.fromEntries(params.map(([k, i]) => [k, i.value.trim()]).filter(([, v]) => v)), input: input.value.trim() || undefined };
    if (body.threadId) body.threadId = Number(body.threadId);
    go.disabled = true;
    try {
      const r = await api('/api/workflows/start', { method: 'POST', body });
      toast(t('workflows.start.started', { id: r.run.id }));
      ui.panel.hidden = true;
      await reloadList();
      openRun(r.run.id);
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
    } finally {
      go.disabled = false;
    }
  } },
    el('div', { class: 'grid2' }, field(t('common.chat'), chat), field(t('workflows.start.threadId'), thread)),
    params.length ? el('div', { class: 'grid2' }, ...params.map(([k, i]) => field(t('workflows.start.param', { name: k }), i))) : null,
    field(t('common.input'), input),
    err,
    el('div', { class: 'buttons' }, go, button(t('common.cancel'), () => (ui.panel.hidden = true), '', { type: 'button' })),
  );
  ui.panel.hidden = false;
  ui.panel.replaceChildren(...panel(t('workflows.start.title', { name: w.name }), form));
  input.focus();
}

async function cloneDef(name) {
  const to = prompt(t('workflows.clone.prompt', { name }), `${name}-copy`);
  if (!to) return;
  if (await post(`/library/${encodeURIComponent(name)}/clone`, { to }, t('workflows.clone.done', { name: to }))) reloadList();
}

async function deleteDef(name) {
  if (!confirm(t('workflows.delete.confirm', { name }))) return;
  if (await post(`/library/${encodeURIComponent(name)}/delete`, undefined, t('workflows.delete.done', { name }))) reloadList();
}

// ---------------------------------------------------------------- templates

const TEMPLATES = () => [
  { id: 'research-write', title: t('workflows.tpl.research'), def: {
    version: 2, description: t('workflows.tpl.research'), params: { topic: { required: true } },
    nodes: [
      { id: 'research', prompt: t('workflows.tpl.research.collect', { topic: '{{params.topic}}' }) },
      { id: 'draft', depends: ['research'], prompt: t('workflows.tpl.research.draft') },
      { id: 'polish', depends: ['draft'], gate: true, prompt: t('workflows.tpl.research.polish') },
    ] } },
  { id: 'fix-until-green', title: t('workflows.tpl.fix'), def: {
    version: 2, description: t('workflows.tpl.fix'), params: { goal: { required: true } },
    nodes: [
      { id: 'loop', type: 'loop', maxIterations: 3, until: { node: 'test', field: 'pass', equals: true }, output: 'code', body: [
        { id: 'code', prompt: t('workflows.tpl.fix.code', { goal: '{{params.goal}}', feedback: '{{loop.feedback}}' }) },
        { id: 'test', depends: ['code'], prompt: t('workflows.tpl.fix.test'), result: { pass: { type: 'boolean' } } },
      ] },
    ] } },
  { id: 'review-gate', title: t('workflows.tpl.review'), def: {
    version: 2, description: t('workflows.tpl.review'),
    nodes: [
      { id: 'review', prompt: t('workflows.tpl.review.read', { input: '{{input}}' }) },
      { id: 'fix', depends: ['review'], gate: true, prompt: t('workflows.tpl.review.fix') },
    ] } },
];

// ---------------------------------------------------------------- JSON editor

function buildEditor() {
  const name = el('input', { type: 'text', class: 'mono', placeholder: 'my-flow' });
  const text = el('textarea', { class: 'wf-json', rows: 18, spellcheck: 'false', placeholder: '{\n  "version": 2,\n  "description": "…",\n  "nodes": [\n    { "id": "plan", "prompt": "…" },\n    { "id": "do", "prompt": "…", "depends": ["plan"] }\n  ]\n}' });
  const overwrite = el('input', { type: 'checkbox' });
  const out = el('div');
  const parse = () => {
    try {
      return JSON.parse(text.value);
    } catch (e) {
      out.replaceChildren(el('p', { class: 'error small', text: t('workflows.editor.parseError', { error: e.message }) }));
      return undefined;
    }
  };
  const check = async () => {
    const def = parse();
    if (def === undefined) return;
    try {
      const r = await api('/api/workflows/validate', { method: 'POST', body: { def, name: name.value.trim() || undefined } });
      out.replaceChildren(el('p', { class: 'small', text: t('workflows.editor.valid') }), dagView(r.def, {}), pre(r.summary));
    } catch (e) {
      out.replaceChildren(el('p', { class: 'error small wf-pre-line', text: e.message }));
    }
  };
  const save = async () => {
    const n = name.value.trim();
    if (!n) return out.replaceChildren(el('p', { class: 'error small', text: t('workflows.editor.nameRequired') }));
    const def = parse();
    if (def === undefined) return;
    try {
      const r = await api(`/api/workflows/library/${encodeURIComponent(n)}`, { method: 'POST', body: { def, overwrite: overwrite.checked } });
      toast(t('workflows.editor.savedToast', { name: n }));
      out.replaceChildren(el('p', { class: 'small', text: t('workflows.editor.saved', { name: n }) }), pre(r.summary));
      overwrite.checked = true;
      reloadList();
    } catch (e) {
      out.replaceChildren(el('p', { class: 'error small wf-pre-line', text: e.message }));
    }
  };
  ui.editor = { name, text, overwrite, out };
  return el('div', { class: 'box', hidden: true },
    el('div', { class: 'head' }, el('h2', { text: t('workflows.editor.title') }), button(t('common.collapse'), () => (ui.editorBox.hidden = true))),
    el('div', { class: 'grid2' }, field(t('common.name'), name)),
    el('div', { class: 'buttons' }, el('span', { class: 'muted small', text: t('common.templates') }), ...TEMPLATES().map((x) => button(x.title, () => {
      name.value = x.id;
      text.value = json(x.def);
      overwrite.checked = false;
      check();
    }, ''))),
    text,
    el('div', { class: 'buttons' }, button(t('workflows.editor.check'), check), button(t('common.save'), save, 'primary'), el('label', { class: 'small' }, overwrite, t('workflows.editor.overwrite'))),
    out,
  );
}

function openEditor(nameValue = '', raw = '', overwrite = false) {
  ui.editor.name.value = nameValue;
  ui.editor.text.value = raw;
  ui.editor.overwrite.checked = overwrite;
  ui.editor.out.replaceChildren();
  ui.editorBox.hidden = false;
  ui.editorBox.scrollIntoView({ block: 'nearest' });
  (nameValue ? ui.editor.text : ui.editor.name).focus();
}

async function editDef(name) {
  const r = await act(() => api(`/api/workflows/library/${encodeURIComponent(name)}`));
  if (r) openEditor(name, json(r.raw), true);
}

// ---------------------------------------------------------------- tab

async function reloadList() {
  let r;
  try {
    r = await api('/api/workflows');
  } catch (e) {
    if (e.status === 404) {
      ui.missing = true;
      return ui.root.replaceChildren(ui.h, unavailable('Workflow'));
    }
    throw e;
  }
  if (ui.missing) {
    ui.missing = false;
    ui.root.replaceChildren(ui.h, ui.body);
  }
  data = { workflows: r.workflows || [], runs: r.runs || [], drafts: r.drafts || [], bots: r.bots || [] };
  const active = data.runs.filter((x) => x.status === 'running').length;
  const attention = data.runs.filter((x) => x.attention).length;
  ui.h.meta.textContent = [t('workflows.meta.workflows', { n: data.workflows.length }), t('workflows.meta.runs', { n: data.runs.length }), active ? t('workflows.meta.active', { n: active }) : '', attention ? t('workflows.meta.attention', { n: attention }) : '', r.dir ? t('workflows.meta.dir', { dir: r.dir }) : ''].filter(Boolean).join(' · ');
  renderRuns();
  renderDrafts();
  renderLibrary();
}

export default {
  id: 'workflows',
  get title() { return t('nav.workflows'); },
  group: 'collab',
  role: 'viewer',
  interval: 5000,
  mount(root) {
    ui = { root, h: head('Workflow'), runsT: table(['Run', 'Workflow', t('common.status'), t('workflows.runs.progress'), t('workflows.runs.started'), t('common.duration'), t('workflows.runs.location'), '']) };
    ui.runsEmpty = el('p', { class: 'muted small', text: t('workflows.runs.empty') });
    ui.detail = el('div', { class: 'box wf-detail', hidden: true });
    ui.drafts = el('div', { hidden: true });
    ui.panel = el('div', { class: 'box', hidden: true });
    ui.libList = el('div');
    ui.editorBox = can.global() ? buildEditor() : null;
    ui.body = el('div', {},
      el('h2', { text: t('workflows.runs.heading') }),
      ui.runsEmpty,
      ui.runsT.wrap,
      ui.detail,
      ui.drafts,
      el('div', { class: 'head wf-lib-head' }, el('h2', { text: t('workflows.lib.heading') }), can.global() ? button(t('workflows.editor.title'), () => openEditor()) : null),
      ui.panel,
      ui.editorBox,
      ui.libList,
    );
    root.append(ui.h, ui.body);
  },
  async load() {
    await reloadList();
    if (!sel.runId) return;
    const s = data.runs.find((x) => x.id === sel.runId);
    // Refresh the open run while it is moving (or once more when its status changed).
    if (!sel.run || sel.run.status === 'running' || (s && s.status !== sel.run.status)) await refreshRun();
  },
};
