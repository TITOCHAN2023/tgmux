import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

// paths are resolved at import time, so point TGMUX_HOME at a temp dir first.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-sess-'));
process.env.TGMUX_HOME = home;
const { Manager } = await import('../src/manager.ts');
const { Store, keyOf } = await import('../src/store.ts');
const { UsageLedger, summarize } = await import('../src/usage/ledger.ts');
import type { Runner, RunnerEvents } from '../src/runners/types.ts';
import type { SendOpts, Transport } from '../src/transport.ts';
import type { Target } from '../src/store.ts';

class FakeTx implements Transport {
  n = 0;
  msgs = new Map<number, { t: Target; html: string; opts?: SendOpts }>();
  topics = 100;
  topicsSupported = true;
  async send(t: Target, html: string, opts?: SendOpts) {
    const id = ++this.n;
    this.msgs.set(id, { t, html, opts });
    return id;
  }
  async edit(t: Target, id: number, html: string, opts?: SendOpts) {
    this.msgs.set(id, { t, html, opts });
  }
  async sendFile() {}
  async typing() {}
  async react() {}
  async createTopic(_chatId: number, _name: string) {
    if (!this.topicsSupported) throw new Error('Bad Request: the chat is not a forum');
    return ++this.topics;
  }
  all(): string[] {
    return [...this.msgs.values()].map((m) => m.html);
  }
  last(): { t: Target; html: string; opts?: SendOpts } {
    return [...this.msgs.values()].at(-1)!;
  }
}

class FakeRunner implements Runner {
  persistent = false;
  sent: string[] = [];
  stopped = false;
  constructor(readonly opts: any, readonly ev: RunnerEvents) {}
  async start() {
    this.ev.init(this.opts.resumeId && !this.opts.extraArgs.includes('--fork-session') ? this.opts.resumeId : `cli-${Math.random().toString(16).slice(2, 10)}`);
  }
  async send(text: string) {
    this.sent.push(text);
    queueMicrotask(() => {
      this.ev.text(`echo: ${text.slice(0, 20)}`);
      this.ev.tool('🔧 Bash: ls');
      this.ev.usage?.({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 1000, contextUsed: 50_000, contextWindow: 200_000, model: 'm1' });
      this.ev.turnEnd({ ok: true });
    });
  }
  async interrupt() {
    return false;
  }
  async stop() {
    this.stopped = true;
    this.ev.exit(0);
  }
  alive() {
    return !this.stopped;
  }
}

const cfg: any = {
  allowedUsers: [1],
  admins: [],
  defaultCwd: home,
  defaultAgent: 'cc',
  agents: { cc: { driver: 'claude-stream', command: ['claude'] }, cx: { driver: 'codex-app', command: ['codex'] }, gen: { driver: 'acp', command: ['x'] } },
  permissionMode: 'default',
  extraArgs: [],
  idleMinutes: 30,
  editIntervalMs: 0, replyMode: "observe",
};

const runners: FakeRunner[] = [];
const managers: InstanceType<typeof Manager>[] = [];
function setup(over: Partial<typeof cfg> = {}) {
  const tx = new FakeTx();
  const store = new Store(path.join(home, `state-${Math.random()}.json`));
  const m = new Manager({ ...cfg, ...over }, store, tx, path.join(home, 'bin'));
  const ledger = new UsageLedger(path.join(home, `usage-${Math.random()}`));
  m.setUsageLedger(ledger, 'bot1');
  m.runnerFactory = (_spec, opts, ev) => {
    const r = new FakeRunner(opts, ev);
    runners.push(r);
    return r;
  };
  managers.push(m);
  return { tx, store, m, ledger };
}
after(async () => {
  for (const m of managers) await m.shutdown();
});

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const T: Target = { chatId: -100, threadId: 7 };

