import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

// Never touches a real account: every MTProto call goes to a fake client. The real gramjs `Api`
// classes are used (when installed) to check the request shapes.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-groupmt-'));
process.env.TGMUX_HOME = home;
delete process.env.TGMUX_MASTER_KEY;
const { GramUserClient, loginInteractive, describeMtprotoError, loadUserSession, BOT_ADMIN_RIGHTS, USER_SESSION_SECRET } = await import('../src/group/mtproto.ts');
const { groupCmd } = await import('../src/group/cli.ts');
const { groupChecks } = await import('../src/group/setup.ts');
const { SecretStore } = await import('../src/secrets.ts');

let Api: any;
try {
  Api = (await import('telegram')).Api;
} catch {
  // gramjs not installed: plain stand-ins keep the test meaningful for the call sequence.
  const cls = (name: string) => class {
    className = name;
    constructor(a: any = {}) {
      Object.assign(this, a);
    }
  };
  Api = {
    channels: { CreateChannel: cls('channels.CreateChannel'), InviteToChannel: cls('channels.InviteToChannel'), EditAdmin: cls('channels.EditAdmin') },
    messages: { ExportChatInvite: cls('messages.ExportChatInvite') },
    auth: { LogOut: cls('auth.LogOut') },
    InputChannel: cls('InputChannel'),
    ChatAdminRights: cls('ChatAdminRights'),
  };
}

const SESSION = 'S3CR3T-SESSION-STRING-never-print';

function fakeGram(log: any[], behaviour: { authorized?: boolean; failBot?: string } = {}) {
  class FakeClient {
    session = { save: () => SESSION };
    constructor(
      public s: any,
      public apiId: number,
      public apiHash: string,
      public opts: any,
    ) {
      log.push({ op: 'new', apiId, session: s.s, opts });
    }
    async connect() {
      log.push({ op: 'connect' });
    }
    async disconnect() {
      log.push({ op: 'disconnect' });
    }
    async checkAuthorization() {
      return behaviour.authorized !== false;
    }
    async getMe() {
      return { id: 42, username: 'owner' };
    }
    async getInputEntity(ref: string) {
      if (ref === `@${behaviour.failBot}`) throw Object.assign(new Error('A wait of 30 seconds is required (caused by FLOOD_WAIT)'), { errorMessage: 'FLOOD', seconds: 30 });
      return { user: ref };
    }
    async start(p: any) {
      log.push({ op: 'start', phone: await p.phoneNumber(), code: await p.phoneCode(), password: await p.password('hint') });
    }
    async invoke(req: any) {
      log.push({ op: 'invoke', name: req.className, req });
      switch (req.className) {
        case 'channels.CreateChannel':
          return { chats: [{ className: 'Channel', id: { toString: () => '5550001' }, accessHash: 'h', megagroup: true }] };
        case 'messages.ExportChatInvite':
          return { link: 'https://t.me/+invite' };
        default:
          return true;
      }
    }
  }
  return { TelegramClient: FakeClient as any, StringSession: class { constructor(public s: string) {} } as any, Api, Logger: class { constructor(public level: string) {} } as any };
}

test('real-group client: megagroup, bots invited and promoted, invite link, Bot API chat id; failures reported, not thrown', async () => {
  const log: any[] = [];
  const c = new GramUserClient({ apiId: 1, apiHash: 'x', session: SESSION, savedAt: 't' }, { useWSS: true }, async () => fakeGram(log, { failBot: 'bad_bot' }));
  const r = await c.createGroup('支付重構', 'about', ['main_bot', 'bad_bot']);
  assert.equal(r.chatId, -1005550001);
  assert.equal(r.inviteLink, 'https://t.me/+invite');
  assert.deepEqual(r.failures, [{ bot: 'bad_bot', error: 'Telegram 限流（flood wait），請 30 秒後再試' }]);
  const names = log.filter((l) => l.op === 'invoke').map((l) => l.name);
  assert.deepEqual(names, ['channels.CreateChannel', 'channels.InviteToChannel', 'channels.EditAdmin', 'messages.ExportChatInvite']);
  const create = log.find((l) => l.name === 'channels.CreateChannel').req;
  assert.equal(create.megagroup, true);
  assert.equal(create.title, '支付重構');
  const admin = log.find((l) => l.name === 'channels.EditAdmin').req;
  assert.equal(admin.adminRights.changeInfo, true);
  assert.equal(admin.adminRights.manageTopics, true);
  assert.equal(admin.adminRights.addAdmins, false);
  assert.deepEqual(admin.userId, { user: '@main_bot' });
  assert.equal(log[0].opts.useWSS, true);
  assert.equal(log[0].opts.floodSleepThreshold, 10);
  assert.equal(log.at(-1).op, 'disconnect');
  assert.ok(BOT_ADMIN_RIGHTS.other);

  const log2: any[] = [];
  const expired = new GramUserClient({ apiId: 1, apiHash: 'x', session: SESSION, savedAt: 't' }, {}, async () => fakeGram(log2, { authorized: false }));
  await assert.rejects(expired.createGroup('t', 'a', []), /tgmux group login/);
  assert.equal(log2.filter((l) => l.op === 'invoke').length, 0);
  assert.match(describeMtprotoError({ errorMessage: 'CHANNELS_TOO_MUCH' }), /上限/);
});

