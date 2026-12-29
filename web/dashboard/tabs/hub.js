// Hub: the central hub this daemon talks to: nodes, last seen, rate-limit use, certificates, leases.
import { api, el, head, table, fmtTime, fmtAgo, has, unavailable } from '../core.js';
import { t } from '../i18n.js';

let ui;
const DAY = 86400000;

function expiry(c) {
  if (!c || !c.notAfter) return el('span', { class: 'muted', text: '—' });
  const days = Math.floor((c.notAfter - Date.now()) / DAY);
  const cls = days < 0 ? 'error' : days < 30 ? 'warn' : '';
  return el('span', { class: cls, text: days < 0 ? t('hub.cert.expired', { date: fmtTime(c.notAfter) }) : t('hub.cert.days', { days, date: fmtTime(c.notAfter) }) });
}

function rate(r) {
  if (!r) return t('hub.rate.off');
  return t('hub.rate.use', { pct: r.usedPct, available: r.available, burst: r.burst, perMinute: r.perMinute });
}

async function load() {
  if (!has('/api/hub')) return ui.body.replaceChildren(unavailable(t('nav.hub')));
  const r = await api('/api/hub');
  const rem = r.remote;
  const parts = [];
  const role = r.primary && r.primary.enabled ? t(`hub.role.${r.primary.role}`) : t('hub.role.off');
  parts.push(el('p', { class: 'muted small', text: t('hub.summary', { url: r.url, pending: r.pending, role }) }));
  if (!r.reachable) parts.push(el('p', { class: 'error', text: t('hub.unreachable', { error: r.error || '' }) }));
  if (rem) {
    const flags = [rem.hub.tls ? (rem.hub.mtls ? 'mTLS' : 'TLS') : 'HTTP', rem.hub.sharedState ? t('hub.flag.shared') : t('hub.flag.memory')];
    parts.push(el('p', { class: 'muted small', text: t('hub.flags', { flags: flags.join(' · ') }) }));
  }

  // Certificates: this daemon's own (local) and the hub's.
  const certs = table([t('hub.col.cert'), 'CN', t('hub.col.expiry')]);
  const row = (label, c) => certs.tbody.append(el('tr', {}, el('td', { text: label }), el('td', { class: 'mono', text: c ? c.cn : '—' }), el('td', {}, expiry(c))));
  if (r.local.clientCert) row(t('hub.cert.client'), r.local.clientCert);
  if (rem && rem.certs) {
    row(t('hub.cert.server'), rem.certs.server);
    if (rem.certs.ca) row(t('hub.cert.ca'), rem.certs.ca);
    for (const c of rem.certs.issued || []) {
      if (c.kind !== 'client') continue;
      certs.tbody.append(el('tr', {}, el('td', { text: c.revoked ? t('hub.cert.issuedRevoked') : t('hub.cert.issued') }), el('td', { class: 'mono', text: c.name }), el('td', {}, c.revoked ? el('span', { class: 'muted', text: t('hub.cert.revoked') }) : expiry({ notAfter: Date.parse(c.notAfter) }))));
    }
  }
  parts.push(el('h2', { text: t('hub.certs') }), certs.tbody.children.length ? certs.wrap : el('p', { class: 'muted', text: t('hub.certs.none') }));

  if (rem) {
    const nodes = table([t('common.name'), t('hub.col.machines'), t('hub.col.lastSeen'), t('hub.col.rate'), t('hub.col.cert'), t('common.status')]);
    nodes.tbody.append(...rem.nodes.map((n) => el('tr', {},
      el('td', {}, el('span', { text: n.name }), el('span', { class: 'muted small mono', text: ` ${n.tokenId}` })),
      el('td', { text: n.machines.length ? n.machines.map((m) => t('hub.machine', { machine: m.machine, bots: m.bots })).join(', ') : '—' }),
      el('td', { text: n.lastSeen ? fmtAgo(n.lastSeen) : t('hub.never') }),
      el('td', { text: rate(n.rate) }),
      el('td', {}, n.cert ? (n.cert.revoked ? el('span', { class: 'error', text: t('hub.cert.revoked') }) : expiry(n.cert)) : el('span', { class: 'muted', text: '—' })),
      el('td', { class: n.revoked ? 'muted' : '', text: n.revoked ? t('hub.node.revoked') : n.admin ? t('hub.node.admin') : t('hub.node.active') }),
    )));
    parts.push(el('h2', { text: t('hub.nodes') }), rem.nodes.length ? nodes.wrap : el('p', { class: 'muted', text: t('hub.nodes.none') }));
    if (rem.nodes.length === 1 && !rem.nodes[0].admin) parts.push(el('p', { class: 'muted small', text: t('hub.nodes.ownOnly') }));

    const leases = table([t('hub.col.bot'), t('hub.col.holder'), 'epoch', t('hub.col.expiresAt'), t('common.status')]);
    leases.tbody.append(...rem.leases.map((l) => el('tr', {},
      el('td', { class: 'mono', text: l.name }), el('td', { class: 'mono', text: l.holder }), el('td', { text: String(l.epoch) }),
      el('td', { text: fmtTime(l.expiresAt) }), el('td', { text: l.active ? t('hub.lease.active') : t('hub.lease.expired') }))));
    if (rem.leases.length) parts.push(el('h2', { text: t('hub.leases') }), leases.wrap);
  }
  ui.h.meta.textContent = t('hub.updated', { time: fmtTime(r.at) });
  ui.body.replaceChildren(...parts);
}

export default {
  id: 'hub',
  get title() { return t('nav.hub'); },
  group: 'admin',
  role: 'admin',
  needs: '/api/hub',
  interval: 15000,
  mount(root) {
    ui = { h: head(t('nav.hub')), body: el('div') };
    root.append(ui.h, ui.body);
  },
  load: () => load(),
};
