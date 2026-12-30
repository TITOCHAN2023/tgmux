import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-turn-'));
process.env.TGMUX_HOME = home;
process.env.TGMUX_SOCK = path.join('/tmp', `tgmux-turn-${process.pid}.sock`);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { Manager } = await import('../src/manager.ts');
const { Store } = await import('../src/store.ts');
const { TurnCredentials, sessionAuthFromEnv, defaultTurnFile } = await import('../src/turn-cred.ts');
const { authIpc } = await import('../src/ipc-auth.ts');
const { serveIpc } = await import('../src/ipc.ts');
const { paths } = await import('../src/config.ts');
const { bwrapArgs } = await import('../src/runners/sandbox.ts');
import type { Runner, RunnerEvents } from '../src/runners/types.ts';
import type { SendOpts, Transport } from '../src/transport.ts';
import type { Target } from '../src/store.ts';

const auditLines = () => {
  const dir = path.join(home, 'audit');
  if (!fs.existsSync(dir)) return [] as any[];
  return fs.readdirSync(dir).flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
};

test('TurnCredentials: rotate per turn, grace after turnEnd, 0600 file, process token only in the window, revoke', () => {
  let now = 1_000_000;
  const dir = path.join(home, 'tc');
  const c = new TurnCredentials(dir, 60_000, () => now);
  const sid = '11111111-2222-3333-4444-555555555555';
  assert.equal(c.verify(sid, 'x').ok, false);
  const t1 = c.beginTurn(sid);
  assert.equal(c.beginTurn(sid), t1, 'no rotation while the turn is open');
  const file = c.filePath(sid);
  assert.equal(fs.readFileSync(file, 'utf8').trim(), t1);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.deepEqual(c.verify(sid, t1), { ok: true, kind: 'turn' });
  const p = c.mintProcess(sid);
  assert.deepEqual(c.verify(sid, p), { ok: true, kind: 'process' });

  now += 10 * 60_000; // long turn: still valid
  assert.equal(c.verify(sid, t1).ok, true);
  c.endTurn(sid);
  now += 59_000;
  assert.equal(c.verify(sid, t1).ok, true, 'grace');
  assert.equal(c.inWindow(sid), true);
  now += 2_000;
  assert.deepEqual(c.verify(sid, t1), { ok: false, reason: 'expired_token' });
  assert.deepEqual(c.verify(sid, p), { ok: false, reason: 'outside_turn' });
  assert.equal(c.inWindow(sid), false);

  const t2 = c.beginTurn(sid);
  assert.notEqual(t2, t1);
  assert.equal(fs.readFileSync(file, 'utf8').trim(), t2);
  // Next turn starts right away: the previous token keeps at most `grace`.
  c.endTurn(sid);
  const t3 = c.beginTurn(sid);
  assert.equal(c.verify(sid, t2).ok, true);
  now += 61_000;
  assert.equal(c.verify(sid, t2).ok, false);
  assert.equal(c.verify(sid, t3).ok, true, 'the open turn never expires by time');
  c.revoke(sid);
  assert.equal(c.verify(sid, t3).ok, false);
  assert.equal(fs.existsSync(path.dirname(file)), false);
  assert.throws(() => c.beginTurn('../x'), /bad session id/);
});

