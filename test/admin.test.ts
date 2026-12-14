import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-admin-'));
process.env.TGMUX_HOME = home;
const { adminCommand, accessEvents } = await import('../src/admin.ts');
const { paths } = await import('../src/config.ts');
const { activePairing } = await import('../src/pairing.ts');

const readCfg = () => JSON.parse(fs.readFileSync(paths.config, 'utf8'));
const auditEvents = () =>
  fs
    .readdirSync(path.join(home, 'audit'))
    .flatMap((f) => fs.readFileSync(path.join(home, 'audit', f), 'utf8').trim().split('\n'))
    .map((l) => JSON.parse(l).event);

function deps(cfg: any, extra: any = {}) {
  const closed: string[] = [];
  const dms: { uid: number; html: string }[] = [];
  return {
    closed,
    dms,
    d: {
      cfg,
      sessions: () => [
        { id: 'abcd1234-0000-0000-0000-000000000001', title: 'one', agent: 'claude', target: { chatId: -100, threadId: 3, bot: 'main' }, status: 'busy' },
        { id: 'abcd9999-0000-0000-0000-000000000002', agent: 'codex', target: { chatId: 5, bot: 'main' }, status: 'idle' },
      ] as any,
      closeById: async (id: string) => (closed.push(id), true),
      dm: async (uid: number, html: string) => {
        if (uid === 404) throw new Error("Forbidden: bot can't initiate conversation with a user");
        dms.push({ uid, html });
      },
      ...extra,
    },
  };
}
const G = { userId: 7, target: { chatId: -100 }, isPrivate: false };

test('/admin: only admins; users list; promote/demote/revoke persist atomically and change the live config', async () => {
  fs.writeFileSync(paths.config, JSON.stringify({ allowedUsers: [7, 8, 9], admins: [7], defaultCwd: '~', bots: [{ name: 'main' }, { name: 'b2', allowedUsers: [8, 10] }] }, null, 2), { mode: 0o600 });
  const cfg: any = { allowedUsers: [7, 8, 9], admins: [7], bots: [{ name: 'main' }, { name: 'b2', allowedUsers: [8, 10] }] };
  const { d } = deps(cfg);
  assert.match(await adminCommand(d, { ...G, userId: 8 }, 'users'), /只有管理者/);
  const users = await adminCommand(d, G, 'users');
  assert.match(users, /★ <code>7<\/code> 管理者（你）/);
  assert.match(users, /b2.*8, 10/);
  assert.match(await adminCommand(d, G, ''), /\/admin revoke/);

  assert.match(await adminCommand(d, G, 'promote 99'), /不在允許名單/);
  assert.match(await adminCommand(d, G, 'promote 8'), /設為管理者/);
  assert.deepEqual(cfg.admins, [7, 8]);
  assert.deepEqual(readCfg().admins, [7, 8]);
  assert.equal(readCfg().defaultCwd, '~', 'other fields kept');
  assert.equal(fs.statSync(paths.config).mode & 0o777, 0o600);
  assert.match(await adminCommand(d, G, 'demote 8'), /取消/);
  assert.deepEqual(readCfg().admins, [7]);
  assert.match(await adminCommand(d, G, 'demote 7'), /最後一位管理者/);
  assert.match(await adminCommand(d, G, 'revoke 7'), /不能移除自己/);

  const revoked: number[] = [];
  const on = (u: number) => revoked.push(u);
  accessEvents.on('revoke', on);
  assert.match(await adminCommand(d, G, 'revoke 8'), /立即生效/);
  accessEvents.off('revoke', on);
  assert.deepEqual(revoked, [8]);
  assert.deepEqual(cfg.allowedUsers, [7, 9]);
  assert.deepEqual(cfg.bots[1].allowedUsers, [10]);
  assert.deepEqual(readCfg().allowedUsers, [7, 9]);
  assert.deepEqual(readCfg().bots[1].allowedUsers, [10]);
  assert.match(await adminCommand(d, G, 'revoke 8'), /本來就不在/);
  assert.match(await adminCommand(d, G, 'revoke abc'), /用法/);
  const ev = auditEvents();
  for (const e of ['admin.denied', 'admin.users', 'admin.promote', 'admin.demote', 'admin.revoke']) assert.ok(ev.includes(e), e);
});

test('/admin pair: DM to the admin, never the group; a DM refusal says to /start first', async () => {
  const cfg: any = { allowedUsers: [7, 404], admins: [7, 404] };
  const { d, dms } = deps(cfg);
  const out = await adminCommand(d, G, 'pair');
  assert.match(out, /已私訊你/);
  assert.doesNotMatch(out, /[A-Z2-9]{4}-[A-Z2-9]{4}/);
  assert.equal(dms[0].uid, 7);
  assert.match(dms[0].html, /\/pair [A-Z2-9]{4}-[A-Z2-9]{4}/);
  assert.ok(activePairing());
  assert.match(await adminCommand(d, { ...G, userId: 404 }, 'pair'), /請先私訊我一次/);
  assert.match(await adminCommand(d, { ...G, isPrivate: true }, 'pair'), /配對碼：<code>/);
});

