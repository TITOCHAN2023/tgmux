/**
 * End to end, topics groups on the fake Bot API: /topics (picker → workspace → waiting /g resumes),
 * topics created by hand (directory carries over, no @ when alone), closing / reopening a topic, and
 * /dismiss in a topic, which must never touch the rest of the group.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { E2E, OWNER, STRANGER, sleep, waitFor } from './fixtures/e2e.ts';

const e = new E2E('topics');
const G = -100710; // the owner alone with the bot
const BUSY = -100711; // other people around
const PLAIN = -100712;
const NEWF = -100990701; // forum made in Telegram's picker
const NOTF = -100990702; // picked group without Topics
let members: Record<number, number> = {};

const rm = (c: { body: any }): any => (typeof c.body.reply_markup === 'string' ? JSON.parse(c.body.reply_markup) : c.body.reply_markup);
const pickers = () => e.tg.calls.filter((c) => c.method === 'sendMessage' && Number(c.body.chat_id) === OWNER && rm(c)?.keyboard);
const service = (chat: number, thread: number, extra: any, from = OWNER) => e.say('', { chat, thread, from, extra: { text: undefined, ...extra } });
const left = (chat: number) => e.tg.calls.some((c) => c.method === 'leaveChat' && Number(c.body.chat_id) === chat);
const state = () => JSON.parse(fs.readFileSync(path.join(e.home, 'state.json'), 'utf8'));
const sessionsIn = (chat: number, thread?: number): any[] => (Object.values(state().sessions) as any[]).filter((s) => s.target.chatId === chat && s.target.threadId === thread);
const config = () => JSON.parse(fs.readFileSync(path.join(e.home, 'config.json'), 'utf8'));

function share(requestId: number, chatId: number, title: string): void {
  e.tg.push(e.bot, {
    message: {
      message_id: 71000 + Math.floor(Math.random() * 1000),
      date: Math.floor(Date.now() / 1000),
      chat: { id: OWNER, type: 'private', first_name: 'owner' },
      from: { id: OWNER, is_bot: false, first_name: 'owner' },
      chat_shared: { request_id: requestId, chat_id: chatId, title },
    },
  });
}

before(async () => {
  for (const c of [G, BUSY, NEWF]) e.tg.forumChats.add(c);
  members = { [G]: 2, [BUSY]: 5 };
  e.tg.overrides.getChatMemberCount = (_b, body) => members[Number(body.chat_id)] ?? 2;
  e.tg.overrides.getChatMember = (b, body) => ({ status: 'administrator', can_manage_topics: true, user: { id: b.id, is_bot: true, first_name: 'b' } });
  e.tg.overrides.getMe = (b) => ({ id: b.id, is_bot: true, first_name: b.username, username: b.username, can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false, has_topics_enabled: false });
  await e.start({ config: { welcomeDm: false } });
});
after(() => e.close());

test('/topics is for admins; a picked group without Topics gets the one missing step', async () => {
  await e.cmd('/topics', /私聊/, { chat: PLAIN }); // the picker only works in the private chat
  const kb = await waitFor(() => pickers().at(-1));
  const rc = rm(kb).keyboard[0][0].request_chat;
  assert.equal(rc.chat_is_forum, true);
  assert.equal(rc.bot_administrator_rights.can_manage_topics, true);
  const after = e.lastId(OWNER);
  share(rc.request_id, NOTF, 'No topics');
  await e.waitMsg(/「No topics」還沒開啟話題[\s\S]*\/topics/, { after });
  assert.equal(config().group?.workspaceChatId, undefined);
});

test('/g --topic with nowhere to go: one button makes the topics group, then the topic opens by itself', async () => {
  const n = pickers().length;
  e.say('/g --topic first job');
  const kb = await waitFor(() => (pickers().length > n ? pickers().at(-1) : undefined));
  assert.match(kb!.body.text, /還沒有可以開話題的群/);
  const after = e.lastId(OWNER);
  share(rm(kb!).keyboard[0][0].request_chat.request_id, NEWF, 'My project');
  await e.waitMsg(/話題群「My project」已就緒/, { after });
  await e.waitMsg(/話題群已就緒[\s\S]*關閉話題/, { chat: NEWF });
  await e.waitMsg(/已建立話題「first job」/, { after });
  assert.ok(e.tg.calls.some((c) => c.method === 'createForumTopic' && Number(c.body.chat_id) === NEWF && c.body.name === 'first job'));
  assert.equal(config().group.workspaceChatId, NEWF);
});

test('a topic made by hand: directory of the main chat, no @, session follows close / reopen', async () => {
  const dir = path.join(e.work, 'sub');
  fs.mkdirSync(dir, { recursive: true });
  await e.cmd(`/cd ${dir}`, /sub/, { chat: G });
  service(G, 501, { forum_topic_created: { name: 'by hand', icon_color: 0 } });
  await e.waitMsg(/by hand[\s\S]*sub/, { chat: G, thread: 501 });
  e.say('echo hand-made', { chat: G, thread: 501 });
  await e.waitMsg(/🟢 完成[\s\S]*hand-made/, { chat: G, thread: 501 });
  await e.idle();
  assert.equal(sessionsIn(G, 501)[0].cwd, dir);

  // Someone who may not operate the bot changes nothing.
  service(G, 501, { forum_topic_closed: {} }, STRANGER);
  await sleep(500);
  assert.equal(sessionsIn(G, 501)[0].status, 'active');

  service(G, 501, { forum_topic_closed: {} });
  await waitFor(() => sessionsIn(G, 501)[0].status === 'closed');
  service(G, 501, { forum_topic_reopened: {} });
  await waitFor(() => sessionsIn(G, 501)[0].status === 'active');
  assert.equal(sessionsIn(G, 501).length, 1, 'the same session, not a new one');
});

test('a topic made by hand stops being all for the bot once somebody else writes in it', async () => {
  service(G, 502, { forum_topic_created: { name: 'joined later', icon_color: 0 } });
  await e.waitMsg(/joined later/, { chat: G, thread: 502 });
  const rec = () => (Object.values(JSON.parse(fs.readFileSync(path.join(e.home, 'groups.json'), 'utf8')).groups ?? {}) as any[]).find((r) => r.threadId === 502);
  assert.ok(rec() && !rec().shared);
  const from = e.lastId();
  e.say('echo colleague chatter', { chat: G, thread: 502, from: STRANGER });
  await waitFor(() => rec().shared === true);
  await sleep(500);
  assert.equal(sessionsIn(G, 502).length, 0);
  assert.ok(!e.visible().some((m) => m.id > from && m.chat === G), 'no access-request card for chatter');
});

test('a topic made by hand in a group with other people still needs @', async () => {
  service(BUSY, 601, { forum_topic_created: { name: 'crowd', icon_color: 0 } });
  await sleep(500);
  e.say('echo not-for-you', { chat: BUSY, thread: 601 });
  await sleep(1500);
  assert.equal(sessionsIn(BUSY, 601).length, 0);
});

test('/dismiss in any topic ends only that topic: the bot stays and other sessions live on', async () => {
  e.say('@mainbot echo general-lives', { chat: BUSY });
  await e.waitMsg(/🟢 完成[\s\S]*general-lives/, { chat: BUSY });
  e.say('@mainbot echo topic-one', { chat: BUSY, thread: 601 });
  await e.waitMsg(/🟢 完成[\s\S]*topic-one/, { chat: BUSY, thread: 601 });
  await e.idle();
  // 601 has no /g record (like /fork and scheduled topics).
  await e.cmd('/dismiss', /已解散這個話題：關閉 1 個會話/, { chat: BUSY, thread: 601 });
  await waitFor(() => e.tg.calls.find((c) => c.method === 'closeForumTopic' && Number(c.body.message_thread_id) === 601));
  await sleep(300);
  assert.equal(sessionsIn(BUSY, 601)[0].status, 'closed');
  assert.equal(sessionsIn(BUSY)[0].status, 'active');
  assert.ok(!left(BUSY));
});
