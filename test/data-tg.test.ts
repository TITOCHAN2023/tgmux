import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

// Telegram-side data features against a fake Bot API: quoted messages, edited_message, callback hooks.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-datatg-'));
process.env.TGMUX_HOME = home;
const { setAuditDir } = await import('../src/audit.ts');
setAuditDir(path.join(home, 'audit'));

let server: http.Server;
const calls: { method: string; body: any }[] = [];
let queue: any[] = [];
let updateId = 1;
const push = (u: any) => queue.push({ update_id: updateId++, ...u });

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
      const reply = (result: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      };
      if (m[2] === 'getMe') return reply({ id: 555, is_bot: true, first_name: 'b', username: 'bot555' });
      if (m[2] === 'getUpdates') {
        const q = queue;
        queue = [];
        return q.length ? reply(q) : setTimeout(() => reply([]), 50);
      }
      if (m[2] === 'sendMessage') return reply({ message_id: calls.length, date: 0, chat: { id: json.chat_id, type: 'supergroup' }, text: json.text });
      return reply(true);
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

test('telegram: quoted messages reach the prompt and the record; edits are recorded; callback hooks route by prefix', async () => {
  const { runTelegram } = await import('../src/tg.ts');
  const prompts: any[] = [];
  const inbound: any[] = [];
  const cbs: any[] = [];
  const cmds: string[] = [];
  const fakeManager: any = { hasSession: () => false, onMessage: async (m: any) => void prompts.push(m), command: async () => undefined, onButton: async () => 'mgr', localeFor: () => 'zh-TW' };
  const stop = await runTelegram({ allowedUsers: [7], agents: {}, defaultAgent: 'x' } as any, '555:AAA', () => fakeManager, {
    bot: { name: 'main' },
    onInbound: (m) => inbound.push(m),
    callbacks: { sch: async (data, uid) => (cbs.push({ data, uid }), '已認領') },
    commands: {
      context_sharing: async (_t, arg) => (cmds.push(`cs:${arg}`), ''),
      reply: async (_t, arg) => (cmds.push(`reply:${arg}`), 'ok'),
    },
    lifecycle: false,
  });
  try {
    const group = { id: -100, type: 'supergroup', title: 'g' };
    const date = Math.floor(Date.now() / 1000);
    push({ message: { message_id: 20, date, chat: group, from: { id: 7, is_bot: false, first_name: 'Ann' }, text: '@bot555 what does this mean?', reply_to_message: { message_id: 19, date, chat: group, from: { id: 8, is_bot: false, first_name: 'Bob' }, text: 'ERR_CONN_RESET at 3am' } } });
    await until(() => prompts.length === 1);
    assert.match(prompts[0].text, /^\[使用者引用了訊息 #19（Bob）：「ERR_CONN_RESET at 3am」\]\nwhat does this mean\?$/);
    await until(() => inbound.length === 1);
    assert.deepEqual(inbound[0].replyTo, { messageId: 19, text: 'ERR_CONN_RESET at 3am', from: 'Bob' });
    // An edit is recorded as a newer revision (no new prompt).
    push({ edited_message: { message_id: 20, date, edit_date: date + 30, chat: group, from: { id: 7, is_bot: false, first_name: 'Ann' }, text: '@bot555 what does this error mean?' } });
    await until(() => inbound.length === 2);
    assert.equal(inbound[1].editedAt, (date + 30) * 1000);
    assert.match(inbound[1].text, /error mean/);
    assert.equal(prompts.length, 1);
    // Callback with a hook prefix goes to the hook (with the clicker's id), others to the manager.
    push({ callback_query: { id: 'q1', from: { id: 7, is_bot: false, first_name: 'Ann' }, chat_instance: 'x', data: 'sch:claim:abcd1234' } });
    await until(() => cbs.length === 1);
    assert.deepEqual(cbs[0], { data: 'sch:claim:abcd1234', uid: 7 });
    await until(() => calls.some((c) => c.method === 'answerCallbackQuery' && c.body.text === '已認領'));
    // `/context-sharing on` reaches the context_sharing hook; `/reply-mode` keeps group's reply + "-mode" path.
    push({ message: { message_id: 30, date, chat: group, from: { id: 7, is_bot: false, first_name: 'Ann' }, text: '/context-sharing on' } });
    push({ message: { message_id: 31, date, chat: { id: 7, type: 'private', first_name: 'Ann' }, from: { id: 7, is_bot: false, first_name: 'Ann' }, text: '/reply-mode topic' } });
    await until(() => cmds.length === 2);
    assert.deepEqual(cmds, ['cs:on', 'reply:-mode topic']);
    assert.equal(prompts.length, 1);
    // allowed_updates asks for edits.
    const gu = calls.find((c) => c.method === 'getUpdates');
    assert.ok(gu?.body.allowed_updates?.includes('edited_message'));
  } finally {
    await stop();
  }
});