test('/admin sessions and kill', async () => {
  const cfg: any = { allowedUsers: [7], admins: [7] };
  const { d, closed } = deps(cfg);
  const s = await adminCommand(d, G, 'sessions');
  assert.match(s, /abcd1234/);
  assert.match(s, /話題 3/);
  assert.match(await adminCommand(d, G, 'kill abcd'), /2 個會話符合/);
  assert.match(await adminCommand(d, G, 'kill ffff'), /沒有進行中的會話/);
  assert.match(await adminCommand(d, G, 'kill abcd9'), /已關閉會話 <code>abcd9999/);
  assert.deepEqual(closed, ['abcd9999-0000-0000-0000-000000000002']);
  assert.ok(auditEvents().includes('admin.kill'));
});

// ---------------------------------------------------------------- end to end through tg.ts (fake Bot API)

let server: http.Server;
const calls: { method: string; body: any }[] = [];
let queue: any[] = [];
let updateId = 1;
const push = (message: any) => queue.push({ update_id: updateId++, message: { date: Math.floor(Date.now() / 1000), ...message } });

before(async () => {
  for (const k of ['TGMUX_PROXY', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'HTTP_PROXY', 'http_proxy']) delete process.env[k];
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const m = /^\/bot([^/]+)\/(\w+)/.exec(req.url || '');
      if (!m) return res.writeHead(404).end();
      const json = body ? JSON.parse(body) : {};
      calls.push({ method: m[2], body: json });
      const reply = (result: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
      switch (m[2]) {
        case 'getMe':
          return reply({ id: 555, is_bot: true, first_name: 'b', username: 'bot555' });
        case 'getUpdates': {
          const q = queue;
          queue = [];
          return q.length ? reply(q) : setTimeout(() => reply([]), 50);
        }
        case 'sendMessage':
          return reply({ message_id: calls.length, date: 0, chat: { id: json.chat_id, type: 'private' }, text: json.text });
        default:
          return reply(true);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  process.env.TGMUX_TELEGRAM_API = `http://127.0.0.1:${(server.address() as any).port}`;
});
after(() => {
  delete process.env.TGMUX_TELEGRAM_API;
  server.closeAllConnections();
  server.close();
});

async function until(cond: () => boolean, ms = 4000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('telegram: /admin revoke takes effect on the next message; /admin pair DMs the admin from a group', async () => {
  fs.writeFileSync(paths.config, JSON.stringify({ allowedUsers: [7, 8], admins: [7] }), { mode: 0o600 });
  const { runTelegram } = await import('../src/tg.ts');
  const inbound: any[] = [];
  const fakeManager: any = {
    hasSession: () => false,
    onMessage: async (m: any) => void inbound.push(m),
    command: async () => undefined,
    onButton: async () => '',
    listSessions: () => [],
    closeById: async () => false,
  };
  const cfg: any = { allowedUsers: [7, 8], admins: [7], agents: {}, defaultAgent: 'x' };
  const stop = await runTelegram(cfg, '555:XYZ', () => fakeManager, { lifecycle: false });
  try {
    const group = { id: -100, type: 'supergroup', title: 'g' };
    const u = (id: number) => ({ id, is_bot: false, first_name: `u${id}` });
    push({ message_id: 1, chat: { id: 8, type: 'private' }, from: u(8), text: 'before' });
    await until(() => inbound.length === 1);
    push({ message_id: 2, chat: group, from: u(7), text: '/admin revoke 8' });
    await until(() => calls.some((c) => c.method === 'sendMessage' && /立即生效/.test(c.body.text)));
    push({ message_id: 3, chat: { id: 8, type: 'private' }, from: u(8), text: 'after' });
    await until(() => calls.some((c) => c.method === 'sendMessage' && c.body.chat_id === 8 && /未授權/.test(c.body.text)));
    assert.equal(inbound.length, 1);
    assert.deepEqual(readCfg().allowedUsers, [7]);

    push({ message_id: 4, chat: group, from: u(7), text: '/admin pair' });
    await until(() => calls.some((c) => c.method === 'sendMessage' && c.body.chat_id === 7 && /配對碼/.test(c.body.text)));
    // The group notice follows the DM.
    await until(() => calls.some((c) => c.method === 'sendMessage' && c.body.chat_id === -100 && /已私訊你/.test(c.body.text)));
    const inGroup = calls.filter((c) => c.method === 'sendMessage' && c.body.chat_id === -100).map((c) => c.body.text);
    assert.ok(inGroup.some((t) => /已私訊你/.test(t)));
    assert.ok(!inGroup.some((t) => /\/pair [A-Z2-9]{4}-/.test(t)), 'code never posted in the group');

    // Guards hold over Telegram too.
    push({ message_id: 5, chat: group, from: u(7), text: '/admin demote 7' });
    await until(() => calls.some((c) => c.method === 'sendMessage' && /最後一位管理者/.test(c.body.text)));
  } finally {
    await stop();
  }
});
