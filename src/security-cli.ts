import fs from 'node:fs';
import path from 'node:path';
import { audit } from './audit.js';
import { botIdOf, envOverride, tokenChange } from './bot-token.js';
import { resolveBots } from './bots.js';
import { loadConfig, paths, secrets, storeBotToken, type Config } from './config.js';
import { looksLikeToken } from './probe.js';
import { formatEvents, HISTORY_USAGE, parseHistoryArgs } from './history/cli.js';
import type { HistoryEvent } from './history/types.js';
import { hasOpenssl, Pki } from './hub/pki.js';
import { createHubServer, serveHub } from './hub/server.js';
import { TokenStore, type TokenScope } from './hub/tokens.js';
import { callIpc } from './ipc.js';
import { sessionAuthFromEnv } from './turn-cred.js';
import { t as tr } from './i18n/index.js';

/** `tgmux history ...` — inside a session; reads only that session's chat/topic via the daemon. */
export async function historyCmd(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HISTORY_USAGE);
    return 0;
  }
  const auth = sessionAuthFromEnv(paths.run);
  if (!auth) {
    console.error('tgmux history only works inside a tgmux session (TGMUX_SESSION is not set)');
    return 1;
  }
  const a = parseHistoryArgs(args);
  const events: HistoryEvent[] = await callIpc(paths.sock, {
    op: 'history',
    ...auth,
    scope: a.scope,
    limit: a.limit,
    since: a.since,
    until: a.until,
    query: a.query,
    replyTo: a.replyTo,
    messageId: a.messageId,
  });
  console.log(a.json ? JSON.stringify(events, null, 2) : formatEvents(events));
  return 0;
}

const HUB_USAGE = `tgmux hub serve [--port 8787] [--host 127.0.0.1] [--data DIR] [--retention-days N] [--max-per-chat N]
                [--tls-cert cert.pem --tls-key key.pem]     serve HTTPS directly (re-read on change and on SIGHUP)
                [--tls-ca ca.pem]                           also require client certificates signed by this CA (mutual TLS)
                [--mtls]                                    HTTPS + mutual TLS with the CA from tgmux hub cert init
                [--rate N] [--rate-burst N]                 requests per minute per token (default 600; 0 = off) → 429 + Retry-After
                [--memory-state]                            keep rate limits / leases in this process only (default: shared files, several hub processes may run on one --data)
tgmux hub token create --name NAME [--bot ID]... [--chat ID]... [--read-only | --write-only] [--admin] [--data DIR]
tgmux hub token list [--data DIR]
tgmux hub token revoke <id> [--data DIR]
tgmux hub cert init [--san HOST|IP]... [--days N] [--force]   private CA + hub server certificate (needs openssl)
tgmux hub cert issue <node> [--out DIR] [--days N]            client certificate for a node (key + cert + ca.crt)
tgmux hub cert renew-server [--san HOST|IP]... [--days N]
tgmux hub cert revoke <serial|node>
tgmux hub cert list
tgmux hub status [--data DIR]                               nodes, last seen, rate-limit use, certificates, leases (offline, from --data)

A running hub re-reads tokens, revocations and certificates within 2 s; kill -HUP <hub pid> forces it.`;

