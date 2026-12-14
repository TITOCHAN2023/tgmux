import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { accessEvents } from '../src/admin.ts';
import { applyConfigPatch, applyLive, applyOps, ConfigValidationError, configRev, crossCheck, fieldOf, normalizeValue, registerConfigFields } from '../src/config-writer.ts';
import { mintUserCookie, readSessionCookie, mintSessionCookie } from '../src/dashboard/auth.ts';
import { dataCheckString, parseInitData, signInitData, verifyAgainstBots, verifyInitData, webAppSecret } from '../src/dashboard/miniapp.ts';
import { ApiError, RouteRegistry, requiredRole } from '../src/dashboard/routes.ts';
import { Dashboard, type DashboardBackend } from '../src/dashboard/server.ts';
import { cleanupIdle, isCleanupCandidate, kanbanColumn, parseIdleHours, selectCleanup, type CleanupRow } from '../src/dashboard/session-cleanup.ts';
import { overloadReasons } from '../src/monitor.ts';
import { summarizeInsights, type ToolEvent } from '../src/dashboard/insights.ts';
import { telegramLink } from '../src/dashboard/core-api.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-d2-'));

// ---------------------------------------------------------------- Mini App initData

describe('Mini App initData', () => {
  // Vector computed independently (Python hmac/hashlib) from the documented algorithm.
  const TOKEN = '123456:TEST-token_for_vectors';
  const fields = {
    auth_date: '1700000000',
    query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
    signature: 'sig-ignored-by-hmac',
    user: '{"id":1001,"first_name":"Ann","username":"ann"}',
  };
  const HASH = '9ebfdbf2c2aac4eca404f44315abf08d6c0cbaee5a98d6ba830981ec612dab0b';
  const raw = new URLSearchParams({ ...fields, hash: HASH }).toString();
  const at = (s: number) => s * 1000;

  test('secret key and data_check_string follow the docs', () => {
    assert.equal(webAppSecret(TOKEN).toString('hex'), '58e89ccbfe9df1309d1f59086763b57ebb74836fdbeb8252704157c2afee4279');
    // every field but hash, sorted, "\n"-joined; signature is included
    assert.equal(dataCheckString({ ...fields, hash: HASH }), 'auth_date=1700000000\nquery_id=AAHdF6IQAAAAAN0XohDhrOrc\nsignature=sig-ignored-by-hmac\nuser={"id":1001,"first_name":"Ann","username":"ann"}');
    assert.equal(new URLSearchParams(signInitData(fields, TOKEN)).get('hash'), HASH);
  });

  test('known vector verifies; user parsed', () => {
    const r = verifyInitData(raw, TOKEN, { maxAgeS: 3600, now: at(1700000100) });
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.user.id, 1001);
    assert.equal(r.ok && r.authDate, 1700000000);
  });

  test('tampering, wrong token, freshness and malformed input are refused', () => {
    const now = at(1700000100);
    const tampered = raw.replace('1001', '1002');
    assert.deepEqual(verifyInitData(tampered, TOKEN, { maxAgeS: 3600, now }), { ok: false, reason: 'bad_hash' });
    assert.deepEqual(verifyInitData(raw, TOKEN + 'x', { maxAgeS: 3600, now }), { ok: false, reason: 'bad_hash' });
    assert.deepEqual(verifyInitData(raw, TOKEN, { maxAgeS: 3600, now: at(1700003601) }), { ok: false, reason: 'expired' });
    assert.deepEqual(verifyInitData(raw, TOKEN, { maxAgeS: 3600, now: at(1699999000) }), { ok: false, reason: 'future' });
    assert.deepEqual(verifyInitData(raw.replace(/hash=[0-9a-f]+/, ''), TOKEN, { maxAgeS: 3600, now }), { ok: false, reason: 'no_hash' });
    assert.deepEqual(verifyInitData(`${raw}&user=x`, TOKEN, { maxAgeS: 3600, now }), { ok: false, reason: 'malformed' });
    assert.deepEqual(verifyInitData('', TOKEN, { maxAgeS: 3600, now }), { ok: false, reason: 'malformed' });
    assert.equal(parseInitData('a=1&a=2'), undefined);
    assert.equal(parseInitData('x='.padEnd(9000, 'y')), undefined);
    // valid signature but no user
    const noUser = signInitData({ auth_date: '1700000000' }, TOKEN);
    assert.deepEqual(verifyInitData(noUser, TOKEN, { maxAgeS: 3600, now }), { ok: false, reason: 'no_user' });
  });

  test('multi-bot: the bot whose token signed it wins', () => {
    const now = at(1700000100);
    const r = verifyAgainstBots(raw, [{ name: 'a', token: 'other:tok' }, { name: 'b', token: TOKEN }], { maxAgeS: 3600, now });
    assert.equal(r.ok && r.bot, 'b');
    assert.equal(verifyAgainstBots(raw, [{ name: 'a', token: 'other:tok' }], { maxAgeS: 3600, now }).ok, false);
  });
});

