// 概覽 (botmux overview): bots online, what waits for you, running sessions, today's usage.
import { api, el, head, fmtAgo, fmtTime, fmtTok, where, statusDot, can } from '../core.js';

let ui;

function stat(label, value, sub) {
  return el('div', { class: 'stat' }, el('div', { class: 'muted small', text: label }), el('div', { class: 'stat-v', text: value }), sub ? el('div', { class: 'muted small', text: sub }) : null);
}

function rows(list, empty) {
  if (!list.length) return el('p', { class: 'muted small', text: empty });
  return el('ul', { class: 'plain' },
    ...list.map((s) =>
      el('li', {},
        el('a', { href: can.admin() ? `#workbench:${s.id}` : '#sessions', text: s.title || s.id.slice(0, 8) }),
        el('span', { class: 'muted small', text: ` ${s.agent} · ${where(s.target)} · ${fmtAgo(s.updatedAt)} ` }),
        statusDot(s.status, s.attention ? '等你回答' : undefined),
        s.link ? el('a', { href: s.link, target: '_blank', rel: 'noopener', class: 'small', text: ' 開啟聊天' }) : null,
      ),
    ),
  );
}

export default {
  id: 'overview',
  title: '概覽',
  group: '概覽',
  role: 'viewer',
  interval: 10000,
  mount(root) {
    ui = { h: head('概覽'), stats: el('div', { class: 'stats' }), needs: el('div'), running: el('div'), bots: el('div') };
    root.append(ui.h, ui.stats,
      el('div', { class: 'cols2' },
        el('div', {}, el('h2', { text: '待你處理' }), ui.needs, el('h2', { text: '執行中' }), ui.running),
        el('div', {}, el('h2', { text: 'Bot' }), ui.bots),
      ),
    );
  },
  async load() {
    const o = await api('/api/overview');
    const online = o.bots.filter((b) => b.online).length;
    const u = o.usageToday;
    ui.stats.replaceChildren(
      stat('Bot 在線', `${online} / ${o.bots.length}`),
      stat('需要你', String(o.counts.needsYou), o.counts.needsYou ? '有會話在等你回答' : '沒有待處理'),
      stat('進行中會話', String(o.counts.active), `執行中 ${o.counts.busy} · 閒置 ${o.counts.idle} · 未啟動 ${o.counts.stopped}`),
      stat('今天用量', u && u.turns ? `${u.turns} 回合` : '—', u && u.turns ? `輸出 ${fmtTok(u.outputTokens)}${u.costUsd != null ? ` · $${u.costUsd.toFixed(2)}` : ''}` : '沒有紀錄'),
      stat('定時任務', String(o.schedules.enabled), o.schedules.nextRun ? `下次 ${fmtTime(o.schedules.nextRun)}${o.schedules.nextName ? `（${o.schedules.nextName}）` : ''}` : '沒有排定'),
    );
    ui.needs.replaceChildren(rows(o.needsYou, '沒有會話在等你。'));
    ui.running.replaceChildren(rows(o.running, '目前沒有執行中的回合。'));
    ui.bots.replaceChildren(
      el('ul', { class: 'plain' }, ...o.bots.map((b) => el('li', {}, el('span', { class: `status ${b.online ? 'busy' : 'idle'}`, text: b.name }), b.username ? el('span', { class: 'muted small', text: ` @${b.username}` }) : null, b.online ? null : el('span', { class: 'muted small', text: '（離線）' })))),
    );
    ui.h.meta.textContent = `更新於 ${fmtTime(Date.now())}`;
  },
};
