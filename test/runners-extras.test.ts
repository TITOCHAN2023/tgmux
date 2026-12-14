import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-rx-'));
process.env.TGMUX_HOME = home;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { TurnCredentials, sessionAuthFromEnv } = await import('../src/turn-cred.ts');
const { authIpc } = await import('../src/ipc-auth.ts');
const ask = await import('../src/runners/ask.ts');
const oc = await import('../src/runners/opencode-ask.ts');
const { bwrapArgs, sandboxExecProfile } = await import('../src/runners/sandbox.ts');
const { parsePricing, priceFor, estimateCost } = await import('../src/usage/pricing.ts');
const { UsageLedger, summarize, formatSummary } = await import('../src/usage/ledger.ts');
const { BudgetTracker, dayKey } = await import('../src/usage/budget.ts');
const { Manager } = await import('../src/manager.ts');
const { Store } = await import('../src/store.ts');
const { paths } = await import('../src/config.ts');
import type { Runner, RunnerEvents } from '../src/runners/types.ts';
import type { SendOpts, Transport } from '../src/transport.ts';
import type { Target } from '../src/store.ts';

const SID = '11111111-2222-3333-4444-555555555555';
const permFixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/claude-permission-request.json'), 'utf8'));

// ================================================================ per-turn credentials: persistence, process tokens

test('TurnCredentials persist hashes (0600) and restore an in-flight turn for the restart window only', () => {
  let now = 1_000_000;
  const dir = path.join(home, 'tc-persist');
  const a = new TurnCredentials(dir, 60_000, () => now, 30 * 60_000);
  const t1 = a.beginTurn(SID);
  const p = a.mintProcess(SID, true);
  const state = path.join(dir, 'state.json');
  const raw = fs.readFileSync(state, 'utf8');
  assert.equal(fs.statSync(state).mode & 0o777, 0o600);
  assert.ok(!raw.includes(t1) && !raw.includes(p), 'plain tokens never reach disk');
  assert.equal(fs.readFileSync(path.join(dir, SID, 'session'), 'utf8').trim(), p);

  // "daemon restart" 5 minutes later
  now += 5 * 60_000;
  const b = new TurnCredentials(dir, 60_000, () => now, 30 * 60_000);
  assert.deepEqual(b.verify(SID, t1), { ok: true, kind: 'turn' });
  assert.equal(b.restoredOpen(SID), true);
  assert.equal(b.inWindow(SID), true);
  assert.deepEqual(b.verify(SID, p, 'chat'), { ok: true, kind: 'process' });
  // The restored turn ends normally: grace applies.
  b.endTurn(SID);
  assert.equal(b.restoredOpen(SID), false);
  now += 61_000;
  assert.equal(b.verify(SID, t1).ok, false);
  assert.deepEqual(b.verify(SID, p, 'chat'), { ok: false, reason: 'outside_turn' });
  assert.deepEqual(b.verify(SID, p, 'read'), { ok: true, kind: 'process' }, 'process token: read ops any time');

  // A turn that never ends after a restart stops counting after the restart window.
  const c1 = new TurnCredentials(path.join(home, 'tc-p2'), 60_000, () => now, 10 * 60_000);
  const t2 = c1.beginTurn(SID);
  const c2 = new TurnCredentials(path.join(home, 'tc-p2'), 60_000, () => now, 10 * 60_000);
  assert.equal(c2.verify(SID, t2).ok, true);
  now += 11 * 60_000;
  assert.equal(c2.verify(SID, t2).ok, false);
  assert.equal(c2.inWindow(SID), false);
  // A new turn after the restart mints a fresh token (the old plain token is unknown to the new daemon).
  const t3 = c2.beginTurn(SID);
  assert.notEqual(t3, t2);

  // revoke removes it from disk too
  c2.revoke(SID);
  const c3 = new TurnCredentials(path.join(home, 'tc-p2'), 60_000, () => now, 10 * 60_000);
  assert.equal(c3.verify(SID, t3).ok, false);

  // restartWindowMs = 0: nothing persisted
  const d = new TurnCredentials(path.join(home, 'tc-p3'), 60_000, () => now, 0);
  d.beginTurn(SID);
  assert.equal(fs.existsSync(path.join(home, 'tc-p3', 'state.json')), false);
});