test('authIpc: read ops take the secret any time; chat ops need a turn token or the secret in the window; failures audited', () => {
  let now = 5_000_000;
  const c = new TurnCredentials(path.join(home, 'tc2'), 30_000, () => now);
  const rec: any = { id: 'aaaaaaaa-0000-0000-0000-000000000001', secret: 's3cret' };
  const store = { get: (id: string) => (id === rec.id ? rec : undefined) };
  const req = (o: any) => ({ op: 'send', session: rec.id, ...o });
  assert.equal(authIpc(store, c, 'grace', req({ secret: 's3cret' }), 'read'), rec);
  assert.throws(() => authIpc(store, c, 'grace', req({ secret: 's3cret' }), 'chat'), /not in a turn/);
  assert.equal(authIpc(store, c, 'always', req({ secret: 's3cret' }), 'chat'), rec);
  const t = c.beginTurn(rec.id);
  assert.equal(authIpc(store, c, 'grace', req({ secret: 's3cret' }), 'chat'), rec);
  assert.equal(authIpc(store, c, 'never', req({ turn: t }), 'chat'), rec);
  assert.throws(() => authIpc(store, c, 'never', req({ secret: 's3cret' }), 'chat'), /per-turn credential is required/);
  assert.throws(() => authIpc(store, c, 'grace', req({ secret: 'nope' }), 'read'), /bad secret/);
  assert.throws(() => authIpc(store, c, 'grace', { op: 'send', session: 'zzz', secret: 's3cret' }, 'read'), /unknown session/);
  c.endTurn(rec.id);
  now += 31_000;
  assert.throws(() => authIpc(store, c, 'grace', req({ turn: t, secret: 's3cret' }), 'chat'), /expired/);
  // A stale token next to a valid secret does not block read ops (hooks after a daemon restart).
  assert.equal(authIpc(store, c, 'grace', req({ turn: 'stale', secret: 's3cret' }), 'read'), rec);
  // Closed session: the long-lived secret opens nothing any more, under any policy.
  rec.status = 'closed';
  for (const level of ['read', 'chat'] as const) for (const p of ['grace', 'always', 'never'] as const) assert.throws(() => authIpc(store, c, p, req({ secret: 's3cret' }), level), /closed/);
  assert.throws(() => authIpc(store, c, 'grace', req({ secret: 'nope' }), 'read'), /bad secret/, 'a wrong secret does not learn that it is closed');
  rec.status = 'active';
  assert.equal(authIpc(store, c, 'grace', req({ secret: 's3cret' }), 'read'), rec);
  const reasons = auditLines().filter((e) => e.event === 'ipc.auth_failed').map((e) => e.reason);
  for (const r of ['outside_turn', 'turn_token_required', 'bad_secret', 'unknown_session', 'expired_token', 'session_closed']) assert.ok(reasons.includes(r), r);
});

test('sessionAuthFromEnv: env token, then the token file (default path for old sessions), else secret only', () => {
  const run = path.join(home, 'runx');
  const sid = 'bbbbbbbb-0000-0000-0000-000000000002';
  assert.equal(sessionAuthFromEnv(run, {}), undefined);
  assert.deepEqual(sessionAuthFromEnv(run, { TGMUX_SESSION: sid, TGMUX_SECRET: 'x' }), { session: sid, secret: 'x' });
  const f = defaultTurnFile(run, sid);
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f, 'tok\n', { mode: 0o600 });
  assert.deepEqual(sessionAuthFromEnv(run, { TGMUX_SESSION: sid, TGMUX_SECRET: 'x' }), { session: sid, secret: 'x', turn: 'tok' });
  assert.deepEqual(sessionAuthFromEnv(run, { TGMUX_SESSION: sid, TGMUX_TURN_TOKEN: 'envtok' }), { session: sid, secret: '', turn: 'envtok' });
  // A group-readable token file is refused (readPrivateFile).
  fs.chmodSync(f, 0o644);
  assert.deepEqual(sessionAuthFromEnv(run, { TGMUX_SESSION: sid, TGMUX_SECRET: 'x' }), { session: sid, secret: 'x' });
});

test('sandbox: other sessions\' token dirs are hidden, its own is read-only', () => {
  const sid = 'cccccccc-0000-0000-0000-000000000003';
  const c = new TurnCredentials(path.join(paths.run, 'turn'));
  const file = c.prepare(sid);
  c.prepare('dddddddd-0000-0000-0000-000000000004');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-sbx-cwd-'));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-sbx-home-'));
  const args = bwrapArgs('bash', { cwd, env: { PATH: '/usr/bin', TGMUX_TURN_FILE: file } }, fakeHome, path.join(home, 'sbx-private'));
  const turnDir = path.join(paths.run, 'turn');
  const ti = args.findIndex((a, i) => a === '--tmpfs' && args[i + 1] === turnDir);
  assert.ok(ti > 0, 'tmpfs over run/turn');
  const own = args.findIndex((a, i) => a === '--ro-bind' && args[i + 1] === path.dirname(file));
  assert.ok(own > ti, 'own dir bound after the tmpfs');
  assert.ok(!args.includes(path.join(turnDir, 'dddddddd-0000-0000-0000-000000000004')));
  // run/ itself is an empty tmpfs (never bound writable); the socket is bound into it read-only.
  assert.ok(!args.some((a, i) => a === '--bind' && args[i + 1] === paths.run), 'run dir is never bound writable');
  const runMask = args.findIndex((a, i) => a === '--tmpfs' && args[i + 1] === paths.run);
  assert.ok(runMask >= 0 && runMask < ti, 'run dir masked before the turn mask');
});