test('usage events: ledger lines, ownership markers, footer, session totals', async () => {
  const { tx, store, m, ledger } = setup();
  await m.onMessage({ target: T, text: 'hello', fromId: 42 });
  await tick();
  const rec = store.activeFor('main/-100:7')!;
  assert.equal(rec.lastPrompt, 'hello');
  assert.deepEqual(rec.usage, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 1000, cacheWriteTokens: 0 });
  assert.deepEqual(rec.context, { used: 50_000, window: 200_000 });

  const files = fs.readdirSync(ledger.dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/);
  assert.equal(fs.statSync(path.join(ledger.dir, files[0])).mode & 0o777, 0o600);
  const { records } = ledger.read();
  const own = records.filter((r) => r.kind === 'ownership');
  const turns = records.filter((r) => !r.kind);
  assert.ok(own.length >= 1, 'ownership marker at spawn');
  assert.equal(own[0].inputTokens, 0);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].callerId, 42);
  assert.equal(turns[0].bot, 'bot1');
  assert.equal(turns[0].chatId, -100);
  assert.equal(turns[0].threadId, 7);
  assert.equal(turns[0].agent, 'cc');
  assert.equal(turns[0].model, 'm1');
  assert.equal(turns[0].totalCacheReadTokens, 1000);

  const final = tx.all().find((h) => h.includes('完成'))!;
  assert.match(final, /輸入 1\.1k · 輸出 20 · 上下文 50k\/200k \(25%\)/);
  assert.match(final, /Bash: ls/); // tool timeline (status panel)

  // second turn: cumulative totals grow; ledger sums deltas.
  await m.onMessage({ target: T, text: 'again', fromId: 42 });
  await tick();
  assert.equal(store.activeFor('main/-100:7')!.usage!.inputTokens, 200);
  const s = summarize(ledger.read().records, 'agent');
  assert.equal(s.total.turns, 2);
  assert.equal(s.total.cacheReadTokens, 2000);
  assert.equal(s.rows[0].key, 'cc');
  assert.equal(s.total.sessions, 1);
});

test('usage arriving after turnEnd still updates the footer; showUsageInFooter=false hides it', async () => {
  const { tx, m } = setup();
  m.runnerFactory = (_s, opts, ev) => {
    const r = new FakeRunner(opts, ev);
    r.send = async () => {
      queueMicrotask(() => {
        ev.text('hi');
        ev.turnEnd({ ok: true });
        setTimeout(() => ev.usage?.({ inputTokens: 5, outputTokens: 7 }), 5);
      });
    };
    return r;
  };
  await m.onMessage({ target: { chatId: 5 }, text: 'x' });
  await tick(60);
  assert.match(tx.all().find((h) => h.includes('完成'))!, /輸入 5 · 輸出 7/);

  const b = setup({ showUsageInFooter: false });
  await b.m.onMessage({ target: { chatId: 6 }, text: 'x' });
  await tick();
  const done = b.tx.all().find((h) => h.includes('完成'))!;
  assert.doesNotMatch(done, /輸入/);
});

test('/cot off hides tool lines for the whole chat', async () => {
  const { tx, m, store } = setup();
  assert.match((await m.command(T, 'cot', 'off'))!, /已關閉/);
  assert.equal(store.chatSettings(T.chatId).cot, false);
  await m.onMessage({ target: { chatId: T.chatId, threadId: 99 }, text: 'q' });
  await tick();
  const done = tx.all().find((h) => h.includes('完成'))!;
  assert.doesNotMatch(done, /Bash/);
  assert.match(done, /echo: q/);
  assert.match((await m.command(T, 'cot', ''))!, /已隱藏/);
});

test('/rename, /close, /sessions, /resume keep and reopen the same CLI session', async () => {
  const { tx, m, store } = setup();
  await m.onMessage({ target: T, text: 'first' });
  await tick();
  const rec = store.activeFor('main/-100:7')!;
  const cli = rec.cliSessionId;
  assert.ok(cli);
  assert.match((await m.command(T, 'rename', '  my   task  '))!, /my task/);
  assert.equal(rec.title, 'my task');
  assert.match(await m.command(T, 'status', '') as string, /my task/);
  assert.equal(m.listSessions()[0].title, 'my task');

  await m.command(T, 'close', '');
  assert.equal(store.activeFor('main/-100:7'), undefined);
  assert.equal(store.get(rec.id)!.status, 'closed');
  assert.ok(store.get(rec.id)!.closedAt);

  assert.equal(await m.command(T, 'sessions', ''), '');
  const list = tx.last();
  assert.match(list.html, /最近關閉/);
  assert.match(list.html, /my task/);
  assert.equal(list.opts!.buttons![0][0].data, `rs:${rec.id}`);

  // /resume with no session here reopens the last closed one.
  const out = (await m.command(T, 'resume', ''))!;
  assert.match(out, /已恢復會話/);
  assert.equal(store.activeFor('main/-100:7')!.id, rec.id);
  await m.onMessage({ target: T, text: 'second' });
  await tick();
  const r = runners.at(-1)!;
  assert.equal(r.opts.resumeId, cli, 'relaunched with --resume of the same CLI session');
  assert.equal(store.get(rec.id)!.cliSessionId, cli);

  // With a live session, bare /resume is passed through to the CLI.
  assert.equal(await m.command(T, 'resume', ''), undefined);

  // Button path: close, then resume via the /sessions button.
  await m.command(T, 'close', '');
  assert.equal(await m.onButton(`rs:${rec.id}`), '已恢復');
  assert.equal(store.activeFor('main/-100:7')!.id, rec.id);

  // Resume by id prefix replaces the current session.
  await m.command(T, 'new', '');
  const fresh = store.activeFor('main/-100:7')!;
  assert.notEqual(fresh.id, rec.id);
  assert.match((await m.command(T, 'resume', rec.id.slice(0, 6)))!, /原會話/);
  assert.equal(store.activeFor('main/-100:7')!.id, rec.id);
  assert.equal(store.get(fresh.id)!.status, 'closed');
  assert.match((await m.command(T, 'resume', 'zzzz'))!, /用法/);
});

