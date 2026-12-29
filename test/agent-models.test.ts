/** Where each CLI's model and token usage come from: OpenCode 2's database, Grok's session files, transcripts, ACP. */
import './fixtures/isolate.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const { opencode2End, opencode2Rows, opencodeDbBridge, opencodeTurn, sqliteEngine } = await import('../src/runners/opencode-db.ts');
const { GrokUsage, recordModel } = await import('../src/runners/usage.ts');
const { StructuredBridge } = await import('../src/adapters/glue/structured-bridge.ts');
const { AdapterRunner } = await import('../src/adapters/glue/adapter-runner.ts');
const { AcpRunner } = await import('../src/runners/acp.ts');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-models-'));
const assistant = {
  time: { created: 1, completed: 2 },
  model: { id: 'flash', providerID: 'ds' },
  cost: 0.001,
  tokens: { input: 300, output: 10, reasoning: 2, cache: { read: 1000, write: 0 } },
  content: [
    { type: 'reasoning', text: 'hmm', time: { completed: 2 } },
    { type: 'tool', id: 'c1', name: 'shell', state: { status: 'completed', input: { command: 'ls' } } },
    { type: 'text', text: 'done.' },
  ],
};
const rows = [
  { id: 'm1', type: 'user', time_created: 2000, data: JSON.stringify({ text: 'hi tgmux:tgmux-abc' }) },
  { id: 'm2', type: 'assistant', time_created: 2001, data: JSON.stringify(assistant) },
  { id: 'm3', type: 'idle', time_created: 2002, data: JSON.stringify({ outcome: 'succeeded' }) },
];

test('OpenCode 2 rows read like OpenCode 1 messages: model, tokens, tools, text', () => {
  const r = opencode2Rows(rows);
  const t = opencodeTurn(r.messages, r.parts);
  assert.equal(t.usage?.model, 'ds/flash');
  assert.equal(t.usage?.inputTokens, 300);
  assert.deepEqual(t.items, [{ kind: 'tool', s: '🔧 shell: ls' }, { kind: 'text', s: 'done.' }]);
  assert.equal(t.done, true);
});

test('OpenCode 2: the idle record ends a run, and carries the error of a failed one', () => {
  assert.deepEqual(opencode2End(rows), { at: 2002 });
  assert.equal(opencode2End(rows.slice(0, 2)), undefined);
  const failed = [{ type: 'assistant', time_created: 1, data: JSON.stringify({ error: { message: 'no credit' } }) }, { type: 'idle', time_created: 2, data: '{"outcome":"failed"}' }];
  assert.deepEqual(opencode2End(failed), { at: 2, error: 'no credit' });
});

test('one database with both OpenCode versions: each session is read from its own tables', { skip: !sqliteEngine() && 'no sqlite3/python3' }, () => {
  const db = path.join(tmp(), 'opencode.db');
  const bridge = opencodeDbBridge(db);
  assert.deepEqual(bridge.cot('ses_2', 0), { entries: [], ended: undefined }, 'no database yet');
  const py = `import sqlite3,sys,json
db=sqlite3.connect(sys.argv[1])
db.executescript('''create table session(id text primary key, parent_id text, time_created integer);
create table message(id text primary key, session_id text, time_created integer, data text);
create table part(id text primary key, message_id text, session_id text, time_created integer, data text);
create table session_v2(id text primary key, parent_id text, time_created integer);
create table session_message(id text primary key, session_id text, type text, seq integer, time_created integer, data text);''')
db.execute("insert into session values('ses_1',null,1000)")
db.execute("insert into message values('o1','ses_1',2000,?)",(json.dumps({'role':'assistant','modelID':'old','tokens':{'input':5,'output':1}}),))
db.execute("insert into session_v2 values('ses_2',null,1000)")
for i,r in enumerate(json.loads(sys.argv[2])): db.execute('insert into session_message values(?,?,?,?,?,?)',(r['id'],'ses_2',r['type'],i,r['time_created'],r['data']))
db.commit()`;
  const r = spawnSync('python3', ['-c', py, db, JSON.stringify(rows)], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(bridge.discover(1000, 'tgmux:tgmux-abc'), 'ses_2');
  const two = bridge.cot('ses_2', 1900);
  assert.equal(two.usage?.model, 'ds/flash');
  assert.deepEqual(two.entries.map((e) => e.kind), ['thinking', 'tool_call', 'tool_result']);
  assert.equal(two.ended?.at, 2002);
  const one = bridge.cot('ses_1', 1900);
  assert.equal(one.usage?.model, 'old');
  assert.equal(one.ended, undefined);
});

test('Grok: a turn is the difference of the session totals; cached reads are not counted twice', () => {
  const files: Record<string, any> = {
    'usage.json': { session: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 40 } },
    'summary.json': { current_model_id: 'grok-4' },
    'signals.json': { contextTokensUsed: 170, contextWindowTokens: 256000 },
  };
  const u = new GrokUsage((f) => files[f]);
  u.baseline();
  assert.equal(u.flush(), undefined, 'nothing new');
  files['usage.json'] = { session: { inputTokens: 300, outputTokens: 25, cachedReadTokens: 140 } };
  assert.deepEqual(u.flush(), { inputTokens: 100, outputTokens: 15, cacheReadTokens: 100, contextUsed: 170, contextWindow: 256000 });
  assert.equal(u.model(), 'grok-4');
});

