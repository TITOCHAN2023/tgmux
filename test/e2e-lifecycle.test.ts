/**
 * End to end: dashboard login and key APIs, the trigger API, webhooks, restart in the middle of a
 * turn, and a clean SIGTERM exit (also with an in-flight sync trigger). See test/fixtures/e2e.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { E2E, OWNER, waitFor } from './fixtures/e2e.ts';

const e = new E2E('life');
let conflict = true;
let refused = 0;
let polled = 0;
before(async () => {
  // A second bot whose polling is refused at first (409: another poller): logged, retried, the daemon keeps running.
  e.tg.overrides.getUpdates = (bot) => {
    if (bot.username === 'brokenbot' && conflict) {
      refused++;
      throw { code: 409, description: 'Conflict: terminated by other getUpdates request' };
    }
    if (bot.username === 'brokenbot') polled++;
    return undefined;
  };
  await e.start({ extraBots: { broken: ['333333:CCCC', 'brokenbot'] } });
});
after(() => e.close());

/**
 * SIGTERM finished its shutdown on its own: exit code 0 (the daemon's 8 s watchdog exits 1, and the
 * harness SIGKILLs after 15 s), nothing waited for the in-flight turn. The wall time depends on
 * machine load, so it is only checked against the watchdog, not against a tight constant.
 */
function assertCleanExit(code: number | null, ms: number): void {
  assert.equal(code, 0, `exit code ${code} after ${ms} ms\n${e.out.slice(-3000)}`);
  assert.doesNotMatch(e.out, /still busy after 8 s/);
  assert.ok(ms < 9000, `shutdown took ${ms} ms`);
}

let cookie = '';
let csrf = '';

test('a bot whose polling fails is logged and polls again once the conflict is over; the other bot keeps working', async () => {
  await waitFor(() => /polling failed: Conflict/.test(e.out), 15000, 'polling failure logged');
  e.say('echo still-alive');
  await e.waitMsg(/still-alive/);
  assert.equal(e.proc?.exitCode, null);
  assert.ok(refused >= 1);
  conflict = false;
  await waitFor(() => polled > 0, 20000, 'the refused bot polls again');
});

