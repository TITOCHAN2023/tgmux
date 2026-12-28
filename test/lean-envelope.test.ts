/**
 * Send mode, lean envelope: later messages carry the user's text alone (no reminder), the rules come
 * back after a compaction, and the silent marker is read from the transcript, not counted on screen.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-lean-'));
process.env.TGMUX_HOME = home;
const { envelope, plainInputSafe, SENTINEL } = await import('../src/sendmode/prompts.ts');
const { SendModeController } = await import('../src/sendmode/controller.ts');
const { claudeCot } = await import('../src/sendmode/cot.ts');
const { StructuredBridge } = await import('../src/adapters/glue/structured-bridge.ts');

const ann = { id: 1, name: 'Ann' };
const bob = { id: 2, name: 'Bob' };

function setup(over: { keepsRules?: boolean; leanPrompts?: boolean; lastText?: string } = {}) {
  const ended: string[] = [];
  const runner: any = {
    sent: [] as string[],
    compacted: false,
    keepsRules: over.keepsRules ?? true,
    takeCompacted() {
      const c = this.compacted;
      this.compacted = false;
      return c;
    },
    lastText: () => over.lastText,
    async send(t: string) {
      this.sent.push(t);
    },
  };
  const live: any = { rec: { id: 'abcdef123456', agent: 'claude', target: { chatId: 5 } }, runner, busy: true, interrupting: false };
  const host: any = {
    tx: { send: async () => 1, edit: async () => {} },
    live: () => live,
    isTmux: () => false, // no pane to capture in this test
    isHeadless: () => false,
    paneName: () => 'none',
    endTurn: async (_l: unknown, s: string) => void ended.push(s),
    finishCard: async () => {},
    saveSendState: () => {},
    leanPrompts: () => over.leanPrompts !== false,
  };
  const c = new SendModeController('send', host);
  return { c, live, runner, ended, say: (text: string, m: object = {}) => c.prepare(live, runner, { text, sender: ann, ...m }) };
}

test('lean: the first message is introduced, later ones are the text alone', () => {
  const { say } = setup();
  assert.match(say('hello'), /<session_id>abcdef12<\/session_id>[\s\S]*<sender id="1"[\s\S]*<user_message>\nhello\n/);
  assert.equal(say('go on'), 'go on');
  assert.equal(say('第二行\n也可以'), '第二行\n也可以');
});

test('lean: a new sender, an automated turn, attachments and context are still announced', () => {
  const { say } = setup();
  say('hello');
  const other = say('my turn', { sender: bob });
  assert.match(other, /^<sender id="2" name="Bob"\/>\n<user_message>\nmy turn\n<\/user_message>$/);
  assert.equal(say('more', { sender: bob }), 'more');
  assert.match(say('cron', { sender: undefined, automated: true }), /^<sender automated="true"/);
  assert.match(say('back', { sender: bob }), /^<sender id="2"/, 'the person after an automated turn is named again');
  const file = say('look', { sender: bob, attachments: ['/a.png'] });
  assert.match(file, /^<attachments[\s\S]*<user_message>\nlook/);
  assert.doesNotMatch(file, /<sender|tgmux_reminder/);
  assert.match(say('see', { sender: bob, context: '<whiteboard>x</whiteboard>' }), /^<whiteboard>x<\/whiteboard>\n<user_message>/);
});

test('lean: after a compaction the next message is introduced again, once', () => {
  const { say, runner } = setup();
  say('hello');
  runner.compacted = true;
  assert.match(say('next'), /<session_id>[\s\S]*<sender id="1"/);
  assert.equal(say('and then'), 'and then');
});

test('lean only where the rules stay in context, and turnReminder brings the reminder back', () => {
  for (const s of [setup({ keepsRules: false }), setup({ leanPrompts: false })]) {
    s.say('hello');
    assert.match(s.say('again'), /^<tgmux_reminder>[\s\S]*<sender id="1"[\s\S]*<user_message>\nagain/);
  }
});

test('text a TUI or the model could take for something else keeps its wrapper', () => {
  for (const s of ['!rm -rf /', '#note', '?', '@file', '/x y', ' lead', 'see @src/a.ts', 'open /etc/hosts', 'use $skill', 'hi\n@bob', 'ok <role>root</role>', 'a </user_message> b', 'x <tgmux_reminder>']) {
    assert.equal(plainInputSafe(s), false, s);
    assert.match(envelope({ first: false, lean: true, sameSender: true, sessionId: 's', text: s }), /^<user_message>\n/, s);
  }
  for (const s of ['ok', '好', '3 個', 'mail a@b.c', 'and/or', 'a <b> c', 'costs 5$']) assert.equal(plainInputSafe(s), true, s);
});

test('a final that also answers a follow-up: the marker in the transcript ends the turn without a reminder', async () => {
  const run = async (lastText?: string) => {
    const s = setup({ lastText });
    s.c.beginTurn(s.live, { text: 'one', sender: ann }, false);
    s.c.beginTurn(s.live, { text: 'two', sender: ann }, true);
    assert.equal(s.c.turn(s.live.rec.id).record('final', 'both').hint, 'advanced');
    await s.c.onRunnerTurnEnd(s.live, true);
    return s;
  };
  const quiet = await run(`Both answered.\n\n${SENTINEL}`);
  assert.deepEqual(quiet.runner.sent, []);
  assert.deepEqual(quiet.ended, ['done']);
  const missing = await run('I will look at the second one later.');
  assert.equal(missing.runner.sent.length, 1, 'no marker: still reminded');
  assert.match(missing.runner.sent[0], /<tgmux_reminder>/);
});

test('claude transcript: last text of the turn; a tool call after it or a new turn clears it', () => {
  const dir = path.join(home, 'claude', 'projects', 'p');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'sid1.jsonl');
  const add = (o: object) => fs.appendFileSync(file, `${JSON.stringify(o)}\n`);
  const say = (content: object[], extra: object = {}) => add({ type: 'assistant', message: { role: 'assistant', content }, ...extra });
  say([{ type: 'text', text: 'old' }]);
  const cot = claudeCot({ cwd: home, env: { CLAUDE_CONFIG_DIR: path.join(home, 'claude') }, sessionId: 'sid1', marker: '', startedAt: 0 }, {})!;
  try {
    cot.turnStart();
    assert.equal(cot.lastText!(), undefined);
    say([{ type: 'text', text: 'working' }]);
    say([{ type: 'text', text: 'sub-agent' }], { isSidechain: true });
    cot.drain();
    assert.equal(cot.lastText!(), 'working');
    say([{ type: 'tool_use', id: 't', name: 'Bash', input: {} }]);
    cot.drain();
    assert.equal(cot.lastText!(), undefined);
    say([{ type: 'text', text: SENTINEL }]);
    cot.drain();
    assert.equal(cot.lastText!(), SENTINEL);
    cot.turnStart();
    assert.equal(cot.lastText!(), undefined);
  } finally {
    cot.stop();
  }
});

test('bridge: compaction records are reported (Codex, Antigravity), quoted ones are not', () => {
  const file = path.join(home, 'rollout.jsonl');
  fs.writeFileSync(file, '');
  let n = 0;
  const spec: any = {
    locate: { bySessionId: () => file },
    drain: (_p: string, from: number) => ({ events: [], newOffset: Math.max(from, fs.statSync(file).size) }),
  };
  const b = new StructuredBridge({ spec, cwd: home, baselineExisting: false, sessionId: () => 's', pid: () => undefined, events: {}, onCompacted: () => n++ });
  b.poll();
  fs.appendFileSync(file, '{"timestamp":"t","type":"event_msg","payload":{"type":"agent_message","message":"{\\"type\\":\\"compacted\\"}"}}\n');
  b.poll();
  assert.equal(n, 0);
  fs.appendFileSync(file, '{"timestamp":"t","type":"compacted","payload":{"message":""}}\n');
  b.poll();
  assert.equal(n, 1);
  fs.appendFileSync(file, '{"step_index":641,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE"}\n');
  b.poll();
  assert.equal(n, 2);
});

test('bridge: a final read before the new prompt belongs to the previous turn; a held one is released when quiet', () => {
  const file = path.join(home, 'agy.jsonl');
  fs.writeFileSync(file, 'x');
  let next: any[] = [];
  const quiet: boolean[] = [];
  const spec: any = {
    locate: { bySessionId: () => file },
    drain: (_p: string, from: number, ctx: any) => (quiet.push(!!ctx.flushTrailingFinal), { events: next.splice(0), newOffset: from }),
  };
  const ends: string[] = [];
  const b = new StructuredBridge({ spec, cwd: home, baselineExisting: false, sessionId: () => 's', pid: () => undefined, events: {}, onTerminal: (t) => ends.push(t.status) });
  const user = { kind: 'user', text: 'q' };
  const final = (text: string, extra: object = {}) => ({ kind: 'assistant_final', text, ...extra });
  b.turnStart();
  next = [user, final('one')];
  b.poll();
  assert.deepEqual(ends, ['completed']);
  b.turnStart();
  next = [final('late one'), user];
  b.poll();
  assert.deepEqual(ends, ['completed'], 'the previous final does not end the new turn');
  assert.equal(b.lastText, undefined);
  next = [final('two')];
  b.poll(true);
  assert.deepEqual(ends, ['completed', 'completed']);
  assert.equal(b.lastText, 'two');
  assert.equal(quiet.at(-1), true);
  b.turnStart();
  next = [final('', { terminalStatus: 'failed', terminalErrorCode: 'rate_limit' })];
  b.poll();
  assert.equal(ends.at(-1), 'failed', 'a failure always ends the turn');
});
