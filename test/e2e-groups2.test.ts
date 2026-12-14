/**
 * End to end, /g round 2 on the fake Bot API: the request_chat backend (reply keyboard →
 * chat_shared → whole-group session), --tag / --card / --role-profile, /invite all, /dismiss for
 * topics and real groups, cancelling a picker, and the dashboard "create group" API.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { E2E, OWNER, sleep, waitFor } from './fixtures/e2e.ts';

const e = new E2E('groups2');
const G = -100210; // forum supergroup (topic backend)
const PLAIN = -100310; // where /g --space group is sent
const NEWG = -100990001; // the group the user "creates" in Telegram's picker
const NEWG2 = -100990002;
const GUEST = 905; // wrote in PLAIN, never an operator

const keyboards = () => e.tg.calls.filter((c) => c.method === 'sendMessage' && Number(c.body.chat_id) === OWNER && rm(c)?.keyboard);
function rm(c: { body: any }): any {
  return typeof c.body.reply_markup === 'string' ? JSON.parse(c.body.reply_markup) : c.body.reply_markup;
}
/** The user picks / creates a chat in the picker: Telegram sends chat_shared to the private chat. */
function share(requestId: number, chatId: number, title?: string): void {
  e.tg.push(e.bot, {
    message: {
      message_id: 70000 + Math.floor(Math.random() * 1000),
      date: Math.floor(Date.now() / 1000),
      chat: { id: OWNER, type: 'private', first_name: 'owner' },
      from: { id: OWNER, is_bot: false, first_name: 'owner' },
      chat_shared: { request_id: requestId, chat_id: chatId, ...(title ? { title } : {}) },
    },
  });
}
const groups = () => JSON.parse(fs.readFileSync(path.join(e.home, 'groups.json'), 'utf8'));

before(async () => {
  e.tg.forumChats.add(G);
  await e.start({ config: { welcomeDm: false } });
  // The picker adds the bot as an admin of the new groups.
  e.tg.chatAdmins.add(`${e.bot.id}:${NEWG}`);
  e.tg.chatAdmins.add(`${e.bot.id}:${NEWG2}`);
  e.tg.overrides.createChatInviteLink = (_b, body) => ({ invite_link: `https://t.me/+inv${Math.abs(Number(body.chat_id))}`, creator: { id: 1, is_bot: true, first_name: 'b' }, creates_join_request: false, is_primary: false, is_revoked: false });
});
after(() => e.close());

test('request_chat: /g --space group in a group → picker in DM → chat_shared → whole-group session with tag, card, role profile', async () => {
  // A role profile to apply, and someone else talking in the origin group (for /invite all).
  await e.cmd('/role profile set reviewer You review code carefully.', /./);
  await e.cmd('/grant', /已放開整個群組/, { chat: PLAIN });
  e.say('@mainbot echo hello-from-guest', { chat: PLAIN, from: GUEST });
  await e.waitMsg(/hello-from-guest/, { chat: PLAIN });
  await e.idle();

  const r = await e.cmd('/g --space group Demo --tag ops --card --role-profile reviewer', /私聊/, { chat: PLAIN });
  assert.match(r.text, /@mainbot/);
  const kb = await waitFor(() => keyboards().at(-1));
  const btn = rm(kb).keyboard[0][0];
  assert.equal(btn.request_chat.chat_is_channel, false);
  assert.equal(btn.request_chat.chat_is_created, true);
  assert.equal(btn.request_chat.request_title, true);
  assert.equal(btn.request_chat.bot_administrator_rights.can_manage_chat, true);
  assert.equal(btn.request_chat.bot_administrator_rights.can_invite_users, true);
  assert.equal(rm(kb).one_time_keyboard, true);
  const requestId = btn.request_chat.request_id;
  assert.ok(Number.isInteger(requestId) && requestId > 0 && requestId < 2 ** 31);
  assert.ok(groups().pending[String(requestId)], 'pending request persisted');

  const afterDm = e.lastId(OWNER);
  const afterPlain = e.lastId(PLAIN);
  share(requestId, NEWG, 'Whatever I typed');
  // Receipt in the origin group, a confirmation (keyboard removed) in the DM.
  const receipt = await e.waitMsg(/已建立群組「\[ops\] Demo」/, { chat: PLAIN, after: afterPlain });
  assert.match(receipt.text, /https:\/\/t\.me\/\+inv100990001/);
  await e.waitMsg(/群組已綁定/, { after: afterDm });
  assert.ok(e.tg.calls.some((c) => c.method === 'sendMessage' && Number(c.body.chat_id) === OWNER && rm(c)?.remove_keyboard === true));
  assert.ok(e.tg.calls.some((c) => c.method === 'setChatTitle' && Number(c.body.chat_id) === NEWG && c.body.title === '[ops] Demo'));
  await e.waitMsg(/整個群組是一個獨立的 CLI 會話/, { chat: NEWG });
  // --card: a pinned project card; --role-profile: the bot's role for the new chat.
  await waitFor(() => e.tg.calls.find((c) => c.method === 'pinChatMessage' && Number(c.body.chat_id) === NEWG));
  assert.match(fs.readFileSync(path.join(e.home, 'roles', 'main', `${NEWG}.md`), 'utf8'), /review code carefully/);
  const rec = groups().groups[`main/${NEWG}:0`];
  assert.equal(rec.kind, 'chat');
  assert.equal(rec.backend, 'request_chat');
  assert.equal(rec.prefix, '[ops] ');
  assert.equal(groups().pending[String(requestId)], undefined, 'pending request consumed');

  // Whole group = one session: no @ needed.
  e.say('echo in-new-group', { chat: NEWG });
  await e.waitMsg(/🟢 完成[\s\S]*in-new-group/, { chat: NEWG });
  await e.idle();

  // The same chat_shared again: the request is gone.
  const before2 = e.lastId(OWNER);
  share(requestId, NEWG, 'x');
  await e.waitMsg(/已失效/, { after: before2 });

  // /invite all: the link is DMed to the people of the origin group (not the sender, not bots).
  const inv = await e.cmd('/invite all', /已私訊 \d+ 人/, { chat: NEWG });
  assert.match(inv.text, /已私訊 1 人/);
  assert.ok(e.tg.calls.some((c) => c.method === 'sendMessage' && Number(c.body.chat_id) === GUEST && /t\.me\/\+inv100990001/.test(c.body.text)));
  const plainInvite = await e.cmd('/invite', /./, { chat: PLAIN });
  assert.doesNotMatch(plainInvite.text, /已私訊/);

  // /dismiss: sessions closed, the bot leaves, the record goes.
  const d = await e.cmd('/dismiss', /已解散/, { chat: NEWG });
  assert.match(d.text, /不讓 bot 刪除群組/);
  await waitFor(() => e.tg.calls.find((c) => c.method === 'leaveChat' && Number(c.body.chat_id) === NEWG));
  assert.equal(groups().groups[`main/${NEWG}:0`], undefined);
  assert.match(d.text, /關閉 1 個會話/);
  await waitFor(() => !Object.values(e.state().sessions ?? {}).some((s: any) => s.target?.chatId === NEWG && s.status === 'active'), 10000, 'session closed in state.json');
});