test('dashboard: token login sets a cookie; /api/me, /api/sessions, /api/overview; CSRF enforced', async () => {
  const url = e.cli(['dashboard']).out.split('\n')[0];
  const token = new URL(url).searchParams.get('token')!;
  assert.ok(token);
  const bad = await e.http('GET', '/?token=wrong');
  assert.ok(bad.status >= 400, `wrong token: ${bad.status}`);
  const noauth = await e.http('GET', '/api/sessions');
  assert.equal(noauth.status, 401);
  const login = await e.http('GET', `/?token=${token}`);
  const set = String(login.headers['set-cookie'] ?? '');
  assert.match(set, /tgmux_dash=/);
  cookie = set.split(';')[0];
  const me = await e.http('GET', '/api/me', { headers: { cookie } });
  assert.equal(me.body.authed, true);
  csrf = me.body.csrf;
  assert.ok(csrf);
  // a session to show
  e.say('echo dash-session');
  await e.waitMsg(/🟢 完成[\s\S]*dash-session/);
  const s = await e.http('GET', '/api/sessions', { headers: { cookie } });
  assert.equal(s.status, 200);
  assert.ok(s.body.sessions.some((x: any) => x.chatId === OWNER || x.target?.chatId === OWNER), JSON.stringify(s.body).slice(0, 300));
  for (const p of ['/api/overview', '/api/schedules', '/api/bots', '/api/monitor', '/api/usage', '/api/workflows', '/api/hooks', '/api/connectors']) {
    const r = await e.http('GET', p, { headers: { cookie } });
    assert.equal(r.status, 200, `${p}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  }
  const noCsrf = await e.http('POST', '/api/logout', { headers: { cookie }, body: {} });
  assert.equal(noCsrf.status, 403);
});

test('trigger API: bearer token, sync trigger into a chat returns the agent\'s final; virtual session', async () => {
  await e.idle();
  const out = e.cli(['api', 'token', 'add', 'ci', '--bots', 'main']).out;
  const token = /tga_\S+/.exec(out)![0];
  const unauth = await e.http('POST', '/api/trigger', { body: { instruction: 'x' } });
  assert.equal(unauth.status, 401);
  const after = e.lastId();
  const r = await e.http('POST', '/api/trigger', {
    headers: { authorization: `Bearer ${token}` },
    body: { source: { type: 'api', name: 'ci' }, target: { kind: 'turn', chatId: OWNER, botId: 'main' }, instruction: 'echo via-trigger', options: { waitForFinalOutput: true, timeoutMs: 60000 } },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(JSON.stringify(r.body), /via-trigger/);
  await e.waitMsg(/via-trigger/, { after });
  // virtual session: no chat, nothing reaches Telegram
  const before = e.tg.calls.length;
  const v = await e.http('POST', '/api/trigger', {
    headers: { authorization: `Bearer ${token}` },
    body: { source: { type: 'api', name: 'ci' }, target: { kind: 'turn' }, instruction: 'echo virtual-answer', options: { waitForFinalOutput: true, timeoutMs: 60000 } },
  });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.match(JSON.stringify(v.body), /virtual-answer/);
  assert.ok(!e.tg.calls.slice(before).some((c) => /virtual-answer/.test(JSON.stringify(c.body))), 'virtual sessions never post to Telegram');
});

test('webhook: POST to the connector URL starts a turn in its chat', async () => {
  await e.idle();
  const out = e.cli(['webhook', 'add', 'alerts', '--chat-id', String(OWNER), '--instruction', 'echo via-webhook']).out;
  const p = /\/webhook\/\S+/.exec(out)![0];
  const after = e.lastId();
  const bad = await e.http('POST', p.replace(/\/[^/]+$/, '/wrongtoken'), { body: { alert: 'x' } });
  assert.ok(bad.status === 401 || bad.status === 403 || bad.status === 404, String(bad.status));
  const r = await e.http('POST', p, { body: { alert: { name: 'disk full' } } });
  assert.ok(r.status >= 200 && r.status < 300, `${r.status} ${JSON.stringify(r.body)}`);
  await e.waitMsg(/via-webhook/, { after, timeout: 30000 });
});

test('restart mid-turn: SIGTERM exits fast and cleanly; the turn\'s final still reaches the chat after restart', async () => {
  await e.idle();
  const after = e.lastId();
  e.say('slow 8 after-restart');
  await waitFor(() => e.fakeLines().includes('msg slow 8 after-restart'));
  // The in-flight turn is on disk (what the restarted daemon picks up), instead of a fixed sleep.
  await waitFor(() => Object.values(e.state().sessions ?? {}).some((r: any) => r.status === 'active' && r.turn));
  const [code, ms] = await e.stop();
  assertCleanExit(code, ms);
  assert.ok(!/Unhandled|unhandled/.test(e.out), e.out);
  await e.spawn();
  const m = await e.waitMsg(/after-restart/, { after, timeout: 30000 });
  assert.ok(m);
  // the restored session is still the same one
  const st = await e.cmd('/status', /會話 <code>/);
  assert.match(st.text, /行程：/);
});

test('host CLIs: skill vs skills both reachable; status and session-less schedule need the host credential', async () => {
  const { callIpc } = await import('../src/ipc.ts');
  // built-in skill (botmux `skill show`), and `tgmux skills` (installed skills) is no longer shadowed
  assert.match(e.cli(['skill', 'show', 'tgmux-send']).out, /tgmux send/);
  assert.equal(e.cli(['skills', 'list']).code, 0);
  const bad = e.cli(['skills', 'bogus']);
  assert.match(bad.err, /usage: tgmux skills/);
  // the host CLI presents the host credential: `tgmux status` and a session-less `tgmux schedule list` work
  const sl = e.cli(['schedule', 'list']);
  assert.equal(sl.code, 0, `host schedule list: ${sl.err}`);
  assert.doesNotMatch(sl.out + sl.err, /host credential/);
  assert.equal(fs.existsSync(path.join(e.home, 'run', 'api-host.token')), false, 'host credential not in run/');
  // a raw client without any credential (what a sandboxed agent could do) is refused
  await assert.rejects(callIpc(e.sock, { op: 'status' } as any), /host credential/);
  await assert.rejects(callIpc(e.sock, { op: 'schedule', action: 'list' } as any), /host credential/);
  await assert.rejects(callIpc(e.sock, { op: 'workflow', action: 'list' } as any), /host credential/);
});

test('SIGTERM with an in-flight sync trigger and an open dashboard connection still exits within a few seconds', async () => {
  await e.idle();
  const out = e.cli(['api', 'token', 'add', 'ci2', '--bots', 'main']).out;
  const token = /tga_\S+/.exec(out)![0];
  const pending = e
    .http('POST', '/api/trigger', {
      headers: { authorization: `Bearer ${token}` },
      body: { source: { type: 'api', name: 'ci' }, target: { kind: 'turn', chatId: OWNER, botId: 'main' }, instruction: 'slow 60 too-late', options: { waitForFinalOutput: true, timeoutMs: 120000 } },
    })
    .catch((err) => ({ status: 0, body: String(err) }));
  await waitFor(() => e.fakeLines().includes('msg slow 60 too-late'));
  const [code, ms] = await e.stop();
  assertCleanExit(code, ms);
  await pending;
});