test('/retry resends the last prompt; /restart relaunches with resume and ignores the old runner', async () => {
  const { m, store } = setup();
  await m.onMessage({ target: T, text: 'do the thing' });
  await tick();
  const first = runners.at(-1)!;
  assert.equal(await m.command(T, 'retry', ''), '');
  await tick();
  assert.deepEqual(first.sent, ['do the thing', 'do the thing']);
  assert.match((await m.command(T, 'retry', ''))!, /10 秒/);

  const rec = store.activeFor('main/-100:7')!;
  const out = (await m.command(T, 'restart', ''))!;
  assert.match(out, /接續 CLI 會話/);
  const second = runners.at(-1)!;
  assert.notEqual(second, first);
  assert.ok(first.stopped);
  assert.equal(second.opts.resumeId, rec.cliSessionId);
  // The old runner's late exit must not detach the new runner.
  first.ev.exit(1);
  assert.equal(m.listSessions().find((s) => s.id === rec.id)!.status, 'idle');
});

test('/fork: Claude forks natively into a new topic', async () => {
  const { tx, m, store } = setup();
  await m.onMessage({ target: T, text: 'context' });
  await tick();
  const parent = store.activeFor('main/-100:7')!;
  const out = (await m.command(T, 'fork', 'write tests'))!;
  assert.match(out, /新話題/);
  await tick();
  const child = store.activeFor('main/-100:101')!;
  assert.ok(child);
  assert.equal(child.forkOf!.sessionId, parent.id);
  assert.equal(child.forkOf!.native, true);
  assert.equal(child.cwd, parent.cwd);
  assert.equal(child.agent, parent.agent);
  assert.equal(store.activeFor('main/-100:7')!.id, parent.id, 'parent stays active');
  const r = runners.at(-1)!;
  assert.equal(r.opts.resumeId, parent.cliSessionId);
  assert.ok(r.opts.extraArgs.includes('--fork-session'));
  assert.deepEqual(r.sent, ['write tests']);
  assert.notEqual(child.cliSessionId, parent.cliSessionId, 'forked CLI reports its own id');
  // Relaunch of the child resumes its own id, without --fork-session.
  await m.command({ chatId: -100, threadId: 101 }, 'restart', '');
  const r2 = runners.at(-1)!;
  assert.equal(r2.opts.resumeId, child.cliSessionId);
  assert.ok(!r2.opts.extraArgs.includes('--fork-session'));
  assert.ok(tx.all().some((h) => h.includes('分叉出新會話')));
});

