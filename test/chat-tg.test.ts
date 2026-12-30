/**
 * Chat features through tg.ts against a fake Bot API: request card → approve → re-delivery,
 * whole-chat grant, guest command guard, mention modes, blocked users, menu, welcome DM.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-chattg-'));
process.env.TGMUX_HOME = home;
const { paths } = await import('../src/config.ts');
const { Store } = await import('../src/store.ts');
const { ChatFeatures } = await import('../src/chatcmd/features.ts');

let server: http.Server;
const calls: { method: string; body: any }[] = [];
let queue: any[] = [];
let updateId = 1;
const now = () => Math.floor(Date.now() / 1000);
const push = (message: any) => queue.push({ update_id: updateId++, message: { date: now(), ...message } });
const pushUpdate = (u: any) => queue.push({ update_id: updateId++, ...u });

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
          return reply({ id: 555, is_bot: true, first_name: 'b', username: 'bot555', can_read_all_group_messages: true });
        case 'getUpdates': {
          const q = queue;
          queue = [];
          return q.length ? reply(q) : setTimeout(() => reply([]), 50);
        }
        case 'sendMessage':
          return reply({ message_id: 1000 + calls.length, date: 0, chat: { id: json.chat_id, type: 'private' }, text: json.text });
        case 'getChatMemberCount':
          return reply(5);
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
const sent = (re: RegExp, chatId?: number) => calls.find((c) => c.method === 'sendMessage' && re.test(c.body.text) && (chatId === undefined || c.body.chat_id === chatId));

test('telegram: guests, request cards, mention modes, blocked users, menu, welcome DM', async () => {
  fs.writeFileSync(paths.config, JSON.stringify({ allowedUsers: [7], admins: [7] }), { mode: 0o600 });
  const { runTelegram } = await import('../src/tg.ts');
  const inbound: any[] = [];
  const commands: string[] = [];
  const pressed: string[] = [];
  const fakeManager: any = {
    hasSession: () => false,
    sessionOf: () => undefined,
    isBusy: () => false,
    onMessage: async (m: any) => void inbound.push(m),
    command: async (_t: any, c: string) => (commands.push(c), c === 'cd' ? 'cd done' : undefined),
    onButton: async (d: string) => (pressed.push(d), 'done'),
    listSessions: () => [],
    closeById: async () => false,
    agentFor: () => 'x',
    cwdFor: () => home,
    setChatHooks: () => {},
  };
  const cfg: any = { allowedUsers: [7], admins: [7], agents: {}, defaultAgent: 'x', defaultCwd: home, bots: [{ name: 'main', blockedUsers: [11] }] };
  const store = new Store(path.join(home, 'state.json'));
  let realTx: any;
  const tx: any = new Proxy({}, { get: (_o, p) => (...a: any[]) => realTx[p](...a) });
  const f = new ChatFeatures({ cfg, store, manager: fakeManager, tx, home });
  const stop = await runTelegram(
    cfg,
    '555:XYZ',
    (t) => ((realTx = t), fakeManager),
    {
      lifecycle: false,
      bot: { name: 'main', allowedUsers: [7] },
      commands: { dash: async () => 'dash' },
      chat: f.tgHooks('main'),
      buttonOwner: (d) => (d === 'stop:other' ? { bot: 'b2', chatId: -100 } : d === 'stop:mine' ? { bot: 'main', chatId: -5 } : f.buttonOwner(d)),
      onReady: (info) => info.api && f.registerBot('main', info.api as any, { id: info.id, username: info.username, canReadAll: info.canReadAll }),
    },
  );
  try {
    const group = { id: -100, type: 'supergroup', title: 'g' };
    const u = (id: number, username?: string) => ({ id, is_bot: false, first_name: `u${id}`, ...(username ? { username } : {}) });

    // menu: chat commands and /dash
    await until(() => calls.some((c) => c.method === 'setMyCommands'));
    const menu = calls.find((c) => c.method === 'setMyCommands')!.body.commands.map((c: any) => c.command);
    for (const c of ['dash', 'grant', 'model', 'repo', 'mention_mode']) assert.ok(menu.includes(c), c);

    // 1. a stranger @s the bot → request card in the group; the admin approves; the message is re-delivered
    push({ message_id: 1, chat: group, from: u(9, 'nine'), text: '@bot555 幫我看看', entities: [{ type: 'mention', offset: 0, length: 7 }] });
    await until(() => !!sent(/對話申請/, -100));
    assert.equal(inbound.length, 0);
    const card = sent(/對話申請/, -100)!;
    const ok = card.body.reply_markup.inline_keyboard.flat().find((b: any) => /授權本群對話/.test(b.text));
    // a guest cannot press it
    pushUpdate({ callback_query: { id: 'c1', from: u(9), chat_instance: 'x', data: ok.callback_data, message: { message_id: 1001, date: now(), chat: group } } });
    await until(() => calls.some((c) => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'c1'));
    assert.match(calls.find((c) => c.body.callback_query_id === 'c1')!.body.text, /管理者能處理授權/);
    pushUpdate({ callback_query: { id: 'c2', from: u(7), chat_instance: 'x', data: ok.callback_data, message: { message_id: 1001, date: now(), chat: group } } });
    await until(() => inbound.length === 1);
    assert.equal(inbound[0].text, '幫我看看');
    assert.equal(inbound[0].fromId, 9);
    // 1b. clients can send any button data: a session of another bot stays out of reach, one of this bot is not
    const press = async (id: string, from: any, data: string) => {
      pushUpdate({ callback_query: { id, from, chat_instance: 'x', data, message: { message_id: 1001, date: now(), chat: group } } });
      await until(() => calls.some((c) => c.method === 'answerCallbackQuery' && c.body.callback_query_id === id));
      return calls.find((c) => c.body.callback_query_id === id)!.body.text;
    };
    assert.equal(await press('c3', u(7), 'stop:other'), '未授權');
    assert.equal(await press('c4', u(7), 'stop:mine'), 'done');
    assert.equal(await press('c5', u(9), 'aq:x:o0'), 'done');
    assert.equal(await press('c6', u(9), 'stop:mine'), '未授權');
    assert.deepEqual(pressed, ['stop:mine', 'aq:x:o0']);
    // 2. now the guest talks directly (quota counted), but may not operate
    push({ message_id: 2, chat: group, from: u(9), text: '@bot555 再一個', entities: [{ type: 'mention', offset: 0, length: 7 }] });
    await until(() => inbound.length === 2);
    push({ message_id: 3, chat: group, from: u(9), text: '/cd /tmp' });
    await until(() => !!sent(/需要操作權/, -100));
    assert.ok(!commands.includes('cd'));
    // 3. the admin opens the whole group; another user talks
    push({ message_id: 4, chat: group, from: u(7), text: '/grant' });
    await until(() => !!sent(/已放開整個群組/, -100));
    push({ message_id: 5, chat: group, from: u(10), text: '@bot555 hello', entities: [{ type: 'mention', offset: 0, length: 7 }] });
    await until(() => inbound.length === 3);
    // 4. blocked users are dropped silently
    push({ message_id: 6, chat: group, from: u(11), text: '@bot555 hello', entities: [{ type: 'mention', offset: 0, length: 7 }] });
    // 5. mention modes: never answers unaddressed messages; ambient yields to @others
    push({ message_id: 7, chat: group, from: u(7), text: '/mention-mode never' });
    await until(() => !!sent(/never/, -100));
    push({ message_id: 8, chat: group, from: u(7), text: 'no mention here' });
    await until(() => inbound.length === 4);
    assert.equal(inbound[3].text, 'no mention here');
    push({ message_id: 9, chat: group, from: u(7), text: '/mention_mode ambient' });
    await until(() => !!sent(/ambient/, -100));
    push({ message_id: 10, chat: group, from: u(7), text: '@someone over to you', entities: [{ type: 'mention', offset: 0, length: 8 }] });
    push({ message_id: 11, chat: group, from: u(7), text: 'and this is for the bot' });
    await until(() => inbound.length === 5);
    assert.equal(inbound[4].text, 'and this is for the bot', 'the @someone message was skipped (and u11 never got through)');
    // 6. joined a group → welcome DM to the operator who added it
    pushUpdate({
      my_chat_member: {
        chat: { id: -200, type: 'supergroup', title: 'new' },
        from: u(7),
        date: now(),
        old_chat_member: { status: 'left', user: { id: 555, is_bot: true, first_name: 'b' } },
        new_chat_member: { status: 'member', user: { id: 555, is_bot: true, first_name: 'b' } },
      },
    });
    await until(() => !!sent(/我已加入/, 7));
    // 7. /revoke all closes the group again
    push({ message_id: 12, chat: group, from: u(7), text: '/revoke' });
    await until(() => !!sent(/已收回整群授權/, -100));
  } finally {
    await stop();
    f.stop();
  }
});
