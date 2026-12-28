// 概覽 (botmux overview): bots online, what waits for you, running sessions, today's usage.
import { api, el, fmtAgo, fmtTime, fmtTok, where, statusDot, can } from '../core.js';
import { t } from '../i18n.js';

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
        statusDot(s.status, s.attention ? t('overview.awaitingAnswer') : undefined),
        s.link ? el('a', { href: s.link, target: '_blank', rel: 'noopener', class: 'small', text: ` ${t('common.openChat')}` }) : null,
      ),
    ),
  );
}

export default {
  id: 'overview',
  get title() { return t('nav.overview'); },
  group: 'overview',
  role: 'viewer',
  interval: 10000,
  mount(root) {
    ui = { kicker: el('p', { class: 'kicker' }), hero: el('h1', { class: 'hero' }), stats: el('div', { class: 'stats' }), needs: el('div'), running: el('div'), bots: el('div') };
    root.append(el('header', { class: 'hero-head' }, ui.kicker, ui.hero), ui.stats,
      el('div', { class: 'cols2' },
        ui.needsPart = el('div', { class: 'part' }, el('h2', { text: t('overview.needsYou') }), ui.needs),
        ui.runningPart = el('div', { class: 'part' }, el('h2', { text: t('common.running') }), ui.running),
        el('div', { class: 'part' }, el('h2', { text: 'Bot' }), ui.bots),
      ),
    );
  },
  async load() {
    const o = await api('/api/overview');
    const online = o.bots.filter((b) => b.online).length;
    const u = o.usageToday;
    // The headline says what matters most right now, in two tones.
    const [line, sub] = o.counts.needsYou
      ? [t('overview.hero.sessions', { n: o.counts.needsYou }), t('overview.hero.needsSub')]
      : o.counts.busy
        ? [t('overview.hero.sessions', { n: o.counts.busy }), t('overview.hero.busySub')]
        : [t('overview.hero.quiet'), t('overview.hero.quietSub')];
    ui.hero.replaceChildren(line, ' ', el('span', { class: 'dim', text: sub }));
    ui.stats.replaceChildren(
      stat(t('overview.stat.needsYou'), String(o.counts.needsYou), o.counts.needsYou ? t('overview.stat.needsYouSome') : t('overview.stat.needsYouNone')),
      stat(t('overview.stat.active'), String(o.counts.active), t('overview.stat.activeSub', { busy: o.counts.busy, idle: o.counts.idle, stopped: o.counts.stopped })),
      stat(t('overview.stat.usageToday'), u && u.turns ? t('overview.stat.turns', { n: u.turns }) : '—', u && u.turns ? `${t('overview.stat.output', { tokens: fmtTok(u.outputTokens) })}${u.costUsd != null ? ` · $${u.costUsd.toFixed(2)}` : ''}` : t('overview.stat.noRecords')),
      stat(t('overview.stat.schedules'), String(o.schedules.enabled), o.schedules.nextRun ? (o.schedules.nextName ? t('overview.stat.nextRunNamed', { time: fmtTime(o.schedules.nextRun), name: o.schedules.nextName }) : t('overview.stat.nextRun', { time: fmtTime(o.schedules.nextRun) })) : t('overview.stat.noneScheduled')),
    );
    // Empty lists would only repeat the headline.
    ui.needsPart.hidden = !o.needsYou.length;
    ui.runningPart.hidden = !o.running.length;
    ui.needs.replaceChildren(rows(o.needsYou, t('overview.needsYouEmpty')));
    ui.running.replaceChildren(rows(o.running, t('overview.runningEmpty')));
    ui.bots.replaceChildren(
      el('ul', { class: 'plain' }, ...o.bots.map((b) => el('li', {}, el('span', { class: `status ${b.online ? 'busy' : 'idle'}`, text: b.name }), b.username ? el('span', { class: 'muted small', text: ` @${b.username}` }) : null, b.online ? null : el('span', { class: 'muted small', text: t('overview.offlineSuffix') })))),
    );
    ui.kicker.replaceChildren(el('span', { class: `status ${online === o.bots.length ? 'busy' : 'idle'}`, text: t('overview.hero.bots', { online, total: o.bots.length }) }), ` · ${t('overview.updatedAt', { time: fmtTime(Date.now()) })}`);
  },
};