test('tgmux group login/status/logout: session stored encrypted, never printed; logout revokes and deletes', async () => {
  const store = new SecretStore(home);
  const log: any[] = [];
  const load = async () => fakeGram(log);
  const answers = ['12345', '+886900000000', '11111'];
  const io = { ask: async () => answers.shift()!, hidden: async (q: string) => (q.startsWith('api_hash') ? '0123456789abcdef0123456789abcdef' : 'pw'), log: () => {} };
  const out: string[] = [];
  const orig = { log: console.log, error: console.error };
  console.log = (...a: any[]) => void out.push(a.join(' '));
  console.error = (...a: any[]) => void out.push(a.join(' '));
  try {
    assert.equal(await groupCmd(['login'], { store, load, io }), 0);
    assert.equal(await groupCmd(['login'], { store, load, io }), 1, 'refuses to overwrite without --force');
    assert.equal(await groupCmd(['status'], { store, load }), 0);
  } finally {
    console.log = orig.log;
    console.error = orig.error;
  }
  const s = loadUserSession(store)!;
  assert.equal(s.session, SESSION);
  assert.equal(s.apiId, 12345);
  assert.equal(s.username, 'owner');
  assert.deepEqual(log.find((l) => l.op === 'start'), { op: 'start', phone: '+886900000000', code: '11111', password: 'pw' });
  const disk = fs.readFileSync(path.join(home, 'secrets.json'), 'utf8');
  assert.ok(disk.includes(USER_SESSION_SECRET));
  assert.ok(!disk.includes(SESSION) && !disk.includes('0123456789abcdef0123456789abcdef'), 'encrypted at rest');
  assert.ok(!out.join('\n').includes(SESSION), 'never printed');
  assert.match(out.join('\n'), /已登入 @owner/);
  assert.equal(fs.statSync(path.join(home, 'secrets.json')).mode & 0o777, 0o600);
  const audit = fs.readdirSync(path.join(home, 'audit')).map((f) => fs.readFileSync(path.join(home, 'audit', f), 'utf8')).join('');
  assert.match(audit, /group\.login/);
  assert.ok(!audit.includes(SESSION));

  console.log = () => {};
  try {
    assert.equal(await groupCmd(['logout'], { store, load }), 0);
  } finally {
    console.log = orig.log;
  }
  assert.ok(log.some((l) => l.name === 'auth.LogOut'));
  assert.equal(store.has(USER_SESSION_SECRET), false);

  // Bad api_hash is refused before any connection.
  const n = log.length;
  await assert.rejects(loginInteractive({ ask: async () => '1', hidden: async () => 'nothex', log: () => {} }, {}, load), /32 個十六進位/);
  assert.equal(log.length, n);
});