// ---------------------------------------------------------------- cookies

test('v2 user cookie carries role/user/bot and is keyed by the dashboard token', () => {
  const c = mintUserCookie('tok', { role: 'admin', userId: 1001, bot: 'main' }, 1_000_000);
  const s = readSessionCookie('tok', c, 1_000_000 + 1000);
  assert.equal(s?.kind, 'user');
  assert.equal(s?.role, 'admin');
  assert.equal(s?.userId, 1001);
  assert.equal(s?.bot, 'main');
  assert.equal(readSessionCookie('other', c, 1_000_000), null);
  assert.equal(readSessionCookie('tok', c, 1_000_000 + 25 * 3600_000), null);
  assert.equal(readSessionCookie('tok', c.replace('.admin.', '.viewer.'), 1_000_000), null);
  assert.equal(readSessionCookie('tok', mintSessionCookie('tok'))?.kind, 'owner');
});

// ---------------------------------------------------------------- route registry

describe('route registry', () => {
  test('match, params, method mismatch, role default', () => {
    const r = new RouteRegistry();
    r.register('/api/things', [
      { method: 'GET', path: '', role: 'viewer', handler: () => 'list' },
      { method: 'GET', path: '/:id', handler: () => 'one' },
      { method: 'POST', path: '/:id/do', body: true, handler: () => 'do' },
    ]);
    const m = r.match('GET', '/api/things/a-b.c');
    assert.ok(m && m !== 'method');
    assert.deepEqual(m.params, { id: 'a-b.c' });
    assert.equal(requiredRole(m.def), 'admin');
    const l = r.match('GET', '/api/things');
    assert.ok(l && l !== 'method' && requiredRole(l.def) === 'viewer');
    assert.equal(r.match('POST', '/api/things/x'), 'method');
    assert.equal(r.match('GET', '/api/things/x/y/z'), undefined);
    assert.equal(r.match('GET', '/api/things/%2e%2e'), undefined); // '%' not a segment char
    assert.deepEqual(r.list(), ['/api/things']);
  });

  test('bad and duplicate registrations throw; unregister removes', () => {
    const r = new RouteRegistry();
    r.register('/api/x', [{ method: 'GET', path: '', handler: () => 1 }]);
    assert.throws(() => r.register('/api/x', []), /already registered/);
    assert.throws(() => r.register('/nope', []), /bad route prefix/);
    assert.throws(() => r.register('/api/y/', []), /bad route prefix/);
    assert.throws(() => r.register('/api/z', [{ method: 'GET', path: 'x', handler: () => 1 }]), /must start with/);
    assert.throws(() => r.register('/api/w', [{ method: 'GET', path: '', body: true, handler: () => 1 }]), /only POST/);
    assert.throws(() => r.register('/api/v', [{ method: 'GET', path: '', handler: () => 1 }, { method: 'GET', path: '', handler: () => 2 }]), /duplicate/);
    r.unregister('/api/x');
    assert.equal(r.has('/api/x'), false);
    assert.equal(r.match('GET', '/api/x'), undefined);
  });
});

