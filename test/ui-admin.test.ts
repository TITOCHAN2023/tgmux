import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-uiadmin-'));
process.env.TGMUX_HOME = home;
const { adminCommand, accessEvents, adminsFor, isAdmin } = await import('../src/admin.ts');
const { paths } = await import('../src/config.ts');
const { CommandMenus } = await import('../src/tg.ts');
const { Manager } = await import('../src/manager.ts');
const { Store } = await import('../src/store.ts');
import type { Runner, RunnerEvents } from '../src/runners/types.ts';
import type { SendOpts, Transport } from '../src/transport.ts';
import type { Target } from '../src/store.ts';

const readCfg = () => JSON.parse(fs.readFileSync(paths.config, 'utf8'));

const sessions = [
  { id: 'aaaa1111-0000-0000-0000-000000000001', agent: 'claude', target: { chatId: 5, bot: 'main' }, status: 'idle' },
  { id: 'bbbb2222-0000-0000-0000-000000000002', agent: 'codex', target: { chatId: 5, bot: 'ops' }, status: 'busy' },
] as any;

function deps(cfg: any) {
  const closed: string[] = [];
  return { closed, d: { cfg, sessions: () => sessions, closeById: async (id: string) => (closed.push(id), true), dm: async () => {} } };
}

test('per-bot admins: bots[].admins overrides the global list; promote/demote change that list only', async () => {
  const raw = { allowedUsers: [1, 2, 3], admins: [1], bots: [{ name: 'main' }, { name: 'Ops', admins: [2], allowedUsers: [2, 3] }] };
  fs.writeFileSync(paths.config, JSON.stringify(raw, null, 2), { mode: 0o600 });
  const cfg: any = JSON.parse(JSON.stringify(raw));
  const { d, closed } = deps(cfg);
  assert.deepEqual(adminsFor(cfg, 'ops'), [2]);
  assert.deepEqual(adminsFor(cfg, 'main'), [1], 'no own list → global');
  assert.deepEqual(adminsFor(cfg, undefined), [1]);
  assert.ok(isAdmin(cfg, 1, 'main') && !isAdmin(cfg, 1, 'ops') && isAdmin(cfg, 2, 'ops'));

  const ops = (userId: number) => ({ userId, target: { chatId: 5, bot: 'ops' }, isPrivate: true, bot: 'ops' });
  assert.match(await adminCommand(d, ops(1), 'users'), /只有這個 bot 的管理者/);
  const users = await adminCommand(d, ops(2), 'users');
  assert.match(users, /★ <code>2<\/code> 管理者（你）/);
  assert.match(users, /• <code>3<\/code>/);
  assert.doesNotMatch(users, /<code>1<\/code>/, 'the bot’s own allow-list');

  let changed = 0;
  const on = () => changed++;
  accessEvents.on('admins', on);
  assert.match(await adminCommand(d, ops(2), 'promote 1'), /不在允許名單/);
  assert.match(await adminCommand(d, ops(2), 'promote 3'), /設為管理者（bot <code>ops<\/code>）/);
  assert.deepEqual(cfg.bots[1].admins, [2, 3]);
  assert.deepEqual(readCfg().bots[1].admins, [2, 3]);
  assert.deepEqual(readCfg().admins, [1], 'global list untouched');
  assert.match(await adminCommand(d, ops(3), 'demote 2'), /取消/);
  assert.deepEqual(readCfg().bots[1].admins, [3]);
  assert.match(await adminCommand(d, ops(3), 'demote 3'), /最後一位管理者/);
  assert.equal(changed, 2);

  // Sessions / kill are limited to the bot's own sessions.
  const list = await adminCommand(d, ops(3), 'sessions');
  assert.match(list, /bbbb2222/);
  assert.doesNotMatch(list, /aaaa1111/);
  assert.match(await adminCommand(d, ops(3), 'kill aaaa'), /沒有進行中的會話/);
  assert.match(await adminCommand(d, ops(3), 'kill bbbb'), /已關閉/);
  assert.deepEqual(closed, ['bbbb2222-0000-0000-0000-000000000002']);
  // A global admin on the main bot still sees everything.
  const all = await adminCommand(d, { userId: 1, target: { chatId: 5 }, isPrivate: true, bot: 'main' }, 'sessions');
  assert.match(all, /aaaa1111[\s\S]*bbbb2222/);

  // Revoke removes the user from every list, per-bot admin lists included.
  assert.match(await adminCommand(d, { userId: 1, target: { chatId: 5 }, isPrivate: true, bot: 'main' }, 'revoke 3'), /立即生效/);
  assert.deepEqual(readCfg().bots[1], { name: 'Ops', admins: [], allowedUsers: [2] });
  assert.equal(changed, 3);
  accessEvents.off('admins', on);
});

