/** End to end: `tgmux setup --add-bot` brings a bot online in the running daemon; nothing else is interrupted. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { E2E, OWNER, ROOT, waitFor } from './fixtures/e2e.ts';

const e = new E2E('addbot');
const tok = (id: number) => `${id}:AAF${'x'.repeat(32)}`;
before(() => e.start());
after(() => e.close());

/** Not e.cli(): that blocks this process, and the fake Telegram the command asks runs in it. */
function setup(args: string[], token: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--import', path.join(ROOT, 'node_modules/tsx/dist/loader.mjs'), path.join(ROOT, 'src/cli.ts'), 'setup', '-y', '--token-stdin', ...args], { cwd: e.work, env: { ...e.env(), TGMUX_LOCALE: 'en' } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('exit', (code) => resolve({ code, out }));
    p.stdin.end(token);
  });
}
const bots = async (cookie: string) => (await e.http('GET', '/api/bots', { headers: { cookie } })).body.bots as any[];

test('a new bot answers at once; the turn of the main bot goes on; the dashboard and the trigger API know it', async () => {
  const pid = e.proc!.pid;
  const url = new URL(e.cli(['dashboard']).out.split('\n')[0]);
  const cookie = String((await e.http('GET', url.pathname + url.search)).headers['set-cookie']).split(';')[0];
  assert.deepEqual((await bots(cookie)).map((b) => b.name), ['main']);

  e.say('echo before');
  await e.waitMsg(/before/);
  const extra = e.tg.addBot(tok(444444), 'extrabot');
  const r = await setup(['--add-bot', 'extra'], extra.token);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /extra.*(online|上線)/);
  assert.doesNotMatch(r.out, /tgmux restart/);
  assert.ok(!r.out.includes(extra.token));

  e.tg.say(extra, 'echo hello-extra');
  await e.tg.waitMsg(extra, /hello-extra/);
  e.say('echo still-main');
  await e.waitMsg(/still-main/);
  assert.equal(e.proc!.pid, pid);
  assert.equal(e.proc!.exitCode, null);
  assert.doesNotMatch(e.out, /shutting down/);
  const sessions = Object.values(e.state().sessions as Record<string, any>);
  assert.ok(sessions.some((s) => s.target.bot === 'extra' && s.target.chatId === OWNER));

  assert.deepEqual((await bots(cookie)).map((b) => [b.name, b.online]), [['main', true], ['extra', true]]);
  const meta = await e.http('GET', '/api/schedules', { headers: { cookie } });
  assert.ok(meta.body.meta.bots.includes('extra'));
  const wf = await e.http('GET', '/api/workflows', { headers: { cookie } });
  assert.ok(wf.body.bots.includes('extra'));
  const token = /tga_\S+/.exec(e.cli(['api', 'token', 'add', 'ci', '--bots', 'extra']).out)![0];
  const t = await e.http('POST', '/api/trigger', { headers: { authorization: `Bearer ${token}` }, body: { source: { type: 'api', name: 'ci' }, target: { kind: 'turn', chatId: OWNER, botId: 'extra' }, instruction: 'echo by-trigger' } });
  assert.ok(t.status < 300, JSON.stringify(t.body));
  await e.tg.waitMsg(extra, /by-trigger/);
});

test('a bot that cannot start is reported with the reason, leaves nothing behind, and the others go on', async () => {
  const bad = tok(555555); // Telegram does not know it
  const r = await setup(['--add-bot', 'bad', '--skip-verify'], bad);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /404/);
  assert.match(r.out, /tgmux restart/);
  assert.ok(!r.out.includes(bad) && !e.out.includes(bad));
  e.say('echo after-bad');
  await e.waitMsg(/after-bad/);
  assert.ok(!e.out.includes('(bad)'));
});

test('only the host may ask for it, and only for a configured bot', async () => {
  const { callIpc } = await import('../src/ipc.ts');
  await assert.rejects(callIpc(e.sock, { op: 'add-bot', name: 'extra' } as any), /host credential/);
  const host = fs.readFileSync(path.join(e.home, 'api', 'host.token'), 'utf8').trim();
  await assert.rejects(callIpc(e.sock, { op: 'add-bot', name: 'nobody', host } as any), /nobody/);
  await assert.rejects(callIpc(e.sock, { op: 'add-bot', name: 'extra', host } as any), /extra/);
});

test('it is still there after a restart, and a clean stop ends its polling too', async () => {
  const [code] = await e.stop();
  assert.equal(code, 0, e.out.slice(-2000));
  await e.spawn();
  await waitFor(() => /logged in as @extrabot/.test(e.out), 20000, 'the added bot after a restart');
});
