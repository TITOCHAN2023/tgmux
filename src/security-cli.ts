import fs from 'node:fs';
import path from 'node:path';
import { audit } from './audit.js';
import { paths, secrets, storeBotToken } from './config.js';
import { formatEvents, HISTORY_USAGE, parseHistoryArgs } from './history/cli.js';
import type { HistoryEvent } from './history/types.js';
import { serveHub } from './hub/server.js';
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
  });
  console.log(a.json ? JSON.stringify(events, null, 2) : formatEvents(events));
  return 0;
}

const HUB_USAGE = `tgmux hub serve [--port 8787] [--host 127.0.0.1] [--data DIR] [--retention-days N] [--max-per-chat N]
                [--tls-cert cert.pem --tls-key key.pem]     serve HTTPS directly (PEM files, read at start)
                [--rate N] [--rate-burst N]                 requests per minute per token (default 600; 0 = off) → 429 + Retry-After
tgmux hub token create --name NAME [--bot ID]... [--chat ID]... [--read-only | --write-only] [--data DIR]
tgmux hub token list [--data DIR]
tgmux hub token revoke <id> [--data DIR]`;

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
    const cert = opt(args, '--tls-cert');
    const key = opt(args, '--tls-key');
    if (!!cert !== !!key) throw new Error('--tls-cert and --tls-key go together');
    const rate = num('--rate');
    if (rate !== undefined && !(Number.isFinite(rate) && rate >= 0)) throw new Error('bad --rate');
    const server = await serveHub({
      dir,
      port,
      host: opt(args, '--host'),
      retentionDays: num('--retention-days'),
      maxPerChat: num('--max-per-chat'),
      ...(cert && key ? { tls: { cert: path.resolve(cert), key: path.resolve(key) } } : {}),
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
      };
      if (!scope.read && !scope.write) throw new Error('--read-only and --write-only are exclusive');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const { token, rec } = store.create(name, scope);
      audit('hub.token_create', { tokenId: rec.id, name, scope });
      console.log(`token id: ${rec.id}\nscope:    bots=${scope.bots.join(',')} chats=${scope.chats.join(',')} ${scope.read ? 'read' : ''}${scope.read && scope.write ? '+' : ''}${scope.write ? 'write' : ''}`);
      console.log(`\n${token}\n\n${tr('integrations.security.hubTokenOnce')}`);
      return 0;
    }
    if (sub2 === 'list') {
      const rows = store.list();
      if (!rows.length) console.log('no tokens');
      for (const t of rows) {
        console.log(
          `${t.id}  ${t.revokedAt ? 'REVOKED ' : 'active  '}  ${t.name.padEnd(16)}  bots=${t.scope.bots.join(',')} chats=${t.scope.chats.join(',')} ${t.scope.read ? 'r' : '-'}${t.scope.write ? 'w' : '-'}  ${t.createdAt}`,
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
  console.log(HUB_USAGE);
  return sub ? 1 : 0;
}

const SECRET_USAGE = `tgmux secret list
tgmux secret set <name>     (value from stdin; e.g. bot-token, hub-token)
tgmux secret rm <name>
tgmux secret rekey          re-encrypt every secret under a new master key (atomic; backup kept until it succeeded)
                            key from TGMUX_MASTER_KEY: put the new key in TGMUX_NEW_MASTER_KEY first
tgmux secret backend [keychain|file]
                            show / move where the master key lives (keychain: secret-tool on Linux, security on macOS)`;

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
    if (name === 'bot-token') storeBotToken(value);
    else {
      s.set(name, value);
      audit('secret.write', { name });
    }
    console.log(`stored ${name} (encrypted)`);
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
