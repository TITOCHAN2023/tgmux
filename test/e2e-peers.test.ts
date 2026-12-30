/** End to end: one session lists, reads, asks and assigns work to another (src/peers/). */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { E2E, FRIEND, waitFor } from './fixtures/e2e.ts';

const e = new E2E('peers');
const G = -100700;
before(() => e.start());
after(() => e.close());

test('peers: list, read, ask (answered while waiting), both chats show it', async () => {
  e.say('@mainbot echo group-ready', { chat: G });
  await e.waitMsg(/group-ready/, { chat: G, timeout: 30000 });
  await e.idle();
  e.say('/rename fleet', { chat: G });
  await waitFor(() => Object.values(e.state().sessions).some((s: any) => s.title === 'fleet'));

  e.say('sh "$TG" peers | head -1');
  assert.ok(await e.waitMsg(/🟢 完成[\s\S]*fleet \[[0-9a-f]{8}\]/, { timeout: 30000 }));
  await e.idle();
  let last = e.lastId();
  e.say('sh "$TG" peers read fleet > read.txt; grep -c group-ready read.txt');
  await e.waitMsg(/🟢 完成[\s\S]*fake/, { after: last, timeout: 30000 });
  assert.match(fs.readFileSync(path.join(e.work, 'read.txt'), 'utf8'), /group-ready/);
  await e.idle();
  last = e.lastId();
  const lastG = e.lastId(G);
  e.say("sh \"$TG\" ask fleet 'echo answer-42'");
  await e.waitMsg(/已向「fleet」提問[\s\S]*echo answer-42/, { after: last, timeout: 30000 });
  await e.waitMsg(/的提問[\s\S]*echo answer-42/, { chat: G, after: lastG, timeout: 30000 });
  await e.waitMsg(/🟢 完成[\s\S]*answer-42/, { chat: G, after: lastG, timeout: 30000 });
  await e.waitMsg(/🟢 完成[\s\S]*answer-42/, { after: last, timeout: 30000 });
});

test('assign: the result comes back later as a new turn', async () => {
  await e.idle();
  const last = e.lastId();
  e.say("sh \"$TG\" assign fleet 'slow 4 echo-task-done'");
  await e.waitMsg(/已派工作給「fleet」/, { after: last, timeout: 30000 });
  await e.waitMsg(/「fleet」回覆了/, { after: last, timeout: 40000 });
  await waitFor(() => e.fakeLines().filter((l) => /tgmux_peer kind="answer"|echo-task-done/.test(l)).length > 0);
});

test('a guest gets nowhere through the agent; /peers off hides the chat', async () => {
  await e.idle();
  e.say("sh \"$TG\" ask fleet 'echo leak'", { from: FRIEND });
  await e.waitMsg(/找不到會話/, { chat: FRIEND, timeout: 30000 });
  await e.cmd('/peers off', /關閉/, { chat: G });
  await e.idle();
  const last = e.lastId();
  e.say("sh \"$TG\" ask fleet 'echo hidden'");
  await e.waitMsg(/🟢 完成[\s\S]*\/peers off/, { after: last, timeout: 30000 });
  assert.ok(fs.existsSync(path.join(e.home, 'peers.json')));
});
