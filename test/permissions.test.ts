/** Who may do what in Telegram: whose turn it is, who answers, what only admins hand out, what goes with a revoke. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-perm-')));
process.env.TGMUX_HOME = path.join(tmp, 'home');
fs.mkdirSync(process.env.TGMUX_HOME, { recursive: true });
const { Manager } = await import('../src/manager.ts');
const { Store } = await import('../src/store.ts');
const { paths } = await import('../src/config.ts');
const { ChatFeatures } = await import('../src/chatcmd/features.ts');
const { IntegrationCommands } = await import('../src/api/commands.ts');
const { adminCommand } = await import('../src/admin.ts');
const { handleScheduleIpc, schedulePolicy, claimSchedule } = await import('../src/schedule/commands.ts');
const { Scheduler } = await import('../src/schedule/scheduler.ts');
const { BotHub } = await import('../src/bots.ts');

const ADMIN = 1, USER = 2, GUEST = 9;
const G = -100;

const sent: { t: any; html: string; o?: any }[] = [];
let n = 0;
const tx: any = {
  send: async (t: any, html: string, o?: any) => (sent.push({ t, html, o }), ++n),
  edit: async () => {},
  sendFile: async () => {},
  typing: async () => {},
  react: async () => {},
};
/** An agent whose turns stay open until the test ends them. */
class HoldRunner {
  persistent = false;
  sent: string[] = [];
  constructor(
    readonly opts: any,
    readonly ev: any,
  ) {}
  async start() {
    this.ev.init('cli-1');
  }
  async send(p: string) {
    this.sent.push(p);
  }
  end() {
    this.ev.turnEnd({ ok: true });
  }
  async interrupt() {
    return false;
  }
  async stop() {
    this.ev.exit(0);
  }
  alive() {
    return true;
  }
}
const mkCfg = (): any => ({
  allowedUsers: [ADMIN, USER],
  admins: [ADMIN],
  agents: { a: { driver: 'acp', command: ['x'] }, box: { driver: 'acp', command: ['x'], sandbox: true } },
  defaultAgent: 'a',
  defaultCwd: tmp,
  permissionMode: 'default',
  extraArgs: [],
  idleMinutes: 30,
  editIntervalMs: 5,
  replyMode: 'observe',
  bots: [{ name: 'main' }, { name: 'b2', allowedUsers: [ADMIN] }],
});
const managers: any[] = [];
function setup(cfg = mkCfg()) {
  const store = new Store(path.join(tmp, `state-${managers.length}.json`));
  const runners: HoldRunner[] = [];
  const m: any = new Manager(cfg, store, tx, tmp);
  m.runnerFactory = (_s: any, o: any, ev: any) => (runners.push(new HoldRunner(o, ev)), runners.at(-1));
  managers.push(m);
  return { cfg, store, m, runners };
}
after(async () => {
  for (const m of managers) await m.shutdown().catch(() => {});
});
const until = async (f: () => boolean) => {
  for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(f(), 'timed out');
};
const T = { chatId: G, bot: 'main' };

test('a turn acts for its own sender: automation has nobody, joining never raises it', async () => {
  const { m, store, runners } = setup();
  await m.onMessage({ target: T, text: 'hi', fromId: ADMIN });
  const id = store.listActive()[0].id;
  assert.equal(m.callerOf(id), ADMIN);
  assert.equal(store.get(id)!.turn?.callerId, ADMIN, 'kept for a daemon restart');
  await m.onMessage({ target: T, text: 'me too', fromId: GUEST });
  assert.equal(m.callerOf(id), GUEST, 'a guest in the admin\'s turn: no admin rights');
  await m.onMessage({ target: T, text: 'again', fromId: ADMIN });
  assert.equal(m.callerOf(id), GUEST, 'and nobody lifts it back');
  runners[0].end();
  await until(() => !m.isBusy(id));
  await m.onMessage({ target: T, text: 'mine', fromId: ADMIN });
  assert.equal(m.callerOf(id), ADMIN);
  runners[0].end();
  await until(() => !m.isBusy(id));
  void m.onMessage({ target: T, text: 'webhook', auto: {} });
  await until(() => m.isBusy(id));
  assert.equal(m.callerOf(id), undefined, 'automation does not inherit the last person');
  runners[0].end();
  await until(() => !m.isBusy(id));
  // 🔁 acts for whoever pressed it.
  await m.onButton(`retry:${id}`, USER);
  await until(() => m.isBusy(id));
  assert.equal(m.callerOf(id), USER);
});

