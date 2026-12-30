/**
 * Chat-side features (package B): grants, mention policy, oncall, roles, model, repo, feedback,
 * whiteboard, project card, relay, serial, idle close, dashboard APIs.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-chat-'));
process.env.TGMUX_HOME = home;
const { Manager } = await import('../src/manager.ts');
const { Store } = await import('../src/store.ts');
const { GrantStore } = await import('../src/access/grants.ts');
const { AccessGate, implicitlyAddressed } = await import('../src/access/gate.ts');
const { RoleStore } = await import('../src/roles/store.ts');
const { roleCommand } = await import('../src/roles/commands.ts');
const { WhiteboardStore, WhiteboardError } = await import('../src/whiteboard/store.ts');
const { runWhiteboard, parseWhiteboardArgs } = await import('../src/whiteboard/cli.ts');
const { FeedbackStore } = await import('../src/feedback/store.ts');
const { feedbackPress } = await import('../src/feedback/buttons.ts');
const { parseSince } = await import('../src/feedback/api.ts');
const { ProjectStore, renderProject } = await import('../src/project/store.ts');
const { hideLocal, hideLocalTransport } = await import('../src/chatcmd/hide-local.ts');
const { scanRepos } = await import('../src/chatcmd/repo.ts');
const { ChatFeatures } = await import('../src/chatcmd/features.ts');
const { routes } = await import('../src/dashboard/routes.ts');
const { registerGrantRoutes } = await import('../src/access/api.ts');
const { registerRoleRoutes } = await import('../src/roles/api.ts');
const { registerFeedbackRoutes } = await import('../src/feedback/api.ts');
import type { RunnerEvents } from '../src/runners/types.ts';
import type { SendOpts, Transport } from '../src/transport.ts';
import type { Target } from '../src/store.ts';

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const tmp = (name: string) => path.join(home, `${name}-${++seq}`);

// ---------------------------------------------------------------- grants / gate

test('grants: chat and global grants, quota, expiry, revoke, whole-chat, blocks, requests', () => {
  let now = 1_000_000;
  const g = new GrantStore(tmp('grants.json'), () => now);
  assert.equal(g.find('main', -1, 7), undefined);
  g.grant('main', -1, 7, { minutes: 60, quota: 2, by: 1, name: 'Ann' });
  assert.equal(g.find('main', -1, 7)?.scope, 'chat');
  assert.equal(g.find('main', -2, 7), undefined, 'a chat grant is only for that chat');
  g.consume('main', -1, 7, 'chat');
  assert.equal(g.find('main', -1, 7)?.grant.used, 1);
  g.consume('main', -1, 7, 'chat');
  assert.equal(g.find('main', -1, 7), undefined, 'quota used up');
  g.grant('main', 'global', 8, { minutes: 1 });
  assert.equal(g.find('main', -5, 8)?.scope, 'global');
  now += 2 * 60_000;
  assert.equal(g.find('main', -5, 8), undefined, 'expired');
  g.grant('main', -1, 9, { minutes: 0 });
  g.grant('main', 'global', 9, { minutes: 0 });
  assert.deepEqual(g.revoke('main', -1, 9).sort(), ['chat', 'global']);
  g.setChatAll('main', -1, true, 1);
  assert.ok(g.chatAll('main', -1));
  assert.equal(g.chatAllList('main').length, 1);
  g.setBlocked('main', -1, 66, true);
  assert.ok(g.isBlocked('main', -1, 66));
  assert.ok(!g.isBlocked('main', -2, 66));
  g.setBlocked('main', undefined, 67, true);
  assert.ok(g.isBlocked('main', -9, 67), 'bot-wide block');
  // persisted 0600
  assert.equal(fs.statSync(g['file' as keyof typeof g] as unknown as string).mode & 0o777, 0o600);
  const r = g.openRequest({ bot: 'main', chatId: -1, userId: 70, text: 'hi', minutes: 60, quota: 3 });
  assert.equal(g.recentRequest('main', -1, 70)?.tok, r.tok);
  g.updateRequest(r, { state: 'denied', decidedAt: now });
  assert.ok(g.recentRequest('main', -1, 70), 'denied requests are remembered for a while');
  now += 11 * 60_000;
  assert.equal(g.recentRequest('main', -1, 70), undefined);
});

test('gate: talk verdicts, blocked never applies to operators, command guard', () => {
  const store = new Store(tmp('state.json'));
  const grants = new GrantStore(tmp('grants.json'));
  const cfg: any = { allowedUsers: [1], admins: [1], blockedUsers: [5], restrictGrantCommands: false, bots: [{ name: 'main', p2pOpen: true }] };
  const gate = new AccessGate({ cfg, store, grants });
  assert.equal(gate.talk('main', -1, 1, true).via, 'operator');
  assert.ok(gate.talk('main', -1, 5, false).blocked);
  assert.ok(!gate.blocked('main', -1, 5, true), 'operators are never blocked');
  assert.equal(gate.talk('main', 9, 9, false).via, 'p2pOpen', 'private chats open with p2pOpen');
  assert.ok(!gate.talk('main', -1, 9, false).ok);
  store.setChatSettings(-1, { oncall: { dir: home, at: 1 } }, 'main');
  assert.equal(gate.talk('main', -1, 9, false).via, 'oncall');
  grants.grant('main', -2, 9, { quota: 3 });
  const v = gate.talk('main', -2, 9, false);
  assert.equal(v.via, 'grant');
  assert.match(gate.command('main', 'cd', '/tmp', v, true)!, /操作權/);
  assert.equal(gate.command('main', 'help', '', v, true), undefined);
  assert.equal(gate.command('main', 'role', '', v, true), undefined, 'read-only /role');
  assert.match(gate.command('main', 'role', 'set x', v, true)!, /操作權/);
  assert.equal(gate.command('main', 'close', '', v, true, true), undefined, 'topic starter closes own session');
  cfg.canTalkDaemonCommands = ['status'];
  assert.equal(gate.command('main', 'status', '', v, true), undefined);
  cfg.restrictGrantCommands = true;
  assert.match(gate.command('main', 'help', '', v, true)!, /只能對話/);
});

test('mention policy matrix (botmux mention-mode)', () => {
  const f = (mode: any, o: any = {}) => implicitlyAddressed({ mode, continues: false, mentionsOthers: false, soloBypass: true, ...o });
  assert.equal(f('always'), false);
  assert.equal(f('always', { continues: true }), true, 'topic this bot runs continues');
  assert.equal(f('always', { solo: true }), true, '1 person + 1 bot');
  assert.equal(f('always', { solo: true, soloBypass: false }), false);
  assert.equal(f('topic', { continues: true, mentionsOthers: true }), false, 'yields when only others are @');
  assert.equal(f('never', { mentionsOthers: true }), true, 'never answers everything');
  assert.equal(f('ambient'), true);
  assert.equal(f('ambient', { mentionsOthers: true }), false);
});

test('defaultOncall auto-binds once and never after unbind', async () => {
  const { oncallCommand } = await import('../src/access/modes.ts');
  const store = new Store(tmp('state.json'));
  const grants = new GrantStore(tmp('grants.json'));
  const dir = fs.mkdtempSync(path.join(home, 'oncall-'));
  const cfg: any = { allowedUsers: [1], admins: [1], defaultOncall: { enabled: true, workingDir: dir } };
  const gate = new AccessGate({ cfg, store, grants });
  assert.ok(gate.autoOncall('main', -3));
  assert.equal(gate.oncallDir('main', -3), dir);
  const d = { store, gate };
  assert.match(oncallCommand(d, { chatId: -3, bot: 'main' }, 'status', 1), /自動綁定/);
  assert.match(oncallCommand(d, { chatId: -3, bot: 'main' }, '解綁', 1), /已解除/);
  assert.ok(!gate.autoOncall('main', -3), 'released groups stay unbound');
  store.setPrefs('main/-3:0', { cwd: '/elsewhere' });
  assert.match(oncallCommand(d, { chatId: -3, bot: 'main' }, `bind ${dir}`, 1), /已綁定/);
  assert.equal(store.prefs('main/-3:0').cwd, undefined, 'bind clears per-conversation cwd');
  assert.match(oncallCommand(d, { chatId: 5, bot: 'main' }, 'bind /tmp', 1), /只能在群組/);
});

// ---------------------------------------------------------------- roles

test('roles: chat / default / append, inject mode, versions + rollback, cap, profiles, /role command', () => {
  const roles = new RoleStore(tmp('roles'));
  const T = { chatId: -10, bot: 'main' };
  assert.equal(roles.effective('main', -10).source, 'none');
  assert.match(roleCommand(roles, T, 'team set 你是後端工程師', 1), /已更新 bot 預設角色/);
  assert.equal(roles.effective('main', -10).source, 'default');
  roleCommand(roles, T, 'set 只處理告警', 1);
  assert.equal(roles.effective('main', -10).text, '只處理告警', 'replace by default');
  roleCommand(roles, T, 'set-mode append', 1);
  const e = roles.effective('main', -10);
  assert.equal(e.source, 'append');
  assert.match(e.text, /後端工程師\n\n只處理告警/);
  assert.equal(e.inject, 'every');
  roleCommand(roles, T, 'inject first', 1);
  assert.equal(roles.effective('main', -10).inject, 'first');
  assert.match(roleCommand(roles, T, '', 1), /僅首輪/);
  assert.match(roleCommand(roles, T, 'raw', 1), /只處理告警/);
  roleCommand(roles, T, 'set 第二版', 1);
  const vs = roles.versions('main', -10);
  assert.equal(vs.length, 2);
  roles.rollback('main', -10, 1, 'tg:1');
  assert.equal(roles.text('main', -10)?.trim(), '只處理告警');
  assert.equal(roles.versions('main', -10).length, 3);
  assert.match(roleCommand(roles, T, 'delete', 1), /已刪除/);
  assert.equal(roles.effective('main', -10).source, 'default');
  // cap
  let changed = '';
  roles.onCapChange((b) => (changed = b));
  assert.match(roleCommand(roles, T, 'cap set 後端、資料庫', 1), /能力標籤/);
  assert.equal(roles.cap('main'), '後端、資料庫');
  assert.equal(changed, 'main');
  assert.match(roleCommand(roles, T, `cap set ${'x'.repeat(200)}`, 1), /最多/);
  // profiles
  assert.match(roleCommand(roles, T, 'profile set oncall 你是值班助理', 1), /已寫入/);
  assert.match(roleCommand(roles, T, 'profile list', 1), /oncall/);
  assert.match(roleCommand(roles, T, 'profile apply oncall --preview', 1), /將套用/);
  assert.match(roleCommand(roles, T, 'profile apply oncall', 1), /已把配置集/);
  assert.match(roleCommand(roles, T, 'profile apply oncall', 1), /--force/);
  assert.equal(roleCommand(roles, T, 'profile apply oncall --force --quiet', 1), '');
  assert.match(roleCommand(roles, T, 'profile set ../x y', 1), /只能用英數/);
  assert.equal(roles.scopes().length, 2);
});

// ---------------------------------------------------------------- whiteboard / feedback / project / misc

test('whiteboard: disabled by default, chat board, CAS mismatch, empty refused, size cap, CLI parse', () => {
  const wb = new WhiteboardStore(tmp('wb'));
  assert.throws(() => runWhiteboard(wb, { action: 'read' }, undefined), /關閉/);
  runWhiteboard(wb, { action: 'enable' });
  const rec: any = { target: { chatId: -50, bot: 'main' } };
  assert.throws(() => runWhiteboard(wb, { action: 'read' }, rec), /還沒有白板/);
  const m: any = runWhiteboard(wb, { action: 'current', create: true }, rec);
  assert.match(m.id, /^wb_/);
  const r1: any = runWhiteboard(wb, { action: 'read' }, rec);
  assert.match(r1.content, /# 當前狀態/);
  const w1: any = runWhiteboard(wb, { action: 'update', content: '# v2\n', expectedUpdatedAt: r1.updatedAt }, rec);
  assert.notEqual(w1.updatedAt, r1.updatedAt);
  assert.throws(
    () => runWhiteboard(wb, { action: 'update', content: '# stale\n', expectedUpdatedAt: r1.updatedAt }, rec),
    (e: any) => e instanceof WhiteboardError && e.code === 'cas_mismatch',
  );
  assert.throws(() => runWhiteboard(wb, { action: 'update', content: '  ' }, rec), /空的/);
  assert.throws(() => runWhiteboard(wb, { action: 'update', content: 'x'.repeat(300 * 1024) }, rec), /超過/);
  assert.throws(() => runWhiteboard(wb, { action: 'write', content: 'x' }, rec), /--yes/);
  assert.throws(() => runWhiteboard(wb, { action: 'enable' }, rec), /主機/);
  assert.throws(() => runWhiteboard(wb, { action: 'path' }, rec), /本機路徑/);
  assert.equal((runWhiteboard(wb, { action: 'list' }) as any).boards.length, 1);
  // another chat's session neither lists nor reaches this board by id
  const other: any = { target: { chatId: -60, bot: 'main' } };
  assert.equal((runWhiteboard(wb, { action: 'list' }, other) as any).boards.length, 0);
  assert.throws(() => runWhiteboard(wb, { action: 'read', id: m.id }, other), /找不到白板/);
  assert.throws(() => runWhiteboard(wb, { action: 'write', id: m.id, content: 'pwn', yes: true }, other), /找不到白板/);
  assert.equal((runWhiteboard(wb, { action: 'read', id: m.id }, rec) as any).content, '# v2\n');
  assert.throws(() => wb.read('../etc'), /格式錯誤/);
  const p = parseWhiteboardArgs(['update', '--expected-updated-at', 'T', 'hello', 'world'], () => '');
  assert.deepEqual([p.action, p.expectedUpdatedAt, p.content], ['update', 'T', 'hello world']);
  assert.equal(parseWhiteboardArgs(['update'], () => 'from stdin').content, 'from stdin');
});

test('whiteboard IPC: a request without a session needs the host credential', async () => {
  const { makeChatWiring } = await import('../src/chatcmd/wiring.ts');
  const { mintHostToken } = await import('../src/api/tokens.ts');
  const { paths } = await import('../src/config.ts');
  const { m, store, tx } = mk();
  const w = makeChatWiring({ cfg: { allowedUsers: [1], admins: [1], agents: {} } as any, specs: [{ name: 'main' }] as any, store, manager: m, router: tx as any, historyBot: () => 'x', dashboard: false });
  try {
    const list = (o: any = {}) => w.ipc({ op: 'whiteboard', action: 'list', ...o })!;
    await assert.rejects(list(), /host credential/, 'no credential was ever minted');
    fs.mkdirSync(paths.run, { recursive: true });
    const host = mintHostToken(paths.run);
    await assert.rejects(list(), /host credential/);
    await assert.rejects(list({ host: 'wrong' }), /host credential/);
    await assert.rejects(w.ipc({ op: 'whiteboard', action: 'enable' })!, /host credential/);
    assert.equal(w.features.whiteboards.enabled(), false);
    assert.deepEqual(await list({ host }), { boards: [] });
    await assert.rejects(list({ session: null }), /unknown session/);
    await assert.rejects(list({ session: 'x', host }), /unknown session/, 'a named session is always checked');
    const rec = store.create({ chatId: -70, bot: 'main' }, home, 'cc');
    assert.deepEqual(await list({ session: rec.id, secret: rec.secret }), { boards: [] });
  } finally {
    w.stop();
  }
});

test('feedback: buttons rewrite the row, negative asks for a reason, summary counts the latest rating', () => {
  const fb = new FeedbackStore(tmp('fb'));
  const sid = 'abcdef12-0000-0000-0000-000000000000';
  fb.add({ t: 'shown', at: 1, bot: 'main', chatId: 5, sessionId: sid, messageId: 10 });
  fb.add({ t: 'shown', at: 2, bot: 'main', chatId: 5, sessionId: sid, messageId: 11 });
  const kb = [[{ text: '選項', callback_data: 'sb:x:0' }], [{ text: '👍 結論可用', callback_data: 'fb:abcdef12:p' }]];
  const base = { userId: 1, bot: 'main', chatId: 5, keyboard: kb, sessionOf: () => sid };
  const p = feedbackPress(fb, { ...base, data: 'fb:abcdef12:p', messageId: 10 });
  assert.equal(p.keyboard!.length, 2, 'other rows kept');
  assert.match(p.keyboard![1][0].text, /已回饋/);
  const n = feedbackPress(fb, { ...base, data: 'fb:abcdef12:n', messageId: 11 });
  assert.match(n.toast, /原因/);
  assert.ok(n.keyboard!.some((r) => r.some((b) => /fb:abcdef12:r0/.test(b.callback_data!))));
  feedbackPress(fb, { ...base, data: 'fb:abcdef12:r1', messageId: 11 });
  fb.add({ t: 'failure', at: 3, bot: 'main', chatId: 5, sessionId: sid, error: 'CLI exited' });
  const s = fb.summary(0);
  assert.deepEqual([s.coverage.turns, s.coverage.rated, s.coverage.up, s.coverage.down], [2, 2, 1, 1]);
  assert.equal(s.recent.find((r: any) => r.rating === 'down')!.comment, '沒理解需求');
  assert.equal(s.failures.length, 1);
  assert.ok(parseSince('7d', 10 * 86400_000) === 3 * 86400_000);
  assert.ok(parseSince('2h', 10 * 3600_000) === 8 * 3600_000);
});

test('hideLocalAddresses: photo and file captions are redacted too (screenshots carry a caption)', async () => {
  const got: Record<string, unknown> = {};
  const inner: any = {
    send: async (_t: Target, html: string) => ((got.send = html), 1),
    edit: async () => {},
    sendFile: async (_t: Target, _f: string, caption?: string) => void (got.sendFile = caption),
    typing: async () => {},
    react: async () => {},
    sendPhoto: async (_t: Target, _png: Buffer, o?: { caption?: string }) => ((got.sendPhoto = o?.caption), 2),
    editPhoto: async (_t: Target, _id: number, _png: Buffer, o?: { caption?: string }) => void (got.editPhoto = o?.caption),
  };
  let on = true;
  const tx = hideLocalTransport(inner, () => on);
  const T: Target = { chatId: 1 };
  const cap = 'open http://localhost:3000/app';
  await tx.sendPhoto!(T, Buffer.from([1]), { caption: cap, buttons: [[{ text: 'x', data: 'y' }]] });
  await tx.editPhoto!(T, 2, Buffer.from([1]), { caption: cap });
  await tx.sendFile(T, '/dev/null', cap);
  assert.equal(got.sendPhoto, 'open ‹本機網址›');
  assert.equal(got.editPhoto, 'open ‹本機網址›');
  assert.equal(got.sendFile, 'open ‹本機網址›');
  on = false;
  await tx.sendPhoto!(T, Buffer.from([1]), { caption: cap });
  assert.equal(got.sendPhoto, cap, 'off: untouched');
});

test('project store + card rendering; hideLocal; repo scan order', () => {
  const ps = new ProjectStore(tmp('projects'));
  const p = ps.init(-100123, { title: 'API 重構', goal: '拆分服務', controller: { bot: 'main' } });
  assert.throws(() => ps.init(-100123, { title: 'x', goal: 'y', controller: { bot: 'main' } }), /已經有專案/);
  ps.addTask(p, { title: '資料層', bot: 'b2', threadId: 77, status: 'in_progress' });
  ps.update(p, { progress: 40, blocker: '等待 DB 權限', remaining: '寫測試；上線', milestone: '完成設計' });
  assert.throws(() => ps.update(p, { progress: 140 }), /0-100/);
  const html = renderProject(ps.get(-100123)!);
  assert.match(html, /API 重構/);
  assert.match(html, /40%/);
  assert.match(html, /等待 DB 權限/);
  assert.match(html, /t\.me\/c\/123\/77/);
  assert.match(html, /寫測試/);
  ps.close(p, '上線');
  assert.match(renderProject(ps.get(-100123)!), /已完成/);

  assert.equal(hideLocal('see http://localhost:3000/x and http://192.168.1.2/y, not https://example.com', '/home/u'), 'see ‹本機網址› and ‹本機網址›, not https://example.com');
  assert.equal(hideLocal('file /home/u/proj/a.ts and /home/user2', '/home/u'), 'file ~/proj/a.ts and /home/user2');

  const root = fs.mkdtempSync(path.join(home, 'repos-'));
  for (const n of ['plain', 'old', 'new']) fs.mkdirSync(path.join(root, n));
  for (const n of ['old', 'new']) spawnSync('git', ['init', '-q', path.join(root, n)]);
  const t = Date.now() / 1000;
  fs.utimesSync(path.join(root, 'old', '.git'), t - 1000, t - 1000);
  fs.utimesSync(path.join(root, 'old'), t - 1000, t - 1000);
  for (const f of ['HEAD']) fs.utimesSync(path.join(root, 'old', '.git', f), t - 1000, t - 1000);
  const list = scanRepos(root);
  assert.deepEqual(
    list.map((r) => r.name),
    ['new', 'old', 'plain'],
  );
});

// ---------------------------------------------------------------- manager + features

class MemTx implements Transport {
  n = 0;
  msgs = new Map<number, { t: Target; html: string; opts?: SendOpts }>();
  async send(t: Target, html: string, opts?: SendOpts) {
    this.msgs.set(++this.n, { t, html, opts });
    return this.n;
  }
  async edit(t: Target, id: number, html: string, opts?: SendOpts) {
    this.msgs.set(id, { t, html, opts });
  }
  async sendFile() {}
  async typing() {}
  async react() {}
  last() {
    return this.msgs.get(this.n)!;
  }
  find(re: RegExp) {
    return [...this.msgs.values()].find((m) => re.test(m.html));
  }
}

class FakeRunner {
  sent: string[] = [];
  keys: string[][] = [];
  stopped = false;
  constructor(
    readonly persistent: boolean,
    readonly opts: any,
    readonly ev: RunnerEvents,
  ) {}
  async start() {}
  async send(text: string) {
    this.sent.push(text);
  }
  async sendKeys(...k: string[]) {
    this.keys.push(k);
  }
  async capture() {
    return 'screen';
  }
  turnStarted() {}
  async interrupt() {
    return false;
  }
  async stop() {
    this.stopped = true;
  }
  alive() {
    return !this.stopped;
  }
}

const baseCfg: any = {
  allowedUsers: [1],
  admins: [1],
  defaultCwd: home,
  defaultAgent: 'ct',
  agents: { ct: { driver: 'claude-tmux', command: ['claude'] }, cs: { driver: 'claude-stream', command: ['claude'] } },
  permissionMode: 'default',
  extraArgs: [],
  idleMinutes: 30,
  editIntervalMs: 0,
  streamMode: 'edit',
  screenshot: { defaultMode: 'hidden' },
  bots: [{ name: 'main' }],
};
const managers: any[] = [];
const features: any[] = [];
after(async () => {
  for (const f of features) f.stop();
  for (const m of managers) await m.shutdown().catch(() => {});
});

function mk(over: any = {}) {
  const cfg = { ...baseCfg, ...over };
  const store = new Store(tmp('state.json'));
  const tx = new MemTx();
  const m = new Manager(cfg, store, tx, path.join(home, 'bin'));
  const runners: FakeRunner[] = [];
  m.runnerFactory = (spec: any, opts: any, ev: any) => {
    const r = new FakeRunner(spec.driver !== 'claude-stream', opts, ev);
    runners.push(r);
    return r as any;
  };
  (m as any).tmuxAlive = () => true;
  const lockFile = tmp('dashboard-state.json');
  const f = new ChatFeatures({ cfg, store, manager: m, tx, home: tmp('chathome'), lockFile });
  m.setChatHooks(f.managerHooks());
  managers.push(m);
  features.push(f);
  const hooks = f.tgHooks('main');
  const cmd = (t: Target, name: string, arg = '', c: any = {}) => hooks.command(t, name, arg, { userId: 1, operator: true, chatType: t.chatId > 0 ? 'private' : 'supergroup', messageId: 1, mentions: [], ...c });
  return { m, store, tx, runners, f, hooks, cmd, cfg, lockFile };
}

test('manager hooks: role every-turn in the envelope, first-turn in the system prompt; oncall cwd; whiteboard + project hints', async () => {
  const { m, store, runners, f } = mk();
  const T: Target = { chatId: -200, bot: 'main' };
  f.roles.set('main', -200, '你是值班助理', { by: 'x' });
  const oncall = fs.mkdtempSync(path.join(home, 'oc-'));
  store.setChatSettings(-200, { oncall: { dir: oncall, at: 1 } }, 'main');
  f.whiteboards.setEnabled(true);
  store.setChatSettings(-200, { projectMode: true }, 'main');
  await m.onMessage({ target: T, text: 'hi', fromId: 1 });
  await tick();
  const rec = store.activeFor('main/-200:0')!;
  assert.equal(rec.cwd, oncall, 'oncall dir for new sessions');
  assert.equal(rec.ownerId, 1);
  const sent = runners[0].sent[0];
  assert.match(sent, /<role>\n你是值班助理\n<\/role>/);
  assert.match(sent, /<whiteboard>/);
  assert.match(sent, /<tgmux_project>/);
  assert.ok(sent.indexOf('<role>') < sent.indexOf('<user_message>'));
  assert.doesNotMatch(m.runnerOptsPublic(rec).systemPrompt, /<role>\n/);
  // slash commands pass through untouched
  await m.onMessage({ target: T, text: '/compact', fromId: 1 });
  await tick();
  assert.equal(runners[0].sent[1], '/compact');
  // first-turn injection goes to the system prompt instead
  f.roles.setMeta('main', -200, { inject: 'first' });
  assert.match(m.runnerOptsPublic(rec).systemPrompt, /<role>\n你是值班助理/);
  assert.equal(f.turnContext(rec)?.includes('<role>'), false);
  assert.match(m.runnerOptsPublic(rec).systemPrompt, /`<role>`/, 'routing block lists <role> as hidden context');
});

test('/model: picker, native /model in Claude tmux, restart for headless, prefs for new sessions; /modelpin; reapIdle respects locks', async () => {
  const { m, store, tx, runners, hooks, cmd, f, lockFile } = mk();
  const T: Target = { chatId: 7, bot: 'main' };
  assert.equal(await cmd(T, 'model', ''), '');
  const picker = tx.last();
  assert.match(picker.html, /目前模型/);
  const btn = picker.opts!.buttons!.flat().find((b) => b.text === 'opus')!;
  // no session yet: preference for the next session
  const r = await hooks.callback(btn.data, { bot: 'main', userId: 1, operator: true, chatId: 7, messageId: picker.opts ? 1 : 0 });
  assert.equal(r!.toast, 'opus');
  assert.equal(store.prefs('main/7:0').model, 'opus');
  await m.onMessage({ target: T, text: 'hi', fromId: 1 });
  await tick();
  const rec = store.activeFor('main/7:0')!;
  assert.equal(rec.model, 'opus');
  assert.deepEqual(m.runnerOptsPublic(rec).extraArgs.slice(-2), ['--model', 'opus']);
  // finish the turn so the session is idle
  await m.sendMode.handleSend(rec, { kind: 'final', text: 'ok' });
  await (m as any).endTurn((m as any).live.get(rec.id), 'done');
  await tick();
  assert.match((await cmd(T, 'model', 'sonnet'))!, /原生 \/model/);
  assert.equal(runners[0].sent.at(-1), '/model sonnet');
  assert.equal(store.get(rec.id)!.model, 'sonnet');
  assert.match((await cmd(T, 'effort', 'turbo'))!, /只能是/);
  assert.match((await cmd(T, 'effort', 'high'))!, /已設定思考強度/);
  assert.equal(runners.length, 2, 'effort restarts the CLI');
  assert.deepEqual(m.runnerOptsPublic(store.get(rec.id)!).extraArgs.slice(-4), ['--model', 'sonnet', '--effort', 'high']);
  assert.match((await cmd(T, 'modelpin', 'opus max'))!, /已固定/);
  assert.equal(store.get(rec.id)!.modelPinned, true);
  assert.equal(store.prefs('main/7:0').effort, 'max');
  assert.match((await cmd(T, 'modelpin', '--follow-bot'))!, /跟隨 bot/);
  assert.equal(store.prefs('main/7:0').model, undefined);
  assert.match((await cmd(T, 'models', 'opus', { userId: 2 }))!, /只有管理者/);

  // reapIdle: a headless session that is locked keeps its process
  const H: Target = { chatId: 8, bot: 'main' };
  store.setPrefs('main/8:0', { agent: 'cs' });
  await m.onMessage({ target: H, text: 'x', fromId: 1 });
  await tick();
  const hrec = store.activeFor('main/8:0')!;
  const live = (m as any).live.get(hrec.id);
  await (m as any).endTurn(live, 'done');
  live.lastActive = 0;
  fs.writeFileSync(lockFile, JSON.stringify({ v: 1, locks: { [hrec.id]: { at: 1 } } }));
  assert.ok(f.locked(hrec.id));
  (m as any).reapIdle();
  assert.equal(live.runner.stopped, false, 'locked: kept');
  fs.writeFileSync(lockFile, JSON.stringify({ v: 1, locks: {} }));
  fs.utimesSync(lockFile, new Date(), new Date(Date.now() + 5000));
  (m as any).reapIdle();
  assert.equal(live.runner.stopped, true, 'unlocked: reaped');
});

test('feedback row + footer signature + command buttons on the final; failure recorded; keys panel; card pin setting', async () => {
  const { m, store, tx, runners, hooks, cmd, f } = mk({ bots: [{ name: 'main', feedback: { enabled: true }, footerSignature: '— ops bot', cardCommandButtons: [{ label: '狀態', command: '/status' }] }] });
  const T: Target = { chatId: 9, bot: 'main' };
  await m.onMessage({ target: T, text: 'q', messageId: 3, fromId: 1 });
  await tick();
  const rec = store.activeFor('main/9:0')!;
  await m.sendMode.handleSend(rec, { kind: 'final', text: 'answer' });
  await tick(60);
  const card = tx.find(/answer/)!;
  assert.match(card.html, /— ops bot/);
  const rows = card.opts!.buttons!;
  assert.ok(rows.some((r) => r.some((b) => b.data.startsWith('fb:'))), 'feedback row');
  assert.ok(rows.some((r) => r.some((b) => b.data === 'cb:0')), 'command button');
  assert.equal(f.feedback.read(0).filter((x: any) => x.t === 'shown').length, 1);
  const st = await hooks.callback('cb:0', { bot: 'main', userId: 1, operator: true, chatId: 9 });
  assert.equal(st!.toast, '狀態');
  await tick();
  assert.match(tx.last().html, /會話 <code>/, '/status ran');
  // keys panel → tmux keys
  assert.equal(await cmd(T, 'keys'), '');
  const panel = tx.last();
  const esc = panel.opts!.buttons!.flat().find((b) => b.text === 'Esc')!;
  assert.match((await hooks.callback(esc.data, { bot: 'main', userId: 1, operator: true, chatId: 9 }))!.toast, /已送出/);
  assert.deepEqual(runners[0].keys.at(-1), ['Escape']);
  // error turn → failure record
  await m.onMessage({ target: T, text: 'again', fromId: 1 });
  await tick();
  await (m as any).endTurn((m as any).live.get(rec.id), 'error', 'boom');
  assert.equal(f.feedback.read(0).filter((x: any) => x.t === 'failure').length, 1);
  assert.match((await cmd({ chatId: -9, bot: 'main' }, 'card', 'pin on'))!, /開/);
  assert.equal(store.chatSettings(-9, 'main').cardPin, true);
});

test('serial queue, relay, idle auto-close, repo picker (cd), /th without /g', async () => {
  const { m, store, tx, hooks, cmd, f } = mk();
  const G: Target = { chatId: -300, bot: 'main' };
  assert.match((await cmd(G, 'serial', 'on'))!, /排隊/);
  await m.onMessage({ target: G, text: 'first', fromId: 1 });
  await tick();
  let delivered = 0;
  assert.equal(hooks.queue(G, () => void delivered++), true, 'busy: queued');
  const rec = store.activeFor('main/-300:0')!;
  await (m as any).endTurn((m as any).live.get(rec.id), 'done');
  await tick(300);
  assert.equal(delivered, 1, 'delivered when the turn ends');
  assert.equal(hooks.queue(G, () => void delivered++), false, 'idle: not queued');

  // relay: the user's session in a private chat moves to an empty topic
  const P: Target = { chatId: 1, bot: 'main' };
  await m.onMessage({ target: P, text: 'mine', fromId: 1 });
  await tick();
  const prec = store.activeFor('main/1:0')!;
  const topic: Target = { chatId: -300, threadId: 5, bot: 'main' };
  assert.equal(await cmd(topic, 'relay', ''), '');
  const menu = tx.last();
  assert.match(menu.html, /轉到這裡/);
  const b = menu.opts!.buttons![0][0];
  await hooks.callback(b.data, { bot: 'main', userId: 1, operator: true, chatId: -300, threadId: 5 });
  assert.equal(store.activeFor('main/-300:5')?.id, prec.id);
  assert.equal(store.activeFor('main/1:0'), undefined);
  assert.match((await cmd(topic, 'relay', ''))!, /已經有會話/);

  // idle auto-close (locked sessions stay)
  assert.match((await cmd(G, 'autoclose', '10'))!, /10 分鐘/);
  (m as any).live.get(rec.id).lastActive = 0;
  await (f as any).tick();
  assert.equal(store.get(rec.id)!.status, 'closed');

  // repo picker → /cd
  const root = fs.mkdtempSync(path.join(home, 'root-'));
  fs.mkdirSync(path.join(root, 'alpha'));
  fs.mkdirSync(path.join(root, 'beta'));
  const { m: m2, store: s2, tx: tx2, cmd: cmd2, hooks: h2 } = mk({ defaultCwd: root });
  const R: Target = { chatId: 11, bot: 'main' };
  assert.equal(await cmd2(R, 'repo'), '');
  assert.match(tx2.last().html, /選擇倉庫/);
  const alpha = tx2.last().opts!.buttons!.flat().find((x) => /alpha/.test(x.text))!;
  await h2.callback(alpha.data, { bot: 'main', userId: 1, operator: true, chatId: 11, messageId: tx2.n });
  assert.equal(s2.activeFor('main/11:0')!.cwd, path.join(root, 'alpha'));
  assert.match((await cmd2(R, 'repo', 'beta'))!, /beta/);
  assert.equal(s2.activeFor('main/11:0')!.cwd, path.join(root, 'beta'));
  assert.match((await cmd2(R, 'repo', 'wt beta'))!, /不是 git 倉庫/);
  assert.match((await cmd2(R, 'th', 'x'))!, /\/g/);
  void m2;
});

test('project IPC: init / dispatch (topic) / report back to the controller; whiteboard enable', async () => {
  const { m, store, tx, f } = mk({ bots: [{ name: 'main' }, { name: 'b2' }] });
  const created: any[] = [];
  const pinned: any[] = [];
  const api: any = {
    createForumTopic: async (chatId: number, name: string) => (created.push({ chatId, name }), { message_thread_id: 42 }),
    pinChatMessage: async (...a: any[]) => void pinned.push(a),
    unpinChatMessage: async () => true,
    getChatMemberCount: async () => 5,
    leaveChat: async () => true,
    getChatMember: async () => ({ status: 'member' }),
    sendMessage: async () => ({ message_id: 1 }),
  };
  f.registerBot('main', api, { id: 1, username: 'main_bot' });
  f.registerBot('b2', api, { id: 2, username: 'b2_bot' });
  const G: Target = { chatId: -1001, bot: 'main' };
  await m.onMessage({ target: G, text: 'plan it', fromId: 1 });
  await tick();
  const ctl = store.activeFor('main/-1001:0')!;
  const r: any = await f.projectIpc(ctl, { op: 'project', action: 'init', title: '遷移', goal: '搬到新叢集' });
  assert.equal(r.project.title, '遷移');
  assert.ok(store.chatSettings(-1001, 'main').projectMode);
  assert.equal(pinned.length, 1, 'card pinned once');
  const d: any = await f.projectIpc(ctl, { op: 'dispatch', bot: 'b2', title: '資料搬遷', task: '把 DB 搬過去' });
  assert.equal(d.threadId, 42);
  assert.deepEqual(created[0], { chatId: -1001, name: '資料搬遷' });
  await tick(60);
  const worker = store.activeFor('b2/-1001:42')!;
  assert.ok(worker, 'worker session in the new topic');
  await assert.rejects(f.projectIpc(ctl, { op: 'dispatch', bot: 'nope', title: 't', task: 'x' }), /沒有這個 bot/);
  const rep: any = await f.projectIpc(worker, { op: 'report', text: '已完成搬遷', status: 'completed' });
  assert.equal(rep.delivered, true);
  const p = f.projects.get(-1001)!;
  assert.equal(p.tasks[0].status, 'completed');
  assert.match(tx.find(/遷移/)!.html, /已完成/);
  await tick(60);
  assert.ok(tx.find(/b2 回報/), 'report notice in the controller conversation');
  await assert.rejects(f.projectIpc(worker, { op: 'report', text: 'x', status: 'weird' }), /--status/);
});

// ---------------------------------------------------------------- dashboard APIs

test('dashboard APIs: grants, roles (versions / rollback / delete), feedback', async () => {
  const cfg: any = { allowedUsers: [1], admins: [1], bots: [{ name: 'main' }] };
  const grants = new GrantStore(tmp('grants.json'));
  const roles = new RoleStore(tmp('roles'));
  const fb = new FeedbackStore(tmp('fb'));
  for (const p of ['/api/grants', '/api/roles', '/api/feedback']) routes.unregister(p);
  registerGrantRoutes(cfg, grants, () => ['main']);
  registerRoleRoutes(roles, () => ['main']);
  registerFeedbackRoutes(fb);
  const call = async (method: string, url: string, body?: any) => {
    const u = new URL(url, 'http://x');
    const m = routes.match(method, u.pathname);
    assert.ok(m && m !== 'method', `${method} ${url}`);
    return (m as any).def.handler({ req: {} as any, url: u, params: (m as any).params, body, who: { userId: 1, role: 'owner' }, remote: '' });
  };
  let r = await call('POST', '/api/grants', { bot: 'main', chatId: -5, userIds: [7, 'x'], quota: { messages: 10 } });
  assert.deepEqual(r.results.map((x: any) => x.ok), [true, false]);
  r = await call('GET', '/api/grants?bot=main&chatId=-5');
  assert.deepEqual(r.grants[0].quota, { messages: 10, used: 0 });
  await call('POST', '/api/grants', { bot: 'main', chatId: -5, all: true });
  assert.ok(grants.chatAll('main', -5));
  await call('POST', '/api/grants/revoke', { bot: 'main', chatId: -5, userId: 7 });
  assert.equal((await call('GET', '/api/grants')).grants.length, 0);
  await call('POST', '/api/grants/block', { bot: 'main', userId: 66, blocked: true });
  assert.equal((await call('GET', '/api/grants')).blocked[0].userId, 66);
  await assert.rejects(call('POST', '/api/grants/block', { bot: 'main', userId: 1, blocked: true }), /不能被封鎖/);
  await assert.rejects(call('POST', '/api/grants', { bot: 'nope', chatId: -5, userIds: [1] }), /沒有這個 bot/);

  const role = await call('POST', '/api/roles', { bot: 'main', chatId: -5, mode: 'append', text: 'v1' });
  assert.equal(role.id, 'main:-5');
  assert.equal(role.version, 1);
  const v2 = await call('POST', `/api/roles/${role.id}`, { mode: 'replace', text: 'v2' });
  assert.equal(v2.version, 2);
  assert.equal((await call('GET', '/api/roles')).roles[0].text.trim(), 'v2');
  const vs = await call('GET', `/api/roles/${role.id}/versions`);
  assert.deepEqual(vs.versions.map((v: any) => v.version), [2, 1]);
  await call('POST', `/api/roles/${role.id}/rollback`, { version: 1 });
  assert.equal(roles.text('main', -5)?.trim(), 'v1');
  await call('POST', `/api/roles/${role.id}/delete`);
  assert.equal(roles.text('main', -5), undefined);
  await assert.rejects(call('POST', '/api/roles', { bot: 'main', mode: 'weird', text: 'x' }), /append 或 replace/);
  const def = await call('POST', '/api/roles', { bot: 'main', text: 'team' });
  assert.equal(def.id, 'main:default');

  fb.add({ t: 'rate', at: Date.now(), bot: 'main', chatId: 5, sessionId: 's', messageId: 1, semantic: 'positive', by: 1 });
  const s = await call('GET', '/api/feedback?since=7d');
  assert.equal(s.coverage.up, 1);
  assert.equal(s.recent[0].rating, 'up');
});

test('/models: a bot named with capitals in config.json ("Work") gets its own default, not the global one', async () => {
  const { paths } = await import('../src/config.ts');
  fs.writeFileSync(paths.config, JSON.stringify({ allowedUsers: [1], admins: [1], bots: [{ name: 'Work', token: 'x' }] }, null, 2));
  const { f, cfg } = mk({ bots: [{ name: 'Work' }] });
  const T: Target = { chatId: 9, bot: 'work' };
  const hooks = f.tgHooks('work');
  assert.match((await hooks.command(T, 'models', 'opus', { userId: 1, operator: true, chatType: 'private', messageId: 1, mentions: [] }))!, /已更新/);
  const raw = JSON.parse(fs.readFileSync(paths.config, 'utf8'));
  assert.equal(raw.bots[0].defaultModel, 'opus');
  assert.equal(raw.defaultModel, undefined, 'global default untouched');
  assert.equal(cfg.bots[0].defaultModel, 'opus');
  assert.equal(cfg.defaultModel, undefined);
});

// ---------------------------------------------------------------- i18n (en)
test('i18n: chat features speak English in an en context (role, project card, whiteboard, feedback, grants, decide)', async () => {
  const { withLocale } = await import('../src/i18n/index.ts');
  const { fmtGrant, GRANT_MINUTES } = await import('../src/access/grants.ts');
  const { pairReplyText } = await import('../src/pairing.ts');
  const { feedbackRow } = await import('../src/feedback/store.ts');
  const { parseOptions } = await import('../src/decide/service.ts');
  const CJK = /[　-〿㐀-鿿＀-￯]/;
  await withLocale('en', async () => {
    const T = { chatId: -100777, bot: 'main' };
    const roles = new RoleStore(tmp('roles'));
    const help = roleCommand(roles, T, 'nope', 1);
    assert.match(help, /Role \(persona\)/);
    assert.doesNotMatch(help, CJK);
    assert.match(roleCommand(roles, T, '', 1), /No role is set/);
    assert.match(roleCommand(roles, T, 'team set be terse', 1), /Updated the bot default role/);

    const ps = new ProjectStore(tmp('projects'));
    const p = ps.init(-100777, { title: 'API', goal: 'split', controller: { bot: 'main' } });
    ps.addTask(p, { title: 'db', bot: 'b2', status: 'blocked' });
    const card = renderProject(ps.get(-100777)!);
    assert.match(card, /<b>Goal<\/b>: split/);
    assert.match(card, /1 blocked/);
    assert.doesNotMatch(card, CJK);

    const wb = new WhiteboardStore(tmp('wb'));
    wb.setEnabled(true);
    assert.match(wb.read(wb.create({ chatId: -100777 }).id).content, /^# Current state/);
    assert.throws(() => runWhiteboard(wb, { action: 'bogus' }), /Unknown command: bogus/);

    assert.deepEqual(feedbackRow('abcdef1234').map((b) => b.text), ['👍 Useful', '👌 Moved forward', '👎 Wrong']);
    assert.equal(fmtGrant({ used: 1, quota: 3, at: 0, expiresAt: 2 * 3600_000 }, 0), '2/3 messages left, expires in 2 hours');
    assert.equal(GRANT_MINUTES[0].label, '1 hour');
    assert.match(pairReplyText({ ok: false, reason: 'rate-limited', retryInMs: 60_000 } as any, 1), /in 1 minute\./);
    assert.throws(() => parseOptions(['A=x', 'a=y']), /Duplicate option key a/);
  });
  // zh-TW stays the default in tests
  assert.equal(GRANT_MINUTES[0].label, '1 小時');
});

test('/dismiss in a topic: sessions of a bot the caller may not operate stay, and so does the topic', async () => {
  const bots = (admins: number[]) => [{ name: 'main' }, { name: 'b2', allowedUsers: admins, admins }];
  for (const [admins, both] of [[[2], false], [[1], true]] as const) {
    const h = mk({ bots: bots([...admins]) });
    const closed: number[] = [];
    for (const name of ['main', 'b2']) h.f.registerBot(name, { closeForumTopic: async (_c: number, th: number) => void closed.push(th) } as any, { id: 1, username: name });
    const mine = h.store.create({ chatId: -300, threadId: 5, bot: 'main' }, home, 'ct');
    const other = h.store.create({ chatId: -300, threadId: 5, bot: 'b2' }, home, 'ct');
    await h.cmd({ chatId: -300, threadId: 5, bot: 'main' }, 'dismiss');
    assert.equal(h.store.get(mine.id)!.status, 'closed');
    assert.equal(h.store.get(other.id)!.status, both ? 'closed' : 'active');
    assert.deepEqual(closed, both ? [5] : []);
  }
});