test('Grok: with the session id known, files of another session are not taken for its own', () => {
  const dir = tmp();
  const at = (sid: string) => path.join(dir, sid, 'updates.jsonl');
  for (const [sid, model] of [['old', 'grok-old'], ['mine', 'grok-mine']]) {
    fs.mkdirSync(path.join(dir, sid));
    fs.writeFileSync(path.join(dir, sid, 'summary.json'), JSON.stringify({ current_model_id: model }));
  }
  fs.writeFileSync(at('old'), '');
  let sid = 'mine';
  const spec: any = { drain: (_p: string, offset: number) => ({ events: [], newOffset: offset }), locate: { bySessionId: (s: string) => (fs.existsSync(at(s)) ? at(s) : undefined), byPid: () => at('old') } };
  const b = new StructuredBridge({ spec, cli: 'grok', cwd: dir, baselineExisting: false, sessionId: () => sid, pid: () => 1, events: {} });
  b.poll();
  assert.equal(b.located, false);
  fs.writeFileSync(at('mine'), '');
  b.poll();
  assert.equal(b.currentModel, 'grok-mine');
  sid = 'old';
  b.poll();
  assert.equal(b.currentModel, 'grok-old', 'follows the session when its id changes');
});

test('Antigravity: tokens and model come from its transcript', () => {
  const file = path.join(tmp(), 'transcript.jsonl');
  fs.writeFileSync(file, '');
  const spec: any = { drain: (p: string) => ({ events: [], newOffset: fs.statSync(p).size }), locate: { bySessionId: () => file } };
  const b = new StructuredBridge({ spec, cli: 'antigravity', cwd: '/', baselineExisting: false, sessionId: () => 's', pid: () => undefined, events: {} });
  b.turnStart();
  fs.appendFileSync(file, `${JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-x', input_tokens: 10, cache_read_tokens: 5, output_tokens: 2 })}\n`);
  const u = b.turnEnd();
  assert.equal(u?.inputTokens, 10);
  assert.equal(u?.outputTokens, 2);
  assert.equal(u?.model, 'gemini-x');
});

test('the model of an assistant record, wherever the CLI puts it', () => {
  assert.equal(recordModel({ type: 'message', message: { role: 'assistant', model: 'a' } }), 'a');
  assert.equal(recordModel({ role: 'assistant', providerData: { model: 'b' } }), 'b');
  assert.equal(recordModel({ type: 'message', message: { role: 'user', model: 'c' } }), undefined);
  assert.equal(recordModel({ type: 'assistant', message: { model: '<synthetic>' } }), undefined);
});

test('`opencode` of version 2 runs with the opencode2 adapter, on a private server', () => {
  const bin = (v: string) => {
    const f = path.join(tmp(), 'opencode');
    fs.writeFileSync(f, `#!/bin/sh\necho "opencode v${v}"\n`, { mode: 0o755 });
    return f;
  };
  const runner = (v: string) => new AdapterRunner({ command: [bin(v)], cwd: os.tmpdir(), permissionMode: 'default', extraArgs: [], agentOptions: {}, systemPrompt: '', env: {}, sessionName: 'tgmux-ocv', cli: 'opencode' } as any, {} as any);
  assert.equal(runner('1.17.11').adapter.id, 'opencode');
  const a = runner('2.2.0').adapter;
  assert.equal(a.id, 'opencode2');
  assert.ok(a.buildArgs({ sessionId: 's', resume: false, cliVersion: 'v2.2.0' } as any).includes('--standalone'));
  assert.ok(!a.buildArgs({ sessionId: 's', resume: false } as any).includes('--standalone'), 'unknown version: no flag it may not have');
});

test('ACP: the model comes from the session, and is chosen through the config option when there is one', async () => {
  const f = path.join(tmp(), 'acp.mjs');
  fs.writeFileSync(
    f,
    `let b = '';
const opt = (v) => [{ id: 'model', category: 'model', type: 'select', currentValue: v }];
process.stdin.on('data', (d) => {
  b += d;
  for (let i; (i = b.indexOf('\\n')) >= 0; ) {
    const m = JSON.parse(b.slice(0, i));
    b = b.slice(i + 1);
    if (m.id === undefined) continue;
    const ok = (result) => console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
    if (m.method === 'initialize') ok({});
    else if (m.method === 'session/new') ok({ sessionId: 's1', configOptions: opt('default') });
    else if (m.method === 'session/set_config_option' && m.params.configId === 'model') ok({ configOptions: opt(m.params.value) });
    else console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } }));
  }
});`,
  );
  const models: string[] = [];
  const ev: any = new Proxy({}, { get: (_t, k) => (k === 'usage' ? (u: any) => models.push(u.model) : () => {}) });
  const r = new AcpRunner({ command: [process.execPath, f], cwd: os.tmpdir(), permissionMode: 'default', extraArgs: [], agentOptions: { model: 'cheap' }, systemPrompt: '', env: process.env } as any, ev);
  await r.start();
  assert.deepEqual(models, ['default', 'cheap']);
  await r.stop();
});