// ---------------------------------------------------------------- session cleanup

describe('session cleanup', () => {
  const now = 1_000 * 3600_000;
  const h = (n: number) => now - n * 3600_000;
  const rows: CleanupRow[] = [
    { id: 'old-idle', status: 'idle', updatedAt: h(30) },
    { id: 'old-stopped', status: 'stopped', updatedAt: h(200) },
    { id: 'fresh', status: 'idle', updatedAt: h(0.5) },
    { id: 'busy', status: 'busy', updatedAt: h(500) },
    { id: 'locked', status: 'idle', updatedAt: h(500), locked: true },
    { id: 'asking', status: 'idle', updatedAt: h(500), attention: 'ask' },
  ];

  test('parseIdleHours accepts the menu values only', () => {
    assert.equal(parseIdleHours('7d'), 168);
    assert.equal(parseIdleHours('all'), 0);
    assert.equal(parseIdleHours(24), 24);
    assert.equal(parseIdleHours('5'), null);
    assert.equal(parseIdleHours('-1'), null);
    assert.equal(parseIdleHours(undefined), null);
  });

  test('busy, locked and waiting sessions are never picked', () => {
    assert.deepEqual(selectCleanup(rows, 24, now).map((r) => r.id), ['old-idle', 'old-stopped']);
    assert.deepEqual(selectCleanup(rows, 168, now).map((r) => r.id), ['old-stopped']);
    assert.deepEqual(selectCleanup(rows, 0, now).map((r) => r.id), ['old-idle', 'old-stopped', 'fresh']);
    assert.equal(isCleanupCandidate({ id: 'x', status: 'idle', updatedAt: NaN }, 1, now), false);
  });

  test('dry run closes nothing; failures do not stop the sweep', async () => {
    const closed: string[] = [];
    const dry = await cleanupIdle(rows, 24, async (id) => (closed.push(id), true), { now, dryRun: true });
    assert.equal(dry.matched, 2);
    assert.equal(dry.closed, 0);
    assert.deepEqual(closed, []);
    const res = await cleanupIdle(rows, 24, async (id) => {
      if (id === 'old-idle') throw new Error('boom');
      closed.push(id);
      return true;
    }, { now });
    assert.deepEqual(closed, ['old-stopped']);
    assert.equal(res.closed, 1);
    assert.equal(res.failed, 1);
    assert.equal(res.results[0].error, 'boom');
  });

  test('kanban columns', () => {
    assert.equal(kanbanColumn({ status: 'busy', attention: 'ask' }), 'needs_you');
    assert.equal(kanbanColumn({ status: 'busy' }), 'running');
    assert.equal(kanbanColumn({ status: 'stopped' }), 'idle');
    assert.equal(kanbanColumn({ status: 'idle', closed: true }), 'closed');
  });
});

// ---------------------------------------------------------------- config writer

