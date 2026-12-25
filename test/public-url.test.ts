import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-url-'));
process.env.TGMUX_HOME = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
const { parsePublicUrl, checkPublicUrl, webCommand, setRebind, loopbackHint } = await import('../src/dashboard/public-url.ts');
const { Dashboard } = await import('../src/dashboard/server.ts');
const { dashboardSettings } = await import('../src/dashboard/settings.ts');

test('addresses: domain → https, IP → http with the dashboard port; only origins', () => {
  const p = (s: string) => parsePublicUrl(s, 7895);
  assert.equal(p('dash.example.com'), 'https://dash.example.com');
  assert.equal(p('Dash.Example.com:8443'), 'https://dash.example.com:8443');
  assert.equal(p('203.0.113.5'), 'http://203.0.113.5:7895');
  assert.equal(p('203.0.113.5:80'), 'http://203.0.113.5');
  assert.equal(p('203.0.113.5:9000'), 'http://203.0.113.5:9000');
  assert.equal(p('2001:db8::1'), 'http://[2001:db8::1]:7895');
  assert.equal(p('http://dash.example.com/'), 'http://dash.example.com');
  for (const bad of ['', 'https://x.com/sub', 'https://u:p@x.com', 'ftp://x.com', 'javascript:alert(1)', 'a b', 'x.com?token=1']) assert.equal(p(bad), undefined, bad);
  assert.notEqual(loopbackHint('http://127.0.0.1:7895/term/x'), '');
  assert.equal(loopbackHint('https://dash.example.com/term/x'), '');
});

const cfg: any = { agents: {}, defaultAgent: 'claude', allowedUsers: [], admins: [], dashboard: {} };
let dash: InstanceType<typeof Dashboard>;
let port: number;
const other = http.createServer((req, res) => (req.url!.startsWith('/api') && req.headers.host!.startsWith('localhost') ? res.writeHead(302, { location: 'https://login.example/' }).end() : res.end('hi')));
before(async () => {
  const settings = dashboardSettings(cfg); // publicUrl stays a live getter
  dash = new Dashboard(cfg, { listSessions: () => [], closeById: async () => true, interruptById: async () => true, terminalOf: () => undefined, isActiveSession: () => false } as any, Object.assign(settings, { port: 0 }));
  port = await dash.start();
  await new Promise<void>((r) => other.listen(0, () => r()));
  setRebind((h, p) => dash.rebind(h, p));
});
after(async () => (other.close(), dash.close()));

test('check: ours, another server, a login page in front, nothing', async () => {
  const op = (other.address() as any).port;
  assert.equal(await checkPublicUrl(`http://127.0.0.1:${port}`), 'ok');
  assert.equal(await checkPublicUrl(`http://127.0.0.1:${op}`), 'other');
  assert.equal(await checkPublicUrl(`http://localhost:${op}`), 'login');
  assert.equal(await checkPublicUrl('http://127.0.0.1:1'), 'down');
});

const link = () => new URL(dash.termLink('00000000-0000-0000-0000-000000000000').url).origin;
const saved = () => JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).dashboard;
const deps = (check: any, ip?: string) => ({ check: async () => check, publicIp: async () => ip });

test('url: links of the running dashboard change at once; off restores them', async () => {
  assert.equal(link(), `http://127.0.0.1:${port}`);
  assert.match((await webCommand(cfg, 'url dash.example.com', 'test', deps('login')))!, /https:\/\/dash\.example\.com/);
  assert.equal(link(), 'https://dash.example.com');
  assert.equal(saved().publicUrl, 'https://dash.example.com');
  await webCommand(cfg, 'url https://x.com/sub', 'test', deps('ok'));
  assert.equal(link(), 'https://dash.example.com', 'a bad address changes nothing');
  assert.match((await webCommand(cfg, 'url 203.0.113.5', 'test', deps('down')))!, /\/dash public/, 'an IP needs public mode');
  await webCommand(cfg, 'url off', 'test', deps('ok'));
  assert.equal(link(), `http://127.0.0.1:${port}`);
  for (const other of ['', 'nope', 'local 1 2']) assert.equal(await webCommand(cfg, other, 'test', deps('ok')), undefined);
});

test('modes: the listener moves without a restart; public links use the public IP only when it leads back here', async () => {
  const free = await new Promise<number>((r) => { const s = http.createServer().listen(0, () => { const p = (s.address() as any).port; s.close(() => r(p)); }); });
  await webCommand(cfg, `public ${free}`, 'test', deps('ok', '203.0.113.5'));
  assert.equal(link(), `http://203.0.113.5:${free}`);
  assert.deepEqual([dash.settings.host, saved().host, saved().port], ['0.0.0.0', '0.0.0.0', free]);
  assert.equal(await checkPublicUrl(`http://127.0.0.1:${free}`), 'ok', 'really listening there');
  assert.equal(await checkPublicUrl(`http://127.0.0.1:${port}`), 'down', 'old port closed');
  await webCommand(cfg, 'public', 'test', deps('down', '203.0.113.5'));
  assert.notEqual(new URL(link()).hostname, '203.0.113.5', 'unreachable public IP is not used');
  await webCommand(cfg, 'url dash.example.com', 'test', deps('ok', '203.0.113.5'));
  assert.equal(link(), 'https://dash.example.com', 'a custom address wins in public mode too');
  await webCommand(cfg, 'url off', 'test', deps('ok'));

  const busy = (other.address() as any).port;
  assert.match((await webCommand(cfg, `local ${busy}`, 'test', deps('ok')))!, /EADDRINUSE/);
  assert.equal(saved().port, free, 'a port in use changes nothing');
  assert.equal(await checkPublicUrl(`http://127.0.0.1:${free}`), 'ok', 'back on the old address');
  await webCommand(cfg, 'local', 'test', deps('ok'));
  assert.equal(link(), `http://127.0.0.1:${free}`);
  setRebind(undefined);
});

test('a port fixed by the environment is refused; without a running dashboard the reply says "saved only"', async () => {
  const before = saved().port;
  process.env.TGMUX_DASHBOARD_PORT = '7895';
  setRebind(async () => assert.fail('listener not moved'));
  try {
    assert.match((await webCommand(cfg, 'local 9000', 'test', deps('ok')))!, /TGMUX_DASHBOARD_PORT/);
    assert.equal(saved().port, before);
  } finally {
    delete process.env.TGMUX_DASHBOARD_PORT;
    setRebind(undefined);
  }
  const out = await webCommand(cfg, 'public 9000', 'test', { check: async () => assert.fail('nothing to test'), publicIp: async () => undefined });
  assert.match(out!, /tgmux restart/);
  assert.equal(saved().port, 9000);
});