test('doctor: /g workspace and real-group checks', async () => {
  const store = new SecretStore(fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-gdoc-')));
  const base: any = { allowedUsers: [], admins: [], agents: {} };
  let c = await groupChecks(base, { store, offline: true });
  assert.equal(c[0].status, 'info');
  assert.match(c[0].hint!, /\/workspace/);
  const probe = async (_t: string, id: number) => (id === -1001 ? { ok: true, title: 'WS', isForum: true, canManageTopics: false } : { ok: true, title: 'OK', isForum: true, canManageTopics: true });
  c = await groupChecks({ ...base, group: { workspaceChatId: -1001 } }, { store, token: 't', probe });
  assert.equal(c[0].status, 'fail');
  assert.match(c[0].detail!, /管理話題/);
  c = await groupChecks({ ...base, group: { workspaceChatId: -1002, backend: 'mtproto' } }, { store, token: 't', probe, gram: async () => ({}) });
  assert.equal(c[0].status, 'ok');
  assert.deepEqual(c.slice(1).map((x) => [x.title, x.status]), [['/g 真群組帳號', 'fail']]);
});

// ---------------------------------------------------------------- tg.ts hooks (fake Bot API)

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
          return reply({ message_id: calls.length, date: 0, chat: { id: json.chat_id, type: 'supergroup' }, text: json.text });
        case 'createForumTopic':
          return reply({ message_thread_id: 77, name: json.name, icon_color: json.icon_color });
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

test('telegram: command meta (raw text, quote), addressed hook for bound chats, route hook, service rename, api in onReady, menu', async () => {
  const { runTelegram } = await import('../src/tg.ts');
  const inbound: any[] = [];
  const routed: any[] = [];
  const metas: any[] = [];
  let api: any;
  const fakeManager: any = { hasSession: () => false, onMessage: async (m: any) => void inbound.push(m), command: async () => undefined, onButton: async () => '', localeFor: () => 'zh-TW' };
  const cfg: any = { allowedUsers: [7], admins: [7], agents: {}, defaultAgent: 'x' };
  const stop = await runTelegram(cfg, '555:XYZ', () => fakeManager, {
    lifecycle: false,
    commands: { g: async (_t, arg, _u, meta) => (metas.push({ arg, meta }), '') },
    addressed: (t) => t.chatId === -100777,
    route: (m) => (routed.push(m), m.text === 'consume me' || m.serviceTitle !== undefined),
    onReady: (info) => (api = info.api),
  });
  try {
    const u = { id: 7, is_bot: false, first_name: 'Ann' };
    const forum = { id: -100, type: 'supergroup', title: 'F', is_forum: true };
    push({ message_id: 10, chat: forum, from: u, text: '/g@bot555 --start 修 bug', reply_to_message: { message_id: 9, chat: forum, date: 0, text: '原始需求', from: { id: 8, is_bot: false, first_name: 'B' } } });
    push({ message_id: 11, chat: { id: -100777, type: 'supergroup', title: 'G' }, from: u, text: 'no mention needed' });
    push({ message_id: 12, chat: { id: -100888, type: 'supergroup', title: 'H' }, from: u, text: 'ignored: not addressed' });
    push({ message_id: 13, chat: { id: 7, type: 'private' }, from: u, text: 'consume me' });
    push({ message_id: 14, chat: { id: -100777, type: 'supergroup', title: 'G' }, from: u, new_chat_title: '新名字' });
    await until(() => metas.length === 1 && inbound.length === 1 && routed.length === 3);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(metas[0].arg, '--start 修 bug');
    assert.equal(metas[0].meta.rawText, '/g@bot555 --start 修 bug');
    assert.equal(metas[0].meta.isForum, true);
    assert.equal(metas[0].meta.chatTitle, 'F');
    assert.equal(metas[0].meta.fromName, 'Ann');
    assert.deepEqual(metas[0].meta.replyTo, { messageId: 9, text: '原始需求', hasMedia: false, fromBot: false });
    assert.deepEqual(inbound.map((m) => m.text), ['no mention needed']);
    assert.equal(routed.find((r) => r.messageId === 14).serviceTitle, '新名字');
    assert.ok(!calls.some((c) => c.method === 'sendMessage' && c.body.text === ''), "'' replies are not sent");
    const cmds = calls.find((c) => c.method === 'setMyCommands')!.body.commands.map((c: any) => c.command);
    for (const k of ['g', 't', 'tw', 'reply_mode']) assert.ok(cmds.includes(k), k);
    const t = await api.createForumTopic(-100, 'x', { icon_color: 0x6fb9f0 });
    assert.equal(t.message_thread_id, 77);
  } finally {
    await stop();
  }
});

test('real-group client: channel kept for /dismiss delete; teleproto-style WebSocketTransport replaces useWSS', async () => {
  const log: any[] = [];
  class WebSocketTransport {
    kind = 'wss';
  }
  const mod = () => ({ ...fakeGram(log), WebSocketTransport: WebSocketTransport as any, name: 'teleproto' });
  const c = new GramUserClient({ apiId: 1, apiHash: 'x', session: SESSION, savedAt: 't' }, { useWSS: true }, async () => mod());
  const r = await c.createGroup('t', 'a', []);
  assert.deepEqual(r.channel, { id: '5550001', accessHash: 'h' });
  assert.equal(log[0].opts.useWSS, undefined);
  assert.equal(log[0].opts.transport?.kind, 'wss');
  if (Api.channels.DeleteChannel) {
    log.length = 0;
    await c.deleteGroup({ id: '5550001', accessHash: '77' });
    const del = log.find((l) => l.name === 'channels.DeleteChannel');
    assert.ok(del, JSON.stringify(log.map((l) => l.op)));
    assert.equal(String(del.req.channel.channelId), '5550001');
    assert.equal(String(del.req.channel.accessHash), '77');
    assert.equal(log.at(-1).op, 'disconnect');
  }
});