test('/fork: Codex uses thread/fork (forkFrom); others get a history summary in the same chat when topics are unsupported', async () => {
  const { m, store } = setup({ defaultAgent: 'cx' });
  const P: Target = { chatId: 77 };
  await m.onMessage({ target: P, text: 'ctx' });
  await tick();
  const parent = store.activeFor('main/77:0')!;
  await m.command(P, 'fork', 'branch');
  await tick();
  const r = runners.at(-1)!;
  assert.equal(r.opts.forkFrom, parent.cliSessionId);
  assert.equal(r.opts.resumeId, undefined);

  const g = setup({ defaultAgent: 'gen' });
  g.tx.topicsSupported = false;
  let asked: string | undefined;
  g.m.setHistoryReader(async (q) => {
    asked = q.sessionId;
    return [
      { key: 'a', rev: 1, bot: 'b', chatId: 88, direction: 'in', sender: {}, text: 'please refactor foo', ts: 1 },
      { key: 'b', rev: 1, bot: 'b', chatId: 88, direction: 'out', sender: {}, text: 'done refactoring\n\n✓ 完成 · 3s', ts: 2 },
      { key: 'c', rev: 1, bot: 'b', chatId: 88, direction: 'in', sender: {}, text: '/status', ts: 3 },
      { key: 'd', rev: 1, bot: 'b', chatId: 88, direction: 'out', sender: {}, text: 'SECRET STATUS', ts: 4 },
    ];
  });
  const G: Target = { chatId: 88 };
  await g.m.onMessage({ target: G, text: 'ctx' });
  await tick();
  const gp = g.store.activeFor('main/88:0')!;
  assert.equal(await g.m.command(G, 'fork', 'next step'), '');
  const intro = g.tx.all().find((h) => h.includes('分叉出新會話'))!;
  assert.match(intro, /無法在這個聊天建立新話題/);
  assert.match(intro, /\/resume/);
  await tick();
  const child = g.store.activeFor('main/88:0')!;
  assert.notEqual(child.id, gp.id);
  assert.equal(g.store.get(gp.id)!.status, 'closed');
  assert.equal(child.forkOf!.native, false);
  assert.equal(asked, gp.id, 'summary reads the parent session history');
  const sent = runners.at(-1)!.sent[0];
  assert.match(sent, /使用者：please refactor foo/);
  assert.match(sent, /助理：done refactoring\n/);
  assert.doesNotMatch(sent, /完成 · 3s|\/status|SECRET STATUS/);
  assert.match(sent, /next step$/);
  assert.equal(runners.at(-1)!.opts.resumeId, undefined);
});

test('/usage summarises this chat', async () => {
  const { m } = setup();
  await m.onMessage({ target: T, text: 'hello' });
  await tick();
  const out = (await m.command(T, 'usage', ''))!;
  assert.match(out, /目前會話/);
  assert.match(out, /今天：1 回合/);
  assert.match(out, /cc：/);
});

test('store migration: v1 state gets closedAt and chats', () => {
  const f = path.join(home, 'old-state.json');
  fs.writeFileSync(
    f,
    JSON.stringify({
      sessions: { a: { id: 'a', key: '1:0', target: { chatId: 1 }, cwd: '/', mode: 'tmux', secret: 's', status: 'closed', createdAt: 1, updatedAt: 5 } },
      active: {},
      prefs: {},
    }),
  );
  const s = new Store(f);
  const r = s.get('a')!;
  assert.equal(r.agent, 'claude');
  assert.equal(r.closedAt, 5);
  assert.deepEqual(s.chatSettings(1), {});
  assert.equal(s.listForChat(1)[0].id, 'a');
});

test('multi-bot: /sessions, /resume, /cot and /usage are scoped per bot in the same chat', async () => {
  const { tx, m, store, ledger } = setup();
  m.setUsageLedger(ledger, (name) => `id-${name}`);
  const A: Target = { chatId: -300, threadId: 9, bot: 'main' };
  const B: Target = { chatId: -300, threadId: 9, bot: 'codex' };
  await m.onMessage({ target: A, text: 'from A' });
  await m.onMessage({ target: B, text: 'from B' });
  await tick();
  const ra = store.activeFor('main/-300:9')!;
  const rb = store.activeFor('codex/-300:9')!;
  assert.ok(ra && rb && ra.id !== rb.id, 'two bots, two sessions in one topic');
  await m.command(A, 'close', '');
  await m.command(B, 'close', '');
  await m.command(A, 'sessions', '');
  const listA = tx.last().html;
  assert.match(listA, new RegExp(ra.id.slice(0, 8)));
  assert.doesNotMatch(listA, new RegExp(rb.id.slice(0, 8)));
  // Another bot's session is not resumable here, by prefix or full id.
  assert.match((await m.command(A, 'resume', rb.id.slice(0, 8)))!, /找不到/);
  assert.match((await m.command(A, 'resume', rb.id))!, /找不到/);
  assert.match((await m.command(B, 'resume', ''))!, /已恢復會話/);
  assert.equal(store.activeFor('codex/-300:9')!.id, rb.id);
  assert.equal(store.activeFor('main/-300:9'), undefined);
  // /cot is per bot.
  await m.command(A, 'cot', 'off');
  assert.equal(store.chatSettings(-300, 'main').cot, false);
  assert.notEqual(store.chatSettings(-300, 'codex').cot, false);
  // Ledger lines carry each bot's id.
  const bots = new Set(ledger.read({}).records.map((r) => r.bot));
  assert.ok(bots.has('id-main') && bots.has('id-codex'));
});