// ---------------------------------------------------------------- Manager integration

class FakeTx implements Transport {
  n = 0;
  sent: { t: Target; html: string }[] = [];
  refuseDm = false;
  async send(t: Target, html: string, _o?: SendOpts) {
    if (this.refuseDm && t.chatId > 0 && t.chatId !== 42) throw Object.assign(new Error("Forbidden: bot can't initiate conversation with a user"), { error_code: 403 });
    this.sent.push({ t, html });
    return ++this.n;
  }
  async edit() {}
  async sendFile() {}
  async typing() {}
  async react() {}
  topics = 500;
  async createTopic() {
    return ++this.topics;
  }
}

class ManualRunner implements Runner {
  persistent = false;
  sent: string[] = [];
  stopped = false;
  names: string[] = [];
  setNameWhileBusy?: boolean;
  constructor(readonly opts: any, readonly ev: RunnerEvents, private canName = false) {
    if (canName) this.setName = async (n: string) => (this.names.push(n), true);
  }
  setName?: (n: string) => Promise<boolean>;
  async start() {
    this.ev.init(this.opts.resumeId ?? `cli-${Math.random().toString(16).slice(2, 8)}`);
  }
  async send(t: string) {
    this.sent.push(t);
  }
  finish() {
    this.ev.text('done');
    this.ev.turnEnd({ ok: true });
  }
  async interrupt() {
    return false;
  }
  async stop() {
    this.stopped = true;
    this.ev.exit(0);
  }
  alive() {
    return !this.stopped;
  }
}

const cfg: any = {
  allowedUsers: [42, 7],
  admins: [7],
  defaultCwd: home,
  defaultAgent: 'hl',
  agents: { hl: { driver: 'claude-stream', command: ['claude'] }, tm: { driver: 'claude-tmux', command: ['claude'] }, cx: { driver: 'codex-app', command: ['codex'] } },
  permissionMode: 'default',
  extraArgs: [],
  idleMinutes: 30,
  editIntervalMs: 0, replyMode: "observe",
};
const managers: any[] = [];
function setup(over: any = {}, canName = false) {
  const tx = new FakeTx();
  const store = new Store(path.join(home, `state-${Math.random()}.json`));
  const m = new Manager({ ...cfg, ...over }, store, tx, path.join(home, 'bin'));
  const runners: ManualRunner[] = [];
  m.runnerFactory = (_s: any, o: any, ev: any) => {
    const r = new ManualRunner(o, ev, canName);
    runners.push(r);
    return r;
  };
  managers.push(m);
  return { tx, store, m, runners };
}
after(async () => {
  for (const m of managers) await m.shutdown();
});
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test('manager: headless gets a per-process env token, valid only in the turn window; /restart rotates it; /close revokes', async () => {
  const { m, store, runners, tx } = setup({ ipc: { turnGraceSeconds: 0 } });
  const T: Target = { chatId: 42 };
  await m.onMessage({ target: T, text: 'hi', fromId: 42 });
  await tick();
  const rec = store.activeFor('main/42:0')!;
  const tok = runners[0].opts.env.TGMUX_TURN_TOKEN;
  assert.ok(tok && !runners[0].opts.env.TGMUX_TURN_FILE);
  await m.onIpc({ op: 'send', session: rec.id, secret: '', turn: tok, text: 'during turn' } as any);
  assert.ok(tx.sent.some((s) => s.html.includes('during turn')));
  runners[0].finish();
  await tick();
  await assert.rejects(m.onIpc({ op: 'send', session: rec.id, secret: '', turn: tok, text: 'late' } as any), /not in a turn|outside/);
  await assert.rejects(m.onIpc({ op: 'send', session: rec.id, secret: rec.secret, text: 'late' } as any), /not in a turn/);
  // read-level hook still works with the secret.
  await m.onIpc({ op: 'hook', session: rec.id, secret: rec.secret, event: 'stop', payload: {} } as any);
  await m.command(T, 'restart', '');
  const tok2 = runners[1].opts.env.TGMUX_TURN_TOKEN;
  assert.notEqual(tok2, tok);
  await m.onMessage({ target: T, text: 'again', fromId: 42 });
  await assert.rejects(m.onIpc({ op: 'send', session: rec.id, secret: '', turn: tok, text: 'old proc' } as any), /bad secret/);
  await m.onIpc({ op: 'send', session: rec.id, secret: '', turn: tok2, text: 'new proc' } as any);
  await m.command(T, 'close', '');
  await assert.rejects(m.onIpc({ op: 'send', session: rec.id, secret: '', turn: tok2, text: 'closed' } as any), /bad secret|closed/);
});

