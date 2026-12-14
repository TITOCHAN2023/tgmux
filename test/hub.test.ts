import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setAuditDir } from '../src/audit.ts';
import { HistoryService } from '../src/history/index.ts';
import { HubClient } from '../src/history/hub-client.ts';
import { LocalHistory } from '../src/history/local.ts';
import type { HistoryEvent } from '../src/history/types.ts';
import { createHubServer } from '../src/hub/server.ts';
import type { TokenStore } from '../src/hub/tokens.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-hub-'));
const auditDir = tmp();
setAuditDir(auditDir);

let server: http.Server;
let tokens: TokenStore;
let base = '';
let full = '';
let botA = '';
let ro = '';

const ev = (bot: string, chatId: number, id: number, text = `m${id}`, rev = id): HistoryEvent => ({
  key: `${bot}:${chatId}:${id}`,
  rev,
  bot,
  chatId,
  messageId: id,
  direction: 'in',
  sender: { id: 1 },
  text,
  ts: 1_000_000 + id,
});

async function api(method: string, p: string, token?: string, body?: unknown) {
  const res = await fetch(base + p, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as any };
}

before(async () => {
  const h = createHubServer({ dir: tmp(), port: 0 });
  server = h.server;
  tokens = h.tokens;
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  full = tokens.create('all', { bots: ['*'], chats: ['*'], read: true, write: true }).token;
  botA = tokens.create('a', { bots: ['A'], chats: [-1], read: true, write: true }).token;
  ro = tokens.create('ro', { bots: ['*'], chats: ['*'], read: true, write: false }).token;
});
after(() => server.close());

test('healthz needs no auth; everything else does', async () => {
  assert.deepEqual((await api('GET', '/healthz')).data, { ok: true });
  assert.equal((await api('GET', '/v1/history?chat=-1')).status, 401);
  assert.equal((await api('GET', '/v1/history?chat=-1', 'tgh_000000000000_' + 'x'.repeat(43))).status, 401);
  assert.equal((await api('GET', '/v1/history?chat=-1', full + 'x')).status, 401);
  assert.match(fs.readdirSync(auditDir).map((f) => fs.readFileSync(path.join(auditDir, f), 'utf8')).join(''), /hub\.auth_failed/);
});

test('token store keeps only hashes', () => {
  const raw = fs.readFileSync(tokens.file, 'utf8');
  assert.ok(!raw.includes(full.slice('tgh_'.length + 12 + 1)), 'secret must not be stored');
  assert.equal(fs.statSync(tokens.file).mode & 0o777, 0o600);
});

test('events are idempotent by key+rev', async () => {
  const r1 = await api('POST', '/v1/events', full, { events: [ev('A', -1, 1), ev('A', -1, 2)] });
  assert.deepEqual(r1.data, { accepted: 2, duplicates: 0 });
  const r2 = await api('POST', '/v1/events', full, { events: [ev('A', -1, 1), ev('A', -1, 2, 'edited', 5)] });
  assert.deepEqual(r2.data, { accepted: 1, duplicates: 1 });
  const h = await api('GET', '/v1/history?bot=A&chat=-1', full);
  assert.deepEqual(h.data.events.map((e: HistoryEvent) => e.text), ['m1', 'edited']);
});

test('scopes: per bot/chat, read-only, write-only, validation', async () => {
  assert.equal((await api('POST', '/v1/events', botA, { events: [ev('B', -1, 1)] })).status, 403);
  assert.equal((await api('POST', '/v1/events', botA, { events: [ev('A', -2, 1)] })).status, 403);
  assert.equal((await api('POST', '/v1/events', botA, { events: [ev('A', -1, 3)] })).status, 200);
  await api('POST', '/v1/events', full, { events: [ev('B', -9, 1, 'secret plans'), ev('A', -3, 1, 'secret too')] });
  assert.equal((await api('GET', '/v1/history?bot=B&chat=-9', botA)).status, 403);
  assert.equal((await api('GET', '/v1/history?chat=-1', botA)).data.events.length, 3); // bot implied by scope
  const s = await api('GET', '/v1/search?q=secret', botA);
  assert.equal(s.status, 200);
  assert.equal(s.data.events.length, 0); // search never crosses scope
  assert.equal((await api('GET', '/v1/search?q=secret', full)).data.events.length, 2);
  assert.equal((await api('POST', '/v1/events', ro, { events: [ev('A', -1, 9)] })).status, 403);
  assert.equal((await api('POST', '/v1/events', full, { events: [{ ...ev('A', -1, 1), bot: '../etc' }] })).status, 400);
  assert.equal((await api('POST', '/v1/events', full, '{bad')).status, 400);
  assert.equal((await api('GET', '/v1/history', full)).status, 400);
});

test('revocation takes effect immediately', async () => {
  const { token, rec } = tokens.create('tmp', { bots: ['*'], chats: ['*'], read: true, write: true });
  assert.equal((await api('GET', '/v1/history?chat=-1', token)).status, 200);
  assert.ok(tokens.revoke(rec.id));
  assert.equal((await api('GET', '/v1/history?chat=-1', token)).status, 401);
});

test('client spools while the hub is down and replays later without loss or duplicates', async () => {
  const dir = tmp();
  const spool = path.join(dir, 'spool.jsonl');
  let down = true;
  const flaky: typeof fetch = (input, init) => (down ? Promise.reject(new Error('ECONNREFUSED')) : fetch(input, init));
  const client = new HubClient({ url: base, token: full, spool, fetchImpl: flaky, minRetryMs: 10_000 });
  const svc = new HistoryService(new LocalHistory(path.join(dir, 'h')), client);
  svc.record(ev('Z', -5, 1));
  svc.record(ev('Z', -5, 2));
  await client.flush();
  assert.equal(client.pending(), 2);
  // reads fall back to the local copy while the hub is down
  assert.equal((await svc.query({ bot: 'Z', chatId: -5 })).length, 2);
  // a new client (daemon restart) picks the spool up
  down = false;
  const client2 = new HubClient({ url: base, token: full, spool, fetchImpl: flaky });
  client2.enqueue([ev('Z', -5, 3)]);
  await client2.flush();
  await client2.flush();
  assert.equal(client2.pending(), 0);
  const got = await client2.query({ bot: 'Z', chatId: -5 });
  assert.deepEqual(got.map((e) => e.messageId), [1, 2, 3]);
  // replaying the same events is harmless
  const r = await api('POST', '/v1/events', full, { events: [ev('Z', -5, 1), ev('Z', -5, 2)] });
  assert.deepEqual(r.data, { accepted: 0, duplicates: 2 });
  await client.close();
  await client2.close();
});
