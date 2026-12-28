/** What must not lose messages: polling after a conflict, the hub spool, and a hub whose disk is full. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setAuditDir } from '../src/audit.ts';
import { HubClient } from '../src/history/hub-client.ts';
import { HistoryService } from '../src/history/index.ts';
import { LocalHistory } from '../src/history/local.ts';
import type { HistoryEvent } from '../src/history/types.ts';
import { createHubServer } from '../src/hub/server.ts';
import { keepPolling } from '../src/polling.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-hubrel-'));
let n = 0;
const tmp = () => fs.mkdtempSync(path.join(root, `d${n++}-`));
setAuditDir(tmp());

let server: http.Server;
let base = '';
let full = '';
let scoped = '';
let readOnly = '';
before(async () => {
  const h = createHubServer({ dir: tmp(), port: 0 });
  server = h.server;
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  full = h.tokens.create('all', { bots: ['*'], chats: ['*'], read: true, write: true }).token;
  scoped = h.tokens.create('one', { bots: ['S'], chats: [-5], read: true, write: true }).token;
  readOnly = h.tokens.create('ro', { bots: ['*'], chats: ['*'], read: true, write: false }).token;
});
after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const ev = (bot: string, chatId: number, id: number, text = `m${id}`): HistoryEvent => ({
  key: `${bot}:${chatId}:${id}`, rev: 1, bot, chatId, messageId: id, direction: 'in', sender: { id: 1 }, text, ts: 1_000_000 + id,
});
const ids = (evs: HistoryEvent[]) => evs.map((e) => e.messageId);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('polling goes on after a 409, and stops on a refused token or on stop()', async () => {
  const warns: string[] = [];
  let runs = 0;
  const p = keepPolling({
    start: async () => {
      if (++runs < 3) throw Object.assign(new Error('x'), { error_code: 409, description: 'Conflict: terminated by other getUpdates request' });
    },
    warn: (m) => warns.push(m),
    delaysMs: [1],
  });
  await p.done;
  assert.equal(runs, 3);
  assert.equal(warns.length, 2);

  runs = 0;
  await keepPolling({ start: async () => { runs++; throw Object.assign(new Error('Unauthorized'), { error_code: 401 }); }, warn: () => {}, delaysMs: [1] }).done;
  assert.equal(runs, 1);

  runs = 0;
  const waiting = keepPolling({ start: async () => { runs++; throw new Error('conflict'); }, warn: () => {}, delaysMs: [60_000] });
  await sleep(5);
  waiting.stop();
  await waiting.done;
  assert.equal(runs, 1);
});

test('an event queued while another is being sent goes out by itself', async () => {
  const slow = (async (...a: Parameters<typeof fetch>) => {
    await sleep(60);
    return fetch(...a);
  }) as typeof fetch;
  const c = new HubClient({ url: base, token: full, spool: path.join(tmp(), 's.jsonl'), fetchImpl: slow });
  c.enqueue([ev('Q', -1, 1)]);
  await sleep(20);
  c.enqueue([ev('Q', -1, 2)]);
  for (let i = 0; i < 100 && c.pending(); i++) await sleep(20);
  assert.equal(c.pending(), 0);
  assert.deepEqual(ids(await c.query({ bot: 'Q', chatId: -1 })), [1, 2]);
  await c.close();
});

test('an event outside the token’s scope does not hold up the others, and local reads still show it', async () => {
  const dir = tmp();
  const c = new HubClient({ url: base, token: scoped, spool: path.join(dir, 's.jsonl') });
  const h = new HistoryService(new LocalHistory(path.join(dir, 'h')), c);
  await h.append([ev('S', 7, 1), ev('S', -5, 2), ev('S', -5, 3), ev('S', -5, 4)]);
  await c.flush();
  assert.equal(c.pending(), 0);
  assert.deepEqual(ids(await c.query({ bot: 'S', chatId: -5 })), [2, 3, 4]);
  assert.equal(c.hasRejected, true);
  assert.deepEqual(ids(await h.query({ bot: 'S', chatId: 7 })), [1]);
  await h.close();
});

test('a read-only token keeps the spool instead of setting events aside', async () => {
  const c = new HubClient({ url: base, token: readOnly, spool: path.join(tmp(), 's.jsonl'), minRetryMs: 60_000 });
  c.enqueue([ev('R', -1, 1), ev('R', -1, 2)]);
  await c.flush();
  assert.equal(c.pending(), 2);
  assert.equal(c.hasRejected, false);
  await c.close();
});

test('a long backlog is split by size, not only by count', async () => {
  const sizes: number[] = [];
  const counting = (async (u: any, init: any) => {
    if (init?.body) sizes.push(Buffer.byteLength(init.body));
    return fetch(u, init);
  }) as typeof fetch;
  const c = new HubClient({ url: base, token: full, spool: path.join(tmp(), 's.jsonl'), fetchImpl: counting });
  c.enqueue(Array.from({ length: 120 }, (_, i) => ev('L', -1, i + 1, '長'.repeat(16_000))));
  await c.flush();
  assert.equal(c.pending(), 0);
  assert.ok(Math.max(...sizes) < 1.2 * 1024 * 1024, `largest request: ${Math.max(...sizes)}`);
  assert.equal((await c.query({ bot: 'L', chatId: -1, limit: 200 })).length, 120);
  await c.close();
});

test('while events wait in the spool, history adds them from the local record', async () => {
  const dir = tmp();
  let up = true;
  const flaky = (async (u: any, init: any) => {
    if (!up && init?.method === 'POST') throw new Error('down');
    return fetch(u, init);
  }) as typeof fetch;
  const c = new HubClient({ url: base, token: full, spool: path.join(dir, 's.jsonl'), fetchImpl: flaky, minRetryMs: 60_000 });
  const h = new HistoryService(new LocalHistory(path.join(dir, 'h')), c);
  await h.append([ev('P', -1, 1)]);
  await c.flush();
  up = false;
  await h.append([ev('P', -1, 2)]);
  await c.flush();
  assert.deepEqual(ids(await h.query({ bot: 'P', chatId: -1 })), [1, 2]);
  assert.deepEqual(ids(await h.query({ bot: 'P', chatId: -1, limit: 1 })), [2]);
  await h.close();
});

test('a failed write is not remembered as stored: the retry writes it', () => {
  const dir = tmp();
  const l = new LocalHistory(dir);
  l.appendSync([ev('W', -1, 1)]);
  const file = path.join(dir, 'W', '-1.jsonl');
  const real = fs.writeSync;
  let calls = 0;
  // A disk that fills up in the middle of the line.
  (fs as any).writeSync = (fd: number, buf: Buffer, off = 0) => {
    if (calls++) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
    return real(fd, buf, off, 10);
  };
  try {
    assert.throws(() => l.appendSync([ev('W', -1, 2)]), /no space/);
  } finally {
    (fs as any).writeSync = real;
  }
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').length, 2, 'the partial line was taken back');
  assert.deepEqual(l.appendSync([ev('W', -1, 2)]), { accepted: 1, duplicates: 0 });
  assert.deepEqual(ids(l.querySync({ bot: 'W', chatId: -1 })), [1, 2]);
});
