import './fixtures/integ-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EventBus } from '../src/events.ts';
import { hookEnv, runCommand, splitCommand } from '../src/hooks/exec.ts';
import { HookEngine, decisionOf, hookMatches, parseHooks, truncatePayload } from '../src/hooks/index.ts';
import { Recovery, classifyError } from '../src/hooks/recovery.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-hooks-'));
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test('event bus: subscribe, wildcard, unsubscribe, listener errors are isolated', async () => {
  const bus = new EventBus();
  const got: string[] = [];
  const off = bus.subscribe('session.start', (p) => void got.push(`start:${p.sessionId}`));
  bus.subscribe('*', (_p, name) => void got.push(`*:${name}`));
  bus.subscribe('session.start', () => {
    throw new Error('boom');
  });
  const p = bus.emit('session.start', { sessionId: 's1', reason: 'new' } as any);
  assert.equal(p.event, 'session.start');
  assert.ok(p.emittedAt);
  await tick();
  assert.deepEqual(got.sort(), ['*:session.start', 'start:s1']);
  off();
  bus.emit('session.start', { sessionId: 's2', reason: 'new' } as any);
  await tick();
  assert.equal(got.filter((g) => g.startsWith('start:')).length, 1);
});

test('event bus: gates — first deny wins, no gate = allow; turn ids', async () => {
  const bus = new EventBus();
  assert.deepEqual(await bus.gate('prompt.submit', {} as any), { allow: true });
  const seen: string[] = [];
  bus.addGate('prompt.submit', async () => (seen.push('a'), { allow: true }));
  bus.addGate('prompt.submit', async () => (seen.push('b'), { allow: false, reason: 'nope' }));
  bus.addGate('prompt.submit', async () => (seen.push('c'), { allow: true }));
  const d = await bus.gate('prompt.submit', { content: 'x' } as any);
  assert.equal(d.allow, false);
  assert.equal(d.reason, 'nope');
  assert.deepEqual(seen, ['a', 'b']);
  const t1 = bus.openTurn('s');
  assert.match(t1, /^turn_[0-9a-f-]{36}$/);
  assert.equal(bus.currentTurn('s'), t1);
  assert.equal(bus.closeTurn('s'), t1);
  assert.equal(bus.currentTurn('s'), undefined);
});

test('splitCommand: quotes and escapes, no shell', () => {
  assert.deepEqual(splitCommand(`/bin/x "a b" 'c d' e\\ f`), ['/bin/x', 'a b', 'c d', 'e f']);
  assert.deepEqual(splitCommand('echo $HOME; rm -rf /'), ['echo', '$HOME;', 'rm', '-rf', '/']);
  assert.throws(() => splitCommand('x "unterminated'));
});

test('hookEnv: scrubbed environment plus the event name', () => {
  const env = hookEnv('turn.finished', { PATH: '/bin', HOME: '/h', SECRET_TOKEN: 's', TGMUX_SESSION: 'x', LC_ALL: 'C', AWS_SECRET_ACCESS_KEY: 'k' });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.LC_ALL, 'C');
  assert.equal(env.TGMUX_HOOK_EVENT, 'turn.finished');
  assert.equal(env.BOTMUX_HOOK_EVENT, 'turn.finished');
  assert.equal(env.SECRET_TOKEN, undefined);
  assert.equal(env.TGMUX_SESSION, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
});

test('runCommand: stdin, exit code, timeout kills the process group', async () => {
  const r = await runCommand(['sh', '-c', 'cat; echo err >&2; exit 3'], { stdin: 'hello', env: hookEnv('x'), timeoutMs: 5000 });
  assert.equal(r.stdout, 'hello');
  assert.equal(r.stderr.trim(), 'err');
  assert.equal(r.code, 3);
  const dir = tmp();
  const marker = path.join(dir, 'child-survived');
  const t0 = Date.now();
  // The child of the hook would write the marker after 1 s; killing the group stops it too.
  const t = await runCommand(['sh', '-c', `(sleep 1; touch ${marker}) & sleep 10`], { stdin: '', env: hookEnv('x'), timeoutMs: 200 });
  assert.equal(t.timedOut, true);
  assert.ok(Date.now() - t0 < 3000);
  await tick(1300);
  assert.equal(fs.existsSync(marker), false);
  const missing = await runCommand(['/nonexistent/hook'], { stdin: '', env: hookEnv('x'), timeoutMs: 1000 });
  assert.ok(missing.spawnError);
});

