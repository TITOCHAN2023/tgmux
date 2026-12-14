import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setAuditDir } from '../src/audit.ts';
import { BotHub, BotRouter, formatBots, resolveBots } from '../src/bots.ts';
import { keyOf, setPrimaryBot, Store, type Target } from '../src/store.ts';
import { withLocale } from '../src/i18n/index.ts';
import type { Transport } from '../src/transport.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-bots-'));
setAuditDir(tmp());

class MemTx implements Transport {
  sent: { t: Target; html: string }[] = [];
  async send(t: Target, html: string) {
    this.sent.push({ t, html });
    return this.sent.length;
  }
  async edit() {}
  async sendFile() {}
  async typing() {}
  async react() {}
}

test('resolveBots: single-bot default and validation', () => {
  assert.deepEqual(resolveBots({}).map((b) => [b.name, b.tokenSecret, b.primary]), [['main', 'bot-token', true]]);
  const bs = resolveBots({ bots: [{ name: 'Claude' }, { name: 'codex', defaultAgent: 'codex' }, { name: 'x', tokenSecret: 'tok-x' }] });
  assert.deepEqual(bs.map((b) => [b.name, b.tokenSecret, b.primary]), [['claude', 'bot-token', true], ['codex', 'bot-token-codex', false], ['x', 'tok-x', false]]);
  assert.throws(() => resolveBots({ bots: [{ name: 'a' }, { name: 'A' }] }), /duplicate/);
  assert.throws(() => resolveBots({ bots: [{ name: 'bad name' }] }), /must be/);
});

test('store: legacy single-bot keys migrate to the primary bot; bots get separate sessions', () => {
  const dir = tmp();
  const file = path.join(dir, 'state.json');
  const legacy = {
    sessions: { s1: { id: 's1', key: '100:0', target: { chatId: 100 }, cwd: '/', agent: 'fake', secret: 'x', status: 'active', createdAt: 1, updatedAt: 1 } },
    active: { '100:0': 's1' },
    prefs: { '100:0': { cwd: '/tmp' } },
    chats: { '100': { cot: false } },
    v: 2,
  };
  fs.writeFileSync(file, JSON.stringify(legacy));
  setPrimaryBot('claude');
  try {
    const st = new Store(file);
    const a: Target = { chatId: 100 };
    assert.equal(keyOf(a), 'claude/100:0');
    assert.equal(st.activeFor(keyOf(a))?.id, 's1');
    assert.equal(st.get('s1')!.target.bot, 'claude');
    assert.equal(st.prefs('claude/100:0').cwd, '/tmp');
    assert.equal(st.chatSettings(100).cot, false);
    assert.equal(st.chatSettings(100, 'codex').cot, undefined);
    assert.equal(st.listForChat(100).length, 1);
    assert.equal(st.listForChat(100, 'codex').length, 0);
    // In-memory only until the daemon writes.
    assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).active['100:0']);
    // A second bot in the same chat has its own session.
    const b: Target = { chatId: 100, bot: 'codex' };
    assert.equal(st.activeFor(keyOf(b)), undefined);
    const rb = st.create(b, '/', 'fake');
    assert.equal(st.activeFor(keyOf(b))?.id, rb.id);
    assert.equal(st.activeFor(keyOf(a))?.id, 's1');
    st.flush();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(saved.active).sort(), ['claude/100:0', 'codex/100:0']);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    setPrimaryBot('main');
  }
});

test('router: picks the transport by target.bot (default = primary)', async () => {
  const a = new MemTx();
  const b = new MemTx();
  const r = new BotRouter();
  r.add('main', a);
  r.add('codex', b);
  await r.send({ chatId: 1 }, 'to main');
  await r.send({ chatId: 1, bot: 'codex' }, 'to codex');
  assert.equal(a.sent.length, 1);
  assert.equal(b.sent[0].html, 'to codex');
  assert.throws(() => r.of({ chatId: 1, bot: 'nope' }), /not running/);
});

function hubWith(canPostB: boolean | undefined) {
  const tx = new MemTx();
  const delivered: { t: Target; text: string }[] = [];
  let now = 1_000_000;
  const specs = resolveBots({ bots: [{ name: 'claude' }, { name: 'codex', defaultAgent: 'codex' }, { name: 'idle' }] });
  const hub = new BotHub(specs, { tx, deliver: async (t, text) => void delivered.push({ t, text }), now: () => now });
  hub.register({ spec: specs[0], id: 111, username: 'claude_bot', canPost: async () => true });
  hub.register({ spec: specs[1], id: 222, username: 'codex_bot', canPost: async () => canPostB });
  return { hub, tx, delivered, tick: (ms: number) => (now += ms) };
}

