/**
 * Runner / reply-mode parity, round 2: codex-tmux in send mode (screen turn ends on a fake codex TUI,
 * isolated tmux server TGMUX_TMUX_SOCKET=tgmux-r2-<pid>), turns across a daemon restart, collab / Claude
 * background subtasks on the card, observe-mode delivery, send-mode usage hints.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join('/tmp', 'r2-'));
process.env.TGMUX_HOME = home;
// Per process: node --test runs files in parallel, and other checkouts may run the suite at the same time.
const SOCK = `tgmux-r2-${process.pid}`;
process.env.TGMUX_TMUX_SOCKET = SOCK;
fs.mkdirSync(path.join(home, 'run'), { recursive: true });

const { CodexSendRunner, CLAUDE_BACKGROUND, CODEX_READY, CODEX_BUSY, CODEX_PROMPT, sendModeRunner } = await import('../src/sendmode/runners.ts');
const { TuiRunner } = await import('../src/runners/tui.ts');
const { CodexAppRunner } = await import('../src/runners/codex.ts');
const { ClaudeBackground } = await import('../src/runners/background.ts');
const { ReplyStream } = await import('../src/reply.ts');
const { statusHeader } = await import('../src/status.ts');
const { agentsWithoutUsage, agentProxied } = await import('../src/proxy/config.ts');
const { paths } = await import('../src/config.ts');

const FIX = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures');
const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

after(() => {
  try {
    execFileSync('tmux', ['-L', SOCK, 'kill-server'], { stdio: 'ignore' });
  } catch {}
  fs.rmSync(path.join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid?.()}`, SOCK), { force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(100);
  }
}

function recorder() {
  const log: string[] = [];
  const ev: any = {
    init: (id: string) => log.push(`init:${id}`),
    text: (d: string) => log.push(`text:${d}`),
    textBreak() {},
    tool: (s: string, id?: string) => log.push(`tool:${s}:${id}`),
    toolResult: (id: string, ok: boolean) => log.push(`result:${id}:${ok}`),
    thinking() {},
    turnEnd: (i: any) => (log.push(`turnEnd:${i.ok}`), i.error && log.push(`turnError:${i.error}`)),
    exit: () => log.push('exit'),
    prompt: (m: string) => log.push(`prompt:${m}`),
    usage: (u: any) => log.push(`usage:${u.outputTokens}`),
    background: (n: number) => log.push(`bg:${n}`),
  };
  return { log, ev };
}

function codexOpts(state: string, name: string): any {
  return {
    command: [process.execPath, path.join(FIX, 'fake-codex-tmux.mjs'), state],
    cwd: home,
    permissionMode: 'default',
    extraArgs: [],
    agentOptions: {},
    systemPrompt: 'routing',
    env: { PATH: process.env.PATH },
    sessionName: name,
  };
}

test('codex screen patterns: composer vs numbered menu, busy line, approval dialog', () => {
  assert.ok(CODEX_READY.test('› Ask Codex to do anything'));
  assert.ok(!CODEX_READY.test('› 1. Update now'));
  assert.ok(CODEX_BUSY.test('• Working (3s • esc to interrupt)'));
  assert.ok(CODEX_PROMPT.test('Would you like to run the following command?'));
  assert.ok(CODEX_PROMPT.test('› 1. Yes, proceed'));
  assert.ok(!CODEX_PROMPT.test('› Ask Codex to do anything'));
  const spec: any = { driver: 'codex-tmux', command: ['codex'] };
  assert.ok(sendModeRunner(spec, codexOpts(home, 'x'), recorder().ev) instanceof CodexSendRunner);
});

test('codex-tmux send mode: first prompt of a fresh thread over the protocol, then the TUI opens; later input typed into it, turn ends on the screen only after the app-server turn; usage; collab agent in the background', { skip: !hasTmux, timeout: 90_000 }, async () => {
  const state = fs.mkdtempSync(path.join(home, 'cx-'));
  fs.writeFileSync(path.join(state, 'turn-ms'), '1000');
  const { log, ev } = recorder();
  const r = new CodexSendRunner(codexOpts(state, 'tgmux-r2cx1'), ev);
  await r.start();
  assert.ok(log.includes('init:th1'));
  assert.equal((r as any).screen, undefined, 'no TUI before the thread has a rollout');
  r.turnStarted();
  await r.send('first prompt');
  await until(() => log.some((l) => l.startsWith('turnEnd')));
  assert.equal(fs.readFileSync(path.join(state, 'protocol-turns'), 'utf8').trim(), 'first prompt');
  await until(() => !!(r as any).screen);
  await (r as any).screenReady;
  log.length = 0;
  fs.writeFileSync(path.join(state, 'turn-ms'), '4000');
  fs.writeFileSync(path.join(state, 'helper-hold'), ''); // the helper outlives the turn until we say so
  const t0 = Date.now();
  r.turnStarted();
  await r.send('hello codex');
  await until(() => fs.existsSync(path.join(state, 'inbox')));
  assert.equal(fs.readFileSync(path.join(state, 'inbox'), 'utf8').trim(), 'hello codex', 'typed into the TUI, not turn/start');
  await until(() => log.some((l) => l.startsWith('turnEnd')));
  // The screen went idle after ~1 s, but the app-server turn ran 4 s: the screen waited for it.
  assert.ok(Date.now() - t0 >= 4000, `ended too early (${Date.now() - t0} ms)`);
  const end = log.findIndex((l) => l.startsWith('turnEnd'));
  assert.equal(log[end], 'turnEnd:true');
  assert.ok(log.slice(0, end).some((l) => l.startsWith('usage:')), 'usage flushed before the turn end');
  assert.ok(log.some((l) => l.startsWith('tool:collab: spawnAgent helper')), 'collab spawn is a subtask tool');
  assert.ok(!log.some((l) => l.startsWith('text:')), 'protocol text is not the reply in send mode');
  assert.ok(log.slice(end).includes('bg:1'), 'helper agent still running after the main turn');
  fs.writeFileSync(path.join(state, 'helper-done'), '');
  await until(() => log.includes('bg:0'));
  assert.ok(log.includes('result:c2:true'), 'spawn finishes when its agent does');
  await r.stop();
});

test('codex-tmux send mode across a daemon restart: re-attach to the pane, keep the open turn, end it on the screen', { skip: !hasTmux, timeout: 60_000 }, async () => {
  const state = fs.mkdtempSync(path.join(home, 'cx-'));
  fs.writeFileSync(path.join(state, 'turn-ms'), '1500');
  fs.writeFileSync(path.join(state, 'busy-s'), '4');
  fs.writeFileSync(path.join(state, 'rollout'), 'th1\n'); // an existing thread: resumable
  const a = recorder();
  const r1 = new CodexSendRunner({ ...codexOpts(state, 'tgmux-r2cx2'), resumeId: 'th1' }, a.ev);
  await r1.start();
  r1.turnStarted();
  await r1.send('long job');
  await until(() => fs.existsSync(path.join(state, 'inbox')));
  // The daemon goes away: timers stop, tmux keeps running.
  (r1 as any).screen.cleanup();
  (r1 as any).proto.closed = true;
  (r1 as any).proto.rpc?.close?.();
  const b = recorder();
  const r2 = new CodexSendRunner({ ...codexOpts(state, 'tgmux-r2cx2'), resumeId: 'th1' }, b.ev);
  await r2.start();
  r2.turnStarted();
  await until(() => b.log.some((l) => l.startsWith('turnEnd')));
  assert.ok(b.log.includes('turnEnd:true'));
  assert.ok(!a.log.some((l) => l.startsWith('turnEnd')), 'the old runner never ended it');
  await r2.stop();
});

test('codex-tmux send mode: daemon restart during the first turn of a fresh thread (no rollout yet) rejoins the loaded thread; a dead app-server ends the turn with a /retry hint', { skip: !hasTmux, timeout: 90_000 }, async () => {
  const state = fs.mkdtempSync(path.join(home, 'cx-'));
  fs.writeFileSync(path.join(state, 'turn-ms'), '3000');
  const a = recorder();
  const r1 = new CodexSendRunner(codexOpts(state, 'tgmux-r2cx3'), a.ev);
  await r1.start();
  const t0 = Date.now();
  r1.turnStarted();
  await r1.send('first prompt');
  await until(() => fs.existsSync(path.join(state, 'protocol-turns')));
  // The daemon goes away mid-turn: the app-server (tmux) keeps the thread loaded, without a rollout.
  (r1 as any).proto.closed = true;
  (r1 as any).proto.rpc?.close?.();
  const b = recorder();
  const r2 = new CodexSendRunner({ ...codexOpts(state, 'tgmux-r2cx3'), resumeId: 'th1', resumeTurnAt: t0 }, b.ev);
  (r2 as any).proto.detachedPollMs = 200;
  await r2.start();
  assert.deepEqual(b.log.filter((l) => l.startsWith('init:')), ['init:th1'], 'same thread, not a new one');
  assert.equal(r2.proto.protocolBusy, true, 'the first turn is still open');
  await until(() => b.log.some((l) => l.startsWith('turnEnd')));
  assert.ok(b.log.includes('turnEnd:true'), b.log.join(' | '));
  assert.ok(!a.log.some((l) => l.startsWith('turnEnd')), 'the old runner never ended it');
  const server = fs.readFileSync(path.join(state, 'server.log'), 'utf8');
  assert.equal(server.match(/<- thread\/start/g)?.length, 1, 'no second thread was started');
  // Once the turn left a rollout: subscribed with a normal resume and the TUI window opened.
  await until(() => !!(r2 as any).screen);
  await r2.stop();

  // Same restart, but the app-server is gone too: a new thread, and the open turn ends with a notice.
  const c = recorder();
  const state2 = fs.mkdtempSync(path.join(home, 'cx-'));
  const r3 = new CodexSendRunner({ ...codexOpts(state2, 'tgmux-r2cx4'), resumeId: 'th-gone', resumeTurnAt: Date.now() - 2000 }, c.ev);
  await r3.start();
  await until(() => c.log.some((l) => l.startsWith('turnEnd')));
  assert.ok(c.log.includes('turnEnd:false'));
  const err = c.log.find((l) => l.startsWith('turnError:'))!;
  assert.match(err, /\/retry/);
  assert.match(err, /第一輪/);
  await r3.stop();
});

test('codex (observe) restart replay: items of the turn in flight are replayed; an in-progress turn stays open, a finished one ends', async () => {
  for (const [status, open] of [['inProgress', true], ['completed', false]] as const) {
    const { log, ev } = recorder();
    const since = Date.now() - 5000;
    const r: any = new CodexAppRunner({ command: ['codex'], cwd: home, permissionMode: 'default', extraArgs: [], agentOptions: {}, systemPrompt: '', env: {}, resumeTurnAt: since } as any, ev);
    r.threadId = 'th1';
    r.rpc = { call: async () => ({}) };
    const thread = {
      id: 'th1',
      status: { type: open ? 'active' : 'idle' },
      turns: [
        { id: 'old', status: 'completed', startedAt: Math.floor(since / 1000) - 600, items: [{ type: 'agentMessage', text: 'old answer' }] },
        { id: 'cur', status, startedAt: Math.floor(since / 1000), items: [
          { type: 'commandExecution', id: 'e1', command: 'ls', status: 'completed', exitCode: 0 },
          { type: 'agentMessage', id: 'm1', text: 'partial answer' },
        ] },
      ],
    };
    await r.recoverTurn(thread, since);
    await sleep(10);
    assert.ok(!log.includes('text:old answer'), 'earlier turns are not replayed');
    assert.ok(log.includes('text:partial answer'));
    assert.ok(log.includes('tool:🔧 shell: ls:e1') && log.includes('result:e1:true'));
    assert.equal(r.inTurn, open);
    assert.equal(log.includes('turnEnd:true'), !open);
  }
});

test('TUI turn across a restart: OSC 7501 done written while tgmux was down ends the resumed turn; screen output only from the re-attach on', { skip: !hasTmux, timeout: 30_000 }, async () => {
  const name = 'tgmux-r2tui';
  const pipe = path.join(paths.run, `${name}.pipe`);
  // An agy-like TUI that already reported done (the daemon missed it).
  execFileSync('tmux', ['-L', SOCK, 'new-session', '-d', '-s', name, '-x', '80', '-y', '20', 'bash', '-c', 'echo "> "; sleep 60']);
  fs.writeFileSync(pipe, '\x1b]7501;state=working\x07 output \x1b]7501;state=done\x07');
  const { log, ev } = recorder();
  const profile: any = { argv: () => ['true'], input: 'plain', osc7501: true };
  const r = new TuiRunner({ command: ['x'], cwd: home, permissionMode: 'default', extraArgs: [], agentOptions: {}, systemPrompt: '', env: {}, sessionName: name, resumeTurnAt: Date.now() - 60_000 } as any, profile, ev);
  await r.start();
  r.turnStarted();
  await until(() => log.some((l) => l.startsWith('turnEnd')));
  assert.ok(log.includes('turnEnd:true'));
  assert.ok(!log.some((l) => l.startsWith('text:')), 'the screen before the restart is not replayed as output');
  await r.stop();
});

test('TUI resumed turn: OSC done without a fresh `working` report still ends it; a fresh turn ignores a stale idle', async () => {
  const mk = (resumed: boolean) => {
    const { log, ev } = recorder();
    const r: any = new TuiRunner({ command: ['x'], cwd: home, permissionMode: 'default', extraArgs: [], agentOptions: {}, systemPrompt: '', env: {}, sessionName: 'tgmux-r2-none' } as any, { argv: () => [], input: 'plain', osc7501: true } as any, ev);
    r.screenSinceAnchor = async () => '';
    r.resumed = resumed;
    r.turn = 'submitted';
    return { r, log };
  };
  const a = mk(true);
  a.r.onStatus('state=done');
  await sleep(10);
  assert.ok(a.log.includes('turnEnd:true'));
  const b = mk(false);
  b.r.onStatus('state=idle');
  await sleep(10);
  assert.ok(!b.log.some((l) => l.startsWith('turnEnd')));
});

test('Claude background tasks: async agents and background shells counted until their task-notification / TaskStop', () => {
  const bg = new ClaudeBackground();
  assert.equal(bg.observe({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1' }] }, toolUseResult: { isAsync: true, agentId: 'a1' } }), true);
  bg.observe({ type: 'user', message: { role: 'user', content: [] }, tool_use_result: { backgroundTaskId: 'b1' } });
  bg.observe({ type: 'user', message: { role: 'user', content: [] }, toolUseResult: { stdout: 'sync result' } });
  bg.observe({ type: 'user', isSidechain: true, toolUseResult: { isAsync: true, agentId: 'side' } });
  assert.equal(bg.count, 2);
  // A non-terminal notification (progress) changes nothing; a completed one settles.
  assert.equal(bg.observe({ type: 'user', message: { role: 'user', content: '<task-notification>\n<task-id>a1</task-id>\n<status>running</status>\n</task-notification>' } }), false);
  bg.observe({ type: 'queue-operation', operation: 'enqueue', content: '<task-notification><task-id>a1</task-id><status>completed</status></task-notification>' });
  assert.equal(bg.count, 1);
  // A notification read again later does not revive it.
  bg.observe({ type: 'user', message: { role: 'user', content: [] }, toolUseResult: { isAsync: true, agentId: 'a1' } });
  assert.equal(bg.count, 1);
  bg.observe({ type: 'user', message: { role: 'user', content: [] }, toolUseResult: { task_id: 'b1', task_type: 'local_bash' } });
  assert.equal(bg.count, 0);
  // stream-json shape.
  bg.observe({ type: 'user', message: { role: 'user', content: [] }, tool_use_result: { status: 'async_launched', agentId: 'a2' } });
  bg.observe({ type: 'system', subtype: 'task_notification', task_id: 'a2', status: 'completed' });
  assert.equal(bg.count, 0);
  // Claude TUI footer (send mode, no transcript).
  assert.equal('  ⏵⏵ accept edits on · 2 background tasks'.match(CLAUDE_BACKGROUND)?.[1], '2');
  assert.equal('1 shell running'.match(CLAUDE_BACKGROUND)?.[1], '1');
  assert.equal('❯ hello'.match(CLAUDE_BACKGROUND), null);
});

class MemTx {
  msgs = new Map<number, string>();
  n = 0;
  async send(_t: any, html: string) {
    this.msgs.set(++this.n, html);
    return this.n;
  }
  async edit(_t: any, id: number, html: string) {
    this.msgs.set(id, html);
  }
  async typing() {}
}

test('status card: 「主回合已結束 · 後台子任務運行中（N）」 after the main turn; back to done when they finish', async () => {
  const tx = new MemTx();
  const r = new ReplyStream(tx as any, { chatId: 1 }, { intervalMs: 0, tickMs: 0, agent: 'codex' });
  await r.begin();
  r.setBackground(2);
  await sleep(5);
  assert.doesNotMatch(tx.msgs.get(1)!, /後台子任務/, 'not while the main turn runs');
  await r.finish('done');
  assert.match(tx.msgs.get(1)!, /⏳ 主回合已結束 · 後台子任務運行中（2）/);
  r.setBackground(0);
  await sleep(5);
  assert.match(tx.msgs.get(1)!, /🟢 完成/);
  assert.equal(statusHeader({ phase: 'error', elapsedMs: 0, tools: [], showTools: true, background: 3 }).includes('後台'), false, 'only after a successful turn');
});

test('send-mode usage: TUIs without the model proxy are listed (doctor, /usage); proxied ones and observe mode are not', () => {
  // Claude tmux / agy report usage through the CoT side channel unless it is off (cotEnabled: false).
  assert.deepEqual(agentsWithoutUsage({ agents: { c: { driver: 'claude-tmux' }, g: { driver: 'tui', options: { profile: 'agy' } } } }), []);
  const agents: any = { c: { driver: 'claude-tmux' }, g: { driver: 'tui', options: { profile: 'agy' } }, x: { driver: 'codex-tmux' }, s: { driver: 'claude-stream' } };
  const off = { cotEnabled: false };
  assert.deepEqual(agentsWithoutUsage({ ...off, agents }), ['c', 'g']);
  assert.deepEqual(agentsWithoutUsage({ agents, replyMode: 'observe' }), []);
  const proxied = { ...off, agents: { ...agents, c: { driver: 'claude-tmux', options: { modelProxy: true } } }, modelProxy: { enabled: true } };
  assert.ok(agentProxied(proxied, 'c'));
  assert.deepEqual(agentsWithoutUsage(proxied), ['g']);
  assert.deepEqual(agentsWithoutUsage({ ...proxied, modelProxy: { enabled: false } }), ['c', 'g']);
  void os;
});

test('plain TUI input: lines starting with "-" are typed, not parsed as tmux flags (agy routing preamble)', { skip: !hasTmux, timeout: 30_000 }, async () => {
  const name = 'tgmux-r2plain';
  const out = path.join(home, 'plain.out');
  execFileSync('tmux', ['-L', SOCK, 'new-session', '-d', '-s', name, '-x', '100', '-y', '20', 'bash', '-c', `echo '> '; cat > ${out}`]);
  const r: any = new TuiRunner({ command: ['x'], cwd: home, permissionMode: 'default', extraArgs: [], agentOptions: {}, systemPrompt: '', env: {}, sessionName: name } as any, { argv: () => [], input: 'plain', newlineKey: 'Enter' } as any, recorder().ev);
  r.ready = true;
  await r.send('- first: `tgmux send`\n-l -- second');
  await until(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8').includes('second'));
  assert.equal(fs.readFileSync(out, 'utf8'), '- first: `tgmux send`\n-l -- second\n');
  r.cleanup();
  execFileSync('tmux', ['-L', SOCK, 'kill-session', '-t', `=${name}`]);
});
