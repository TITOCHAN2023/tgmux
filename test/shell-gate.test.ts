import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import WebSocket from 'ws';

// Own home and tmux server: set before the modules read them.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-shell-'));
process.env.TGMUX_HOME = home;
process.env.TGMUX_TMUX_SOCKET = `tgmux-shell-${process.pid}`;
const { ShellGate, sessionKey, PENDING_MS, IDLE_MS, MAX_MS } = await import('../src/dashboard/shell-gate.ts');
const { shellCommand } = await import('../src/dashboard/shell-command.ts');
const { HostTerminals } = await import('../src/dashboard/host-terminal.ts');
const { Dashboard } = await import('../src/dashboard/server.ts');
const { mintSessionCookie, mintTermGrant, mintUserCookie } = await import('../src/dashboard/auth.ts');
const { startedByBot } = await import('../src/host-only.ts');
const { ownerPaths } = await import('../src/config-writer.ts');
const { adminCommand, accessEvents } = await import('../src/admin.ts');
const { clientAddress } = await import('../src/dashboard/core-api.ts');

const from = { remote: '192.0.2.1', agent: 'test' };

function setup(users = [1001, 1002]) {
  const s = { now: 1_000_000, users, sent: [] as { to: number[]; r: any }[], states: [] as string[], fail: false };
  const gate = new ShellGate({
    users: () => s.users,
    now: () => s.now,
    notify: async (to, r) => {
      if (s.fail) throw new Error('unreachable');
      s.sent.push({ to, r });
      return (state) => void s.states.push(state);
    },
  });
  return { s, gate, last: () => s.sent.at(-1)!.r };
}

describe('shell gate', () => {
  test('the right number opens it for that browser session only', async () => {
    const { s, gate, last } = setup();
    const st = await gate.request('k1', from);
    assert.equal(st.state, 'pending');
    assert.equal(st.code, last().code);
    assert.equal(last().choices.length, 3);
    assert.ok(last().choices.includes(st.code));
    assert.deepEqual(s.sent[0].to, [1001, 1002]);
    assert.equal(gate.open('k1'), false);
    gate.callback(`hsh:${last().id}:${st.code}`, 1002);
    assert.equal(gate.open('k1'), true);
    assert.equal(gate.open('k2'), false);
    assert.equal(gate.status('k1').code, undefined);
    assert.deepEqual(s.states, ['open']);
    gate.stop();
  });

  test('wrong number, refusal, strangers', async () => {
    const { gate, last } = setup();
    const st = await gate.request('k1', from);
    gate.callback(`hsh:${last().id}:${st.code}`, 9999);
    gate.callback(`hsh:${last().id}:lock`, 9999);
    assert.equal(gate.status('k1').state, 'pending');
    gate.callback(`hsh:${last().id}:${last().choices.find((c: string) => c !== st.code)}`, 1001);
    assert.deepEqual(gate.status('k1'), { state: 'locked', last: 'denied' });
    gate.callback(`hsh:${last().id}:${st.code}`, 1001); // too late
    assert.equal(gate.open('k1'), false);
    await gate.request('k1', from);
    gate.callback(`hsh:${last().id}:no`, 1001);
    assert.equal(gate.status('k1').last, 'denied');
  });

  test('expires: unanswered, idle, and at the hard limit despite input', async () => {
    const { s, gate, last } = setup();
    await gate.request('k1', from);
    s.now += PENDING_MS;
    gate.callback(`hsh:${last().id}:${last().code}`, 1001);
    assert.deepEqual(gate.status('k1'), { state: 'locked', last: 'unanswered' });
    const unlock = async () => {
      await gate.request('k1', from);
      gate.callback(`hsh:${last().id}:${last().code}`, 1001);
      assert.equal(gate.open('k1'), true);
    };
    await unlock();
    s.now += IDLE_MS - 1;
    gate.touch('k1');
    s.now += IDLE_MS - 1;
    assert.equal(gate.open('k1'), true);
    s.now += 1;
    assert.equal(gate.open('k1'), false);
    await unlock();
    for (let t = 0; t < MAX_MS; t += IDLE_MS / 2) {
      gate.touch('k1');
      s.now += IDLE_MS / 2;
    }
    assert.equal(gate.open('k1'), false);
  });

  test('losing the registration locks at once; requests are limited; a failed card leaves nothing', async () => {
    const { s, gate, last } = setup([1001]);
    await gate.request('k1', from);
    gate.callback(`hsh:${last().id}:${last().code}`, 1001);
    s.users = [1002];
    assert.equal(gate.open('k1'), false);
    s.fail = true;
    await assert.rejects(gate.request('k2', from), /unreachable/);
    assert.equal(gate.status('k2').state, 'locked');
    s.fail = false;
    for (let i = 0; i < 5; i++) await gate.request(`x${i}`, from);
    await assert.rejects(gate.request('x9', from));
    gate.lock();
    await gate.request('x9', from); // locking everything starts the count again
    gate.lock();
  });

  test('address on the card: a proxy header counts only from this host', () => {
    const req = (headers: any) => ({ headers }) as any;
    assert.equal(clientAddress(req({ 'x-forwarded-for': '10.0.0.1, 192.0.2.8' }), '::1'), '192.0.2.8'); // the client can send the first
    assert.equal(clientAddress(req({ 'x-forwarded-for': '192.0.2.9' }), '198.51.100.1'), '198.51.100.1');
    assert.equal(clientAddress(req({ 'x-forwarded-for': '<b>x' }), '127.0.0.1'), '127.0.0.1');
  });
});

