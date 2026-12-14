import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { AcpRunner } from '../src/runners/acp.ts';
import { CodexAppRunner } from '../src/runners/codex.ts';
import { StreamRunner } from '../src/runners/stream.ts';
import type { AskRequest, Runner, RunnerEvents, RunnerOptions, TurnEnd, UsageDelta } from '../src/runners/types.ts';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

function opts(script: string): RunnerOptions {
  return { command: [process.execPath, path.join(FIX, script)], cwd: process.cwd(), permissionMode: 'default', extraArgs: [], agentOptions: {}, systemPrompt: 'sys', env: { PATH: process.env.PATH } };
}

/** Events recorder; `answer` decides how asks are answered. */
function recorder(getRunner: () => Runner, answer: (r: AskRequest) => string[][] | undefined) {
  const r = { text: '', asks: [] as AskRequest[], usage: [] as UsageDelta[], ends: [] as TurnEnd[], done: undefined as unknown as Promise<void> };
  let fin!: () => void;
  r.done = new Promise((res) => (fin = res));
  const ev: RunnerEvents = {
    init() {},
    text: (d) => void (r.text += d),
    textBreak() {},
    tool() {},
    turnEnd: (e) => {
      r.ends.push(e);
      fin();
    },
    exit() {},
    usage: (u) => void r.usage.push(u),
    ask: (req) => {
      r.asks.push(req);
      setImmediate(() => getRunner().answerAsk!(req.id, answer(req)));
    },
  };
  return { r, ev };
}

test('claude stream-json: AskUserQuestion via can_use_tool -> allow with answers; usage per turn', async () => {
  let runner!: StreamRunner;
  const { r, ev } = recorder(() => runner, () => [['Blue']]);
  runner = new StreamRunner(opts('fake-claude-stream.mjs'), ev);
  await runner.start();
  await runner.send('hi');
  await r.done;
  await runner.stop();
  assert.equal(r.asks.length, 1);
  assert.equal(r.asks[0].questions[0].options[1].label, 'Blue');
  const resp = JSON.parse(r.text);
  assert.equal(resp.behavior, 'allow');
  assert.deepEqual(resp.updatedInput.answers, { 'Color?': 'Blue' });
  assert.equal(resp.updatedInput.questions.length, 1);
  assert.deepEqual(r.usage, [{ inputTokens: 5, outputTokens: 9, cacheReadTokens: 200, cacheWriteTokens: 30, costUsd: 0.01, contextUsed: 123, model: 'claude-test', contextWindow: 200000 }]);
});

test('claude stream-json: dismissed question -> deny', async () => {
  let runner!: StreamRunner;
  const { r, ev } = recorder(() => runner, () => undefined);
  runner = new StreamRunner(opts('fake-claude-stream.mjs'), ev);
  await runner.start();
  await runner.send('hi');
  await r.done;
  await runner.stop();
  assert.equal(JSON.parse(r.text).behavior, 'deny');
});

test('codex app-server: requestUserInput answered by question id; tokenUsage -> one usage delta', async () => {
  let runner!: CodexAppRunner;
  const { r, ev } = recorder(() => runner, () => [['Postgres'], ['my-proj']]);
  const o = opts('fake-codex.mjs');
  runner = new CodexAppRunner(o, ev);
  await runner.start();
  await runner.send('go');
  await r.done;
  await runner.stop();
  assert.equal(r.asks[0].questions.length, 2);
  assert.deepEqual(JSON.parse(r.text), { answers: { db: { answers: ['Postgres'] }, name: { answers: ['my-proj'] } } });
  assert.deepEqual(r.usage, [{ inputTokens: 20, outputTokens: 20, cacheReadTokens: 20, contextUsed: 30, contextWindow: 258000 }]);
  assert.equal(r.ends[0].ok, true);
});

test('codex app-server: /rename -> thread/name/set; an older server without it -> unsupported', async () => {
  let runner!: CodexAppRunner;
  const { ev } = recorder(() => runner, () => undefined);
  runner = new CodexAppRunner(opts('fake-codex.mjs'), ev);
  await runner.start();
  assert.equal(runner.setNameWhileBusy, true);
  assert.equal(await runner.setName('My task'), true);
  assert.equal(await runner.setName('OLD'), false);
  await runner.stop();
  assert.equal(await runner.setName('after stop'), false);
});

test('codex app-server: dismissed -> JSON-RPC error to codex', async () => {
  let runner!: CodexAppRunner;
  const { r, ev } = recorder(() => runner, () => undefined);
  runner = new CodexAppRunner(opts('fake-codex.mjs'), ev);
  await runner.start();
  await runner.send('go');
  await r.done;
  await runner.stop();
  assert.match(JSON.parse(r.text).error, /dismissed/);
});

test('acp: usage_update + prompt result usage, cost as delta', async () => {
  let runner!: AcpRunner;
  const { r, ev } = recorder(() => runner, () => undefined);
  runner = new AcpRunner(opts('fake-acp.mjs'), ev);
  await runner.start();
  await runner.send('a');
  await r.done;
  await runner.stop();
  assert.equal(r.text, 'hi');
  assert.deepEqual(r.usage, [{ inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, contextUsed: 1234, contextWindow: 200000, costUsd: 0.5 }]);
});