test('command menus: default scope for all, /cot and /admin added in admins’ private chats, refreshed on change', async () => {
  const calls: any[] = [];
  const api = {
    setMyCommands: async (cmds: any[], o?: any) => void calls.push(['set', o?.scope?.chat_id ?? 'default', cmds.map((c) => c.command)]),
    deleteMyCommands: async (o?: any) => void calls.push(['del', o?.scope?.chat_id]),
  };
  let admins = [7];
  const m = new CommandMenus({ api } as any, [{ command: 'new', description: 'n' }, { command: 'help', description: 'h' }], () => admins, () => [7, 8]);
  await m.init();
  assert.deepEqual(calls, [
    ['set', 'default', ['new', 'help']],
    ['del', 8],
    ['set', 7, ['new', 'cot', 'admin', 'help']],
  ]);
  calls.length = 0;
  await m.refresh();
  assert.deepEqual(calls, [], 'nothing changed');
  admins = [8];
  await m.refresh();
  assert.deepEqual(calls, [
    ['set', 8, ['new', 'cot', 'admin', 'help']],
    ['del', 7],
  ]);
});

// ---------------------------------------------------------------- manager: closed sessions for the dashboard

class Tx implements Transport {
  n = 0;
  sent: { t: Target; html: string }[] = [];
  async send(t: Target, html: string, _o?: SendOpts) {
    this.sent.push({ t, html });
    return ++this.n;
  }
  async edit() {}
  async sendFile() {}
  async typing() {}
  async react() {}
}

class FakeRunner implements Runner {
  persistent = false;
  dead = false;
  constructor(readonly ev: RunnerEvents, readonly resumeId?: string) {}
  async start() {
    this.ev.init(this.resumeId ?? 'cli-1');
  }
  async send() {
    queueMicrotask(() => {
      this.ev.text('ok');
      this.ev.turnEnd({ ok: true });
    });
  }
  async interrupt() {
    return false;
  }
  async stop() {
    this.dead = true;
  }
  alive() {
    return !this.dead;
  }
}

const managers: any[] = [];
after(async () => {
  for (const m of managers) await m.shutdown();
});

test('manager: closed sessions listed newest first; resumeById reopens in its own chat', async () => {
  const tx = new Tx();
  const store = new Store(path.join(home, 'state.json'));
  const cfg: any = {
    allowedUsers: [1],
    admins: [1],
    defaultCwd: home,
    defaultAgent: 'cc',
    agents: { cc: { driver: 'claude-stream', command: ['claude'] } },
    permissionMode: 'default',
    extraArgs: [],
    idleMinutes: 30,
    editIntervalMs: 0, replyMode: "observe",
  };
  const m = new Manager(cfg, store, tx, path.join(home, 'bin'));
  managers.push(m);
  m.runnerFactory = (_s: any, o: any, ev: RunnerEvents) => new FakeRunner(ev, o.resumeId);
  const T = { chatId: -100, threadId: 4 };
  await m.onMessage({ target: T, text: 'first task' });
  await new Promise((r) => setTimeout(r, 30));
  const first = store.activeFor('main/-100:4')!;
  await m.command(T, 'close', '');
  await m.onMessage({ target: T, text: 'second' });
  await new Promise((r) => setTimeout(r, 30));
  const second = store.activeFor('main/-100:4')!;

  const closed = m.listClosed();
  assert.equal(closed.length, 1);
  assert.equal(closed[0].id, first.id);
  assert.equal(closed[0].lastPrompt, 'first task');
  assert.equal(closed[0].replaces, second.id, 'resuming will close the current one');
  assert.equal(closed[0].resumable, true);

  const r = await m.resumeById(first.id);
  assert.equal(r.ok, true);
  assert.equal(store.activeFor('main/-100:4')!.id, first.id);
  assert.equal(store.get(second.id)!.status, 'closed');
  assert.ok(tx.sent.some((s) => s.t.threadId === 4 && /已恢復會話[\s\S]*由管理後台恢復/.test(s.html)));
  assert.match((await m.resumeById(first.id)).message, /已在進行中/);
  assert.match((await m.resumeById('ffffffff-0000-0000-0000-000000000000')).message, /找不到/);
});
