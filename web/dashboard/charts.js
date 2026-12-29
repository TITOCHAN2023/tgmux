// Small SVG charts, one series each: daily columns and time lines. Colour and text come from
// style.css (--chart); hover, touch and arrow keys show the value under the pointer.
import { el } from './core.js';

const NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs, ...children) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...children);
  return e;
};

/** 0 and up to four round steps that cover `max`. */
export function ticks(max) {
  if (!(max > 0)) return [0, 1];
  const raw = max / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw);
  const out = [];
  for (let i = 0; i * step < max + step * 0.999; i++) out.push(Number((i * step).toPrecision(12)));
  return out;
}

/** Column with a rounded top, square at the baseline. */
function column(x, y, w, h) {
  const r = Math.min(4, w / 2, h);
  return `M${x} ${y + h}V${y + r}Q${x} ${y} ${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + h}Z`;
}

/**
 * points: [{ x, y, label, tick? }] in order; x = ms for lines, ignored for bars. y null = no data.
 * opts: { kind: 'bars'|'line', title, fmt, max, ref: { value, label }, gap: ms after which a line breaks }
 */
export function chart(points, { kind = 'line', title, fmt = String, max, ref, gap = Infinity }) {
  const plot = el('div', { class: 'chart-plot' });
  const tip = el('div', { class: 'chart-tip', hidden: true });
  const root = el('figure', { class: 'chart' }, el('figcaption', { text: title }), plot);
  const H = 170;
  const draw = () => {
    const W = plot.clientWidth;
    if (!W || !points.length) return;
    const ys = ticks(Math.max(max ?? 0, ref && Math.max(...points.map((p) => p.y ?? 0)) > ref.value / 2 ? ref.value : 0, ...points.map((p) => p.y ?? 0)));
    const top = ys.at(-1);
    const left = 14 + Math.max(...ys.map((v) => fmt(v).length)) * 7;
    const [t0, t1] = [8, H - 24];
    const w = W - left - 10;
    const x0 = points[0].x;
    const span = points.at(-1).x - x0 || 1;
    const band = w / points.length;
    const X = (i) => (kind === 'bars' ? left + band * (i + 0.5) : left + ((points[i].x - x0) / span) * w);
    const Y = (v) => t1 - (v / top) * (t1 - t0);
    const g = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': title, tabindex: '0' });
    for (const v of ys) g.append(svg('line', { class: 'grid', x1: left, x2: W - 10, y1: Y(v), y2: Y(v) }), svg('text', { x: left - 8, y: Y(v) + 4, 'text-anchor': 'end' }, fmt(v)));
    // As many x labels as fit.
    const every = Math.max(1, Math.ceil(points.length / Math.max(1, Math.floor(w / 80))));
    for (let i = 0; i < points.length; i += every) g.append(svg('text', { x: Math.min(X(i), W - 26), y: H - 6, 'text-anchor': 'middle' }, points[i].tick ?? points[i].label));
    if (kind === 'bars') {
      const bw = Math.min(24, Math.max(1, band - 2));
      points.forEach((p, i) => p.y > 0 && g.append(svg('path', { class: 'bar', 'data-i': i, d: column(X(i) - bw / 2, Y(p.y), bw, t1 - Y(p.y)) })));
    } else {
      let d = '';
      points.forEach((p, i) => (d += `${i && p.x - points[i - 1].x <= gap ? 'L' : 'M'}${X(i).toFixed(1)} ${Y(p.y).toFixed(1)}`));
      g.append(svg('path', { class: 'line', d }), svg('circle', { class: 'dot', r: 4, cx: X(points.length - 1), cy: Y(points.at(-1).y) }));
    }
    if (ref && ref.value <= top) g.append(svg('line', { class: 'ref', x1: left, x2: W - 10, y1: Y(ref.value), y2: Y(ref.value) }), svg('text', { x: W - 10, y: Y(ref.value) - 5, 'text-anchor': 'end' }, ref.label));
    const cross = svg('line', { class: 'cross', y1: t0, y2: t1, visibility: 'hidden' });
    g.append(cross);
    let at = -1;
    const show = (i) => {
      at = i;
      const p = points[i];
      for (const b of g.querySelectorAll('.bar')) b.classList.toggle('on', Number(b.dataset.i) === i);
      tip.replaceChildren(el('b', { text: p.y == null ? '—' : fmt(p.y) }), el('span', { class: 'muted', text: ` ${p.label}` }));
      tip.hidden = false;
      tip.style.left = `${Math.min(Math.max(X(i) - tip.offsetWidth / 2, 0), W - tip.offsetWidth)}px`;
      if (kind === 'line') for (const [k, v] of [['x1', X(i)], ['x2', X(i)], ['visibility', 'visible']]) cross.setAttribute(k, v);
    };
    const hide = () => {
      tip.hidden = true;
      cross.setAttribute('visibility', 'hidden');
      for (const b of g.querySelectorAll('.on')) b.classList.remove('on');
    };
    g.addEventListener('pointermove', (e) => {
      const px = e.clientX - g.getBoundingClientRect().left;
      let best = 0;
      for (let i = 1; i < points.length; i++) if (Math.abs(X(i) - px) < Math.abs(X(best) - px)) best = i;
      show(best);
    });
    g.addEventListener('pointerleave', hide);
    g.addEventListener('blur', hide);
    g.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (!step) return;
      e.preventDefault();
      show(Math.min(points.length - 1, Math.max(0, at < 0 ? points.length - 1 : at + step)));
    });
    plot.replaceChildren(g, tip);
  };
  new ResizeObserver(draw).observe(plot);
  return root;
}