test('manager: tmux agents get TGMUX_TURN_FILE; the file rotates per turn and works over the socket via `tgmux send`', async () => {
  const { m, store, runners, tx } = setup({ defaultAgent: 'tm', ipc: { sessionSecret: 'never' } });
  const server = serveIpc(process.env.TGMUX_SOCK!, (req) => m.onIpc(req));
  try {
    const T: Target = { chatId: 42, threadId: 3 };
    await m.onMessage({ target: T, text: 'one', fromId: 42 });
    await tick();
    const rec = store.activeFor('main/42:3')!;
    const file = runners[0].opts.env.TGMUX_TURN_FILE;
    assert.equal(file, defaultTurnFile(paths.run, rec.id));
    const tok1 = fs.readFileSync(file, 'utf8').trim();
    // The CLI as a tmux pane would run it: only session + secret + file in env.
    const run = (env: Record<string, string>, args: string[]) =>
      new Promise<{ code: number; out: string }>((resolve) => {
        const child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'src/cli.ts'), 'send', ...args], {
          env: { PATH: process.env.PATH!, TGMUX_HOME: home, TGMUX_SOCK: process.env.TGMUX_SOCK!, ...env },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (out += d));
        child.on('close', (code) => resolve({ code: code ?? 1, out }));
      });
    const base = { TGMUX_SESSION: rec.id, TGMUX_SECRET: rec.secret, TGMUX_TURN_FILE: file };
    const r1 = await run(base, ['hello from turn one']);
    assert.equal(r1.code, 0, r1.out);
    assert.ok(tx.sent.some((s) => s.html.includes('hello from turn one')));
    // Without the file (secret only) policy "never" refuses.
    const r0 = await run({ TGMUX_SESSION: rec.id, TGMUX_SECRET: rec.secret, TGMUX_TURN_FILE: '/nonexistent/token' }, ['nope']);
    assert.notEqual(r0.code, 0);
    assert.match(r0.out, /per-turn credential/);
    runners[0].finish();
    await tick();
    await m.onMessage({ target: T, text: 'two', fromId: 42 });
    const tok2 = fs.readFileSync(file, 'utf8').trim();
    assert.notEqual(tok2, tok1);
    // Old session launched before TGMUX_TURN_FILE: the default path is found.
    const r2 = await run({ TGMUX_SESSION: rec.id, TGMUX_SECRET: rec.secret }, ['hello from turn two']);
    assert.equal(r2.code, 0, r2.out);
    await m.command(T, 'close', '');
    assert.equal(fs.existsSync(file), false);
  } finally {
    server.close();
  }
});

test('manager: send --dm reaches the caller or an admin only; a 403 becomes a clear message', async () => {
  const { m, store, tx } = setup();
  const T: Target = { chatId: -1001234, threadId: 9 };
  await m.onMessage({ target: T, text: 'hi', fromId: 42 });
  await tick();
  const rec = store.activeFor('main/-1001234:9')!;
  assert.equal(rec.callerId, 42);
  const r: any = await m.onIpc({ op: 'send', session: rec.id, secret: rec.secret, text: 'private note', dm: 'caller' } as any);
  assert.equal(r.dm, 42);
  const dm = tx.sent.find((s) => s.html.includes('private note'))!;
  assert.equal(dm.t.chatId, 42);
  assert.equal(dm.t.threadId, undefined);
  await m.onIpc({ op: 'send', session: rec.id, secret: rec.secret, text: 'to admin', dm: 7 } as any);
  await assert.rejects(m.onIpc({ op: 'send', session: rec.id, secret: rec.secret, text: 'x', dm: 999 } as any), /caller .* or an admin/);
  tx.refuseDm = true;
  await assert.rejects(m.onIpc({ op: 'send', session: rec.id, secret: rec.secret, text: 'x', dm: 7 } as any), /\/start/);
  const ev = auditLines().map((e) => e.event);
  assert.ok(ev.includes('send.dm') && ev.includes('send.dm_denied') && ev.includes('send.dm_refused'));
});