test('parseHooks / hookMatches / truncatePayload / decisionOf', () => {
  const hs = parseHooks(
    [
      { event: 'message.new', command: 'a' },
      { event: 'turn.finished', command: 'b "x y"', match: { bot: 'main' } },
      { event: 'session.start', mode: 'sync', command: 'c' },
      { event: 'nope', command: 'd' },
      { event: 'prompt.submit', mode: 'sync', command: 'e', timeoutMs: 999999 },
    ],
    't',
  );
  assert.equal(hs[0].spec.event, 'topic.new'); // botmux alias
  assert.deepEqual(hs[1].argv, ['b', 'x y']);
  assert.equal(hs.find((h) => h.spec.event === 'session.start')!.sync, false); // sync only on gate events
  assert.ok(!hs.some((h) => h.spec.event === ('nope' as any)));
  assert.ok(hs.find((h) => h.spec.event === 'prompt.submit')!.timeoutMs <= 60_000);
  assert.equal(hookMatches(hs[1].spec, { bot: 'main' }), true);
  assert.equal(hookMatches(hs[1].spec, { bot: 'other' }), false);

  const t = truncatePayload({ content: 'x'.repeat(1000), short: 'ok' });
  assert.equal((t.content as string).length, 600);
  assert.equal(t.contentLength, 1000);
  assert.equal(t.contentTruncated, true);
  assert.equal(t.short, 'ok');

  const rr = (o: any) => ({ code: 0, signal: null, stdout: '', stderr: '', timedOut: false, ms: 1, ...o });
  assert.deepEqual(decisionOf(rr({ stdout: '{"decision":"deny","reason":"r"}' })), { allow: false, reason: 'r' });
  assert.deepEqual(decisionOf(rr({ stdout: '{"allow":false}' })), { allow: false, reason: undefined });
  assert.equal(decisionOf(rr({ code: 0 }))!.allow, true);
  assert.equal(decisionOf(rr({ code: 1 }))!.allow, false);
  assert.equal(decisionOf(rr({ timedOut: true })), undefined);
});