describe('commands for the host only', () => {
  const list = () => [
    { pid: 1, ppid: 0, command: '/sbin/init' },
    { pid: 10, ppid: 1, command: 'node /x/dist/cli.js start' },
    { pid: 11, ppid: 10, command: 'claude -p' },
    { pid: 20, ppid: 1, command: 'tmux -L tgmux new-session -d -s tgmux-1' },
    { pid: 21, ppid: 20, command: '-bash' },
    { pid: 30, ppid: 1, command: 'sshd: me' },
    { pid: 31, ppid: 30, command: '-bash' },
    { pid: 40, ppid: 30, command: 'tmux -L mine new-session' },
    { pid: 41, ppid: 40, command: 'bash' },
  ];
  const by = (pid: number, env = {}) => startedByBot({ env, pid, daemon: 10, list });
  test('sessions and the web shell are refused, also with a cleaned environment; ssh and own tmux are not', () => {
    assert.equal(by(31), false);
    assert.equal(by(41), false);
    assert.equal(by(11), true);
    assert.equal(by(21), true);
    assert.equal(by(31, { TGMUX_SESSION: 'x' }), true);
    assert.equal(by(31, { TMUX: '/tmp/tmux-1000/tgmux,1,0' }), true);
  });
});

describe('host terminal over HTTP and WebSocket', () => {
  const cfg: any = { agents: {}, defaultAgent: 'claude', allowedUsers: [1001, 1002, 1003], admins: [1001, 1002], bots: [{ name: 'main' }, { name: 'side', admins: [1003] }], dashboard: { publicUrl: 'https://dash.example' } };
  const cards: any[] = [];
  const terms = new HostTerminals();
  const gate = new ShellGate({ users: () => (cfg.dashboard.hostTerminal?.users ?? []).filter((u: number) => cfg.admins.includes(u)), notify: async (_to, r) => (cards.push(r), () => {}) });
  const tokenFile = path.join(home, 'dashboard-token');
  let dash: InstanceType<typeof Dashboard>;
  let port = 0;
  let owner = '';

  before(async () => {
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ admins: cfg.admins, allowedUsers: cfg.allowedUsers, bots: cfg.bots }), { mode: 0o600 });
    dash = new Dashboard(cfg, { listSessions: () => [], closeById: async () => true, interruptById: async () => true, terminalOf: () => undefined, isActiveSession: () => false, botTokens: () => [], hostTerminals: terms, shellGate: gate } as any,
      { enabled: true, host: '127.0.0.1', port: 0, termLinkMinutes: 1, tokenFile, publicUrl: 'https://dash.example' });
    port = await dash.start();
    owner = mintSessionCookie(dash.tokens.current()!);
  });
  after(async () => {
    gate.lock();
    await dash.close();
    try {
      execFileSync('tmux', ['-L', process.env.TGMUX_TMUX_SOCKET!, 'kill-server']);
    } catch {}
  });

  const call = async (session: string, p: string, body?: unknown) => {
    const headers: Record<string, string> = { 'x-tgmux-session': session };
    if (body !== undefined) {
      const me: any = await (await fetch(`http://127.0.0.1:${port}/api/me`, { headers })).json();
      Object.assign(headers, { origin: 'https://dash.example', 'content-type': 'application/json', 'x-tgmux-csrf': me.csrf });
    }
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as any };
  };
  const user = (id: number, role: 'admin' | 'viewer' = 'admin', bot = 'main') => mintUserCookie(dash.tokens.current()!, { role, userId: id, bot });
  /** Opens the shell's socket; resolves with the hello or the reason it was closed. */
  const socket = (name: string, s: string, k?: string) =>
    new Promise<{ ws: WebSocket; hello?: any; closed?: string; screen: () => string }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/host/${name}`);
      let screen = '';
      ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', s, k })));
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString());
        if (m.type === 'hello') resolve({ ws, hello: m, screen: () => screen });
        if (m.type === 'closed') resolve({ ws, closed: m.reason, screen: () => screen });
        if (m.type === 'frame' || m.type === 'delta') screen += JSON.stringify(m);
      });
    });
  const unlock = async (session: string, by: number) => {
    const r = await call(session, '/api/host-terminals/unlock', {});
    assert.equal(r.body.state, 'pending', JSON.stringify(r.body));
    gate.callback(`hsh:${cards.at(-1).id}:${cards.at(-1).code}`, by);
  };
  const told: number[][] = [];
  const cmd = (arg: string, by: number | 'cli') => shellCommand(arg, { cfg, gate, terminals: terms, by, tell: async (uids) => void told.push(uids) });

  test('the token link only: no Telegram login gets in, and no page can register anybody', async () => {
    for (const [p, body] of [['', undefined], ['', {}], ['/unlock', {}], ['/lock', {}], ['/tgmux-host-1/kill', {}]] as const) assert.equal((await call(user(1001), `/api/host-terminals${p}`, body)).status, 403, p);
    const own = await call(user(1001), '/api/settings/patch', { ops: [{ path: 'bots.side.admins', value: [1001] }] });
    assert.equal(own.status, 403);
    const r = await call(owner, '/api/settings/patch', { ops: [{ path: 'dashboard.hostTerminal.users', value: [1002] }] });
    assert.equal(r.status, 400);
  });

  test('off by default; only the host can register somebody, and only a global admin', async () => {
    assert.equal((await call(owner, '/api/host-terminals')).body.state, 'off');
    assert.equal((await call(owner, '/api/host-terminals/unlock', {})).status, 403);
    await cmd('on', 1001);
    await cmd('on 1001', 1001);
    await assert.rejects(cmd('on 1003', 'cli'));
    await assert.rejects(cmd('on', 'cli'));
    await assert.rejects(cmd('bogus', 'cli'));
    assert.equal(gate.enabled(), false);
    await cmd('on 1001', 'cli');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).dashboard.hostTerminal.users, [1001]);
    assert.deepEqual(told, [[1001]]);
    assert.equal((await call(owner, '/api/host-terminals')).body.state, 'locked');
    await cmd('off', 1003); // admin of one bot: no say here
    assert.equal(gate.enabled(), true);
  });

  test('a login anybody with the token could work out does not open it', async () => {
    const token = dash.tokens.current()!;
    const iat = Math.floor(Date.now() / 1000);
    const old = `v1.${iat}.${crypto.createHmac('sha256', token).update(`session:${iat}`).digest('base64url')}`;
    assert.equal((await call(old, '/api/me')).body.role, 'owner');
    assert.equal((await call(old, '/api/host-terminals/unlock', {})).status, 409);
    assert.equal((await socket('tgmux-host-1', old)).closed, 'shell_locked');
    assert.notEqual(mintSessionCookie(token, 5000), mintSessionCookie(token, 5000));
  });

  test('bad cookies and request lines do not take the daemon down', async () => {
    assert.equal((await fetch(`http://127.0.0.1:${port}/`, { headers: { host: 'dash.example', cookie: 'tgmux_lang=%' } })).status, 200);
    const reply = await new Promise<string>((resolve) => {
      const c = net.connect(port, '127.0.0.1', () => c.write('GET // HTTP/1.1\r\nHost: dash.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'));
      c.on('data', (d) => resolve(d.toString()));
    });
    assert.match(reply, /^HTTP\/1.1 404/);
  });

  test('a shell opens, types and locks only with the confirmation', async () => {
    assert.equal((await call(owner, '/api/host-terminals', {})).status, 423);
    await unlock(owner, 1001);
    const made = await call(owner, '/api/host-terminals', { cols: 90 });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const { name } = made.body;
    // Another browser of the same owner, a registered admin's Telegram login, a forged link: all locked.
    const other = mintSessionCookie(dash.tokens.current()!, Date.now() - 5000);
    const grant = mintTermGrant(dash.tokens.current()!, `host:${name}`, 'write', 60_000).grant;
    for (const s of [other, user(1001), '']) assert.equal((await socket(name, s, grant)).closed, 'shell_locked');
    assert.equal((await call(other, `/api/host-terminals/${name}/kill`, {})).status, 423);
    assert.deepEqual((await call(other, '/api/host-terminals')).body.terminals, []);

    const c = await socket(name, owner);
    assert.equal(c.hello.writable, true);
    c.ws.send(JSON.stringify({ type: 'text', text: 'echo "home=$TGMUX_HOME cols=$(tput cols)" $((40+2))x' }));
    c.ws.send(JSON.stringify({ type: 'keys', keys: ['Enter'] }));
    for (let i = 0; i < 50 && !/42x/.test(c.screen()); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(c.screen(), /42x/);
    assert.ok(c.screen().includes(`home=${home} cols=90`));

    // Locking closes the open socket; the shell stays.
    const closed = new Promise<string>((r) => c.ws.on('close', (_c, why) => r(why.toString())));
    await call(owner, '/api/host-terminals/lock', {});
    assert.equal(await closed, 'shell_locked');
    await unlock(owner, 1001);
    assert.equal((await call(owner, '/api/host-terminals')).body.terminals.length, 1);

    // Logging out locks as well.
    await call(owner, '/api/logout', {});
    assert.equal(gate.open(sessionKey(owner)), false);
    // Off ends the shells.
    await cmd('off', 1002);
    assert.equal((await terms.list()).length, 0);
    assert.equal(gate.enabled(), false);
  });

  test('the audit log has the steps, without what was typed', () => {
    const f = path.join(home, 'audit', fs.readdirSync(path.join(home, 'audit'))[0]);
    const text = fs.readFileSync(f, 'utf8');
    for (const a of ['request', 'unlock', 'lock', 'register', 'off', 'create']) assert.match(text, new RegExp(`"action":"${a}"`));
    assert.ok(!text.includes('echo'));
    assert.ok(!text.includes(owner));
  });
});

