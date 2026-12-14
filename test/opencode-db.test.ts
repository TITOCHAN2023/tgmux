import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { opencodeDbBridge, opencodeTurn, sqliteEngine } from '../src/runners/opencode-db.ts';

const msgs = [
  { id: 'm1', data: JSON.stringify({ role: 'user' }) },
  { id: 'm2', data: JSON.stringify({ role: 'assistant', modelID: 'flash', providerID: 'ds', cost: 0.001, tokens: { input: 300, output: 10, reasoning: 2, cache: { read: 1000, write: 0 } }, time: { completed: 2 } }) },
  { id: 'm3', data: JSON.stringify({ role: 'assistant', modelID: 'flash', providerID: 'ds', cost: 0.002, tokens: { input: 50, output: 20, reasoning: 0, cache: { read: 1200, write: 5 } }, time: {} }) },
];
const parts = [
  { message_id: 'm1', data: JSON.stringify({ type: 'text', text: 'user prompt' }) },
  { message_id: 'm2', data: JSON.stringify({ type: 'step-start' }) },
  { message_id: 'm2', data: JSON.stringify({ type: 'tool', tool: 'bash', state: { input: { command: 'ls -la' } } }) },
  { message_id: 'm3', data: JSON.stringify({ type: 'reasoning', text: 'hmm' }) },
  { message_id: 'm3', data: JSON.stringify({ type: 'text', text: 'done.' }) },
];

test('opencode rows -> items, usage, done flag', () => {
  const t = opencodeTurn(msgs, parts);
  assert.deepEqual(t.items, [{ kind: 'tool', s: '🔧 bash: ls -la' }, { kind: 'text', s: 'done.' }]);
  assert.equal(t.done, false);
  assert.equal(t.usage!.inputTokens, 350);
  assert.equal(t.usage!.outputTokens, 32);
  assert.equal(t.usage!.cacheReadTokens, 2200);
  assert.equal(t.usage!.model, 'ds/flash');
  assert.ok(Math.abs(t.usage!.costUsd! - 0.003) < 1e-9);
  assert.equal(opencodeTurn(msgs.slice(0, 2), parts).done, true);
});

test('opencode bridge against a real SQLite file', { skip: !sqliteEngine() && 'no sqlite3/python3' }, () => {
  const db = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-oc-')), 'opencode.db');
  const py = `import sqlite3,sys,json
db=sqlite3.connect(sys.argv[1])
db.executescript('''create table session(id text primary key, parent_id text, time_created integer);
create table message(id text primary key, session_id text, time_created integer, data text);
create table part(id text primary key, message_id text, session_id text, time_created integer, data text);''')
d=json.loads(sys.argv[2])
db.execute("insert into session values('ses_1',null,1000)")
for i,m in enumerate(d['msgs']): db.execute('insert into message values(?,?,?,?)',(m['id'],'ses_1',2000+i,m['data']))
for i,p in enumerate(d['parts']): db.execute('insert into part values(?,?,?,?,?)',('p%d'%i,p['message_id'],'ses_1',2000+i,p['data']))
db.execute("insert into part values('px','m1','ses_1',1500,?)",(json.dumps({'type':'text','text':"hi (tgmux:tgmux-abc) it's"}),))
db.commit()`;
  const r = spawnSync('python3', ['-c', py, db, JSON.stringify({ msgs, parts })], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const b = opencodeDbBridge(db);
  assert.equal(b.available(), true);
  assert.equal(b.discover(1000, 'tgmux:tgmux-abc'), 'ses_1');
  assert.equal(b.discover(1000, "it's not there"), undefined);
  const t = b.turn('ses_1', 1900);
  assert.equal(t.items.length, 2);
});