test('HookEngine: async notify with truncated JSON on stdin, sync gate deny, onError, hot reload', async () => {
  const dir = tmp();
  const out = path.join(dir, 'out.jsonl');
  const gate = path.join(dir, 'gate.sh');
  fs.writeFileSync(gate, `#!/bin/sh\nif grep -q BLOCK; then echo '{"decision":"deny","reason":"blocked word"}'; else echo '{"decision":"allow"}'; fi\n`, { mode: 0o755 });
  const file = path.join(dir, 'hooks.json');
  fs.writeFileSync(
    file,
    JSON.stringify([
      { event: 'turn.finished', command: `sh -c 'cat >> ${out}; echo >> ${out}; echo "$TGMUX_HOOK_EVENT" >> ${out}.env'` },
      { event: 'prompt.submit', mode: 'sync', command: gate },
    ]),
  );
  const engine = new HookEngine({ file, env: {} });
  const runs: any[] = [];
  engine.onRun = (h, r) => runs.push({ h, r });
  const bus = new EventBus();
  engine.attach(bus);
  bus.emit('turn.finished', { sessionId: 's', output: 'y'.repeat(900), status: 'success' } as any);
  for (let i = 0; i < 100 && !fs.existsSync(`${out}.env`); i++) await tick(20);
  const line = JSON.parse(fs.readFileSync(out, 'utf8').trim());
  assert.equal(line.event, 'turn.finished');
  assert.equal(line.output.length, 600);
  assert.equal(line.outputLength, 900);
  assert.equal(fs.readFileSync(`${out}.env`, 'utf8').trim(), 'turn.finished');

  assert.equal((await bus.gate('prompt.submit', { content: 'hello' } as any)).allow, true);
  const d = await bus.gate('prompt.submit', { content: 'please BLOCK this' } as any);
  assert.deepEqual(d, { allow: false, reason: 'blocked word' });

  // A gate that times out: onError allow (default) passes, onError deny refuses.
  await tick(20); // distinct mtime
  fs.writeFileSync(file, JSON.stringify([{ event: 'prompt.submit', mode: 'sync', command: 'sleep 5', timeoutMs: 100 }]));
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.equal((await bus.gate('prompt.submit', { content: 'x' } as any)).allow, true);
  fs.writeFileSync(file, JSON.stringify([{ event: 'prompt.submit', mode: 'sync', command: 'sleep 5', timeoutMs: 100, onError: 'deny' }]));
  fs.utimesSync(file, new Date(), new Date(Date.now() + 10000));
  assert.equal((await bus.gate('prompt.submit', { content: 'x' } as any)).allow, false);

  // TGMUX_HOOKS_JSON wins over the file.
  const e2 = new HookEngine({ file, env: { TGMUX_HOOKS_JSON: JSON.stringify([{ event: 'session.start', command: 'true' }]) } });
  assert.equal(e2.reload()[0].spec.event, 'session.start');
  // Broken config disables all hooks.
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{not json');
  assert.deepEqual(new HookEngine({ file: bad, env: {} }).reload(), []);
  engine.detach();
});

test('recovery: classify, transient auto-continue with limit, quota fallback chain', async () => {
  assert.equal(classifyError('Error: 529 Overloaded'), 'transient');
  assert.equal(classifyError('You have hit your usage limit'), 'quota');
  assert.equal(classifyError('syntax error'), undefined);

  const sent: string[] = [];
  const delivered: string[] = [];
  const switched: string[] = [];
  let agent = 'cc';
  const rec = new Recovery({
    cfg: () => ({ transientRetries: 2, transientDelayMs: 0, quotaFallbackChain: ['cc', 'cx', 'missing'] }),
    send: async (_t, html) => void sent.push(html),
    deliver: async (_t, text, notice) => void delivered.push(`${notice}|${text.slice(0, 40)}`),
    switchAgent: async (_t, a) => void (switched.push(a), (agent = a)),
    agentOf: () => agent,
    lastPrompt: () => 'fix the bug',
    hasAgent: (a) => a !== 'missing',
    sleep: async () => {},
  });
  const fail = (error: string, a = agent) => rec.onTurn({ event: 'turn.finished', emittedAt: '', chatId: -100, threadId: 1, bot: 'main', sessionId: 's1', agent: a, turnId: 't', status: 'error', terminalStatus: 'failed', error } as any);
  await fail('API Error: 500 internal server error');
  await fail('overloaded');
  assert.equal(delivered.length, 2);
  await fail('overloaded');
  assert.equal(delivered.length, 2);
  assert.match(sent.at(-1)!, /自動續跑 2 次仍失敗/);
  await fail('Claude usage limit reached');
  assert.deepEqual(switched, ['cx']);
  assert.match(delivered.at(-1)!, /額度用完/);
  assert.match(delivered.at(-1)!, /接手說明/);
  await fail('rate limit exceeded', 'cx');
  assert.deepEqual(switched, ['cx']); // chain exhausted (missing agent skipped)
  assert.match(sent.at(-1)!, /備援清單也已用盡/);
  // No config: nothing happens.
  const quiet = new Recovery({ cfg: () => undefined, send: async () => assert.fail(), deliver: async () => assert.fail(), switchAgent: async () => assert.fail(), agentOf: () => 'cc', lastPrompt: () => undefined, hasAgent: () => true });
  await quiet.onTurn({ chatId: 1, terminalStatus: 'failed', error: 'overloaded' } as any);
});
