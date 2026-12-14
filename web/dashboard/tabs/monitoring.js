// 監控 (botmux #/monitoring): host health, daemon, session pressure.
import { api, el, head, fmtBytes, fmtDur, fmtTime } from '../core.js';
import { t } from '../i18n.js';

let ui;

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
    ui = { h: head(t('nav.monitoring'), el('a', { href: '#monitor-room', text: t('nav.monitor-room') })), alert: el('p', { class: 'error', hidden: true }), body: el('div', { class: 'cols2' }) };
    root.append(ui.h, ui.alert, ui.body, el('p', { class: 'muted small', text: t('monitoring.note') }));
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
  },
};