describe('config writer', () => {
  const base = () => ({
    allowedUsers: [1, 2],
    admins: [1],
    defaultAgent: 'claude',
    agents: { fake: { driver: 'tui', command: ['bash'] } },
  });

  test('normalizeValue validates per type', () => {
    const idle = fieldOf('idleMinutes')!.field;
    assert.equal(normalizeValue(idle, '45', {}), 45);
    assert.throws(() => normalizeValue(idle, 0, {}), ConfigValidationError);
    assert.throws(() => normalizeValue(idle, 1.5, {}), ConfigValidationError);
    const ids = fieldOf('allowedUsers')!.field;
    assert.deepEqual(normalizeValue(ids, '3, 4 4', {}), [3, 4]);
    assert.throws(() => normalizeValue(ids, ['x'], {}), ConfigValidationError);
    // 'auto' is the default stream mode (src/config.ts); the dashboard must be able to set it back
    assert.equal(normalizeValue(fieldOf('streamMode')!.field, 'auto', {}), 'auto');
    const agent = fieldOf('defaultAgent')!.field;
    assert.equal(normalizeValue(agent, 'fake', base()), 'fake');
    assert.throws(() => normalizeValue(agent, 'nope', base()), ConfigValidationError);
  });

  test('applyOps: unknown paths refused, per-bot paths, unset, no-op skipped', () => {
    const raw: any = base();
    assert.throws(() => applyOps(raw, [{ path: 'dashboard.port', value: 1 }]), /不能從這裡修改/);
    assert.throws(() => applyOps(raw, [{ path: '__proto__.x', value: 1 }]), ConfigValidationError);
    assert.throws(() => applyOps(raw, []), ConfigValidationError);
    // no bots array: per-bot field on main creates it
    const r = applyOps(raw, [{ path: 'bots.main.description', value: 'hi' }, { path: 'idleMinutes', value: 30 }]);
    assert.deepEqual(r.changed, ['bots.main.description', 'idleMinutes']);
    assert.deepEqual(r.bots, ['main']);
    assert.deepEqual(raw.bots, [{ name: 'main', description: 'hi' }]);
    assert.throws(() => applyOps(raw, [{ path: 'bots.ghost.description', value: 'x' }]), /沒有 bot/);
    assert.deepEqual(applyOps(raw, [{ path: 'idleMinutes', value: 30 }]).changed, []);
    assert.deepEqual(applyOps(raw, [{ path: 'bots.main.description', unset: true }]).changed, ['bots.main.description']);
    assert.equal(raw.bots[0].description, undefined);
    assert.throws(() => applyOps(raw, [{ path: 'allowedUsers', unset: true }]), /不能清除/);
  });

  test('crossCheck keeps the config usable', () => {
    assert.doesNotThrow(() => crossCheck(base()));
    assert.throws(() => crossCheck({ ...base(), admins: [] }), /管理者/);
    assert.throws(() => crossCheck({ ...base(), defaultAgent: 'ghost' }), /不存在/);
    assert.throws(() => crossCheck({ ...base(), bots: [{ name: 'a' }, { name: 'A' }] }), /重複/);
    assert.throws(() => crossCheck({ ...base(), bots: [{ name: 'Bad Name!' }] }), /不合法/);
    assert.throws(() => crossCheck({ ...base(), dashboard: { publicUrl: 'http://x', miniApp: { enabled: true } } }), /https/);
  });

  test('applyConfigPatch: atomic write 0600, rev conflict, live apply, revoke events', () => {
    const dir = tmp();
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify(base(), null, 2));
    const text = fs.readFileSync(file, 'utf8');
    const live: any = { ...base(), allowedUsers: [1, 2] };
    const liveAllowed = live.allowedUsers;
    const revoked: number[] = [];
    const onRevoke = (u: number) => revoked.push(u);
    accessEvents.on('revoke', onRevoke);
    try {
      assert.throws(() => applyConfigPatch({ ops: [{ path: 'idleMinutes', value: 10 }], rev: 'stale' }, { file, live }), (e: any) => e.status === 409);
      const r = applyConfigPatch({ ops: [{ path: 'idleMinutes', value: 10 }, { path: 'allowedUsers', value: [1] }], rev: configRev(text) }, { file, live, by: 'test' });
      assert.deepEqual(r.live, ['idleMinutes']);
      assert.deepEqual(r.restart, ['allowedUsers']);
      assert.equal(live.idleMinutes, 10);
      assert.equal(live.allowedUsers, liveAllowed); // restart fields are not touched live
      assert.deepEqual(revoked, [2]);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).idleMinutes, 10);
      assert.equal(r.rev, configRev(fs.readFileSync(file, 'utf8')));
      assert.deepEqual(fs.readdirSync(dir), ['config.json']); // no temp files left
      // validation failure leaves the file alone
      const before = fs.readFileSync(file, 'utf8');
      assert.throws(() => applyConfigPatch({ ops: [{ path: 'admins', value: [] }] }, { file }), /管理者/);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
    } finally {
      accessEvents.off('revoke', onRevoke);
    }
  });

  test('applyLive replaces arrays in place', () => {
    const live: any = { admins: [1] };
    const arr = live.admins;
    applyLive(live, { admins: [1, 5] }, ['admins']);
    assert.equal(live.admins, arr);
    assert.deepEqual(arr, [1, 5]);
  });

  test('registerConfigFields adds fields once', () => {
    registerConfigFields([{ path: 'd2test.flag', type: 'bool', group: 'x', label: 'x', apply: 'live' }]);
    assert.ok(fieldOf('d2test.flag'));
    assert.throws(() => registerConfigFields([{ path: 'd2test.flag', type: 'bool', group: 'x', label: 'x', apply: 'live' }]));
  });
});