const session = (bot: string, threadId?: number) =>
  ({ id: 'sess', key: '', target: { chatId: -100, threadId, bot }, cwd: '/', agent: 'fake', secret: 's', status: 'active', createdAt: 0, updatedAt: 0 }) as any;

test('bots list: membership in this chat, self marker, ownIds', async () => {
  const { hub } = hubWith(false);
  const rows = await hub.list({ chatId: -100, bot: 'claude' });
  assert.deepEqual(rows.map((r) => [r.name, r.self, r.inChat]), [['claude', true, true], ['codex', false, false], ['idle', false, undefined]]);
  assert.match(formatBots(rows), /codex  @codex_bot  agent=codex  （不在此聊天室）/);
  assert.deepEqual([...hub.ownIds()].sort(), [111, 222]);
  assert.equal(hub.find('@Codex_Bot')?.spec.name, 'codex');
  assert.equal(hub.find('222')?.spec.name, 'codex');
});

test('handoff: visible message from the sender bot + in-process delivery to the target bot, same topic', async () => {
  const { hub, tx, delivered } = hubWith(true);
  const r = await hub.handoff(session('claude', 42), 'codex', '請 review **PR #1**');
  assert.deepEqual(r, { bot: 'codex', username: 'codex_bot' });
  assert.equal(tx.sent.length, 1);
  assert.deepEqual(tx.sent[0].t, { chatId: -100, threadId: 42, bot: 'claude' });
  assert.match(tx.sent[0].html, /交接給 @codex_bot/);
  assert.deepEqual(delivered[0].t, { chatId: -100, threadId: 42, bot: 'codex' });
  assert.match(delivered[0].text, /來自 @claude_bot（bot）的交接[\s\S]*PR #1/);
});

test('handoff: refuses self, unknown, absent bots, empty text, and ping-pong floods', async () => {
  const { hub, tick } = hubWith(true);
  await assert.rejects(hub.handoff(session('claude'), 'claude', 'x'), /自己/);
  await assert.rejects(hub.handoff(session('claude'), 'ghost', 'x'), /找不到/);
  await assert.rejects(hub.handoff(session('claude'), 'codex', '  '), /空的/);
  for (let i = 0; i < 12; i++) await hub.handoff(session(i % 2 ? 'codex' : 'claude'), i % 2 ? 'claude' : 'codex', `round ${i}`);
  await assert.rejects(hub.handoff(session('claude'), 'codex', 'again'), /太多次/);
  tick(11 * 60e3);
  await hub.handoff(session('claude'), 'codex', 'later');
  const absent = hubWith(false);
  await assert.rejects(absent.hub.handoff(session('claude'), 'codex', 'x'), /不在這個聊天室/);
});

// ---------------------------------------------------------------- Telegram, against a fake Bot API server

interface Call {
  token: string;
  method: string;
  body: any;
}

let server: http.Server;
const calls: Call[] = [];
const queues = new Map<string, any[]>();
let updateId = 1;

function push(token: string, message: any) {
  const q = queues.get(token) ?? [];
  q.push({ update_id: updateId++, message: { date: Math.floor(Date.now() / 1000), ...message } });
  queues.set(token, q);
}

before(async () => {
  // The fake API is local; never go through a proxy from the environment.
  for (const k of ['TGMUX_PROXY', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'HTTP_PROXY', 'http_proxy']) delete process.env[k];
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const m = /^\/bot([^/]+)\/(\w+)/.exec(req.url || '');
      if (!m) return res.writeHead(404).end();
      const [, token, method] = m;
      const json = body ? JSON.parse(body) : {};
      calls.push({ token, method, body: json });
      const reply = (result: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      };
      const id = Number(token.split(':')[0]);
      switch (method) {
        case 'getMe':
          return reply({ id, is_bot: true, first_name: `b${id}`, username: `bot${id}` });
        case 'getUpdates': {
          const q = queues.get(token) ?? [];
          queues.set(token, []);
          if (q.length) return reply(q);
          return setTimeout(() => reply([]), 50);
        }
        case 'sendMessage':
          return reply({ message_id: calls.length, date: 0, chat: { id: json.chat_id, type: 'supergroup' }, text: json.text });
        case 'getChat':
          if (json.chat_id === -999) {
            res.writeHead(400, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }));
          }
          return reply({ id: json.chat_id, type: 'supergroup' });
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

async function until(cond: () => boolean, ms = 3000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('telegram: two bots in one process — per-bot targets, own-bot messages ignored, /schedule hook, membership probe', async () => {
  const { runTelegram } = await import('../src/tg.ts');
  const inbound: any[] = [];
  const fakeManager: any = {
    hasSession: () => false,
    onMessage: async (m: any) => void inbound.push(m),
    command: async () => undefined,
    onButton: async () => '',
    localeFor: () => 'zh-TW',
  };
  const cfg: any = { allowedUsers: [7], agents: {}, defaultAgent: 'x' };
  const router = new BotRouter();
  const ready: Record<string, any> = {};
  const scheduleCalls: any[] = [];
  const own = () => new Set([111, 222]);
  const stops: (() => Promise<void>)[] = [];
  for (const [name, token, extra] of [
    ['claude', '111:AAA', { allowedBots: [] }],
    ['codex', '222:BBB', { allowedBots: [333], allowedUsers: [7, 8] }],
  ] as const) {
    stops.push(
      await runTelegram(cfg, token, (tx) => (router.add(name, tx), fakeManager), {
        bot: { name, ...extra, ownIds: own },
        commands: { schedule: async (t, arg, uid) => (scheduleCalls.push({ t, arg, uid }), 'ok-schedule') },
        onReady: (info) => (ready[name] = info),
        lifecycle: false,
      }),
    );
  }
  try {
    assert.equal(ready.codex.id, 222);
    assert.equal(ready.codex.username, 'bot222');
    assert.equal(await ready.claude.canPost(-100), true);
    assert.equal(await ready.claude.canPost(-999), false);

    const group = { id: -100, type: 'supergroup', title: 'g', is_forum: true };
    // A user talks to codex in a topic.
    push('222:BBB', { message_id: 1, chat: group, from: { id: 8, is_bot: false, first_name: 'u' }, text: '@bot222 hello', is_topic_message: true, message_thread_id: 5 });
    // codex's own sibling bot (claude, id 111) posts a hand-off: ignored by the update path (delivered in-process instead).
    push('222:BBB', { message_id: 2, chat: group, from: { id: 111, is_bot: true, first_name: 'c' }, text: '@bot222 handoff' });
    // A foreign bot listed in allowedBots (cross-daemon, Bot API 10.0) is accepted when it addresses codex.
    push('222:BBB', { message_id: 3, chat: group, from: { id: 333, is_bot: true, first_name: 'f' }, text: '@bot222 from afar' });
    // An unlisted bot is ignored.
    push('222:BBB', { message_id: 4, chat: group, from: { id: 444, is_bot: true, first_name: 'z' }, text: '@bot222 spam' });
    // user 8 is allowed for codex only, not for claude.
    push('111:AAA', { message_id: 5, chat: { id: 8, type: 'private', first_name: 'u' }, from: { id: 8, is_bot: false, first_name: 'u' }, text: 'hi claude' });
    // /schedule goes to the command hook with the bot-scoped target.
    push('111:AAA', { message_id: 6, chat: group, from: { id: 7, is_bot: false, first_name: 'u' }, text: '/schedule@bot111 每天9:00 report' });

    await until(() => inbound.length >= 2 && scheduleCalls.length >= 1 && calls.some((c) => c.method === 'sendMessage' && c.body.chat_id === 8));
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(
      inbound.map((m) => [JSON.parse(JSON.stringify(m.target)), m.text]),
      [
        [{ chatId: -100, threadId: 5, bot: 'codex' }, 'hello'],
        [{ chatId: -100, bot: 'codex' }, 'from afar'],
      ],
    );
    assert.deepEqual(JSON.parse(JSON.stringify(scheduleCalls[0])), { t: { chatId: -100, bot: 'claude' }, arg: '每天9:00 report', uid: 7 });
    const refused = calls.find((c) => c.token === '111:AAA' && c.method === 'sendMessage' && c.body.chat_id === 8);
    assert.match(refused!.body.text, /未授權/);
    assert.ok(calls.some((c) => c.token === '111:AAA' && c.method === 'sendMessage' && c.body.text === 'ok-schedule'));
    const cmds = calls.find((c) => c.method === 'setMyCommands')!.body.commands.map((c: any) => c.command);
    assert.ok(cmds.includes('schedule'));
  } finally {
    for (const s of stops) await s();
  }
});

test('formatBots in English', () => {
  const rows = [
    { name: 'main', username: 'a_bot', primary: true, self: true, inChat: true, capabilities: ['code'] },
    { name: 'far', remote: true, online: false, machine: 'm2' },
  ] as any;
  const out = withLocale('en', () => formatBots(rows));
  assert.match(out, /main  @a_bot  capabilities: code  \(you, primary bot, in this chat\)/);
  assert.match(out, /Other machines/);
  assert.match(out, /\[m2\] far  \(offline\)/);
  assert.doesNotMatch(out, /[\u4e00-\u9fff]/);
  assert.equal(withLocale('en', () => formatBots([])), 'No bots');
});