test('questions: users and the guest whose turn it is answer; others neither answer nor reach the dialog', async () => {
  const { m, store } = setup();
  await m.onMessage({ target: T, text: 'hi', fromId: ADMIN });
  const rec = store.listActive()[0];
  const ask = () => {
    const p = m.onIpc({ op: 'ask', session: rec.id, secret: rec.secret, questions: [{ question: 'Deploy?', allowOther: true, options: [{ label: 'yes' }, { label: 'no' }] }] });
    return p.then((r: any) => r.answers);
  };
  let done: any;
  void ask().then((a: any) => (done = a));
  await until(() => /Deploy\?/.test(sent.at(-1)!.html));
  const yes = sent.at(-1)!.o.buttons.flat()[0].data;
  assert.equal(m.buttonOwner(yes).bot, 'main');
  assert.match(await m.onButton(yes, GUEST), /問別人的/);
  await m.onMessage({ target: T, text: 'yes', fromId: GUEST });
  assert.match(sent.at(-1)!.html, /等別人回答/);
  assert.equal(done, undefined);
  assert.equal(m.callerOf(rec.id), ADMIN, 'the refused message did not join');
  assert.equal(await m.onButton(yes, USER), 'yes');
  await until(() => !!done);
  // A guest who writes into the admin's turn does not get to answer it, and the turn is still the admin's to answer.
  await m.onMessage({ target: T, text: 'hello', fromId: GUEST });
  assert.equal(m.callerOf(rec.id), GUEST);
  assert.deepEqual(m.peopleOf(rec.id), [ADMIN, GUEST]);
  done = undefined;
  void ask().then((a: any) => (done = a));
  await until(() => /Deploy\?/.test(sent.at(-1)!.html) && !!sent.at(-1)!.o?.buttons);
  assert.match(await m.onButton(sent.at(-1)!.o.buttons.flat()[0].data, GUEST), /問別人的/);
});

test('buttons know their bot and chat', () => {
  const { m, store } = setup();
  const rec = store.create({ chatId: -7, bot: 'b2' }, tmp, 'a');
  for (const k of ['stop', 'shot', 'disp', 'retry', 'restart', 'rs', 'term']) assert.equal(m.buttonOwner(`${k}:${rec.id}`).bot, 'b2', k);
  assert.equal(m.buttonOwner('stop:nope'), undefined);
});

function chat() {
  const s = setup();
  const f = new ChatFeatures({ cfg: s.cfg, store: s.store, manager: s.m, tx, home: fs.mkdtempSync(path.join(tmp, 'f-')) } as any);
  const h = f.tgHooks('main');
  const cmd = (userId: number, name: string, arg: string, chatId = G) => h.command({ chatId, bot: 'main' }, name, arg, { userId, operator: true, chatType: chatId > 0 ? 'private' : 'supergroup', messageId: 1, mentions: [] } as any);
  return { ...s, f, h, cmd };
}

test('/grant, /oncall and bot-wide roles are for admins of the bot', async () => {
  const { f, h, cmd } = chat();
  for (const arg of ['', 'all', '12345']) assert.match((await cmd(USER, 'grant', arg))!, /只有這個 bot 的管理者/);
  assert.match((await cmd(USER, 'grant', '12345', USER))!, /管理者/, 'nor bot-wide from a private chat');
  assert.match((await cmd(USER, 'oncall', `bind ${tmp}`))!, /管理者/);
  assert.match((await cmd(USER, 'oncall', 'unbind'))!, /管理者/);
  assert.doesNotMatch((await cmd(USER, 'oncall', 'status'))!, /管理者/);
  for (const a of ['team set x', 'team delete', 'cap set x', 'cap clear', 'profile set p x', 'profile delete p']) assert.match((await cmd(USER, 'role', a))!, /管理者/, a);
  assert.doesNotMatch((await cmd(USER, 'role', 'set be brief'))!, /管理者/);
  assert.equal(f.grants.chatAll('main', G), false);
  assert.match((await cmd(ADMIN, 'grant', ''))!, /已放開整個群組/);
  assert.match((await cmd(USER, 'revoke', ''))!, /已收回/, 'taking away stays open to users');
  // Request card: a user of the bot who is no admin cannot approve it; the approver sees the whole ask.
  await h.request({ target: T, userId: GUEST, name: 'g', messageId: 5, text: `hello ${'x'.repeat(300)} then the odd part`, chatType: 'supergroup' } as any);
  const card = sent.at(-1)!;
  assert.match(card.html, /then the odd part/);
  const ok = card.o.buttons.flat().find((b: any) => /:ok$/.test(b.data)).data;
  assert.deepEqual(f.buttonOwner(ok), { bot: 'main', chatId: G });
  const press = (userId: number) => h.callback(ok, { userId, operator: true, chatId: G } as any);
  assert.match((await press(USER))!.toast, /管理者/);
  assert.equal(f.mayTalk('main', G, GUEST), false);
  await press(ADMIN);
  assert.equal(f.mayTalk('main', G, GUEST), true);
  f.stop();
});