// ---------------------------------------------------------------- misc pure helpers

test('monitor overload reasons, insights summary, telegram links', () => {
  const host = { memUsedPercent: 95, load: [10, 1, 1], cpus: 2 } as any;
  assert.equal(overloadReasons({ host }, { memPercent: 90, loadPerCpu: 2 }).length, 2);
  assert.equal(overloadReasons({ host: { ...host, memUsedPercent: 50, load: [1, 1, 1] } }, { memPercent: 90, loadPerCpu: 2 }).length, 0);
  const ev = (tool: string, ok = true, extra: Partial<ToolEvent> = {}): ToolEvent => ({ at: 1, sessionId: 's1', tool, ok, durationMs: 10, ...extra });
  const s = summarizeInsights([ev('Read'), ev('Read'), ev('Edit'), ev('Bash', false, { target: 'npm test' }), ev('Bash', false, { target: 'npm test' })]);
  assert.equal(s.overview.spans, 5);
  assert.equal(s.overview.failed, 2);
  assert.equal(s.overview.readEditRatio, 2);
  assert.equal(s.hotspots.failingTargets[0]?.target, 'npm test');
  assert.equal(telegramLink(-1001234567890, 42), 'https://t.me/c/1234567890/42');
  assert.equal(telegramLink(1001, undefined, 'mybot'), 'https://t.me/mybot');
});

// ---------------------------------------------------------------- HTTP: registry dispatch + Mini App login

