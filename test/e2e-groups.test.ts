/**
 * End to end: groups and forum topics (/g /t /tw /workspace /reply-mode), access (/grant /revoke
 * /mention-mode /oncall, request cards, pairing) and private-chat topic routing. See test/fixtures/e2e.ts.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { E2E, OWNER, STRANGER, waitFor, sleep } from './fixtures/e2e.ts';

const e = new E2E('groups');
const G = -100200; // forum supergroup
const PLAIN = -100300; // plain group
before(async () => {
  e.tg.forumChats.add(G);
  // /tw needs a git repository
  spawnSync('git', ['init', '-q', e.work]);
  fs.writeFileSync(path.join(e.work, 'README.md'), 'x\n');
  spawnSync('git', ['-C', e.work, 'add', '.'], { stdio: 'ignore' });
  spawnSync('git', ['-C', e.work, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'init'], { stdio: 'ignore' });
  await e.start({ config: { welcomeDm: true } });
});
after(() => e.close());

const at = (s: string) => `@mainbot ${s}`;

test('group: only addressed messages reach the CLI; reply in the group; reply-to-bot continues', async () => {
  e.say('echo ignored', { chat: PLAIN });
  await sleep(1500);
  assert.equal(e.visible(PLAIN).length, 0, 'unaddressed group message ignored');
  e.say(at('echo grp-one'), { chat: PLAIN });
  const card = await e.waitMsg(/🟢 完成[\s\S]*grp-one/, { chat: PLAIN });
  assert.equal(card.kind, 'text', 'groups get an edited HTML card, not drafts');
  await sleep(4000);
  const after = e.lastId(PLAIN);
  e.say('echo via-reply', { chat: PLAIN, replyTo: { id: card.id, fromBot: true, text: 'grp-one' } });
  await e.waitMsg(/via-reply/, { chat: PLAIN, after });
});

test('stranger: request card → admin approves → message re-delivered; guests cannot operate; /grant /revoke', async () => {
  e.say(at('echo from-stranger'), { chat: PLAIN, from: STRANGER });
  const card = await e.waitMsg(/對話申請/, { chat: PLAIN });
  // the stranger cannot approve themselves
  const self = await e.press(card, /授權本群對話/, STRANGER);
  assert.match(self, /未授權|allowedUsers/);
  const ok = await e.press(card, /授權本群對話/);
  assert.match(ok, /已授權/);
  await e.waitMsg(/已授權/, { chat: PLAIN });
  await e.waitMsg(/🟢 完成[\s\S]*from-stranger/, { chat: PLAIN });
  const refused = await e.cmd('/cd /tmp', /需要操作權/, { chat: PLAIN, from: STRANGER });
  assert.ok(refused);
  await e.cmd('/grant', /已放開整個群組/, { chat: PLAIN });
  await sleep(3500);
  const after = e.lastId(PLAIN);
  e.say(at('echo anyone-now'), { chat: PLAIN, from: 905 });
  await e.waitMsg(/anyone-now/, { chat: PLAIN, after });
  await e.cmd('/revoke', /已收回整群授權/, { chat: PLAIN });
});

test('/mention-mode never / always; /oncall bind / status / unbind', async () => {
  const m = await e.cmd('/mention-mode', /本群 @ 策略：<b>always<\/b>/, { chat: PLAIN });
  assert.ok(m);
  await e.cmd('/mention-mode never', /設為 <b>never<\/b>/, { chat: PLAIN });
  await sleep(3500);
  let after = e.lastId(PLAIN);
  e.say('echo no-at-needed', { chat: PLAIN });
  await e.waitMsg(/no-at-needed/, { chat: PLAIN, after });
  await e.cmd('/mention_mode always', /設為 <b>always<\/b>/, { chat: PLAIN });

  await e.cmd('/oncall bind /tmp', /已綁定 oncall：<code>\/tmp<\/code>/, { chat: PLAIN });
  await e.cmd('/oncall status', /已綁定 oncall|本群已綁定/, { chat: PLAIN });
  await sleep(3500);
  after = e.lastId(PLAIN);
  e.say(at('echo oncall-guest'), { chat: PLAIN, from: 906 });
  await e.waitMsg(/oncall-guest/, { chat: PLAIN, after });
  await e.cmd('/oncall unbind', /已解除 oncall/, { chat: PLAIN });
});

test('forum: /g opens a topic; messages in it continue without @; /t and /tw (git worktree)', async () => {
  const g = await e.cmd('/g', /已建立話題/, { chat: G });
  const topic = Number(/\/(\d+)">/.exec(g.text)?.[1]);
  assert.ok(topic > 0, g.text);
  await e.waitMsg(/整個話題是一個獨立的 CLI 會話/, { chat: G, thread: topic });
  e.say('echo in-topic', { chat: G, thread: topic });
  const r = await e.waitMsg(/🟢 完成[\s\S]*in-topic/, { chat: G, thread: topic });
  assert.equal(r.threadId, topic);
  // auto title from the first message (one-shot `claude -p`)
  await waitFor(() => e.tg.calls.find((c) => c.method === 'editForumTopic' && c.body.message_thread_id === topic && c.body.name === 'Fake title'));

  const t = await e.cmd('/t demo', /已開話題「demo」/, { chat: G });
  assert.ok(t);
  const tw = await e.cmd('/tw wt-demo', /已開話題|worktree/, { chat: G, timeout: 20000 });
  assert.doesNotMatch(tw.text, /不是 git 倉庫|失敗/);
  const wtTopic = await waitFor(() => e.visible(G).find((m) => m.threadId && /wt-demo/.test(m.text)));
  assert.match(wtTopic.text, /worktree|分支|目錄/);
});

test('/workspace needs topic admin rights; /reply-mode only in private chats', async () => {
  const w = await e.cmd('/workspace', /管理員|管理話題|workspace/i, { chat: G });
  assert.ok(w);
  await e.cmd('/reply-mode', /只用在私聊/, { chat: PLAIN });
});

test('private chat: /reply-mode topic → each top-level message opens a private topic', async () => {
  const cur = await e.cmd('/reply-mode', /目前私聊模式：<b>chat<\/b>/);
  assert.ok(cur);
  await e.cmd('/reply-mode topic', /已切換為 <b>topic<\/b>/);
  const after = e.lastId();
  e.say('echo private-topic');
  const m = await e.waitMsg(/🟢 完成[\s\S]*private-topic/, { after });
  assert.ok(m.threadId, 'answered inside a new private topic');
  assert.ok(e.tg.calls.some((c) => c.method === 'createForumTopic' && c.body.chat_id === OWNER));
  await e.cmd('/reply-mode chat', /已切換為 <b>chat<\/b>/);
});

test('pairing: a stranger is refused, gets paired with /admin pair, then can talk', async () => {
  const refused = await e.cmd('hello?', /未授權。你的 Telegram user id 是 900/, { from: STRANGER });
  assert.ok(refused);
  const pair = await e.cmd('/admin pair', /配對碼：<code>([A-Z0-9-]+)<\/code>/);
  const code = /<code>([A-Z0-9-]+)<\/code>/.exec(pair.text)![1];
  const bad = await e.cmd('/pair WRONG-CODE', /./, { from: STRANGER });
  assert.doesNotMatch(bad.text, /成功|已加入/);
  const ok = await e.cmd(`/pair ${code}`, /配對成功|已加入|成功/, { from: STRANGER });
  assert.ok(ok);
  e.say('echo paired-now', { from: STRANGER });
  await e.waitMsg(/paired-now/, { chat: STRANGER });
  const users = await e.cmd('/admin users', /允許的使用者/);
  assert.match(users.text, /900/);
  // persisted
  const cfg = JSON.parse(fs.readFileSync(path.join(e.home, 'config.json'), 'utf8'));
  assert.ok(cfg.allowedUsers.includes(STRANGER));
  await e.cmd('/admin revoke 900', /已移除|移除/);
  await e.cmd('still here?', /未授權/, { from: STRANGER });
});

test('bot added to a group: chat.bot_added handled once (no crash), operator gets the welcome DM', async () => {
  const before = e.lastId();
  e.tg.push(e.bot, {
    my_chat_member: {
      chat: { id: -100400, type: 'supergroup', title: 'new' },
      from: { id: OWNER, is_bot: false, first_name: 'o' },
      date: Math.floor(Date.now() / 1000),
      old_chat_member: { status: 'left', user: { id: 111111, is_bot: true, first_name: 'b' } },
      new_chat_member: { status: 'member', user: { id: 111111, is_bot: true, first_name: 'b' } },
    },
  });
  await e.waitMsg(/我已加入/, { after: before });
});