test('manager: /fork while busy queues until turnEnd; /forklist lists forks; /rename syncs the CLI name (deferred while busy)', async () => {
  const { m, store, runners, tx } = setup({}, true);
  const T: Target = { chatId: -1009, threadId: 1 };
  await m.onMessage({ target: T, text: 'work', fromId: 42 });
  await tick();
  const parent = store.activeFor('main/-1009:1')!;
  const q = (await m.command(T, 'fork', 'side task'))!;
  assert.match(q, /排隊/);
  assert.equal(store.listForks(parent.id).length, 0);
  assert.match((await m.command(T, 'forklist', ''))!, /排隊中/);
  const rn = (await m.command(T, 'rename', 'New name'))!;
  assert.match(rn, /回合結束後會同步/);
  assert.deepEqual(runners[0].names, []);
  runners[0].finish();
  await tick(60);
  assert.deepEqual(runners[0].names, ['New name']);
  const forks = store.listForks(parent.id);
  assert.equal(forks.length, 1);
  assert.equal(forks[0].target.threadId, 501);
  assert.ok(tx.sent.some((s) => s.html.includes('已分叉到新話題')));
  const list = (await m.command(T, 'forklist', ''))!;
  assert.match(list, new RegExp(forks[0].id.slice(0, 8)));
  assert.match(list, /https:\/\/t\.me\/c\/9\/501/);
  // Idle: rename goes through at once.
  assert.match((await m.command(T, 'rename', 'Again'))!, /並同步到 CLI/);
  assert.deepEqual(runners[0].names, ['New name', 'Again']);
});

test('manager: /rename on a CLI without native names keeps only the tgmux title', async () => {
  const { m, store } = setup();
  const T: Target = { chatId: 55 };
  await m.onMessage({ target: T, text: 'x', fromId: 42 });
  await tick();
  const out = (await m.command(T, 'rename', 'Plain'))!;
  assert.doesNotMatch(out, /同步/);
  assert.equal(store.activeFor('main/55:0')!.title, 'Plain');
});

test('manager: a sandboxed session may only send files from its sandbox (cwd), even over raw IPC', async () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-')) /* not in the home of tgmux */;
  fs.writeFileSync(path.join(proj, 'ok.txt'), 'fine');
  const secret = path.join(home, 'outside-secret.txt');
  fs.writeFileSync(secret, 'host secret');
  const { m, store, runners, tx } = setup({ defaultCwd: proj, agents: { ...cfg.agents, hl: { driver: 'claude-stream', command: ['claude'], sandbox: true } } });
  const T: Target = { chatId: 43 };
  await m.onMessage({ target: T, text: 'hi', fromId: 42 });
  await tick();
  const rec = store.activeFor('main/43:0')!;
  const tok = runners[0].opts.env.TGMUX_TURN_TOKEN;
  await assert.rejects(m.onIpc({ op: 'send', session: rec.id, secret: '', turn: tok, files: [secret] } as any), /沙箱|找不到/);
  await assert.rejects(m.onIpc({ op: 'send', session: rec.id, secret: '', turn: tok, files: [path.join(proj, '..', path.basename(secret))] } as any), /沙箱|找不到/);
  fs.symlinkSync(secret, path.join(proj, 'link.txt'));
  await assert.rejects(m.onIpc({ op: 'send', session: rec.id, secret: '', turn: tok, files: [path.join(proj, 'link.txt')] } as any), /沙箱/, 'a link out of the sandbox');
  assert.ok(!tx.sent.some((s: any) => JSON.stringify(s).includes('outside-secret')));
  await m.onIpc({ op: 'send', session: rec.id, secret: '', turn: tok, files: [path.join(proj, 'ok.txt')] } as any);
});
