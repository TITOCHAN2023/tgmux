/**
 * End to end: schedules (chat, agent-created through IPC, run now, message triggers), workflows,
 * /introduce, /context-sharing, /bots and a multi-bot hand-off. See test/fixtures/e2e.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { E2E, ROOT, waitFor, sleep } from './fixtures/e2e.ts';

const e = new E2E('auto');
const G = -100500;
before(async () => {
  fs.mkdirSync(path.join(e.home, 'workflows'), { recursive: true });
  fs.writeFileSync(
    path.join(e.home, 'workflows', 'review.json'),
    JSON.stringify({ description: '兩步', steps: [{ id: 'a', prompt: 'echo step-a-{{input}}' }, { id: 'b', send: '結果：{{steps.a.output}}' }] }),
  );
  // workflow2 DAG: an agent node, a human gate on the send node, and a branch the gate's rejection skips
  fs.writeFileSync(
    path.join(e.home, 'workflows', 'ship.json'),
    JSON.stringify({ description: '有關卡', nodes: [{ id: 'build', prompt: 'echo built-{{input}}' }, { id: 'announce', depends: ['build'], send: '已上線：{{nodes.build.output}}', gate: true }] }),
  );
  await e.start({ extraBots: { helper: ['222222:BBBB', 'helperbot'] } });
});
after(() => e.close());

test('the agent finds tgmux on its PATH (tmux panes get the bin dir)', async () => {
  e.say('sh echo $PATH');
  const m = await e.waitMsg(/🟢 完成/);
  assert.ok(m.text.includes(`${path.join(ROOT, 'bin')}:`), m.text);
});

test('/schedule: add, list, run now (send-mode reply), pause / resume / remove; `/schedule add` alias', async () => {
  await sleep(3500);
  const add = await e.cmd('/schedule 每天9:00 echo sched-fired', /已建立定時任務 ([0-9a-f]{8})/);
  const id = /任務 ([0-9a-f]{8})/.exec(add.text)![1];
  const list = await e.cmd('/schedule list', new RegExp(id));
  assert.match(list.text, /每天9:00/);
  const after = e.lastId();
  e.say(`/schedule run ${id}`);
  await e.waitMsg(/🟢 完成[\s\S]*sched-fired/, { after, timeout: 30000 });
  await e.cmd(`/schedule pause ${id}`, /暫停|paused/i);
  await e.cmd(`/schedule resume ${id}`, /恢復|啟用|resumed/i);
  await e.cmd(`/schedule remove ${id}`, /刪除|移除|removed/i);
  const alias = await e.cmd('/schedule add 每天10:00 echo via-alias', /已建立定時任務/);
  assert.ok(alias);
});

test('the agent creates a schedule with `tgmux schedule add` during its turn (IPC turn credentials)', async () => {
  await sleep(4000);
  e.say(`sh "$TG" schedule add 每天8:00 echo-from-agent && echo created`);
  const m = await e.waitMsg(/🟢 完成[\s\S]*created/, { timeout: 30000 });
  assert.ok(m);
  const list = await e.cmd('/schedule list', /echo-from-agent/);
  assert.match(list.text, /執行身分 100/);
});

test('message trigger: an unaddressed group message fires a schedule whose reply arrives via tgmux send', async () => {
  await e.cmd(`/schedule --on-message 部署失敗 --debounce 1s echo trigger-fired`, /已建立定時任務/, { chat: G });
  const after = e.lastId(G);
  e.say('剛剛部署失敗了', { chat: G });
  await e.waitMsg(/trigger-fired/, { chat: G, after, timeout: 30000 });
});

test('/workflow: list, run (prompt step answered with tgmux send → next step), runs', async () => {
  await sleep(4000);
  const l = await e.cmd('/workflow list', /review/);
  assert.match(l.text, /2 個節點/);
  const after = e.lastId();
  e.say('/workflow run review go');
  const res = await e.waitMsg(/^結果：/, { after, timeout: 40000 });
  assert.match(res.text, /step-a-go/);
  const status = await waitFor(() => e.visible().find((m) => m.id > after && /Workflow <b>review<\/b>[\s\S]*完成/.test(m.text)));
  assert.ok(status);
  const runs = await e.cmd('/workflow runs', /review/);
  assert.match(runs.text, /完成/);
});

test('/workflow (DAG): approval gate → ✅ runs the gated node; ❌ on a second run skips it', async () => {
  await sleep(4000);
  let after = e.lastId();
  e.say('/workflow run ship v1');
  const card = await e.waitMsg(/announce/, { after, timeout: 40000, where: (m) => m.buttons.flat().some((b) => /✅/.test(b.text)) });
  assert.ok(e.fakeLines().includes('msg echo built-v1'), 'the agent node ran before the gate');
  await e.press(card, /✅/);
  await e.waitMsg(/^已上線：built-v1/, { after, timeout: 30000 });
  await sleep(4000);
  after = e.lastId();
  e.say('/workflow run ship v2');
  const card2 = await e.waitMsg(/announce/, { after, timeout: 40000, where: (m) => m.buttons.flat().some((b) => /❌/.test(b.text)) });
  await e.press(card2, /❌/);
  await e.waitMsg(/需要核准[\s\S]*已由 使用者 100 拒絕/, { after, timeout: 15000 });
  await e.waitMsg(/Workflow <b>ship<\/b>[\s\S]*🚫 <code>announce<\/code>/, { after, timeout: 30000 });
  assert.ok(!e.visible().some((m) => m.id > after && /^已上線：built-v2/.test(m.text)), 'rejected node never sends');
  const runs = await e.cmd('/workflow runs', /ship/);
  assert.ok(runs);
});

test('/introduce, /bots, /context-sharing in a group with two bots', async () => {
  const intro = await e.cmd('/introduce', /我是 @mainbot/, { chat: G });
  assert.match(intro.text, /@helperbot/);
  const bots = await e.cmd('/bots', /helper/, { chat: G });
  assert.match(bots.text, /@mainbot/);
  await e.cmd('/context-sharing off', /<b>關閉<\/b>/, { chat: G });
  await e.cmd('/context-sharing', /<b>關閉<\/b>/, { chat: G });
  await e.cmd('/context-sharing on', /<b>開啟<\/b>/, { chat: G });
  await e.cmd('/context-sharing default', /沿用|預設/, { chat: G });
  await e.cmd('/context-sharing', /只用在群組/);
});

test('multi-bot hand-off: the agent of bot A hands the next step to bot B in the same chat', async () => {
  const after = e.lastId(G);
  e.say('@mainbot handoff helper echo from-helper', { chat: G });
  await e.waitMsg(/交接給 @helperbot/, { chat: G, after, timeout: 30000 });
  const h = await e.tg.waitMsg(e.extra.helper, /🟢 完成[\s\S]*from-helper/, { chat: G, timeout: 30000 });
  assert.ok(h);
  // The helper bot answered from its own session.
  const st = await e.tg.waitMsg(e.extra.helper, /./, { chat: G });
  assert.ok(st);
});

test('helper bot: its own commands and menu work independently', async () => {
  const menus = e.tg.calls.filter((c) => c.bot === 'helperbot' && c.method === 'setMyCommands');
  assert.ok(menus.length >= 1);
  const before = e.tg.lastId(e.extra.helper, 100);
  e.tg.say(e.extra.helper, '/status');
  const m = await e.tg.waitMsg(e.extra.helper, /還沒有會話|會話/, { chat: 100, after: before });
  assert.ok(m);
});