function opt(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function opts(args: string[], name: string): string[] {
  const out: string[] = [];
  args.forEach((a, i) => {
    if (a === name && args[i + 1] !== undefined) out.push(args[i + 1]);
  });
  return out;
}

export async function hubCmd(args: string[]): Promise<number> {
  const dir = path.resolve(opt(args, '--data') ?? path.join(paths.home, 'hub'));
  const [sub, sub2] = args;
  if (sub === 'serve') {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const port = Number(opt(args, '--port') ?? 8787);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('bad --port');
    const num = (k: string) => (opt(args, k) !== undefined ? Number(opt(args, k)) : undefined);
    const pki = new Pki(dir);
    const mtls = args.includes('--mtls');
    if (mtls && !pki.exists()) throw new Error(tr('integrations.hub.noCa', { dir: pki.dir }));
    const cert = opt(args, '--tls-cert') ?? (mtls ? pki.serverCert : undefined);
    const key = opt(args, '--tls-key') ?? (mtls ? pki.serverKey : undefined);
    const ca = opt(args, '--tls-ca') ?? (mtls ? pki.caCert : undefined);
    if (!!cert !== !!key) throw new Error('--tls-cert and --tls-key go together');
    if (ca && !cert) throw new Error('--tls-ca needs --tls-cert and --tls-key');
    const rate = num('--rate');
    if (rate !== undefined && !(Number.isFinite(rate) && rate >= 0)) throw new Error('bad --rate');
    const server = await serveHub({
      dir,
      port,
      host: opt(args, '--host'),
      retentionDays: num('--retention-days'),
      maxPerChat: num('--max-per-chat'),
      ...(cert && key ? { tls: { cert: path.resolve(cert), key: path.resolve(key), ...(ca ? { ca: path.resolve(ca) } : {}) } } : {}),
      ...(args.includes('--memory-state') ? { sharedState: false } : {}),
      ...(rate !== undefined ? { ratePerMinute: rate } : {}),
      ...(num('--rate-burst') !== undefined ? { rateBurst: num('--rate-burst') } : {}),
    });
    const stop = () => server.close(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return new Promise<number>(() => {});
  }
  if (sub === 'token') {
    const store = new TokenStore(dir);
    if (sub2 === 'create') {
      const name = opt(args, '--name');
      if (!name) throw new Error('--name is required');
      const bots = opts(args, '--bot');
      const chats = opts(args, '--chat').map((c) => {
        if (c === '*') return '*' as const;
        const n = Number(c);
        if (!Number.isSafeInteger(n)) throw new Error(`bad --chat ${c}`);
        return n;
      });
      const scope: TokenScope = {
        bots: bots.length ? bots : ['*'],
        chats: chats.length ? chats : ['*'],
        read: !args.includes('--write-only'),
        write: !args.includes('--read-only'),
        ...(args.includes('--admin') ? { admin: true } : {}),
      };
      if (!scope.read && !scope.write) throw new Error('--read-only and --write-only are exclusive');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const { token, rec } = store.create(name, scope);
      audit('hub.token_create', { tokenId: rec.id, name, scope });
      console.log(`token id: ${rec.id}\nscope:    bots=${scope.bots.join(',')} chats=${scope.chats.join(',')} ${scope.read ? 'read' : ''}${scope.read && scope.write ? '+' : ''}${scope.write ? 'write' : ''}${scope.admin ? ' +admin' : ''}`);
      console.log(`\n${token}\n\n${tr('integrations.security.hubTokenOnce')}`);
      return 0;
    }
    if (sub2 === 'list') {
      const rows = store.list();
      if (!rows.length) console.log('no tokens');
      for (const t of rows) {
        console.log(
          `${t.id}  ${t.revokedAt ? 'REVOKED ' : 'active  '}  ${t.name.padEnd(16)}  bots=${t.scope.bots.join(',')} chats=${t.scope.chats.join(',')} ${t.scope.read ? 'r' : '-'}${t.scope.write ? 'w' : '-'}${t.scope.admin ? 'a' : '-'}  ${t.createdAt}`,
        );
      }
      return 0;
    }
    if (sub2 === 'revoke') {
      const id = args[2];
      if (!id) throw new Error('usage: tgmux hub token revoke <id>');
      const ok = store.revoke(id);
      if (ok) audit('hub.token_revoke', { tokenId: id });
      console.log(ok ? `revoked ${id}` : 'no such active token');
      return ok ? 0 : 1;
    }
  }
  if (sub === 'cert') return hubCertCmd(dir, args.slice(1));
  if (sub === 'status') {
    const pki = new Pki(dir);
    const tls = pki.exists() && fs.existsSync(pki.serverCert) ? { cert: pki.serverCert, key: pki.serverKey, ca: pki.caCert } : undefined;
    const h = createHubServer({ dir, port: 0, watchMs: 0, ...(tls ? { tls } : {}) });
    console.log(formatHubStatus(h.status() as any));
    return 0;
  }
  console.log(HUB_USAGE);
  return sub ? 1 : 0;
}

const day = 86400_000;
const fmtDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const left = (ms: number) => Math.floor((ms - Date.now()) / day);

/** `tgmux hub status`: the same document as GET /v1/status, read from the data directory. */
export function formatHubStatus(st: { hub: any; certs: any; nodes: any[]; leases: any[] }): string {
  const out: string[] = [];
  out.push(tr('integrations.hub.status.head', { tls: st.hub.tls ? (st.hub.mtls ? 'mTLS' : 'TLS') : 'HTTP', state: st.hub.sharedState ? 'shared' : 'memory', rate: st.hub.rate ? `${st.hub.rate.perMinute}/min` : 'off' }));
  for (const [label, c] of [['server', st.certs?.server], ['ca', st.certs?.ca]] as const) {
    if (c) out.push(tr('integrations.hub.status.cert', { label, cn: c.cn, date: fmtDate(c.notAfter), days: left(c.notAfter) }));
  }
  out.push(tr('integrations.hub.status.nodes', { n: st.nodes.length }));
  for (const n of st.nodes) {
    const seen = n.lastSeen ? `${Math.round((Date.now() - n.lastSeen) / 60_000)}m` : '-';
    const rate = n.rate ? `${n.rate.usedPct}%` : '-';
    const machines = n.machines.map((m: any) => m.machine).join(',') || '-';
    const cert = n.cert ? `${n.cert.cn} ${fmtDate(n.cert.notAfter)}${n.cert.revoked ? ' REVOKED' : ''}` : '-';
    out.push(`  ${n.tokenId}  ${(n.revoked ? 'REVOKED ' : 'active  ') + String(n.name).padEnd(16)}  seen ${seen.padEnd(6)} rate ${rate.padEnd(5)} machines ${machines}  cert ${cert}`);
  }
  for (const c of st.certs?.issued ?? []) {
    if (c.kind === 'client') out.push(`  cert ${c.serial}  ${String(c.name).padEnd(16)}  ${c.revoked ? 'REVOKED' : `until ${c.notAfter.slice(0, 10)} (${left(Date.parse(c.notAfter))}d)`}`);
  }
  for (const l of st.leases) out.push(tr('integrations.hub.status.lease', { name: l.name, holder: l.holder, epoch: l.epoch, state: l.active ? 'active' : 'expired' }));
  return out.join('\n');
}

function hubCertCmd(dir: string, args: string[]): number {
  const pki = new Pki(dir);
  const [sub] = args;
  const sans = opts(args, '--san');
  const days = opt(args, '--days') !== undefined ? Number(opt(args, '--days')) : undefined;
  if (days !== undefined && !(Number.isInteger(days) && days > 0 && days <= 36500)) throw new Error('bad --days');
  const needOpenssl = () => {
    if (!hasOpenssl()) throw new Error(tr('integrations.hub.noOpenssl'));
  };
  if (sub === 'init') {
    needOpenssl();
    const r = pki.init({ sans, days, force: args.includes('--force') });
    audit('hub.cert_init', { serverSerial: r.server.serial, sans });
    console.log(tr('integrations.hub.certInit', { dir: pki.dir, ca: r.ca.notAfter.slice(0, 10), server: r.server.notAfter.slice(0, 10), sans: (sans.length ? sans : ['localhost', '127.0.0.1']).join(', ') }));
    return 0;
  }
  if (sub === 'issue') {
    needOpenssl();
    const name = args[1];
    if (!name || name.startsWith('-')) throw new Error('usage: tgmux hub cert issue <node> [--out DIR] [--days N]');
    const out = path.resolve(opt(args, '--out') ?? path.join(process.cwd(), `tgmux-hub-${name}`));
    const r = pki.issue({ name, outDir: out, days });
    audit('hub.cert_issue', { serial: r.serial, name });
    console.log(tr('integrations.hub.certIssued', { name, serial: r.serial, date: r.notAfter.slice(0, 10), files: r.files.join('\n  ') }));
    return 0;
  }
  if (sub === 'renew-server') {
    needOpenssl();
    const r = pki.renewServer({ sans: sans.length ? sans : ['localhost', '127.0.0.1'], days });
    audit('hub.cert_renew_server', { serial: r.serial, sans });
    console.log(tr('integrations.hub.certRenewed', { serial: r.serial, date: r.notAfter.slice(0, 10) }));
    return 0;
  }
  if (sub === 'revoke') {
    const what = args[1];
    if (!what) throw new Error('usage: tgmux hub cert revoke <serial|node>');
    const hit = pki.revoke(what);
    for (const c of hit) audit('hub.cert_revoke', { serial: c.serial, name: c.name });
    console.log(hit.length ? tr('integrations.hub.certRevoked', { list: hit.map((c) => `${c.name} ${c.serial}`).join(', ') }) : tr('integrations.hub.certNoMatch', { what }));
    return hit.length ? 0 : 1;
  }
  if (sub === 'list') {
    const rows = pki.index();
    if (!rows.length) console.log(tr('integrations.hub.certNone'));
    for (const c of rows) console.log(`${c.serial}  ${c.kind.padEnd(6)}  ${c.name.padEnd(16)}  until ${c.notAfter.slice(0, 10)}  ${c.revokedAt ? `REVOKED ${c.revokedAt}` : 'active'}`);
    return 0;
  }
  console.log(HUB_USAGE);
  return sub ? 1 : 0;
}

const SECRET_USAGE = `tgmux secret list
tgmux secret set <name>     (value from stdin; e.g. bot-token, hub-token)
                            a token of a different bot is refused unless --replace is given
tgmux secret rm <name>
tgmux secret rekey          re-encrypt every secret under a new master key (atomic; backup kept until it succeeded)
                            key from TGMUX_MASTER_KEY: put the new key in TGMUX_NEW_MASTER_KEY first
tgmux secret backend [keychain|file]
                            show / move where the master key lives (keychain: secret-tool on Linux, security on macOS)`;

/** The configured bot whose token this secret is. */
function botOfSecret(name: string): { cfg: Config; name: string; main: boolean } | undefined {
  try {
    const cfg = loadConfig();
    const s = resolveBots(cfg).find((b) => b.tokenSecret === name);
    return s && { cfg, name: s.name, main: s.primary && name === 'bot-token' };
  } catch {
    return undefined; // unreadable config.json must not stop someone from storing a secret
  }
}

export async function secretCmd(args: string[]): Promise<number> {
  const [sub, name] = args;
  const s = secrets();
  if (sub === 'list') {
    const rows = s.list();
    console.log(`key: ${s.keyLocation()}`);
    if (fs.existsSync(s.backupFile) || fs.existsSync(s.backupKeyFile)) console.log(tr('integrations.security.rekeyBackup'));
    if (!rows.length) console.log('no secrets');
    for (const r of rows) console.log(`${r.name.padEnd(20)} ${r.updatedAt}`);
    return 0;
  }
  if (sub === 'set' && name) {
    if (process.stdin.isTTY) process.stderr.write(`paste the value for ${name}, then Ctrl-D:\n`);
    const value = fs.readFileSync(0, 'utf8').trim();
    const spec = botOfSecret(name);
    if (spec && looksLikeToken(value)) {
      const c = tokenChange(spec.cfg, value, spec.name);
      if (c.kind === 'taken') {
        console.error(tr('cli.setup.tokenTaken', { name: c.owner }));
        return 1;
      }
      if (c.kind === 'other' && !args.includes('--replace')) {
        console.error(tr('cli.setup.otherBot', { name: spec.name, old: c.oldId, id: botIdOf(value)!, groups: c.groups }));
        console.error(tr('cli.setup.otherBotSecretHint', { name }));
        return 1;
      }
    }
    if (name === 'bot-token') storeBotToken(value);
    else {
      s.set(name, value);
      audit('secret.write', { name });
    }
    console.log(`stored ${name} (encrypted)`);
    const over = spec && envOverride(value, spec.main ? undefined : spec.name);
    if (over) console.log(tr('cli.setup.envOverrides', { key: over, file: path.join(paths.home, 'env') }));
    return 0;
  }
  if (sub === 'rekey') {
    const r = s.rekey();
    audit('secret.rekey', { count: r.count, source: r.source });
    console.log(tr('integrations.security.rekeyed', { n: r.count, location: s.keyLocation() }));
    if (r.source === 'env') console.log(tr('integrations.security.rekeyEnv'));
    console.log(tr('integrations.security.rekeyRestart'));
    return 0;
  }
  if (sub === 'backend') {
    if (!name) {
      const kc = s.keychain();
      console.log(tr('integrations.security.backendCurrent', { location: s.keyLocation() }));
      console.log(tr('integrations.security.backendKeychain', { name: kc ? kc.name : tr('integrations.security.noKeychain') }));
      return 0;
    }
    if (name !== 'keychain' && name !== 'file') {
      console.error(tr('integrations.security.backendUsage'));
      return 1;
    }
    const r = s.setBackend(name);
    if (r.moved) audit('secret.backend', { backend: name, keychain: r.keychain });
    console.log(r.moved ? tr('integrations.security.backendMoved', { location: s.keyLocation() }) : tr('integrations.security.backendAlready', { location: s.keyLocation() }));
    if (r.moved && name === 'keychain') console.log(tr('integrations.security.keychainNote'));
    return 0;
  }
  if (sub === 'rm' && name) {
    const ok = s.delete(name);
    if (ok) audit('secret.delete', { name });
    console.log(ok ? `removed ${name}` : 'no such secret');
    return ok ? 0 : 1;
  }
  console.log(SECRET_USAGE);
  return sub ? 1 : 0;
}
