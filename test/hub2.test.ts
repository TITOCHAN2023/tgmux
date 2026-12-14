/** Hub round 2: shared rate-limit state, credential hot reload, mutual TLS, leases / primary mode, status. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setAuditDir } from '../src/audit.ts';
import { HubClient, tlsFetch } from '../src/history/hub-client.ts';
import { hubDashboardSnapshot } from '../src/hub/dashboard.ts';
import { LeaseStore } from '../src/hub/leases.ts';
import { hasOpenssl, Pki } from '../src/hub/pki.ts';
import { becomePrimary } from '../src/hub/primary.ts';
import { RateLimiter } from '../src/hub/ratelimit.ts';
import { createHubServer } from '../src/hub/server.ts';
import { FileState, MemoryState } from '../src/hub/state.ts';
import { TokenStore } from '../src/hub/tokens.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-hub2-'));
setAuditDir(tmp());

const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as any).port)));
const close = (s: http.Server) => new Promise<void>((r) => (s.closeAllConnections?.(), s.close(() => r())));
const until = async (f: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};
const ALL = { bots: ['*'], chats: ['*'] as '*'[], read: true, write: true };

test('shared state: two limiters on one directory share each bucket', () => {
  const dir = tmp();
  let now = 1_000_000;
  const a = new RateLimiter({ perMinute: 60, burst: 4, now: () => now, state: new FileState(dir) });
  const b = new RateLimiter({ perMinute: 60, burst: 4, now: () => now, state: new FileState(dir) });
  assert.ok(a.take('tok').ok);
  assert.ok(b.take('tok').ok);
  assert.ok(a.take('tok').ok);
  assert.ok(b.take('tok').ok);
  const r = a.take('tok');
  assert.ok(!r.ok && r.retryAfter === 1, 'the fifth request is refused whichever process gets it');
  assert.ok(!b.take('tok').ok);
  now += 1000;
  assert.ok(b.take('tok').ok);
  assert.equal(a.usage().find((u) => u.key === 'tok')?.tokens, 0);
  // Memory state stays per instance.
  const m1 = new RateLimiter({ perMinute: 60, burst: 1, now: () => now, state: new MemoryState() });
  const m2 = new RateLimiter({ perMinute: 60, burst: 1, now: () => now });
  assert.ok(m1.take('x').ok && m2.take('x').ok);
});

test('shared state: concurrent processes never lose an update (file lock)', async () => {
  const dir = tmp();
  const script = `
    import { RateLimiter } from ${JSON.stringify(path.join(root, 'src/hub/ratelimit.ts'))};
    import { FileState } from ${JSON.stringify(path.join(root, 'src/hub/state.ts'))};
    const rl = new RateLimiter({ perMinute: 1, burst: 1000, state: new FileState(process.argv[1]) });
    let ok = 0;
    for (let i = 0; i < 60; i++) if (rl.take('k').ok) ok++;
    console.log(ok);
  `;
  const run = () =>
    new Promise<number>((resolve, reject) => {
      const p = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, dir], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.on('data', (c) => (out += c));
      p.stderr.on('data', (c) => (err += c));
      p.on('exit', (code) => (code === 0 ? resolve(Number(out.trim())) : reject(new Error(err))));
    });
  const counts = await Promise.all([run(), run(), run(), run()]);
  assert.deepEqual(counts, [60, 60, 60, 60]);
  const rl = new RateLimiter({ perMinute: 1, burst: 1000, state: new FileState(dir) });
  const left = rl.usage().find((u) => u.key === 'k')!.tokens;
  assert.ok(left <= 1000 - 240 + 1 && left >= 1000 - 240, `every take was counted (left ${left})`);
  assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.lock') || f.endsWith('.tmp')), 'no stray lock / temp files');
});

test('shared state: a stale lock from a crashed process is broken', () => {
  const dir = tmp();
  const st = new FileState(dir, { staleMs: 200, waitMs: 2000 });
  fs.writeFileSync(path.join(dir, 'x.json.lock'), 'dead');
  const old = (Date.now() - 1000) / 1000;
  fs.utimesSync(path.join(dir, 'x.json.lock'), old, old);
  assert.equal(st.update('x', () => ({ n: 0 }), (d) => ++d.n), 1);
});

test('hub: per-token budget holds across two hub processes on one data directory', async () => {
  const dir = tmp();
  const h1 = createHubServer({ dir, port: 0, ratePerMinute: 60, rateBurst: 5, watchMs: 0 });
  const h2 = createHubServer({ dir, port: 0, ratePerMinute: 60, rateBurst: 5, watchMs: 0 });
  const [p1, p2] = [await listen(h1.server), await listen(h2.server)];
  const { token } = h1.tokens.create('n', ALL);
  const get = (port: number) => fetch(`http://127.0.0.1:${port}/v1/bots`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.status);
  try {
    const codes = [];
    for (let i = 0; i < 8; i++) codes.push(await get(i % 2 ? p2 : p1));
    assert.deepEqual(codes, [200, 200, 200, 200, 200, 429, 429, 429]);
  } finally {
    await close(h1.server);
    await close(h2.server);
  }
});

test('credential hot reload: tokens created / revoked by another process apply without restart; reload() (what SIGHUP calls) catches what the poller cannot', async () => {
  const dir = tmp();
  const h = createHubServer({ dir, port: 0, watchMs: 50 });
  const port = await listen(h.server);
  const other = new TokenStore(dir); // e.g. `tgmux hub token create` in another shell
  const get = (t: string) => fetch(`http://127.0.0.1:${port}/v1/bots`, { headers: { authorization: `Bearer ${t}` } }).then((r) => r.status);
  try {
    const { token, rec } = other.create('rotating', ALL);
    assert.equal(await get(token), 200);
    other.revoke(rec.id);
    await until(async () => (await get(token)) === 401);
    // A hand edit that keeps size and mtime (e.g. restored from backup) is caught by SIGHUP → reload().
    const { token: t2, rec: r2 } = other.create('second', ALL);
    assert.equal(await get(t2), 200);
    const raw = fs.readFileSync(other.file, 'utf8');
    const st = fs.statSync(other.file);
    fs.writeFileSync(other.file, raw.replace(`"id": "${r2.id}"`, `"id": "${'0'.repeat(12)}"`));
    fs.utimesSync(other.file, st.atime, st.mtime);
    h.reload();
    assert.equal(await get(t2), 401);
  } finally {
    await close(h.server);
  }
});

test('leases: acquire, renew, refuse others, expire, release, scope', async () => {
  let now = 5_000_000;
  const ls = new LeaseStore(new MemoryState(), () => now);
  const a = ls.acquire('111', 'box-a', 30_000, 't1');
  assert.ok(a.held && a.lease.epoch === 1);
  assert.equal(ls.acquire('111', 'box-b', 30_000, 't2').held, false);
  now += 20_000;
  assert.ok(ls.acquire('111', 'box-a', 30_000, 't1').held, 'renewal');
  now += 29_000;
  assert.equal(ls.acquire('111', 'box-b', 30_000, 't2').held, false, 'renewed lease still valid');
  now += 2_000;
  const b = ls.acquire('111', 'box-b', 30_000, 't2');
  assert.ok(b.held && b.lease.epoch === 2, 'takeover after expiry bumps the epoch');
  assert.ok(ls.release('111', 'box-b'));
  assert.ok(ls.acquire('111', 'box-a', 30_000, 't1').held, 'released lease is free at once');

  const dir = tmp();
  const h = createHubServer({ dir, port: 0, watchMs: 0 });
  const port = await listen(h.server);
  const { token: own } = h.tokens.create('a', { ...ALL, bots: ['111'] });
  const { token: ro } = h.tokens.create('r', { ...ALL, write: false });
  const post = (t: string, p: string, body: unknown) =>
    fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, data: (await r.json()) as any }));
  try {
    const r = await post(own, '/v1/lease', { name: '111', holder: 'box-a', ttlSeconds: 10 });
    assert.equal(r.status, 200);
    assert.equal(r.data.held, true);
    assert.equal(r.data.lease.tokenId, undefined, 'token ids are not echoed');
    assert.equal((await post(own, '/v1/lease', { name: '222', holder: 'box-a' })).status, 403, 'only for bots in scope');
    assert.equal((await post(ro, '/v1/lease', { name: '111', holder: 'x' })).status, 403, 'read-only token');
    assert.equal((await post(own, '/v1/lease', { name: '111', holder: 'bad holder' })).status, 400);
    assert.equal((await post(own, '/v1/lease/release', { name: '111', holder: 'box-a' })).data.released, true);
  } finally {
    await close(h.server);
  }
});

test('primary mode: standby waits, takes over on expiry, primary gives up when the lease is taken', async () => {
  let now = 1_000;
  const ls = new LeaseStore(new MemoryState(), () => now);
  const client = (failing = { on: false }) => ({
    lease: async (name: string, holder: string, ttl: number) => {
      if (failing.on) throw new Error('down');
      const r = ls.acquire(name, holder, ttl * 1000, 't');
      return { held: r.held, lease: r.lease };
    },
    releaseLease: async (name: string, holder: string) => ls.release(name, holder),
  });
  const logs: string[] = [];
  ls.acquire('111', 'old-primary', 10_000, 't');
  let sleeps = 0;
  const p = await becomePrimary({
    hub: client(),
    name: '111',
    holder: 'standby',
    ttlSeconds: 10,
    log: (m) => logs.push(m),
    onLost: () => {},
    now: () => now,
    sleep: async (ms) => {
      sleeps++;
      now += ms;
    },
  });
  assert.ok(sleeps >= 3, 'waited for the old lease to run out');
  assert.match(logs.join('\n'), /standby.*old-primary/);
  assert.equal(p.epoch, 2);
  await p.stop();
  assert.equal(ls.list()[0].expiresAt <= now, true, 'stop releases the lease');

  // Lost: someone else holds the lease at renewal time.
  const lost: string[] = [];
  const q = await becomePrimary({ hub: client(), name: '222', holder: 'me', ttlSeconds: 5, log: () => {}, onLost: (w) => lost.push(w), now: () => now });
  now += 6_000;
  ls.acquire('222', 'thief', 5_000, 't');
  await until(() => lost.length > 0, 4000);
  assert.match(lost[0], /thief/);
  await q.stop();
});

test('status: admin sees every node with last seen and rate use; others only themselves', async () => {
  const dir = tmp();
  const h = createHubServer({ dir, port: 0, ratePerMinute: 60, rateBurst: 10, watchMs: 0 });
  const port = await listen(h.server);
  const { token: admin, rec: ra } = h.tokens.create('ops', { ...ALL, admin: true });
  const { token: node, rec: rn } = h.tokens.create('laptop', ALL);
  const get = (t: string, p: string) => fetch(`http://127.0.0.1:${port}${p}`, { headers: { authorization: `Bearer ${t}` } }).then((r) => r.json() as any);
  try {
    await fetch(`http://127.0.0.1:${port}/v1/bots`, { method: 'POST', headers: { authorization: `Bearer ${node}`, 'content-type': 'application/json' }, body: JSON.stringify({ machine: 'laptop-1', bots: [{ id: '111', name: 'main' }] }) });
    const st = await get(admin, '/v1/status');
    assert.equal(st.hub.sharedState, true);
    assert.deepEqual(st.nodes.map((n: any) => n.name).sort(), ['laptop', 'ops']);
    const n = st.nodes.find((x: any) => x.tokenId === rn.id);
    assert.ok(n.lastSeen > 0);
    assert.equal(n.rate.usedPct, 10);
    assert.deepEqual(n.machines.map((m: any) => m.machine), ['laptop-1']);
    assert.ok(n.ip);
    const mine = await get(node, '/v1/status');
    assert.deepEqual(mine.nodes.map((x: any) => x.tokenId), [rn.id]);
    assert.ok(!mine.nodes.some((x: any) => x.tokenId === ra.id));

    // Dashboard snapshot through the daemon's hub client (cached).
    const c = new HubClient({ url: `http://127.0.0.1:${port}`, token: () => admin, spool: path.join(tmp(), 's.jsonl') });
    const snap = hubDashboardSnapshot({ hub: c, url: `http://127.0.0.1:${port}` });
    const d: any = await snap();
    assert.equal(d.reachable, true);
    assert.equal(d.remote.nodes.length, 2);
    assert.equal(await snap(), d, 'cached');
    const down: any = await hubDashboardSnapshot({ hub: new HubClient({ url: 'http://127.0.0.1:1', token: 'x', spool: path.join(tmp(), 's.jsonl'), timeoutMs: 500 }), url: 'http://127.0.0.1:1' })();
    assert.equal(down.reachable, false);
    await c.close();
  } finally {
    await close(h.server);
  }
});

test('mTLS: client certificates required, revocation and server-cert renewal hot reload (needs openssl)', async (t) => {
  if (!hasOpenssl()) return t.skip('no openssl');
  const dir = tmp();
  const pki = new Pki(dir);
  pki.init({ sans: ['127.0.0.1', 'localhost'], days: 2 });
  const n1 = pki.issue({ name: 'n1', outDir: path.join(dir, 'out1'), days: 2 });
  const n2 = pki.issue({ name: 'n2', outDir: path.join(dir, 'out2'), days: 2 });
  assert.equal(fs.statSync(n1.files[0]).mode & 0o777, 0o600, 'client key is private');
  assert.ok(!fs.readdirSync(pki.dir).some((f) => f.startsWith('n1')), 'client keys are not kept in the CA directory');
  const h = createHubServer({ dir, port: 0, watchMs: 50, tls: { cert: pki.serverCert, key: pki.serverKey, ca: pki.caCert } });
  const port = await listen(h.server);
  const { token } = h.tokens.create('n', ALL);
  const base = `https://127.0.0.1:${port}`;
  const files = (o: string, n: string) => ({ ca: pki.caCert, cert: path.join(dir, o, `${n}.crt`), key: path.join(dir, o, `${n}.key`) });
  const status = async (f: { ca: string; cert?: string; key?: string }) => {
    try {
      return (await tlsFetch(f)(`${base}/v1/bots`, { headers: { authorization: `Bearer ${token}` } })).status;
    } catch (e: any) {
      return `error:${e?.code ?? e?.message}`;
    }
  };
  const serverSerial = () =>
    new Promise<string>((resolve, reject) => {
      const s = tls.connect({ host: '127.0.0.1', port, ca: fs.readFileSync(pki.caCert), cert: fs.readFileSync(files('out2', 'n2').cert), key: fs.readFileSync(files('out2', 'n2').key) }, () => {
        resolve(s.getPeerCertificate().serialNumber.toUpperCase().replace(/^0+/, ''));
        s.end();
      });
      s.on('error', reject);
    });
  try {
    assert.match(String(await status({ ca: pki.caCert })), /^error:/, 'no client certificate: handshake refused');
    assert.equal(await status(files('out1', 'n1')), 200);
    assert.equal(await status(files('out2', 'n2')), 200);
    // A certificate from another CA is refused.
    const rogue = new Pki(tmp());
    rogue.init({ sans: ['127.0.0.1'], days: 1 });
    rogue.issue({ name: 'n1', outDir: path.join(rogue.dir, '..', 'o'), days: 1 });
    assert.match(String(await status({ ca: pki.caCert, cert: path.join(rogue.dir, '..', 'o', 'n1.crt'), key: path.join(rogue.dir, '..', 'o', 'n1.key') })), /^error:/);

    // Revoke n1: refused within the watch interval, n2 unaffected.
    assert.equal(pki.revoke('n1').length, 1);
    await until(async () => (await status(files('out1', 'n1'))) === 403);
    assert.equal(await status(files('out2', 'n2')), 200);

    // Status shows the certificates and the node's client cert.
    const st: any = h.status();
    assert.equal(st.hub.mtls, true);
    assert.ok(st.certs.server.notAfter > Date.now());
    assert.equal(st.certs.issued.find((c: any) => c.name === 'n1').revoked, true);
    assert.equal(st.nodes[0].cert.cn, 'n1', 'last seen certificate is recorded');

    // Renew the server certificate: the running hub switches without a restart.
    const before = await serverSerial();
    const renewed = pki.renewServer({ sans: ['127.0.0.1'], days: 2 });
    await until(async () => (await serverSerial()) === renewed.serial);
    assert.notEqual(before, renewed.serial);

    // The daemon-side client speaks mTLS too.
    const c = new HubClient({ url: base, token, spool: path.join(tmp(), 's.jsonl'), fetchImpl: tlsFetch(files('out2', 'n2')) });
    assert.ok(Array.isArray(await c.listBots()));
    await c.close();
    assert.equal(n2.kind, 'client');
  } finally {
    await close(h.server);
  }
});

test('mTLS: https.get without a client certificate is refused at the TLS layer (needs openssl)', async (t) => {
  if (!hasOpenssl()) return t.skip('no openssl');
  const dir = tmp();
  const pki = new Pki(dir);
  pki.init({ sans: ['127.0.0.1'], days: 1 });
  const h = createHubServer({ dir, port: 0, watchMs: 0, tls: { cert: pki.serverCert, key: pki.serverKey, ca: pki.caCert } });
  const port = await listen(h.server);
  try {
    const err = await new Promise<unknown>((resolve) => {
      https.get({ host: '127.0.0.1', port, path: '/healthz', ca: fs.readFileSync(pki.caCert) }, () => resolve(undefined)).on('error', resolve);
    });
    assert.ok(err, 'request failed');
  } finally {
    await close(h.server);
  }
});

test('CLI: hub serve reloads on SIGHUP; token --admin, cert init/issue/revoke/list, status', async (t) => {
  const home = tmp();
  const data = path.join(home, 'hub');
  const env = { ...process.env, TGMUX_HOME: home };
  const cli = (args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      const p = spawn(process.execPath, ['--import', 'tsx', path.join(root, 'src/cli.ts'), 'hub', ...args, '--data', data], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (c) => (out += c));
      p.stderr.on('data', (c) => (out += c));
      p.on('exit', (code) => resolve({ code: code ?? 1, out }));
    });
  const created = await cli(['token', 'create', '--name', 'ops', '--admin']);
  assert.equal(created.code, 0, created.out);
  const token = created.out.match(/tgh_\w+_[\w-]{43}/)![0];
  assert.match((await cli(['token', 'list'])).out, /rwa/);

  const srv = spawn(process.execPath, ['--import', 'tsx', path.join(root, 'src/cli.ts'), 'hub', 'serve', '--port', '0', '--data', data], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  srv.stdout.on('data', (c) => (log += c));
  srv.stderr.on('data', (c) => (log += c));
  try {
    await until(() => /listening on http:\/\/127\.0\.0\.1:\d+/.test(log), 20_000);
    const port = Number(log.match(/127\.0\.0\.1:(\d+)/)![1]);
    const st = async () => (await fetch(`http://127.0.0.1:${port}/v1/status`, { headers: { authorization: `Bearer ${token}` } })).status;
    assert.equal(await st(), 200);
    // Make the change invisible to the file poller (same size and mtime), then SIGHUP.
    const file = path.join(data, 'tokens.json');
    const raw = fs.readFileSync(file, 'utf8');
    const s0 = fs.statSync(file);
    const id = raw.match(/"id": "([0-9a-f]{12})"/)![1];
    fs.writeFileSync(file, raw.replace(id, 'f'.repeat(12)));
    fs.utimesSync(file, s0.atime, s0.mtime);
    srv.kill('SIGHUP');
    await until(async () => (await st()) === 401, 15_000);
    // The reload is visible over HTTP before its log line has necessarily come through the pipe.
    await until(() => /SIGHUP/.test(log), 15_000);
  } finally {
    srv.kill('SIGTERM');
  }
  const status = await cli(['status']);
  assert.equal(status.code, 0, status.out);
  assert.match(status.out, /ops/);

  if (!hasOpenssl()) return t.skip('no openssl for the cert commands');
  assert.equal((await cli(['cert', 'init', '--san', '127.0.0.1', '--days', '2'])).code, 0);
  assert.notEqual((await cli(['cert', 'init'])).code, 0, 'refuses to replace a CA without --force');
  const issued = await cli(['cert', 'issue', 'n1', '--out', path.join(home, 'n1'), '--days', '2']);
  assert.equal(issued.code, 0, issued.out);
  assert.ok(fs.existsSync(path.join(home, 'n1', 'n1.key')));
  assert.equal((await cli(['cert', 'revoke', 'n1'])).code, 0);
  assert.match((await cli(['cert', 'list'])).out, /client\s+n1\s+.*REVOKED/);
  assert.match((await cli(['status'])).out, /mTLS/);
});