test('no admins configured: users of the bot count as admins, strangers do not', async () => {
  const { cfg, f, h } = chat();
  cfg.admins = [];
  await h.request({ target: T, userId: GUEST, name: 'g', messageId: 5, text: 'hi', chatType: 'supergroup' } as any);
  const ok = sent.at(-1)!.o.buttons.flat().find((b: any) => /:ok$/.test(b.data)).data;
  assert.match((await h.callback(ok, { userId: GUEST, operator: false, chatId: G } as any))!.toast, /管理者/);
  assert.equal(f.mayTalk('main', G, GUEST), false);
  await h.callback(ok, { userId: USER, operator: true, chatId: G } as any);
  assert.equal(f.mayTalk('main', G, GUEST), true);
});

test('/term outside the chat with that person: the link goes to them, not to the group', async () => {
  const { m } = setup();
  m.termLink = async () => ({ url: 'http://x/secret', minutes: 5 });
  assert.doesNotMatch((await m.command(T, 'term', '', { id: USER }))!, /secret/);
  assert.equal(sent.at(-1)!.t.chatId, USER);
  assert.match(sent.at(-1)!.html, /secret/);
  assert.match((await m.command({ chatId: USER, bot: 'main' }, 'term', '', { id: USER }))!, /secret/);
});

test('defaultOncall: only a user of the bot opens a group', () => {
  const { cfg, h } = chat();
  cfg.defaultOncall = { enabled: true, workingDir: tmp };
  assert.equal(h.talk({ chatId: -300 }, GUEST, false).ok, false);
  assert.equal(h.talk({ chatId: -300 }, GUEST, false).ok, false, 'however often they ask');
  h.talk({ chatId: -300 }, USER, true);
  assert.equal(h.talk({ chatId: -300 }, GUEST, false).ok, true);
});

test('/admin revoke takes grants and assistant chats along and never empties a bot\'s own list', async () => {
  const { cfg, store, f } = chat();
  f.start();
  f.grants.grant('main', G, USER, {});
  f.grants.grant('b2', 'global', USER, {});
  store.setChatSettings(G, { assistantOwner: USER }, 'main');
  cfg.bots[1].allowedUsers = [USER];
  fs.writeFileSync(paths.config, JSON.stringify({ allowedUsers: cfg.allowedUsers, admins: cfg.admins, bots: cfg.bots }), { mode: 0o600 });
  const d: any = { cfg, sessions: () => [], closeById: async () => true, dm: async () => {} };
  const who: any = { userId: ADMIN, target: { chatId: ADMIN }, isPrivate: true, bot: 'main' };
  assert.match(await adminCommand(d, who, `revoke ${USER}`), /b2.*最後一人/);
  assert.deepEqual(cfg.bots[1].allowedUsers, [USER]);
  assert.ok(cfg.allowedUsers.includes(USER), 'refused as a whole');
  cfg.bots[1].allowedUsers = [USER, ADMIN];
  assert.match(await adminCommand(d, who, `revoke ${USER}`), /立即生效/);
  assert.deepEqual(f.grants.list(), []);
  assert.equal(store.chatSettings(G, 'main').assistantOwner, undefined);
  f.stop();
  // An admin of one bot does not get the lists of the others.
  cfg.bots[0].admins = [USER];
  cfg.bots[0].allowedUsers = [USER];
  assert.doesNotMatch(await adminCommand(d, { ...who, userId: USER }, 'users'), /b2/);
});