test('authIpc accepts the tmux session file token (ptok): read any time, chat only in the turn window', () => {
  let now = 9_000_000;
  const c = new TurnCredentials(path.join(home, 'tc-ptok'), 30_000, () => now, 0);
  const rec: any = { id: SID, secret: 'long-lived' };
  const store = { get: (id: string) => (id === rec.id ? rec : undefined) };
  const ptok = c.mintProcess(SID, true);
  const req = { op: 'history', session: SID, ptok };
  assert.equal(authIpc(store, c, 'grace', req, 'read'), rec);
  assert.throws(() => authIpc(store, c, 'grace', { ...req, op: 'send' }, 'chat'), /not in a turn/);
  const turn = c.beginTurn(SID);
  assert.equal(authIpc(store, c, 'never', { op: 'send', session: SID, ptok }, 'chat'), rec);
  // stale turn token + valid ptok: still accepted
  c.endTurn(SID);
  now += 31_000;
  assert.equal(authIpc(store, c, 'never', { op: 'history', session: SID, turn, ptok }, 'read'), rec);
  assert.throws(() => authIpc(store, c, 'never', { op: 'send', session: SID, turn, ptok }, 'chat'), /expired/);

  // Client side: the session file next to the turn file.
  const env = { TGMUX_SESSION: SID, TGMUX_TURN_FILE: c.filePath(SID) };
  const auth = sessionAuthFromEnv(paths.run, env as any)!;
  assert.equal(auth.secret, '');
  assert.equal(auth.ptok, ptok);
  assert.equal(auth.turn, turn);
});

// ================================================================ Claude PermissionRequest

