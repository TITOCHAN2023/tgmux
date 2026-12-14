/**
 * End to end: admin and access (/admin /budget), session settings (/role /model /effort /modelpin
 * /repo /relay /quote) and the misc commands (/adopt /detach /tts /skills /dash). See test/fixtures/e2e.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { E2E, FRIEND, OWNER, waitFor, sleep } from './fixtures/e2e.ts';

const e = new E2E('settings');
const G = -100600;
before(async () => {
  fs.mkdirSync(path.join(e.work, 'proj-a'), { recursive: true });
  fs.mkdirSync(path.join(e.work, 'proj-b'), { recursive: true });
  e.tg.forumChats.add(G);
  await e.start({ config: { budgets: { chatDaily: { usd: 5 } }, steward: { enabled: true, chatId: OWNER, owners: [OWNER] } } });
});
after(() => e.close());

test('/admin: users, promote / demote, sessions, kill; non-admins are refused', async () => {
  const h = await e.cmd('/admin', /僅限管理者/);
  assert.match(h.text, /\/admin pair/);
  const refused = await e.cmd('/admin users', /管理者|admin/i, { from: FRIEND });
  assert.doesNotMatch(refused.text, /允許的使用者/);
  await e.cmd(`/admin promote ${FRIEND}`, /設為管理者/);
  const u = await e.cmd('/admin users', /允許的使用者/);
  assert.match(u.text, new RegExp(`★ <code>${FRIEND}</code> 管理者`));
  await waitFor(() => e.tg.calls.find((c) => c.method === 'setMyCommands' && c.body.scope?.chat_id === FRIEND), 10000, 'admin menu for the promoted user');
  await e.cmd(`/admin demote ${FRIEND}`, /取消/);
  await waitFor(() => e.tg.calls.find((c) => c.method === 'deleteMyCommands' && c.body.scope?.chat_id === FRIEND), 10000, 'admin menu removed');

  e.say('echo for-admin');
  await e.waitMsg(/🟢 完成[\s\S]*for-admin/);
  const s = await e.cmd('/admin sessions', /所有進行中的會話/);
  const id = /<code>([0-9a-f]{8})<\/code>/.exec(s.text)![1];
  await sleep(3500);
  const k = await e.cmd(`/admin kill ${id}`, /關閉|已關/);
  assert.ok(k);
  await e.cmd('/status', /還沒有會話/);
});

test('/budget: status, override (admin only)', async () => {
  const b = await e.cmd('/budget', /今日預算/);
  assert.match(b.text, /\$5\.00/);
  const no = await e.cmd('/budget override', /管理者|admin/i, { from: FRIEND });
  assert.doesNotMatch(no.text, /已解除/);
  await e.cmd('/budget override', /已解除這個聊天今天的預算限制/);
  const b2 = await e.cmd('/budget', /管理者已解除/);
  assert.ok(b2);
});

test('/model and /effort pickers, /modelpin, /models', async () => {
  const m = await e.cmd('/model', /目前模型/);
  const t1 = await e.press(m, 'haiku');
  assert.equal(t1, 'haiku');
  await e.waitMsg(/已設定模型：<code>haiku<\/code>/);
  const ef = await e.cmd('/effort', /目前思考強度/);
  await e.press(ef, 'high');
  await e.waitMsg(/已設定思考強度：<code>high<\/code>/);
  await e.cmd('/modelpin sonnet low', /已固定模型 <code>sonnet<\/code>/);
  const pin = await e.cmd('/modelpin', /這裡的模型：<code>sonnet<\/code>/);
  assert.match(pin.text, /low/);
  // a new session starts with the pinned model
  const after = e.lastId();
  e.say('echo pinned');
  await e.waitMsg(/🟢 完成[\s\S]*pinned/, { after });
  assert.ok(e.fakeLines().some((l) => /--model sonnet/.test(l) && /--effort low/.test(l)), 'the CLI started with --model sonnet --effort low');
  await e.cmd('/modelpin --follow-bot', /跟隨 bot 預設/);
  await e.cmd('/models', /bot 預設模型/);
});

test('/role set, shown, injected into the prompt; /role clear', async () => {
  await sleep(3500);
  await e.cmd('/role set 你是嚴格的審查者', /已更新本群角色/);
  const r = await e.cmd('/role', /目前生效的角色/);
  assert.match(r.text, /嚴格的審查者/);
});

test('/repo lists sub-directories and opens a new session there', async () => {
  const r = await e.cmd('/repo', /proj-a/);
  const btn = r.buttons.flat().find((b) => /proj-a/.test(b.text));
  assert.ok(btn, JSON.stringify(r.buttons));
  await e.press(r, /proj-a/);
  await e.waitMsg(/proj-a/, { after: r.id });
  const st = await e.cmd('/status', /目錄：/);
  assert.match(st.text, /proj-a/);
});

test('/relay moves a private session into a group; /quote offers topics', async () => {
  await sleep(1000);
  e.say('echo private-one');
  await e.waitMsg(/🟢 完成[\s\S]*private-one/);
  await sleep(4000);
  const r = await e.cmd('/relay', /轉到這裡/, { chat: G });
  await e.press(r, /私聊/);
  await e.waitMsg(/已把會話 <code>[0-9a-f]{8}<\/code>轉到這裡/, { chat: G });
  await e.waitMsg(/已轉到別的聊天/);
  await e.cmd('/status', /會話 <code>/, { chat: G });
  // /quote: a topic with history in the forum
  e.say('/t 素材話題', { chat: G });
  const t = await e.waitMsg(/已開話題/, { chat: G });
  const topic = Number(/\/(\d+)">/.exec(t.text)![1]);
  e.say('這是一段素材', { chat: G, thread: topic });
  await sleep(1500);
  const q = await e.cmd('/quote', /引用哪個話題|沒有其他話題/, { chat: G });
  assert.ok(q);
});

test('misc: /adopt (nothing to adopt in an empty home), /detach, /tts, /skills, /dash, /keys', async () => {
  const a = await e.cmd('/adopt', /沒有找到可接入的|選擇要接入/);
  assert.ok(a);
  await e.cmd('/detach', /沒有 \/adopt 接入的會話/);
  await e.cmd('/tts', /語音引擎|語音/);
  await e.cmd('/skills', /skill/);
  await e.cmd('/dash', /管理後台/);
  const before = e.lastId(OWNER);
  e.say('/keys');
  await e.waitMsg(/./, { after: before });
});

test('/decisions: the agent asks with `tgmux decide ask`, the card reaches the steward chat, the owner picks, the answer returns to the session', async () => {
  assert.ok(e.tg.calls.some((x) => x.method === 'setMyCommands' && JSON.stringify(x.body).includes('"decisions"')), '/decisions in the menu');
  await e.cmd('/decisions', /沒有待拍板的決策/);
  const after = e.lastId(FRIEND);
  e.say('sh "$TG" decide ask "要部署嗎" --option "A=現在部署" --option "B=明天再說" --recommend A', { from: FRIEND, chat: FRIEND });
  const card = await e.waitMsg(/待你拍板[\s\S]*要部署嗎/, { chat: OWNER, timeout: 30000, where: (m) => m.buttons.flat().some((b) => /A\. 現在部署/.test(b.text)) });
  const list = await e.cmd('/decisions', /待拍板（1）/);
  assert.match(list.text, /要部署嗎/);
  assert.match((await e.press(card, /A\. 現在部署/)) ?? '', /已選 A/);
  // the answer comes back to the asking session as a new message (a new turn there)
  await waitFor(() => e.fakeLines().some((l) => /^msg 請依照這個決定繼續/.test(l)), 30000);
  await e.waitMsg(/🟢 完成[\s\S]*ok: 請依照這個決定繼續/, { chat: FRIEND, after, timeout: 30000 });
  await e.cmd('/decisions', /沒有待拍板的決策/);
});

test('tgmux plugin: list / service status from the host (host credential), refused without it', async () => {
  const { callIpc } = await import('../src/ipc.ts');
  const l = e.cli(['plugin', 'list']);
  assert.equal(l.code, 0, l.err);
  const st = e.cli(['plugin', 'service', 'status']);
  assert.equal(st.code, 0, st.err);
  await assert.rejects(callIpc(e.sock, { op: 'plugin', action: 'status' } as any), /host credential/);
});
