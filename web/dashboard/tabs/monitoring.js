// 監控 (botmux #/monitoring): host health, daemon, session pressure.
import { api, el, head, fmtBytes, fmtDur, fmtTime } from '../core.js';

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
  title: '監控',
  group: '分析',
  role: 'viewer',
  interval: 5000,
  mount(root) {
    ui = { h: head('監控', el('a', { href: '#monitor-room', text: '監控室' })), alert: el('p', { class: 'error', hidden: true }), body: el('div', { class: 'cols2' }) };
    root.append(ui.h, ui.alert, ui.body, el('p', { class: 'muted small', text: '過載門檻與「過載時私訊管理者」在「全域設定 → 監控」設定。' }));
  },
  async load() {
    const m = await api('/api/monitor');
    const h = m.host;
    const perCpu = h.load[0] / Math.max(1, h.cpus);
    ui.alert.hidden = !m.overload.length;
    ui.alert.textContent = m.overload.length ? `主機過載：${m.overload.join('；')}` : '';
    ui.body.replaceChildren(
      el('div', {},
        el('h2', { text: `主機 ${h.hostname}` }),
        meter('記憶體', h.memUsedPercent, `${fmtBytes(h.memTotal - h.memAvailable)} / ${fmtBytes(h.memTotal)}（${h.memUsedPercent.toFixed(0)}%）`, h.memUsedPercent >= m.thresholds.memPercent),
        meter('負載（1 分鐘，每核）', (perCpu / m.thresholds.loadPerCpu) * 100, `${h.load.map((x) => x.toFixed(2)).join(' / ')} · ${h.cpus} 核`, perCpu >= m.thresholds.loadPerCpu),
        el('p', { class: 'muted small', text: `${h.platform} · 開機 ${fmtDur(h.uptimeS * 1000)}` }),
      ),
      el('div', {},
        el('h2', { text: 'tgmux' }),
        el('table', { class: 'kv' },
          ...[
            ['daemon', `pid ${m.daemon.pid} · Node ${m.daemon.node} · 已執行 ${fmtDur(m.daemon.uptimeS * 1000)}`],
            ['記憶體', `RSS ${fmtBytes(m.daemon.rss)} · heap ${fmtBytes(m.daemon.heapUsed)}`],
            ['進行中會話', `${m.sessions.active}（執行中 ${m.sessions.busy} · 閒置 ${m.sessions.idle} · 未啟動 ${m.sessions.stopped}）`],
            ['需要你', String(m.sessions.needsYou)],
            ['tmux 工作階段', m.tmux == null ? '無法取得' : String(m.tmux)],
          ].map(([k, v]) => el('tr', {}, el('th', { text: k }), el('td', { text: v }))),
        ),
      ),
    );
    ui.h.meta.textContent = `更新於 ${fmtTime(m.at)}`;
  },
};