test('Claude PermissionRequest: parse the real payload, allow / always (session-scoped) / deny output', () => {
  const perm = ask.claudePermFromHook(permFixture)!;
  assert.equal(perm.tool, 'Bash');
  assert.equal(perm.canAlways, true);
  assert.equal(ask.claudePermFromHook({ ...permFixture, tool_name: 'AskUserQuestion' }), null);
  assert.equal(ask.claudePermFromHook({ ...permFixture, hook_event_name: 'PreToolUse' }), null);

  const allow = JSON.parse(ask.claudePermOutput(permFixture, 'allow'));
  assert.deepEqual(allow, { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  const always = JSON.parse(ask.claudePermOutput({ ...permFixture, permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch:*' }], behavior: 'allow', destination: 'localSettings' }] }, 'always'));
  assert.deepEqual(always.hookSpecificOutput.decision.updatedPermissions, [
    { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch:*' }], behavior: 'allow', destination: 'session' },
  ]);
  const deny = JSON.parse(ask.claudePermOutput(permFixture, 'deny'));
  assert.equal(deny.hookSpecificOutput.decision.behavior, 'deny');
  assert.match(deny.hookSpecificOutput.decision.message, /denied/);
  assert.equal(ask.claudePermOutput(permFixture, undefined), '', 'no decision: Claude keeps its own dialog');
  assert.match(ask.describeToolInput(permFixture.tool_input), /\$ touch probe-file\.txt/);
});

// ================================================================ OpenCode plugin

test('OpenCode: question.asked payload, answers / reject directives, config merge, plugin parses', () => {
  const payload = {
    hook_event_name: 'question.asked',
    question_id: 'que_1',
    tool_input: { questions: [{ question: 'Pick', header: 'H', options: [{ label: 'A' }, { label: 'B', description: 'bee' }], multiple: true }, { question: 'Why?', options: [] }] },
  };
  const req = ask.opencodeAskFromHook(payload)!;
  assert.equal(req.id, 'que_1');
  assert.equal(req.questions[0].multiSelect, true);
  assert.equal(req.questions[1].allowOther, true);
  assert.deepEqual(JSON.parse(ask.opencodeHookOutput(req, [['A', 'B'], []])), { answers: [['A', 'B'], ['']] });
  assert.deepEqual(JSON.parse(ask.opencodeHookOutput(req, undefined)), { reject: true });
  assert.equal(ask.opencodeAskFromHook({ hook_event_name: 'other' }), null);

  const file = path.join(home, 'run', 'opencode', 'tgmux-ask.js');
  oc.installOpencodeAskPlugin('/usr/bin/node', ['/opt/tgmux/dist/cli.js', 'hook', 'ask-opencode'], file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const src = fs.readFileSync(file, 'utf8');
  assert.match(src, /\/question\/" \+ id \+ "\/reply/);
  assert.match(src, /\/question\/" \+ id \+ "\/reject/);
  assert.match(src, /"ask-opencode"/);
  const check = path.join(home, 'check.mjs');
  fs.writeFileSync(check, src);
  assert.equal(spawnSync(process.execPath, ['--check', check]).status, 0, 'generated plugin is valid JS');

  const url = 'file://' + file;
  assert.deepEqual(JSON.parse(oc.opencodeConfigContent(file)!), { plugin: [url] });
  assert.deepEqual(JSON.parse(oc.opencodeConfigContent(file, JSON.stringify({ model: 'x', plugin: ['p1', url] }))!), { model: 'x', plugin: ['p1', url] });
  assert.equal(oc.opencodeConfigContent(file, 'not json'), undefined);
});

// ================================================================ sandbox: network, macOS profile

test('sandbox: net:false adds --unshare-net; default keeps the network', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-rx-cwd-'));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-rx-home-'));
  const base = { cwd, env: { PATH: '/usr/bin:/bin' } as NodeJS.ProcessEnv };
  assert.ok(!bwrapArgs('claude', { ...base, sandbox: true }, fakeHome, path.join(home, 'ph')).includes('--unshare-net'));
  assert.ok(bwrapArgs('claude', { ...base, sandbox: { net: false } }, fakeHome, path.join(home, 'ph')).includes('--unshare-net'));
});

test('sandbox-exec profile (macOS, untested on a real Mac): writes confined, home reads limited, deny list last, net off', () => {
  const h = '/Users/u';
  const p = sandboxExecProfile(
    'claude',
    { cwd: '/Users/u/proj', env: { PATH: '/Users/u/.local/bin:/usr/bin', TGMUX_TURN_FILE: '/Users/u/.tgmux/run/turn/abc/token' } as any, sandbox: { net: false, rw: ['~/extra'], ro: ['~/docs'] } },
    h,
    '/Users/u/.tgmux',
    '/Users/u/.tgmux/run',
  );
  const lines = p.trim().split('\n');
  assert.equal(lines[0], '(version 1)');
  assert.ok(lines.includes('(allow default)'));
  assert.ok(lines.includes('(deny file-write* (subpath "/"))'));
  const w = lines.find((l) => l.startsWith('(allow file-write*'))!;
  for (const x of ['/Users/u/proj', '/Users/u/.claude', '/Users/u/extra', '/Users/u/.tgmux/run', '/private/tmp']) assert.ok(w.includes(`(subpath "${x}")`), x);
  assert.ok(lines.includes('(deny file-read* (subpath "/Users/u"))'));
  const r = lines.find((l) => l.startsWith('(allow file-read* (literal "/Users/u")'))!;
  for (const x of ['/Users/u/docs', '/Users/u/.local/bin', '/Users/u/proj']) assert.ok(r.includes(`(subpath "${x}")`), x);
  // order: tgmux home hidden, then run re-allowed, turn dir hidden, own turn dir readable, deny list last
  const idx = (s: string) => lines.findIndex((l) => l.startsWith(s));
  assert.ok(idx('(deny file-read* file-write* (subpath "/Users/u/.tgmux"))') < idx('(allow file-read* file-write* (subpath "/Users/u/.tgmux/run"))'));
  assert.ok(idx('(deny file-read* file-write* (subpath "/Users/u/.tgmux/run/turn"))') < idx('(allow file-read* (subpath "/Users/u/.tgmux/run/turn/abc"))'));
  assert.ok(lines.at(-3)!.includes('(subpath "/Users/u/.ssh")'), 'deny list after the allows');
  assert.deepEqual(lines.slice(-2), ['(deny network-outbound (remote ip))', '(deny network-bind (local ip))']);
  assert.throws(() => sandboxExecProfile('claude', { cwd: '/Users/u', env: {} as any, sandbox: true }, h), /家目錄/);
  // quoting
  assert.match(sandboxExecProfile('claude', { cwd: '/Users/u/a"b', env: {} as any, sandbox: true }, h), /\(subpath "\/Users\/u\/a\\"b"\)/);
});

// ================================================================ pricing and budgets

test('pricing: exact, wildcard (most specific), agent fallback, estimate; ledger keeps estimates apart', () => {
  const t = parsePricing({
    models: { 'claude-sonnet-*': { input: 3, output: 15, cacheRead: 0.3 }, 'claude-*': { input: 1, output: 1 }, 'gpt-x': { input: 2, output: 8 } },
    agents: { opencode: { input: 0.5, output: 0.5 } },
  });
  assert.equal(priceFor(t, 'Claude-Sonnet-9')!.key, 'model:claude-sonnet-*');
  assert.equal(priceFor(t, 'claude-haiku')!.key, 'model:claude-*');
  assert.equal(priceFor(t, 'gpt-x')!.key, 'model:gpt-x');
  assert.equal(priceFor(t, 'unknown', 'opencode')!.key, 'agent:opencode');
  assert.equal(priceFor(t, 'unknown', 'codex'), undefined);
  assert.equal(estimateCost({ input: 3, output: 15, cacheRead: 0.3 }, { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 }), 3 + 1.5 + 0.3 + 3);
  assert.throws(() => parsePricing({ models: { x: { input: -1 } } }), /non-negative/);

  const ledger = new UsageLedger(path.join(home, 'usage-price'));
  const ctx = { bot: 'b', sessionId: SID, agent: 'cc', chatId: -1 };
  const est = (d: any, model?: string) => {
    const p = priceFor(t, model, 'cc');
    return p ? { usd: estimateCost(p.price, d), key: p.key } : undefined;
  };
  const r1 = ledger.turn(ctx, undefined, { inputTokens: 1_000_000, outputTokens: 0, model: 'claude-sonnet-9' }, Date.now(), est).record!;
  assert.equal(r1.estCostUsd, 3);
  assert.equal(r1.priceKey, 'model:claude-sonnet-*');
  assert.equal(r1.costUsd, undefined);
  const r2 = ledger.turn(ctx, undefined, { inputTokens: 10, costUsd: 0.5, model: 'claude-sonnet-9' }, Date.now(), est).record!;
  assert.equal(r2.estCostUsd, undefined, 'a reported cost wins; no estimate');
  const s = summarize(ledger.read().records, 'model');
  assert.equal(s.total.costUsd, 0.5);
  assert.equal(s.total.estCostUsd, 3);
  assert.match(formatSummary(s), /估算 USD/);
  assert.match(formatSummary(s), /≈3\.000/);
});

test('BudgetTracker: loads today from the ledger, warns once at 80%, over at 100%, override, new day resets', () => {
  let now = Date.parse('2026-06-01T10:00:00Z');
  const ledger = new UsageLedger(path.join(home, 'usage-budget'));
  const ctx = (chatId: number) => ({ bot: 'B', sessionId: SID, agent: 'cc', chatId });
  // yesterday's spend must not count
  ledger.turn(ctx(-1), undefined, { inputTokens: 1, costUsd: 100 }, now - 86400_000);
  ledger.turn(ctx(-1), undefined, { inputTokens: 1, costUsd: 3 }, now - 1000);
  const b = new BudgetTracker({ chatDaily: { usd: 5 }, botDaily: { usd: 100 }, chats: { '-2': { usd: 1 } } }, (since) => ledger.read({ since }).records, 'UTC', () => now);
  assert.equal(b.enabled(), true);
  let c = b.check('B', 'main', -1);
  assert.equal(c.over, false);
  assert.equal(Math.round(c.worst!.ratio * 100), 60);
  const add = (chatId: number, usd: number) => b.add(ledger.turn(ctx(chatId), undefined, { inputTokens: 1, costUsd: usd }, now).record!, 'main');
  assert.deepEqual(add(-1, 1).map((x) => x.level), ['warn']);
  assert.deepEqual(add(-1, 0.1), [], 'warn only once');
  assert.deepEqual(add(-1, 1).map((x) => x.level), ['over']);
  assert.equal(b.check('B', 'main', -1).over, true);
  assert.equal(b.check('B', 'main', -3).over, false, 'other chats keep going');
  assert.deepEqual(add(-2, 1).map((x) => x.level), ['over'], 'per-chat override limit');
  b.override('B', -1);
  c = b.check('B', 'main', -1);
  assert.equal(c.over, false);
  assert.equal(c.overridden, true);
  now += 86400_000; // next day
  assert.equal(b.check('B', 'main', -1).over, false);
  assert.equal(b.check('B', 'main', -1).overridden, false);
  assert.equal(dayKey(Date.parse('2026-06-01T23:30:00Z'), 'Asia/Taipei'), '2026-06-02');
});

// ================================================================ Manager: perm buttons, bare /rename, fork queue, budgets, env

class FakeTx implements Transport {
  n = 0;
  msgs = new Map<number, { t: Target; html: string; opts?: SendOpts }>();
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
  topics = 100;
  async createTopic() {
    return ++this.topics;
  }
  all(): string[] {
    return [...this.msgs.values()].map((m) => m.html);
  }
  buttonsOf(re: RegExp) {
    return [...this.msgs.values()].find((m) => re.test(m.html))?.opts?.buttons?.flat() ?? [];
  }
}

/** Runner whose turns end only when the test says so. */
class SlowRunner implements Runner {
  persistent = false;
  sent: string[] = [];
  stopped = false;
  renames = 0;
  constructor(readonly opts: any, readonly ev: RunnerEvents) {}
  async start() {
    this.ev.init(this.opts.resumeId ?? `cli-${Math.random().toString(16).slice(2, 8)}`);
  }
  async send(text: string) {
    this.sent.push(text);
  }
  finish(usage?: any) {
    if (usage) this.ev.usage?.(usage);
    this.ev.turnEnd({ ok: true });
  }
  async renameSelf() {
    this.renames++;
    return true;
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

const baseCfg: any = {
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
const managers: InstanceType<typeof Manager>[] = [];
after(async () => {
  for (const m of managers) await m.shutdown();
});
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function setup(over: any = {}, stateFile = path.join(home, `state-${Math.random()}.json`)) {
  const tx = new FakeTx();
  const store = new Store(stateFile);
  const m = new Manager({ ...baseCfg, ...over }, store, tx, path.join(home, 'bin'));
  const runners: SlowRunner[] = [];
  m.setUsageLedger(new UsageLedger(path.join(home, `usage-${Math.random()}`)), 'bot1');
  m.runnerFactory = (_s, opts, ev) => {
    const r = new SlowRunner(opts, ev);
    runners.push(r);
    return r;
  };
  managers.push(m);
  return { tx, store, m, runners, stateFile };
}

test('Manager: PermissionRequest IPC shows allow / always / deny and returns the choice; withdrawn at turn end', async () => {
  const { tx, store, m, runners } = setup();
  const T: Target = { chatId: -50 };
  await m.onMessage({ target: T, text: 'go', fromId: 1 });
  await tick();
  const rec = store.activeFor('main/-50:0')!;
  const env = runners[0].opts.env;
  assert.equal(env.TGMUX_SECRET, undefined, 'no long-lived secret in the CLI env by default');
  const cred = { session: rec.id, turn: env.TGMUX_TURN_TOKEN };
  const p = m.onIpc({ op: 'perm', ...cred, secret: '', tool: 'Bash', input: { command: 'rm -rf build' }, always: true } as any) as Promise<any>;
  await tick();
  const btns = tx.buttonsOf(/要求權限：Bash/);
  assert.deepEqual(btns.map((b) => b.text), ['✅ 允許', '✅ 一律允許（這個會話）', '❌ 拒絕']);
  assert.match(tx.all().find((h) => /要求權限/.test(h))!, /rm -rf build/);
  assert.equal(await m.onButton(btns[1].data), '✅ 一律允許（這個會話）');
  assert.deepEqual(await p, { decision: 'always' });

  // Withdrawn when the turn ends: null (the hook prints nothing).
  const p2 = m.onIpc({ op: 'perm', ...cred, secret: '', tool: 'Write', input: {}, always: false } as any) as Promise<any>;
  await tick();
  assert.deepEqual(tx.buttonsOf(/要求權限：Write/).map((b) => b.text), ['✅ 允許', '❌ 拒絕']);
  runners[0].finish();
  assert.deepEqual(await p2, { decision: null });
});

test('Manager: a permission question that cannot be posted answers null at once (no hang, no unhandled rejection)', async () => {
  const { tx, store, m, runners } = setup();
  const T: Target = { chatId: -52 };
  await m.onMessage({ target: T, text: 'go', fromId: 1 });
  await tick();
  const rec = store.activeFor('main/-52:0')!;
  const cred = { session: rec.id, turn: runners[0].opts.env.TGMUX_TURN_TOKEN };
  const rejections: unknown[] = [];
  const onRej = (e: unknown) => rejections.push(e);
  process.on('unhandledRejection', onRej);
  const orig = tx.send.bind(tx);
  (tx as any).send = async () => {
    throw new Error('Forbidden: bot was kicked');
  };
  try {
    const p = m.onIpc({ op: 'perm', ...cred, secret: '', tool: 'Bash', input: { command: 'ls' } } as any) as Promise<any>;
    assert.deepEqual(await p, { decision: null });
    await tick();
    assert.deepEqual(rejections, []);
  } finally {
    (tx as any).send = orig;
    process.off('unhandledRejection', onRej);
  }
});

test('Manager: secretInEnv keeps the old env; bare /rename asks the CLI and stores its title once', async () => {
  const { tx, store, m, runners } = setup({ ipc: { secretInEnv: true } });
  const T: Target = { chatId: -51 };
  await m.onMessage({ target: T, text: 'hello', fromId: 1 });
  await tick();
  const rec = store.activeFor('main/-51:0')!;
  assert.equal(runners[0].opts.env.TGMUX_SECRET, rec.secret);
  // stale title event (no bare /rename pending): ignored
  runners[0].ev.title?.('old-title');
  assert.equal(rec.title, undefined);
  assert.match((await m.command(T, 'rename', ''))!, /等這個回合結束/);
  runners[0].finish();
  await tick();
  assert.match((await m.command(T, 'rename', ''))!, /自己取名/);
  assert.equal(runners[0].renames, 1);
  runners[0].ev.title?.('fix-login-bug');
  assert.equal(rec.title, 'fix-login-bug');
  assert.ok(tx.all().some((h) => /命名為「fix-login-bug」/.test(h)));
  runners[0].ev.title?.('later');
  assert.equal(rec.title, 'fix-login-bug', 'only the answer to the bare /rename');
  assert.match((await m.command(T, 'rename', 'mine'))!, /改名為「mine」/);
});

test('Manager: /fork queue is persisted, deduped, survives a daemon restart and runs after it', async () => {
  const stateFile = path.join(home, 'state-forkq.json');
  const a = setup({}, stateFile);
  const T: Target = { chatId: -52 };
  await a.m.onMessage({ target: T, text: 'long job', fromId: 1 });
  await tick();
  assert.match((await a.m.command(T, 'fork', 'task one'))!, /排隊中 1 個/);
  assert.match((await a.m.command(T, 'fork', 'task one'))!, /已在排隊中/);
  assert.match((await a.m.command(T, 'fork', 'task two'))!, /排隊中 2 個/);
  a.store.flush();
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const parent = Object.values<any>(saved.sessions).find((r) => r.key === 'main/-52:0');
  assert.deepEqual(parent.pendingForks.map((f: any) => f.task), ['task one', 'task two']);
  assert.match((await a.m.command(T, 'forklist', ''))!, /另有 2 個分叉排隊中/);

  // Daemon restart: the headless process is gone, so restore() runs the queue now.
  await a.m.shutdown();
  const b = setup({}, stateFile);
  await b.m.restore();
  await tick(80);
  const after = b.store.get(parent.id)!;
  assert.equal(after.pendingForks, undefined);
  assert.equal(b.store.listForks(parent.id).length, 2);
  assert.ok(b.runners.some((r) => r.sent.some((t) => t.includes('task one'))));
});

test('Manager: budgets warn, pause new turns at 100%, admin /budget override lifts it', async () => {
  const { tx, m, runners } = setup({ budgets: { chatDaily: { tokens: 1000 } }, pricing: { models: { m1: { input: 1, output: 1 } } } });
  const T: Target = { chatId: -53 };
  await m.onMessage({ target: T, text: 'one', fromId: 1 });
  await tick();
  runners[0].finish({ inputTokens: 850, outputTokens: 0, model: 'm1' });
  await tick();
  assert.ok(tx.all().some((h) => /預算提醒/.test(h)));
  await m.onMessage({ target: T, text: 'two', fromId: 1 });
  await tick();
  runners[0].finish({ inputTokens: 200, model: 'm1' });
  await tick();
  assert.ok(tx.all().some((h) => /預算已用完/.test(h)));
  const before = runners[0].sent.length;
  await m.onMessage({ target: T, text: 'three', fromId: 1 });
  await tick();
  assert.equal(runners[0].sent.length, before, 'paused');
  assert.ok(tx.all().some((h) => /今日預算已用完/.test(h)));
  assert.match(m.budgetCommand(T, '', 2), /⛔/);
  assert.match(m.budgetCommand(T, 'override', 2), /只有管理者/);
  assert.match(m.budgetCommand(T, 'override', 1), /已解除/);
  await m.onMessage({ target: T, text: 'four', fromId: 1 });
  await tick();
  assert.equal(runners[0].sent.at(-1), 'four');
  // automation is refused with an error while paused
  m.budgetCommand(T, 'clear', 1);
  runners[0].finish();
  await tick();
  await assert.rejects(m.onMessage({ target: T, text: 'cron', auto: {} }), /budget exceeded/);
});

test('Codex collabAgentToolCall: a spawned agent is a running subtask until it finishes; other collab tools are plain tools', async () => {
  const { CodexAppRunner, collabDesc } = await import('../src/runners/codex.ts');
  const { isSubtask } = await import('../src/status.ts');
  const tools: [string, string | undefined][] = [];
  const results: [string | undefined, boolean][] = [];
  const bg: number[] = [];
  const turns: any[] = [];
  const ev: any = { tool: (s: string, id?: string) => tools.push([s, id]), toolResult: (id: string | undefined, ok: boolean) => results.push([id, ok]), textBreak() {}, text() {}, background: (n: number) => bg.push(n), turnEnd: (i: any) => turns.push(i), usage() {} };
  const r: any = new CodexAppRunner({ command: ['codex'], cwd: home, permissionMode: 'default', extraArgs: [], agentOptions: {}, systemPrompt: '', env: {} } as any, ev);
  r.threadId = 'main';
  // Spawn without a known child thread: ends with its tool call.
  r.onNotify('item/started', { threadId: 'main', item: { type: 'collabAgentToolCall', id: 'c1', tool: 'spawnAgent', prompt: 'review\nthe diff', status: 'inProgress', receiverThreadIds: [] } });
  r.onNotify('item/completed', { threadId: 'main', item: { type: 'collabAgentToolCall', id: 'c1', tool: 'spawnAgent', status: 'completed', receiverThreadIds: [] } });
  // Other collab tools are not subtasks.
  r.onNotify('item/started', { threadId: 'main', item: { type: 'collabAgentToolCall', id: 'c2', tool: 'wait' } });
  r.onNotify('item/completed', { threadId: 'main', item: { type: 'collabAgentToolCall', id: 'c2', tool: 'wait', status: 'failed' } });
  assert.deepEqual(tools, [['collab: spawnAgent review the diff', 'c1'], ['🔧 agents.wait', 'c2']]);
  assert.ok(isSubtask(tools[0][0]) && !isSubtask(tools[1][0]));
  assert.deepEqual(results, [['c1', true], ['c2', false]]);
  assert.equal(collabDesc({ tool: 'wait' }), 'wait');

  // Spawn with a child thread: the subtask stays open while the child runs, also after the main turn.
  r.onNotify('turn/started', { threadId: 'main', turn: { id: 't1' } });
  r.onNotify('item/started', { threadId: 'main', item: { type: 'collabAgentToolCall', id: 'c3', tool: 'spawnAgent', prompt: 'tests', receiverThreadIds: ['kid'], agentsStates: {} } });
  r.onNotify('item/completed', { threadId: 'main', item: { type: 'collabAgentToolCall', id: 'c3', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['kid'], agentsStates: { kid: { status: 'running', message: null } } } });
  assert.equal(results.some(([id]) => id === 'c3'), false, 'spawn stays open while its agent runs');
  assert.equal(r.runningAgents, 1);
  r.onNotify('turn/completed', { threadId: 'main', turn: { id: 't1', status: 'completed' } });
  assert.equal(turns.length, 1);
  assert.equal(bg[bg.length - 1], 1, 'background reported after the main turn');
  // The child's own notifications finish it.
  r.onNotify('item/agentMessage/delta', { threadId: 'kid', delta: 'not ours' });
  r.onNotify('turn/completed', { threadId: 'kid', turn: { id: 'k1', status: 'completed' } });
  assert.deepEqual(results[results.length - 1], ['c3', true]);
  assert.equal(r.runningAgents, 0);
  assert.equal(bg[bg.length - 1], 0);
});