test('i18n: a chat set to English gets English command output (no CJK), zh-TW chats keep Chinese', async () => {
  const CJK = /[　-〿㐀-䶿一-鿿＀-￯]/;
  const { tx, m } = setup();
  const E: Target = { chatId: -555, threadId: 3 };
  assert.match((await m.command(E, 'lang', 'en'))!, /English|en/);
  const help = (await m.command(E, 'help', ''))!;
  assert.match(help, /\/new \[path\] start a new session/);
  // Replies are HTML: Telegram refuses the whole message over one stray "<".
  const tags = (h: string) => h.replace(/<\/?(b|i|u|code|pre|a)\b[^<>]*>/g, '');
  for (const l of ['zh-TW', 'zh-CN', 'ja', 'ko', 'es', 'en']) {
    await m.command(E, 'lang', l);
    for (const out of [await m.command(E, 'help', ''), await m.command(E, 'lang', ''), await m.command(E, 'lang', '<x>')]) assert.doesNotMatch(tags(out!), /[<>]/, l);
  }
  assert.match(help, /\/lang &lt;language code&gt;\|auto/);
  assert.doesNotMatch(help, CJK);
  assert.match((await m.command(T, 'help', ''))!, /\/new \[路徑\] 開新會話[\s\S]*\/lang &lt;[^&]+&gt;\|auto/);
  assert.equal(await m.command(E, 'stop', ''), 'No turn is running.');
  assert.match((await m.command(E, 'status', ''))!, /^No session here yet\./);
  await m.onMessage({ target: E, text: 'hello' });
  await tick();
  for (const cmd of ['cot', 'forklist', 'agent']) {
    const out = (await m.command(E, cmd, ''))!;
    assert.doesNotMatch(out, CJK, `/${cmd}: ${out}`);
  }
  const { withLocale } = await import('../src/i18n/index.ts');
  assert.equal(withLocale('en', () => m.budgetCommand(E, '', 1)), 'No budgets configured (<code>budgets</code> in the config).');
  // (the context-window part of the usage line comes from src/usage/ledger.ts footerText)
  assert.match((await m.command(E, 'status', ''))!, /^Session <code>\w+<\/code>\nAgent: <code>cc<\/code>\nDirectory: [\s\S]*Process: idle\nUsage: total input 1\.1k · output 20/);
  assert.match((await m.command(E, 'usage', ''))!, /This chat today: 1 turn ·/);
  assert.match((await m.command(E, 'rename', 'job'))!, /Renamed session <code>\w+<\/code> to "job"/);
  await m.command(E, 'close', '');
  assert.equal(await m.command(E, 'sessions', ''), '');
  const list = tx.last().html;
  assert.match(list, /<b>Recently closed<\/b>/);
  assert.match(list, /topic 3 · closed (just now|1 minute ago)/);
  assert.doesNotMatch(list, CJK);
  assert.match((await m.command(E, 'resume', ''))!, /^Resumed session <code>\w+<\/code> "job"/);
});

test('tgmux rename: the agent names its session, numbered when taken; a /rename name stays', async () => {
  const { store, m } = setup();
  await m.onMessage({ target: T, text: 'a' });
  await tick();
  const other: Target = { chatId: -777 };
  await m.onMessage({ target: other, text: 'b' });
  await tick();
  const a = store.activeFor(keyOf(T))!;
  const b = store.activeFor(keyOf(other))!;
  assert.deepEqual(m.agentRename(a, '  login \n fix '), { title: 'login fix' });
  assert.deepEqual(m.agentRename(a, 'login fix'), { title: 'login fix' });
  assert.deepEqual(m.agentRename(b, 'login fix'), { title: 'login fix 1' });
  assert.throws(() => m.agentRename(b, ' '));
  await m.command(T, 'rename', 'mine');
  assert.throws(() => m.agentRename(a, 'x'), /mine/);
  assert.equal(a.title, 'mine');
});