describe('dashboard HTTP (registry + Mini App)', () => {
  const BOT_TOKEN = '999:fake-bot-token';
  const dir = tmp();
  const tokenFile = path.join(dir, 'dashboard-token');
  const reg = new RouteRegistry();
  const seen: any[] = [];
  reg.register('/api/ext', [
    { method: 'GET', path: '', role: 'viewer', handler: (c) => ({ who: c.who.role }) },
    { method: 'GET', path: '/secret', handler: () => ({ ok: true }) },
    { method: 'POST', path: '/:id/echo', body: true, handler: (c) => (seen.push(c.body), { id: c.params.id, body: c.body }) },
    { method: 'POST', path: '/fail', handler: () => { throw new ApiError(422, 'nope', { field: 'x' }); } },
  ]);
  const backend: DashboardBackend = {
    listSessions: () => [],
    closeById: async () => true,
    interruptById: async () => true,
    terminalOf: () => undefined,
    isActiveSession: () => false,
    botTokens: () => [{ name: 'main', token: BOT_TOKEN }],
  };
  const cfg: any = { agents: {}, defaultAgent: 'claude', allowedUsers: [1001, 1002], admins: [1001], dashboard: { miniApp: { viewers: true } } };
  let dash: Dashboard;
  let base: string;
  const origin = () => base;

  before(async () => {
    dash = new Dashboard(cfg, backend, { enabled: true, host: '127.0.0.1', port: 0, termLinkMinutes: 1, tokenFile, publicUrl: 'https://dash.example' }, undefined, { routes: reg });
    base = `http://127.0.0.1:${await dash.start()}`;
  });
  after(() => dash.close());

  const H = (extra: Record<string, string> = {}) => ({ host: 'dash.example', ...extra });
  const initFor = (uid: number, token = BOT_TOKEN) => signInitData({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: uid, first_name: 'T' }) }, token);
  async function miniLogin(uid: number, token = BOT_TOKEN, embedded = false) {
    return fetch(`${base}/api/auth/telegram`, {
      method: 'POST',
      headers: H({ origin: 'https://dash.example', 'content-type': 'application/json' }),
      body: JSON.stringify({ initData: initFor(uid, token), embedded }),
    });
  }

  test('Mini App login: admin gets a v2 cookie; strangers and bad hashes refused', async () => {
    const r = await miniLogin(1001);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.role, 'admin');
    assert.equal(body.session, undefined); // only when embedded
    assert.match(r.headers.get('set-cookie')!, /^tgmux_dash=v2\./);
    assert.equal((await miniLogin(5555)).status, 403);
    assert.equal((await miniLogin(1001, '999:wrong')).status, 401);
    const cross = await fetch(`${base}/api/auth/telegram`, { method: 'POST', headers: H({ origin: 'https://evil.example', 'content-type': 'application/json' }), body: '{}' });
    assert.equal(cross.status, 403);
    const emb = await (await miniLogin(1002, BOT_TOKEN, true)).json();
    assert.equal(emb.role, 'viewer');
    assert.match(emb.session, /^v2\./);
  });

  test('registry dispatch: roles, CSRF, body, ApiError; header session; live role re-check', async () => {
    const admin = await (await miniLogin(1001, BOT_TOKEN, true)).json();
    const viewer = await (await miniLogin(1002, BOT_TOKEN, true)).json();
    const as = (s: any, extra: Record<string, string> = {}) => H({ 'x-tgmux-session': s.session, ...extra });

    assert.equal((await fetch(`${base}/api/ext`)).status, 401);
    assert.deepEqual(await (await fetch(`${base}/api/ext`, { headers: as(viewer) })).json(), { who: 'viewer' });
    assert.equal((await fetch(`${base}/api/ext/secret`, { headers: as(viewer) })).status, 403);
    assert.equal((await fetch(`${base}/api/ext/secret`, { headers: as(admin) })).status, 200);
    assert.equal((await fetch(`${base}/api/ext/none`, { headers: as(admin) })).status, 404);
    assert.equal((await fetch(`${base}/api/ext/a/echo`, { headers: as(admin) })).status, 405);

    const me = await (await fetch(`${base}/api/me`, { headers: as(admin) })).json();
    assert.equal(me.role, 'admin');
    assert.ok(me.apis.includes('/api/ext'));
    const post = (s: any, p: string, body: unknown, csrf = me.csrf) =>
      fetch(`${base}${p}`, { method: 'POST', headers: as(s, { origin: 'https://dash.example', 'content-type': 'application/json', 'x-tgmux-csrf': csrf }), body: JSON.stringify(body) });
    assert.equal((await post(admin, '/api/ext/a1/echo', { x: 1 }, 'bad')).status, 403);
    const ok = await post(admin, '/api/ext/a1/echo', { x: 1 });
    assert.deepEqual(await ok.json(), { id: 'a1', body: { x: 1 } });
    const fail = await post(admin, '/api/ext/fail', {});
    assert.equal(fail.status, 422);
    assert.deepEqual(await fail.json(), { error: 'nope', field: 'x' });
    const vme = await (await fetch(`${base}/api/me`, { headers: as(viewer) })).json();
    assert.equal((await post(viewer, '/api/ext/a1/echo', {}, vme.csrf)).status, 403);

    // Removing the admin from the live config demotes the session at once (still allowed → viewer).
    cfg.admins = [];
    assert.equal((await fetch(`${base}/api/ext/secret`, { headers: as(admin) })).status, 403);
    cfg.allowedUsers = [1002];
    assert.equal((await fetch(`${base}/api/ext`, { headers: as(admin) })).status, 401);
    cfg.admins = [1001];
    cfg.allowedUsers = [1001, 1002];
  });
});
