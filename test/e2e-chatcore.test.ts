/**
 * End to end: the chat-core loop as the user sees it (botmux parity) — Markdown in group cards,
 * long answers, files replying to the answer, no-reply turns, albums and forwards merged into one
 * turn, hidden links, mid-turn messages (👀 → ✅), typing during a permission dialog, who stopped a
 * turn, and the 「啟動中」 card. Real daemon, fake Bot API, fake Claude TUI (test/fixtures/e2e.ts).
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { E2E, OWNER, waitFor, sleep } from './fixtures/e2e.ts';

const e = new E2E('chatcore');
const G = -100500; // plain group, @-mention only
const Q = -100510; // plain group, every message reaches the CLI
before(() => e.start());
after(async () => {
  if (process.env.E2E_DEBUG) console.log(e.out);
  await e.close();
});

const at = (s: string) => `@mainbot ${s}`;
const reactions = (chat: number, id: number) => e.tg.calls.filter((c) => c.method === 'setMessageReaction' && Number(c.body.chat_id) === chat && Number(c.body.message_id) === id).map((c) => c.body.reaction?.[0]?.emoji);

test('cold start: the card opens as 「啟動中」, then answers', async () => {
  e.say(at('echo first-answer'), { chat: G });
  await e.waitMsg(/🟢 完成[\s\S]*first-answer/, { chat: G });
  assert.ok(
    e.tg.calls.some((c) => /^(sendMessage|editMessageText)$/.test(c.method) && Number(c.body.chat_id) === G && /🟡 啟動中…/.test(String(c.body.text))),
    'the first card state was 「啟動中」',
  );
  await e.idle();
});

test('group Markdown: table as aligned <pre>, rule, task list, <details> as an expandable quote', async () => {
  const after = e.lastId(G);
  e.say(at('md'), { chat: G });
  const card = await e.waitMsg(/🟢 完成[\s\S]*apple/, { chat: G, after });
  assert.match(card.text, /<pre>name  │ 數量\n──────┼─────\napple │    3\n香蕉  │   12<\/pre>/);
  assert.match(card.text, /\n──────────\n/);
  assert.match(card.text, /☑ done\n☐ todo/);
  assert.match(card.text, /<b>▸ Logs<\/b>\n<blockquote expandable>line one<\/blockquote>/);
  assert.ok(!/\|---|<details>|\[x\]/.test(card.text), 'no raw Markdown left');
  await e.idle();
});

test('group long answer: page one, the rest folded, the whole text as answer.md replying to it', async () => {
  const after = e.lastId(G);
  e.say(at('long'), { chat: G });
  const doc = await e.waitMsg(/^$/, { chat: G, after, kind: 'document', timeout: 30000 });
  assert.equal(doc.fileName, 'answer.md');
  const msgs = e.visible(G).filter((m) => m.id > after && m.kind === 'text');
  assert.equal(msgs.length, 2, `two messages: ${msgs.map((m) => m.text.slice(0, 40)).join(' | ')}`);
  assert.match(msgs[0].text, /word1 word2/);
  assert.match(msgs[1].text, /^<b>🟢 完成<\/b>/);
  assert.match(msgs[1].text, /<blockquote expandable>[\s\S]*word\d+/);
  assert.match(msgs[1].text, /answer\.md/);
  assert.equal(doc.replyTo, msgs[1].id, 'answer.md replies to the answer');
  for (const m of msgs) assert.ok(m.text.length <= 4096);
  await e.idle();
});

test('files of a final: the images as an album replying to the answer, the document too', async () => {
  const after = e.lastId();
  e.say('album');
  const card = await e.waitMsg(/🟢 完成[\s\S]*two charts/, { after });
  const photos = await waitFor(() => {
    const p = e.visible().filter((m) => m.id > after && m.kind === 'photo');
    return p.length === 2 ? p : undefined;
  });
  const doc = await e.waitMsg(/^$/, { after, kind: 'document' });
  for (const p of photos) assert.equal(p.replyTo, card.id);
  assert.equal(doc.replyTo, card.id);
  assert.ok(e.tg.calls.some((c) => c.method === 'sendMediaGroup'), 'one album, not two photos');
  await e.idle();
});

test('no reply: kept as 「完成 · 無需回覆」 when spoken to; an overheard group message gets 👌 and no card', async () => {
  let after = e.lastId();
  e.say('nothing');
  const card = await e.waitMsg(/🟢 完成[\s\S]*無需回覆/, { after, timeout: 30000 });
  await e.idle();
  const kept = e.visible().find((m) => m.id === card.id)!;
  assert.ok(kept && !kept.deleted, 'the card stays');
  assert.deepEqual(kept.buttons.flat(), [], 'without buttons');

  await e.cmd('/mention-mode never', /never/, { chat: Q });
  after = e.lastId(Q);
  const id = e.say('nothing', { chat: Q });
  await waitFor(() => reactions(Q, id).includes('👌'), 30000, '👌 on the overheard message');
  await e.idle();
  assert.equal(e.visible(Q).filter((m) => m.id > after).length, 0, 'no card left in the group');
});

test('inbound: an album is one turn; a hidden link keeps its URL; a forward burst and its comment are one turn', async () => {
  const before = e.fakeLines().filter((l) => /^msg /.test(l)).length;
  let after = e.lastId();
  const photo = (id: string) => ({ photo: [{ file_id: id, file_unique_id: id, width: 1, height: 1 }], media_group_id: 'alb1' });
  e.say('', { extra: { text: undefined, caption: 'echo album-merged', ...photo('ph1') } });
  e.say('', { extra: { text: undefined, ...photo('ph2') } });
  await e.waitMsg(/🟢 完成[\s\S]*album-merged/, { after });
  await e.idle();
  const turns = e.fakeLines().filter((l) => /^msg /.test(l)).slice(before);
  assert.deepEqual(turns, ['msg echo album-merged'], 'one turn for the album');

  after = e.lastId();
  const text = 'echo see docs';
  e.say(text, { extra: { entities: [{ type: 'text_link', offset: text.indexOf('docs'), length: 4, url: 'https://example.test/d' }] } });
  const link = await e.waitMsg(/🟢 完成[\s\S]*see/, { after });
  assert.match(link.text, /\[docs\]\(https:\/\/example\.test\/d\)|<a href="https:\/\/example\.test\/d">docs<\/a>/);
  await e.idle();

  after = e.lastId();
  const n0 = e.fakeLines().filter((l) => /^msg /.test(l)).length;
  const origin = { type: 'user', date: 1765792800, sender_user: { id: 7, is_bot: false, first_name: 'Ann' } };
  e.say('the build is red', { extra: { forward_origin: origin } });
  e.say('since this morning', { extra: { forward_origin: origin } });
  e.say('echo got-forward');
  await e.waitMsg(/🟢 完成[\s\S]*got-forward/, { after });
  await e.idle();
  assert.equal(e.fakeLines().filter((l) => /^msg /.test(l)).length - n0, 1, 'the forwards and the comment are one turn');
});

test('mid-turn message: 👀 while queued, ✅ once the turn that took it ends', async () => {
  e.say('slow 4 slow-done');
  await waitFor(() => e.fakeLines().some((l) => l === 'msg slow 4 slow-done'), 20000, 'the slow turn runs');
  await sleep(500);
  const id = e.say('echo joined-msg');
  await waitFor(() => reactions(OWNER, id).includes('👀'), 10000, '👀');
  await waitFor(() => reactions(OWNER, id).includes('✅'), 40000, '✅ after the turn');
  await e.idle(40000);
});

test('typing during a permission dialog: denied with that reason, never typed into the dialog; title and label', async () => {
  let after = e.lastId();
  e.say('perm cleanup');
  const ask = await e.waitMsg(/在等你確認/, { after, timeout: 30000 });
  assert.match(ask.text, /在等你確認：Bash command/, 'the dialog heading is the title');
  const id = e.say('use git clean instead');
  await waitFor(() => /❌ 已拒絕：use git clean instead/.test(e.visible().find((m) => m.id === ask.id)?.text ?? ''), 15000, 'ask closed with the reason');
  assert.ok(reactions(OWNER, id).includes('✍'));
  await e.waitMsg(/ok: use git clean instead/, { after, timeout: 30000 });
  assert.ok(!e.fakeLines().some((l) => /^msg .*cleanup.*use git/.test(l)));
  await e.idle(40000);

  // A button press shows the option's label, not its number.
  after = e.lastId();
  e.say('perm again');
  const ask2 = await e.waitMsg(/在等你確認/, { after, timeout: 30000 });
  await e.press(ask2, /^1\. Yes/);
  await waitFor(() => /✅ 已選 Yes/.test(e.visible().find((m) => m.id === ask2.id)?.text ?? ''), 15000, 'label shown');
  await e.waitMsg(/allowed again/, { after, timeout: 30000 });
  await e.idle(40000);
});

test('interrupted card names who stopped the turn', async () => {
  const after = e.lastId();
  e.say('slow 30 never');
  await waitFor(() => e.fakeLines().some((l) => l === 'msg slow 30 never'), 20000, 'the slow turn runs');
  await sleep(1000);
  e.say('/stop');
  const card = await e.waitMsg(/🟠 已中斷/, { after, timeout: 30000 });
  assert.match(card.text, /由 u100 用 \/stop 停止/);
  await e.idle(40000);
});

test('a story (nothing readable) is answered with 🤷 instead of silence', async () => {
  const after = e.lastId();
  const id = e.say('', { extra: { text: undefined, story: { chat: { id: 5, type: 'private' }, id: 1 } } });
  await e.waitMsg(/沒有可以交給 CLI 的內容/, { after });
  assert.ok(reactions(OWNER, id).includes('🤷'));
});
