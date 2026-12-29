// 監控 (botmux #/monitoring): host health, daemon, session pressure.
import { api, el, head, table, fmtBytes, fmtDur, fmtTime } from '../core.js';
import { chart } from '../charts.js';
import { t } from '../i18n.js';

let ui;
let drawnAt = 0;

const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

/** Trends of the last hours: at most ~300 points a line, each the peak of its span. */
async function trends(th) {
  if (Date.now() - drawnAt < 60_000) return;
  drawnAt = Date.now();
  const hours = Number(ui.range.value);
  const { points } = await api(`/api/monitor/history?since=${hours}h`);
  if (points.length < 2) return ui.trend.replaceChildren(el('p', { class: 'muted small', text: t('monitoring.trendSoon') }));
  const size = Math.max(1, Math.ceil(points.length / 300));
  const groups = [];
  for (let i = 0; i < points.length; i += size) groups.push(points.slice(i, i + size));
  const line = (key, title, fmt, o = {}) => chart(groups.map((g) => ({ x: g.at(-1).at, y: Math.max(...g.map((p) => p[key])), label: clock(g.at(-1).at) })), { title, fmt, gap: size * 5 * 60_000, ...o });
  const rows = new Map();
  for (const p of points) {
    const h = new Date(p.at).setMinutes(0, 0, 0);
    const r = rows.get(h) ?? { mem: 0, load: 0, busy: 0 };
    for (const k of Object.keys(r)) r[k] = Math.max(r[k], p[k]);
    rows.set(h, r);
  }
  const tb = table([t('common.time'), t('monitoring.memory'), t('monitoring.loadPerCpu'), t('monitoring.busy')]);
  tb.tbody.append(...[...rows].reverse().map(([h, r]) => el('tr', {}, el('td', { text: fmtTime(h) }), el('td', { text: `${r.mem.toFixed(0)}%` }), el('td', { text: r.load.toFixed(2) }), el('td', { text: String(r.busy) }))));
  ui.trend.replaceChildren(
    el('div', { class: 'charts' },
      line('mem', t('monitoring.memory'), (v) => `${Math.round(v)}%`, { max: 100, ref: { value: th.memPercent, label: t('monitoring.limit', { v: `${th.memPercent}%` }) } }),
      line('load', t('monitoring.loadPerCpu'), (v) => String(Math.round(v * 100) / 100), { max: 1, ref: { value: th.loadPerCpu, label: t('monitoring.limit', { v: th.loadPerCpu }) } }),
      line('busy', t('monitoring.busy'), (v) => (Number.isInteger(v) ? String(v) : v.toFixed(1)), { max: 4 })),
    el('details', { class: 'raw' }, el('summary', { text: t('monitoring.hourly') }), tb.wrap));
}

function meter(label, pct, text, warn) {
  return el('div', { class: 'meter-row' },
    el('div', { class: 'muted small', text: label }),
    el('div', { class: `meter${warn ? ' warn' : ''}` }, el('span', { style: `width:${Math.min(100, Math.max(0, pct)).toFixed(1)}%` })),
    el('div', { class: 'small', text }),
  );
}

export default {
  id: 'monitoring',
  get title() { return t('nav.monitoring'); },
  group: 'analytics',
  role: 'viewer',
  interval: 5000,
  mount(root) {
    ui = { h: head(t('nav.monitoring'), el('a', { href: '#monitor-room', text: t('nav.monitor-room') })), alert: el('p', { class: 'error', hidden: true }), body: el('div', { class: 'cols2' }), trend: el('div') };
    ui.range = el('select', { onchange: () => ((drawnAt = 0), this.load()) }, ...[1, 6, 24].map((h) => el('option', { value: h, text: t('monitoring.lastHours', { n: h }), selected: h === 6 })));
    root.append(ui.h, ui.alert, ui.body, el('div', { class: 'head' }, el('h2', { text: t('monitoring.trend') }), ui.range), ui.trend, el('p', { class: 'muted small', text: t('monitoring.note') }));
  },
  async load() {
    const m = await api('/api/monitor');
    const h = m.host;
    const perCpu = h.load[0] / Math.max(1, h.cpus);
    ui.alert.hidden = !m.overload.length;
    ui.alert.textContent = m.overload.length ? t('monitoring.overload', { list: m.overload.join(t('monitoring.listSep')) }) : '';
    ui.body.replaceChildren(
      el('div', {},
        el('h2', { text: t('monitoring.host', { hostname: h.hostname }) }),
        meter(t('monitoring.memory'), h.memUsedPercent, t('monitoring.memValue', { used: fmtBytes(h.memTotal - h.memAvailable), total: fmtBytes(h.memTotal), pct: h.memUsedPercent.toFixed(0) }), h.memUsedPercent >= m.thresholds.memPercent),
        meter(t('monitoring.load'), (perCpu / m.thresholds.loadPerCpu) * 100, t('monitoring.loadValue', { loads: h.load.map((x) => x.toFixed(2)).join(' / '), n: h.cpus }), perCpu >= m.thresholds.loadPerCpu),
        el('p', { class: 'muted small', text: t('monitoring.platform', { platform: h.platform, uptime: fmtDur(h.uptimeS * 1000) }) }),
      ),
      el('div', {},
        el('h2', { text: 'tgmux' }),
        el('table', { class: 'kv' },
          ...[
            ['daemon', t('monitoring.daemonValue', { pid: m.daemon.pid, node: m.daemon.node, uptime: fmtDur(m.daemon.uptimeS * 1000) })],
            [t('monitoring.memory'), `RSS ${fmtBytes(m.daemon.rss)} · heap ${fmtBytes(m.daemon.heapUsed)}`],
            [t('monitoring.activeSessions'), t('monitoring.sessionsValue', { active: m.sessions.active, busy: m.sessions.busy, idle: m.sessions.idle, stopped: m.sessions.stopped })],
            [t('monitoring.needsYou'), String(m.sessions.needsYou)],
            [t('monitoring.tmuxSessions'), m.tmux == null ? t('monitoring.unavailable') : String(m.tmux)],
          ].map(([k, v]) => el('tr', {}, el('th', { text: k }), el('td', { text: v }))),
        ),
      ),
    );
    ui.h.meta.textContent = t('monitoring.updatedAt', { time: fmtTime(m.at) });
    await trends(m.thresholds);
  },
};