test('request_chat from a private chat: keyboard there, ✖️ cancels; --start runs the task in the picked group', async () => {
  const n0 = keyboards().length;
  await e.cmd('/g --space group', /建立或選擇群組/);
  await waitFor(() => keyboards().length > n0 || undefined);
  const before = e.lastId(OWNER);
  e.say('✖️ 取消建群');
  await e.waitMsg(/已取消建群/, { after: before });
  assert.deepEqual(groups().pending, {});

  const n1 = keyboards().length;
  e.say('/g --space group --start echo started-in-picked');
  const kb = await waitFor(() => keyboards()[n1]);
  const requestId = rm(kb).keyboard[0][0].request_chat.request_id;
  const after = e.lastId(OWNER);
  share(requestId, NEWG2, 'My picked group');
  // Origin is this private chat: the receipt comes here, with the keyboard removed.
  const receipt = await e.waitMsg(/已建立群組「My picked group」/, { after });
  assert.match(receipt.text, /已開工/);
  await e.waitMsg(/🟢 完成[\s\S]*started-in-picked/, { chat: NEWG2 });
  assert.ok(!e.tg.calls.some((c) => c.method === 'setChatTitle' && Number(c.body.chat_id) === NEWG2), 'the name typed in the picker is kept');
  await e.idle();
});

test('request_chat: a group where the bot is not an admin is refused', async () => {
  const n = keyboards().length;
  e.say('/g --space group nope');
  const kb = await waitFor(() => keyboards()[n]);
  const after = e.lastId(OWNER);
  share(rm(kb).keyboard[0][0].request_chat.request_id, -100990003, 'no rights');
  await e.waitMsg(/不是管理員/, { after });
});

test('/dismiss in a /g topic closes the topic (the workspace is not left); --tag green colors it', async () => {
  const g = await e.cmd('/g dismiss-me --tag green', /已建立話題/, { chat: G });
  const topic = Number(/\/(\d+)">/.exec(g.text)?.[1]);
  assert.ok(topic > 0);
  const created = e.tg.calls.find((c) => c.method === 'createForumTopic' && c.body.name === 'dismiss-me');
  assert.equal(Number(created?.body.icon_color), 0x8eee98);
  e.say('echo topic-session', { chat: G, thread: topic });
  await e.waitMsg(/🟢 完成[\s\S]*topic-session/, { chat: G, thread: topic });
  await e.idle();
  await e.cmd('/dismiss', /已解散這個話題：關閉 1 個會話/, { chat: G, thread: topic });
  await waitFor(() => e.tg.calls.find((c) => c.method === 'closeForumTopic' && Number(c.body.message_thread_id) === topic));
  await sleep(300);
  assert.ok(!e.tg.calls.some((c) => c.method === 'leaveChat' && Number(c.body.chat_id) === G), 'workspace not left');
});

test('dashboard: /api/group-create lists bots and creates a topic like /g', async () => {
  const url = e.cli(['dashboard']).out.split('\n')[0];
  const token = new URL(url).searchParams.get('token')!;
  const login = await e.http('GET', `/?token=${token}`);
  const cookie = String(login.headers['set-cookie'] ?? '').split(';')[0];
  const me = await e.http('GET', '/api/me', { headers: { cookie } });
  assert.ok(me.body.apis.includes('/api/group-create'));
  const info = await e.http('GET', '/api/group-create', { headers: { cookie } });
  assert.equal(info.status, 200);
  assert.deepEqual(info.body.backends, ['topic', 'request_chat', 'mtproto']);
  assert.ok(info.body.profiles.includes('reviewer'));
  const headers = { cookie, origin: `http://127.0.0.1:${e.dashPort}`, 'x-tgmux-csrf': me.body.csrf };
  const bad = await e.http('POST', '/api/group-create', { headers, body: { backend: 'nope' } });
  assert.equal(bad.status, 400);
  const r = await e.http('POST', '/api/group-create', { headers, body: { name: 'from-dashboard', backend: 'topic' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.receipt, /from-dashboard/);
  assert.equal(r.body.pending, false);
  // No workspace: a private-chat topic with the token owner's admin (the first admin).
  assert.ok(e.tg.calls.some((c) => c.method === 'createForumTopic' && Number(c.body.chat_id) === OWNER && c.body.name === 'from-dashboard'));
});