test('schedules: a guest leaves none behind; a sandboxed session names no agent outside', async () => {
  const sch = new Scheduler({ file: path.join(tmp, 'sch.json'), deliver: async () => ({}) } as any);
  const policy = schedulePolicy(undefined, () => [ADMIN], () => [ADMIN, USER]);
  const rec: any = { id: 's1', target: T, agent: 'box' };
  const add = (userId: number | undefined, x: any = {}, c: any = {}) => handleScheduleIpc({ op: 'schedule', action: 'add', spec: 'every 1h', prompt: 'p', ...x } as any, sch, { rec, userId, policy, ...c }, 'main') as Promise<any>;
  await assert.rejects(add(GUEST), /臨時授權/);
  const s = (await add(USER)).schedule;
  assert.throws(() => claimSchedule(sch, s.id, GUEST, policy), /臨時授權/);
  await assert.rejects(handleScheduleIpc({ op: 'schedule', action: 'remove', id: s.id } as any, sch, { rec, userId: GUEST, policy: { ...policy, manage: 'allowed' } }, 'main'), /臨時授權/);
  const box = { sandboxed: true, escapes: (a: string) => a !== 'box' };
  await assert.rejects(add(USER, { agent: 'a' }, box), /沙箱/);
  await add(USER, { agent: 'box' }, box);
  await assert.rejects(add(undefined), /self/, 'nobody behind the turn');
});

test('handoff: only to a bot the person may use, and in their name', async () => {
  const got: any[] = [];
  const hub: any = new BotHub([{ name: 'main' }, { name: 'b2' }] as any, { tx, deliver: async (t: any, _x: string, from?: number) => void got.push([t.bot, from]), callerOf: (id: string) => Number(id), peopleOf: (id: string) => [ADMIN, Number(id)], mayTalk: (b: string, _c: number, u: number) => b === 'main' || u === ADMIN } as any);
  hub.register({ spec: { name: 'main' }, id: 1, inChat: async () => true });
  hub.register({ spec: { name: 'b2' }, id: 2, inChat: async () => true });
  const rec = (u: number): any => ({ id: String(u), target: T, status: 'active' });
  await assert.rejects(hub.handoff(rec(USER), 'b2', 'x'), /沒有 bot「b2」的使用權/);
  await hub.handoff(rec(ADMIN), 'b2', 'x');
  assert.deepEqual(got, [['b2', ADMIN]]);
});

test('/adopt leaves conversations of other bots alone', async () => {
  const { store, cfg } = setup();
  const theirs = store.create({ chatId: -7, bot: 'b2' }, tmp, 'c');
  store.update(theirs, { cliSessionId: 'aaaaaaaa-1111', status: 'closed' });
  const own = new Map();
  const c = new IntegrationCommands({ store, tx, agents: { c: { driver: 'claude-stream', command: ['claude'] } }, agentFor: () => 'c', adopted: { get: () => undefined, all: () => Object.fromEntries(own) }, tmux: async () => '', history: () => [{ kind: 'claude', id: 'aaaaaaaa-1111', mtime: 1 }, { kind: 'claude', id: 'bbbbbbbb-2222', mtime: 1 }], closeById: async () => true } as any);
  assert.deepEqual((await c.candidates(T)).filter((x: any) => x.kind === 'history').map((x: any) => x.item.id), ['bbbbbbbb-2222']);
  assert.match(await c.adopt(T, 'aaaaaaaa', USER), /其他聊天/);
  assert.match(await c.adopt(T, 'aaaaaaaa-1111', USER), /其他聊天/);
  assert.ok(cfg);
});

test('out of a sandbox only an admin leads: /agent, hand-offs, workflows', async () => {
  const cfg = mkCfg();
  cfg.defaultAgent = 'box';
  const { m, store } = setup(cfg);
  const T = { chatId: G, bot: 'main' };
  assert.match((await m.command(T, 'agent', 'a', { id: USER }))!, /沙箱/);
  assert.equal(m.agentFor(T), 'box');
  const boxed = store.create(T, tmp, 'box');
  const open = store.create({ chatId: -101, bot: 'b2' }, tmp, 'a');
  assert.deepEqual([m.escapes(boxed, open.target), m.escapes(boxed, { chatId: G, bot: 'b2' }), m.escapes(open, T), m.escapes(T, T, 'a')], [true, false, false, true]);
  await m.command(T, 'agent', 'a', { id: ADMIN });
  assert.equal(m.agentFor(T), 'a');
  const hub = new BotHub([{ name: 'main', token: 'x' }, { name: 'b2', token: 'y' }] as any, { tx, deliver: async () => assert.fail('not delivered'), escapes: (rec: any, to: any) => !to || m.escapes(rec, to) } as any);
  for (const name of ['main', 'b2']) hub.register({ spec: { name }, id: 1, inChat: async () => true } as any);
  store.create({ chatId: G, bot: 'b2' }, tmp, 'a');
  const boxed2 = store.create({ chatId: G, threadId: 3, bot: 'main' }, tmp, 'box');
  store.create({ chatId: G, threadId: 3, bot: 'b2' }, tmp, 'a');
  await assert.rejects(hub.handoff(boxed2, 'b2', 'do it'), /沙箱/);
});