describe('settings that give power', () => {
  const cfg = { agents: {}, defaultAgent: 'claude', allowedUsers: [1001, 1002, 1003, 1004], admins: [1001, 1002], bots: [{ name: 'main' }, { name: 'side', admins: [1003, 1004] }] } as any;
  const who = (userId: number, bot: string) => ({ userId, bot, isPrivate: true, target: { chatId: userId, bot } });
  const deps = { cfg, sessions: () => [], closeById: async () => true, dm: async () => {} };

  test('ownerPaths names what a Telegram login may not change', () => {
    const ops = ['admins', 'allowedUsers', 'permissionMode', 'dashboard.publicUrl', 'bots.side.admins', 'bots.side.allowedUsers', 'idleMinutes', 'bots.side.description', 'nonsense'].map((p) => ({ path: p, value: 1 }));
    assert.deepEqual(ownerPaths(ops), ops.slice(0, 6).map((o) => o.path));
    assert.deepEqual(ownerPaths(undefined), []);
  });

  test('/admin: the admin of one bot reaches nobody else\'s lists', async () => {
    const file = path.join(home, 'config.json');
    const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify(cfg), { mode: 0o600 });
    assert.doesNotMatch(await adminCommand(deps, who(1003, 'side'), 'pair'), /<code>[A-Z2-9]{4}-/);
    assert.match(await adminCommand(deps, who(1001, 'main'), 'pair'), /<code>[A-Z2-9]{4}-/);
    const revoked: unknown[] = [];
    const on = (...a: unknown[]) => revoked.push(a);
    accessEvents.on('revoke', on);
    await adminCommand(deps, who(1003, 'side'), 'revoke 1001'); // a global admin
    assert.deepEqual(read().admins, [1001, 1002]);
    assert.deepEqual(cfg.admins, [1001, 1002]);
    await adminCommand(deps, who(1003, 'side'), 'revoke 1004');
    assert.deepEqual(read().bots[1].admins, [1003]);
    assert.deepEqual(read().allowedUsers, [1001, 1002, 1003, 1004]);
    assert.deepEqual(revoked, []);
    await adminCommand(deps, who(1001, 'main'), 'revoke 1002');
    assert.deepEqual(read().admins, [1001]);
    assert.deepEqual(revoked, [[1002]]);
    accessEvents.off('revoke', on);
  });
});
