/**
 * replyMode "send": `tgmux send` as the reply tool (botmux parity), no hooks / transcripts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-sendmode-'));
process.env.TGMUX_HOME = home;
const { Manager } = await import('../src/manager.ts');
const { Store } = await import('../src/store.ts');
const { envelope, routingBlock, SENTINEL, NO_FINAL_REMINDER, splitSentinel, countSentinelLines } = await import('../src/sendmode/prompts.ts');
const { SendTurn } = await import('../src/sendmode/turn.ts');
const { ensureClaudePlugin, SKILLS } = await import('../src/sendmode/skills.ts');
const { parseSendArgs } = await import('../src/sendmode/send-args.ts');
const { sendModeRunner, CLAUDE_READY, CLAUDE_BUSY, CLAUDE_PROMPT } = await import('../src/sendmode/runners.ts');
const { StatusCard } = await import('../src/sendmode/controller.ts');
import type { RunnerEvents } from '../src/runners/types.ts';
import type { SendOpts, Transport } from '../src/transport.ts';
import type { Target } from '../src/store.ts';

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- prompts

test('routing block: send rules, response kinds, mention rule, sentinel, hidden-context defense', () => {
  const r = routingBlock();
  assert.match(r, /^<tgmux_routing>/);
  assert.match(r, /tgmux send --response-kind final/);
  assert.match(r, /auxiliary/);
  assert.match(r, /--mention-back/);
  assert.match(r, /--no-mention/);
  assert.ok(r.includes(SENTINEL));
  assert.match(r, /<user_message>/);
  // a compound command (`tgmux send …; echo $?`) escapes --allowedTools: every send would need approval
  assert.match(r, /單獨執行/);
  assert.ok(r.length < 1600, `routing block stays short (${r.length})`);
});

test('envelope: full context on the first message, compact reminder later; attributes escaped', () => {
  const first = envelope({
    first: true,
    sessionId: 'abcdef123456',
    text: 'hi',
    sender: { id: 42, name: 'A "B" <c>', username: 'ab' },
    chat: { type: 'supergroup', title: 'Team', topicId: 9 },
    attachments: ['/tmp/x.png'],
  });
  assert.match(first, /<session_id>abcdef12<\/session_id>/);
  assert.match(first, /<chat type="supergroup" title="Team" topic_id="9"\/>/);
  assert.match(first, /<sender id="42" name="A &quot;B&quot; &lt;c&gt;" username="@ab"\/>/);
  assert.match(first, /<attachments[^>]*>\n- \/tmp\/x.png\n<\/attachments>/);
  assert.match(first, /<user_message>\nhi\n<\/user_message>$/);
  assert.doesNotMatch(first, /tgmux_reminder/);
  const later = envelope({ first: false, sessionId: 'abcdef123456', text: 'again', sender: { id: 42 } });
  assert.match(later, /^<tgmux_reminder>.*--response-kind final.*<\/tgmux_reminder>/);
  assert.doesNotMatch(later, /session_id|<chat/);
  const auto = envelope({ first: false, sessionId: 's', text: 'cron', automated: true });
  assert.match(auto, /<sender automated="true"/);
});

test('sentinel: whole lines only (bullets allowed); protocol text split', () => {
  assert.equal(countSentinelLines(`⏺ ${SENTINEL}\nfoo ${SENTINEL} bar\n  ${SENTINEL}  `), 2);
  assert.deepEqual(splitSentinel(`thinking aloud\n\n${SENTINEL}\n`), { sentinel: true, rest: 'thinking aloud' });
  assert.deepEqual(splitSentinel('answer'), { sentinel: false, rest: 'answer' });
});

// ---------------------------------------------------------------- state machine

test('send turn: one final; progress after final refused; auxiliary allowed', () => {
  const t = new SendTurn();
  t.begin({ sender: { id: 1 } }, true);
  assert.equal(t.check('progress').ok, true);
  assert.equal(t.record('progress', 'p').hint, 'progress');
  assert.equal(t.record('final', 'answer').hint, 'final');
  const again = t.check('final');
  assert.equal(again.ok, false);
  assert.equal(t.check('progress').ok, false);
  assert.equal(t.check('auxiliary').ok, true);
  assert.deepEqual(t.judge({}), { kind: 'delivered' });
  assert.equal(t.finalText, 'answer');
});

test('send turn: a queued follow-up is answered by the next final (advance)', () => {
  const t = new SendTurn();
  t.begin({ sender: { id: 1 } }, true);
  t.followup({ sender: { id: 2 } }, true);
  const r = t.record('final', 'one');
  assert.equal(r.advanced, true);
  assert.equal(t.info.sender?.id, 2);
  assert.equal(t.check('final').ok, true);
  t.record('final', 'two');
  assert.deepEqual(t.judge({}), { kind: 'delivered' });
});

test('send turn: no final → one reminder, then a notice; sentinel = silence; slash commands expect nothing', () => {
  const t = new SendTurn();
  t.begin({}, true);
  t.record('progress');
  assert.deepEqual(t.judge({}), { kind: 'remind' }, 'progress does not count as delivery');
  assert.deepEqual(t.judge({}), { kind: 'notice' });
  t.begin({}, true);
  assert.deepEqual(t.judge({ sentinel: true }), { kind: 'silent' });
  t.begin({}, false);
  assert.deepEqual(t.judge({}), { kind: 'quiet' });
});

test('send turn (headless): protocol text is the fallback; sentinel rules follow botmux', () => {
  const t = new SendTurn();
  t.begin({}, true);
  t.protocol('the answer');
  assert.deepEqual(t.judge({ headless: true }), { kind: 'fallback', text: 'the answer' });
  t.begin({}, true);
  t.protocol(SENTINEL);
  assert.deepEqual(t.judge({ headless: true }), { kind: 'silent' });
  t.begin({}, true);
  t.record('progress');
  t.protocol(`narration\n${SENTINEL}`);
  assert.deepEqual(t.judge({ headless: true }), { kind: 'silent' }, 'prose + sentinel after a send is narration');
  t.begin({}, true);
  assert.deepEqual(t.judge({ headless: true }), { kind: 'remind' }, 'nothing at all: remind');
});

test('send turn: snapshot / restore keeps the sends of the turn', () => {
  const t = new SendTurn();
  t.begin({ sender: { id: 3 }, replyTo: 7 }, true);
  t.record('progress');
  const s = t.snapshot()!;
  const u = new SendTurn();
  u.restore(JSON.parse(JSON.stringify(s)));
  assert.equal(u.sentAny, true);
  assert.equal(u.finalSent, false);
  assert.equal(u.info.replyTo, 7);
  assert.deepEqual(u.judge({}), { kind: 'remind' });
});

// ---------------------------------------------------------------- skills / args / runner args

test('claude plugin dir: manifest and one SKILL.md per skill; nothing outside the dir', () => {
  const dir = path.join(home, 'plugins', 'claude');
  ensureClaudePlugin(dir);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'tgmux');
  const names = fs.readdirSync(path.join(dir, 'skills')).sort();
  assert.deepEqual(names, ['tgmux-bots', 'tgmux-history', 'tgmux-schedule', 'tgmux-send']);
  for (const s of SKILLS) {
    const md = fs.readFileSync(path.join(dir, 'skills', s.name, 'SKILL.md'), 'utf8');
    assert.match(md, new RegExp(`^---\\nname: ${s.name}\\ndescription: `));
  }
  assert.match(fs.readFileSync(path.join(dir, 'skills', 'tgmux-send', 'SKILL.md'), 'utf8'), /--response-kind/);
  fs.mkdirSync(path.join(dir, 'skills', 'old-skill'));
  ensureClaudePlugin(dir);
  assert.equal(fs.existsSync(path.join(dir, 'skills', 'old-skill')), false, 'stale skills pruned');
});

test('english chat: routing block, reminders, envelope, hints and SKILL.md are English (separate plugin dir)', async () => {
  const { withLocale } = await import('../src/i18n/index.ts');
  const P = await import('../src/sendmode/prompts.ts');
  const cjk = /[　-鿿＀-￯]/;
  withLocale('en', () => {
    const r = routingBlock();
    assert.match(r, /^<tgmux_routing>\nYou are in a Telegram session/);
    assert.match(r, /tgmux send --response-kind final/);
    assert.ok(r.includes(SENTINEL));
    assert.doesNotMatch(r, cjk);
    assert.doesNotMatch(P.noFinalReminder(), cjk);
    assert.doesNotMatch(P.afterSendHint('final'), cjk);
    assert.doesNotMatch(P.noFinalNotice('claude', true), cjk);
    const env = envelope({ first: false, sessionId: 's', text: 'cron', automated: true, attachments: ['/a'] });
    assert.match(env, /<sender automated="true" note="no sender this turn/);
    assert.doesNotMatch(env, cjk);
    assert.throws(() => parseSendArgs([], () => ''), /^Error: Nothing to send$/);
    assert.equal(new SendTurn().check('final').ok, true);
    for (const s of SKILLS) assert.doesNotMatch(s.description + s.body, cjk);
  });
  assert.match(routingBlock(), /使用者看不到終端輸出/, 'zh-TW unchanged outside the en context');
  const dir = path.join(home, 'plugins', 'claude');
  const enDir = withLocale('en', () => ensureClaudePlugin(dir));
  assert.equal(enDir, `${dir}.en`);
  const md = fs.readFileSync(path.join(enDir, 'skills', 'tgmux-send', 'SKILL.md'), 'utf8');
  assert.match(md, /^---\nname: tgmux-send\ndescription: "Send messages to Telegram/);
  assert.doesNotMatch(md, cjk);
  assert.equal(ensureClaudePlugin(dir, 'zh-TW'), dir);
  assert.match(fs.readFileSync(path.join(dir, 'skills', 'tgmux-send', 'SKILL.md'), 'utf8'), /傳訊息到 Telegram/);
});

test('tgmux send args: kinds, attachments, mentions, buttons, body precedence', () => {
  const f = path.join(home, 'a.png');
  fs.writeFileSync(f, 'x');
  const a = parseSendArgs(['--response-kind', 'final', '--images', f, '--mention', '123:Ann', '--mention', '@bob', '--buttons', '是|否', 'hello\\n\\nworld'], () => 'stdin');
  assert.deepEqual(a.req, { kind: 'final', files: [f], mention: ['123:Ann', '@bob'], buttons: ['是', '否'], text: 'hello\n\nworld' });
  assert.equal(parseSendArgs(['--no-mention'], () => 'from stdin\n').req.text, 'from stdin\n');
  const cf = path.join(home, 'body.md');
  fs.writeFileSync(cf, 'from file');
  assert.equal(parseSendArgs(['--content-file', cf, 'positional'], () => '').req.text, 'from file');
  assert.throws(() => parseSendArgs(['--response-kind', 'done', 'x'], () => ''), /progress\|final\|auxiliary/);
  assert.throws(() => parseSendArgs([], () => ''), /沒有內容/);
});

const baseOpts = (over: any = {}) => ({
  command: ['claude'],
  cwd: home,
  permissionMode: 'acceptEdits',
  extraArgs: ['--model', 'haiku'],
  agentOptions: {},
  systemPrompt: routingBlock(),
  env: {},
  sessionName: 'tgmux-test0000',
  pluginDir: '/x/plugins/claude',
  ...over,
});

test('send mode: TUI agents without a CLI adapter drop transcript / database / usage readers', () => {
  const ev = {} as RunnerEvents;
  const gem = sendModeRunner({ driver: 'tui', command: ['gemini'], options: { profile: 'gemini' } }, baseOpts({ command: ['gemini'] }) as any, ev) as any;
  assert.equal(gem.p.transcript, undefined);
  assert.equal(gem.p.usage, undefined);
  // Ported CLIs (claude-tmux, codex-tmux, tui profiles with an adapter) are not handled here.
  assert.equal(sendModeRunner({ driver: 'claude-tmux', command: ['claude'] } as any, baseOpts() as any, ev), undefined);
});

test('claude screen patterns: composer vs busy vs selection dialog', () => {
  const idle = '✻ Cogitated for 3s\n────\n❯ \n────\n  ⏵⏵ accept edits on (shift+tab to cycle)';
  const busy = '✢ Honking… (2s)\n────\n❯ \n────\n  ⏵⏵ accept edits on · esc to interrupt';
  const dialog = 'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel';
  assert.ok(CLAUDE_READY.test(idle) && !CLAUDE_BUSY.test(idle));
  assert.ok(CLAUDE_BUSY.test(busy));
  assert.ok(CLAUDE_PROMPT.test(dialog) && !CLAUDE_PROMPT.test(idle));
  assert.ok(!CLAUDE_READY.test('❯ 1. Yes'));
});

// ---------------------------------------------------------------- manager integration

class MemTx implements Transport {
  n = 0;
  msgs = new Map<number, { html: string; opts?: SendOpts }>();
  deleted: number[] = [];
  async send(_t: Target, html: string, opts?: SendOpts) {
    this.msgs.set(++this.n, { html, opts });
    return this.n;
  }
  async edit(_t: Target, id: number, html: string, opts?: SendOpts) {
    this.msgs.set(id, { html, opts });
  }
  async deleteMessage(_t: Target, id: number) {
    this.deleted.push(id);
  }
  async sendFile() {}
  async typing() {}
  async react() {}
  html(id = this.n) {
    return this.msgs.get(id)?.html ?? '';
  }
  all() {
    return [...this.msgs.values()].map((m) => m.html).join('\n---\n');
  }
}

class FakeRunner {
  sent: string[] = [];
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

const cfg: any = {
  allowedUsers: [1],
  admins: [],
  defaultCwd: home,
  defaultAgent: 'ct',
  agents: { ct: { driver: 'claude-tmux', command: ['claude'] }, cs: { driver: 'claude-stream', command: ['claude'] } },
  permissionMode: 'default',
  extraArgs: [],
  idleMinutes: 30,
  editIntervalMs: 0,
  streamMode: 'edit',
  screenshot: { defaultMode: 'hidden' },
};
const managers: InstanceType<typeof Manager>[] = [];
after(async () => {
  for (const m of managers) await m.shutdown().catch(() => {});
});

function mk(over: any = {}) {
  const file = path.join(home, `state-${Math.random()}.json`);
  const store = new Store(file);
  const tx = new MemTx();
  const m = new Manager({ ...cfg, ...over }, store, tx, path.join(home, 'bin'));
  const runners: FakeRunner[] = [];
  m.runnerFactory = (spec, opts, ev) => {
    const r = new FakeRunner(spec.driver !== 'claude-stream', opts, ev);
    runners.push(r);
    return r as any;
  };
  (m as any).tmuxAlive = () => true;
  managers.push(m);
  return { m, store, tx, runners, file };
}

test('manager (send mode): launch options carry the routing prompt and plugin dir, never hook settings', async () => {
  const { m, store } = mk();
  assert.equal(m.replyMode, 'send');
  await m.onMessage({ target: { chatId: 5 }, text: 'hi', fromId: 1 });
  const rec = store.activeFor('main/5:0')!;
  const opts = m.runnerOptsPublic(rec);
  assert.match(opts.systemPrompt, /<tgmux_routing>/);
  assert.equal(opts.replyMode, 'send');
  assert.ok(opts.pluginDir && fs.existsSync(path.join(opts.pluginDir, 'skills', 'tgmux-send', 'SKILL.md')));
  assert.equal(opts.env.TGMUX_REPLY_MODE, 'send');
  // The real factory runs a claude-tmux agent through the claude-code CLI adapter in send mode
  // (its process flags are covered by test/adapters-*.test.ts); `options.adapter: false` opts out.
  const { Manager: M2 } = await import('../src/manager.ts');
  const { AdapterRunner } = await import('../src/adapters/glue/adapter-runner.ts');
  const real = new M2({ ...cfg }, new Store(path.join(home, 'x.json')), new MemTx(), path.join(home, 'bin'));
  managers.push(real);
  assert.ok(real.runnerFactory(cfg.agents.ct, opts, {} as RunnerEvents) instanceof AdapterRunner);
  assert.ok(!(real.runnerFactory({ ...cfg.agents.ct, options: { adapter: false } }, opts, {} as RunnerEvents) instanceof AdapterRunner));
});

test('manager (send mode): envelope to the CLI; progress into the card; final finishes the card with 🔁; idle ends the turn', async () => {
  const { m, store, tx, runners } = mk();
  const T: Target = { chatId: 5 };
  await m.onMessage({ target: T, text: 'what is 2+2', messageId: 9, fromId: 1, from: { id: 1, name: 'Ann' }, chat: { type: 'private' } });
  await tick();
  const r = runners[0];
  assert.match(r.sent[0], /<session_id>/);
  assert.match(r.sent[0], /<sender id="1" name="Ann"\/>/);
  assert.match(r.sent[0], /<user_message>\nwhat is 2\+2\n<\/user_message>/);
  const rec = store.activeFor('main/5:0')!;
  assert.ok(rec.turn?.send, 'send state persisted with the turn');
  const card = (m as any).live.get(rec.id).reply;
  assert.ok(card instanceof StatusCard);

  const p = await m.sendMode.handleSend(rec, { text: 'checking…' });
  assert.equal(p.success, true);
  assert.match(p.hint, /狀態卡/);
  await tick();
  assert.match(tx.html(1), /checking…/, 'progress shows in the card');
  assert.equal(store.get(rec.id)!.turn!.send!.sentAny, true);

  const f = await m.sendMode.handleSend(rec, { kind: 'final', text: '**4**' });
  assert.equal(f.responseKind, 'final');
  assert.match(f.hint, new RegExp(SENTINEL));
  await tick();
  const last = tx.msgs.get(f.messageIds[f.messageIds.length - 1])!;
  assert.match(last.html, /<b>4<\/b>/);
  assert.doesNotMatch(last.html, /checking…/, 'the final replaces the progress text');
  assert.ok(JSON.stringify(last.opts?.buttons).includes('retry:'), '🔁 on the final');
  await assert.rejects(m.sendMode.handleSend(rec, { kind: 'final', text: 'again' }), /只能一次 final/);
  await assert.rejects(m.sendMode.handleSend(rec, { text: 'late progress' }), /不能再發 progress/);
  await m.sendMode.handleSend(rec, { kind: 'auxiliary', text: 'PS' });

  r.ev.turnEnd({ ok: true });
  await tick(60);
  assert.equal((m as any).live.get(rec.id).busy, false);
  assert.equal(store.get(rec.id)!.turn, undefined);
  assert.equal(r.sent.length, 1, 'no reminder after a delivered final');

  // Later messages get the compact reminder, not the full context.
  await m.onMessage({ target: T, text: 'thanks', fromId: 1 });
  await tick();
  assert.match(r.sent[1], /^<tgmux_reminder>/);
  // CLI slash commands pass through untouched and expect no reply.
  await m.sendMode.handleSend(rec, { kind: 'final', text: 'you are welcome' });
  r.ev.turnEnd({ ok: true });
  await tick(60);
  await m.onMessage({ target: T, text: '/compact', fromId: 1 });
  assert.equal(r.sent[2], '/compact');
  r.ev.turnEnd({ ok: true });
  await tick(60);
  assert.equal(r.sent.length, 3, 'no reminder for a slash command');
  assert.equal((m as any).live.get(rec.id).busy, false);
});

test('manager (send mode): no final → one reminder pasted into the CLI, then a notice in the chat', async () => {
  const { m, store, tx, runners } = mk();
  const T: Target = { chatId: 6 };
  await m.onMessage({ target: T, text: 'do it', fromId: 1 });
  await tick();
  const r = runners[0];
  const rec = store.activeFor('main/6:0')!;
  r.ev.turnEnd({ ok: true });
  await tick(60);
  assert.equal(r.sent[r.sent.length - 1], NO_FINAL_REMINDER);
  assert.equal((m as any).live.get(rec.id).busy, true, 'turn stays open after the reminder');
  r.ev.turnEnd({ ok: true });
  await tick(60);
  assert.match(tx.all(), /沒有用 tgmux send 交付最終答覆/);
  assert.equal((m as any).live.get(rec.id).busy, false);
});

test('manager (send mode, /adopt bridge): no reminder is ever pasted into the user\'s own CLI', async () => {
  const { m, store, tx, runners } = mk();
  const T: Target = { chatId: 16 };
  await m.onMessage({ target: T, text: 'do it', fromId: 1 });
  await tick();
  const r: any = runners[0];
  r.adoptedFrom = '%9';
  const rec = store.activeFor('main/16:0')!;
  const before = r.sent.length;
  r.ev.turnEnd({ ok: true });
  await tick(60);
  assert.equal(r.sent.length, before, 'nothing pasted');
  assert.ok(!r.sent.includes(NO_FINAL_REMINDER));
  assert.doesNotMatch(tx.all(), /沒有用 tgmux send 交付最終答覆/);
  assert.equal((m as any).live.get(rec.id).busy, false);
});

test('manager (send mode, headless): the protocol final text is the fallback, never streamed live', async () => {
  const { m, store, tx, runners } = mk({ defaultAgent: 'cs' });
  const T: Target = { chatId: 7 };
  await m.onMessage({ target: T, text: 'hi', fromId: 1 });
  await tick();
  const r = runners[0];
  r.ev.text('protocol answer');
  await tick();
  assert.doesNotMatch(tx.all(), /protocol answer/, 'not shown while the turn runs');
  r.ev.turnEnd({ ok: true });
  await tick(60);
  assert.match(tx.all(), /protocol answer/);
  assert.equal(r.sent.length, 1, 'no reminder when the protocol has a final text');
  assert.equal((m as any).live.get(store.activeFor('main/7:0')!.id).busy, false);
});

test('manager (send mode): groups must choose a mention; --mention-back links the sender; buttons come back as a message', async () => {
  const { m, store, tx, runners } = mk();
  const T: Target = { chatId: -100123 };
  await m.onMessage({ target: T, text: 'review', fromId: 1, from: { id: 1, name: 'Ann' }, chat: { type: 'supergroup', title: 'G' } });
  await tick();
  const rec = store.activeFor('main/-100123:0')!;
  await assert.rejects(m.sendMode.handleSend(rec, { text: 'x' }), /三選一/);
  const res = await m.sendMode.handleSend(rec, { kind: 'final', text: '要套用嗎？', mentionBack: true, buttons: ['套用', '不要'] });
  await tick();
  const msg = tx.msgs.get(res.messageIds[res.messageIds.length - 1])!;
  assert.match(msg.html, /<a href="tg:\/\/user\?id=1">Ann<\/a>/);
  const btn = msg.opts!.buttons!.flat().find((b) => b.text === '套用')!;
  runners[0].ev.turnEnd({ ok: true });
  await tick(60);
  assert.equal(await m.onButton(btn.data, 1), '已選：套用');
  await tick(60);
  assert.match(runners[0].sent[runners[0].sent.length - 1], /點了按鈕「套用」/);
  assert.equal(await m.onButton(btn.data, 1), '這個選項已失效');
});

test('manager (send mode): restart mid-turn resumes the card and the recorded sends without a transcript', async () => {
  const a = mk();
  const T: Target = { chatId: 8 };
  await a.m.onMessage({ target: T, text: 'long job', fromId: 1 });
  await tick();
  const rec = a.store.activeFor('main/8:0')!;
  await a.m.sendMode.handleSend(rec, { text: 'step 1 done' });
  await a.m.shutdown();
  const saved = new Store(a.file).get(rec.id)!;
  assert.equal(saved.turn?.send?.sentAny, true);
  assert.equal(saved.turn?.transcript, undefined, 'no transcript involved');
  // New daemon on the same state file.
  const store2 = new Store(a.file);
  const m2 = new Manager({ ...cfg }, store2, a.tx, path.join(home, 'bin'));
  const runners2: FakeRunner[] = [];
  m2.runnerFactory = (_s, opts, ev) => {
    const r = new FakeRunner(true, opts, ev);
    runners2.push(r);
    return r as any;
  };
  (m2 as any).tmuxAlive = () => true;
  managers.push(m2);
  // restore() only revives tmux sessions it can see; claim the fake one is alive.
  const tmuxMod = await import('../src/runners/tmux.ts');
  void tmuxMod;
  (m2 as any).resumeTurn(store2.get(rec.id)!, true);
  await tick(60);
  const live = (m2 as any).live.get(rec.id);
  assert.equal(live.busy, true);
  assert.equal(m2.sendMode.turn(rec.id).sentAny, true, 'sends of the turn restored');
  const f = await m2.sendMode.handleSend(store2.get(rec.id)!, { kind: 'final', text: 'all done' });
  assert.equal(f.success, true);
  runners2[0].ev.turnEnd({ ok: true });
  await tick(60);
  assert.equal(live.busy, false);
});

test('manager (send mode): restore() leaves alone a turn a message opened before it ran (no orphaned second card)', async () => {
  const { m, store, tx } = mk();
  (m as any).tmuxAlive = () => true;
  const T: Target = { chatId: 9 };
  // Pollers start before restore(): a message queued while the daemon was down lands first.
  await m.onMessage({ target: T, text: '在嗎', messageId: 1, fromId: 1 });
  await tick();
  const rec = store.activeFor('main/9:0')!;
  const live = (m as any).live.get(rec.id);
  const card = live.reply;
  assert.ok(store.get(rec.id)!.turn, 'the new turn is persisted');
  const sentBefore = tx.msgs.size;
  await m.restore();
  await tick(60);
  assert.equal(live.reply, card, 'the card the message opened is still the turn’s card');
  assert.equal(tx.msgs.size, sentBefore, 'no second card');
});

test('manager (send mode): a message after the final waits for the CLI to go idle and runs as a new turn; commands see the turn as delivered', async () => {
  const { m, store, tx, runners } = mk();
  const T: Target = { chatId: 21 };
  await m.onMessage({ target: T, text: 'first', messageId: 1, fromId: 1, from: { id: 1, name: 'Ann' }, chat: { type: 'private' } });
  await tick();
  const r = runners[0];
  const rec = store.activeFor('main/21:0')!;
  const live = (m as any).live.get(rec.id);
  await m.sendMode.handleSend(rec, { kind: 'final', text: 'answer one' });
  await tick();
  // The CLI has not reported idle yet (screen-idle lags the final by a few seconds).
  assert.equal(live.busy, true);
  assert.equal(m.isBusy(rec.id), false, 'the turn counts as delivered');
  assert.notEqual(await m.command(T, 'retry', ''), '目前回合還在執行。要重試請先 /stop。');
  live.lastRetryAt = undefined;

  // A chat message returns at once (Telegram's update handler is not held up) but waits in the queue.
  await m.onMessage({ target: T, text: 'second', messageId: 2, fromId: 1, from: { id: 1, name: 'Ann' }, chat: { type: 'private' } });
  // Automation waits for its result (session + turn id) until the queued turn has started.
  let autoRes: any;
  const auto = m.onMessage({ target: T, text: 'from a schedule', auto: {} }).then((x) => (autoRes = x));
  await tick();
  // Neither the /retry nor the new messages were typed into the CLI that is still winding down.
  assert.equal(r.sent.length, 1, 'not merged into the finished turn');
  assert.equal(autoRes, undefined);

  r.ev.turnEnd({ ok: true }); // idle: the delivered turn ends, the queue runs
  await tick(80);
  await auto;
  assert.equal(r.sent.length, 4, 'the queued /retry and messages reached the CLI after the turn ended');
  assert.match(r.sent[1], /first/);
  assert.match(r.sent[2], /second/);
  assert.match(r.sent[3], /from a schedule/);
  assert.equal(autoRes.sessionId, rec.id);
  assert.ok(autoRes.turnId, 'automation learns the turn it belongs to');
  assert.equal(live.busy, true, 'a new turn is running');
  assert.equal(m.sendMode.turn(rec.id).finalSent, false, 'a fresh turn, not the delivered one');
  // Each queued message gets its own answer (none is left without a reply): the /retry first, then 'second'.
  const f = await m.sendMode.handleSend(rec, { kind: 'final', text: 'answer two' });
  assert.match(f.hint, /排隊|下一/);
  await m.sendMode.handleSend(rec, { kind: 'final', text: 'answer three' });
  await m.sendMode.handleSend(rec, { kind: 'final', text: 'answer four' });
  assert.match(tx.all(), /answer two/);
  assert.match(tx.all(), /answer three/);
  r.ev.turnEnd({ ok: true });
  await tick(80);
  assert.equal(live.busy, false);
  assert.equal(r.sent.filter((s) => s === NO_FINAL_REMINDER).length, 0, 'no reminder: every turn delivered');
});

test('send turn: delivered = final out with nothing queued behind it', () => {
  const t = new SendTurn();
  t.begin({}, true);
  assert.equal(t.delivered, false);
  t.followup({ replyTo: 2 }, true);
  t.record('final', 'a');
  assert.equal(t.delivered, false, 'advanced to the queued follow-up');
  t.record('final', 'b');
  assert.equal(t.delivered, true);
  t.close();
  assert.equal(t.delivered, false);
});

// ---------------------------------------------------------------- adapter default / migration / /cot

test('adapter default: built-in agents of ported CLIs use driver "adapter"; legacy tmux drivers map to their adapter', async () => {
  const { BUILTIN_AGENTS, adapterCliFor, migrateAgents, driverKind } = await import('../src/config.ts');
  assert.deepEqual(
    ['claude', 'codex', 'agy', 'opencode', 'cursor', 'kimi', 'copilot'].map((id) => [BUILTIN_AGENTS[id].driver, BUILTIN_AGENTS[id].cli]),
    [['adapter', 'claude-code'], ['adapter', 'codex'], ['adapter', 'antigravity'], ['adapter', 'opencode'], ['adapter', 'cursor'], ['adapter', 'kimi'], ['adapter', 'copilot']],
  );
  // Observe mode still classifies them as the tmux driver they replaced.
  assert.equal(driverKind(BUILTIN_AGENTS.claude), 'claude-tmux');
  assert.equal(driverKind(BUILTIN_AGENTS.agy), 'tui');
  assert.equal(BUILTIN_AGENTS.gemini.driver, 'tui', 'no adapter: unchanged');
  assert.equal(adapterCliFor({ driver: 'claude-tmux' }), 'claude-code');
  assert.equal(adapterCliFor({ driver: 'tui', options: { profile: 'kiro' } }), 'kiro-cli');
  assert.equal(adapterCliFor({ driver: 'tui', options: { profile: 'gemini' } }), undefined);
  assert.equal(adapterCliFor({ driver: 'tui', options: { profile: 'kimi', adapter: false } }), undefined);
  assert.equal(adapterCliFor({ driver: 'claude-stream' }), undefined);
  // Migration: entries that name a driver keep it; a driverless override of a built-in layers on it; `cli` alone means adapter.
  const out = migrateAgents({
    claude: { command: ['/opt/claude'] },
    mine: { driver: 'claude-tmux', command: ['claude'] },
    g: { cli: 'grok', command: ['grok'] },
  } as any);
  assert.deepEqual([out.claude.driver, out.claude.cli, out.claude.command], ['adapter', 'claude-code', ['/opt/claude']]);
  assert.equal(out.mine.driver, 'claude-tmux');
  assert.deepEqual([out.g.driver, out.g.cli], ['adapter', 'grok']);
});

test('/cot is admin-only (as botmux): non-admin senders are refused, admins and local callers pass', async () => {
  const { m } = mk({ admins: [9], allowedUsers: [1, 9] });
  const target = { chatId: 5 };
  assert.match((await m.command(target, 'cot', '', { id: 1 }))!, /admin|管理者/i);
  assert.doesNotMatch((await m.command(target, 'cot', 'off', { id: 9 }))!, /admin|管理者/i);
  assert.doesNotMatch((await m.command(target, 'cot', 'on'))!, /admin|管理者/i);
});
