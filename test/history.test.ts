import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setAuditDir } from '../src/audit.ts';
import { handleHistoryIpc, parseHistoryArgs, parseTime } from '../src/history/cli.ts';
import { LocalHistory } from '../src/history/local.ts';
import { inboundEvent, RecordingTransport } from '../src/history/recorder.ts';
import type { HistoryEvent } from '../src/history/types.ts';
import type { SessionRec, Target } from '../src/store.ts';
import type { Transport } from '../src/transport.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-hist-'));
setAuditDir(tmp());

const T0 = Date.parse('2026-12-01T00:00:00Z');
function ev(p: Partial<HistoryEvent> & { messageId: number }): HistoryEvent {
  return {
    key: `b1:${p.chatId ?? -100}:${p.messageId}`,
    rev: p.ts ?? T0 + p.messageId * 1000,
    bot: 'b1',
    chatId: -100,
    direction: 'in',
    sender: { id: 1, name: 'Alice' },
    text: `msg ${p.messageId}`,
    ts: T0 + p.messageId * 1000,
    ...p,
  };
}

function seed(h: LocalHistory) {
  h.appendSync([
    ev({ messageId: 1, text: 'hello main' }),
    ev({ messageId: 2, threadId: 7, text: 'topic seven deploy', sessionId: 'S7' }),
    ev({ messageId: 3, threadId: 7, text: 'bot answer', direction: 'out', sender: { isBot: true }, sessionId: 'S7' }),
    ev({ messageId: 4, threadId: 9, text: 'topic nine deploy', sessionId: 'S9' }),
    ev({ messageId: 5, threadId: 7, text: 'old session', sessionId: 'S7old' }),
    ev({ messageId: 1, chatId: -200, text: 'other chat deploy' }),
  ]);
}

test('filters: topic, session, chat, since/until, query, limit', async () => {
  const h = new LocalHistory(tmp());
  seed(h);
  const ids = (es: HistoryEvent[]) => es.map((e) => e.messageId);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100 })), [1, 2, 3, 4, 5]);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, threadId: 0 })), [1]);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, threadId: 7 })), [2, 3, 5]);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, threadId: 7, sessionId: 'S7' })), [2, 3]);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, since: T0 + 2000, until: T0 + 4000 })), [2, 3]);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, query: 'DEPLOY' })), [2, 4]);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, limit: 2 })), [4, 5]);
  assert.deepEqual(ids(await h.query({ query: 'deploy' })), [1, 2, 4]); // search across chats
});

test('idempotent appends and edits collapse to the latest rev', async () => {
  const dir = tmp();
  const h = new LocalHistory(dir);
  const e = ev({ messageId: 10, text: 'v1' });
  assert.deepEqual(h.appendSync([e]), { accepted: 1, duplicates: 0 });
  assert.deepEqual(h.appendSync([e]), { accepted: 0, duplicates: 1 });
  h.appendSync([{ ...e, rev: e.rev + 5, text: 'v2' }]);
  h.appendSync([{ ...e, rev: e.rev + 1, text: 'stale' }]);
  const fresh = new LocalHistory(dir); // index rebuilt from disk
  assert.deepEqual(fresh.appendSync([{ ...e, rev: e.rev + 5, text: 'v2' }]), { accepted: 0, duplicates: 1 });
  const out = await fresh.query({ bot: 'b1', chatId: -100 });
  assert.equal(out.length, 1);
  assert.equal(out[0].text, 'v2');
  const file = path.join(dir, 'b1', '-100.jsonl');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('retention prune by age and count', async () => {
  const h = new LocalHistory(tmp());
  const now = T0 + 100 * 86_400_000;
  h.appendSync([ev({ messageId: 1, ts: T0 }), ev({ messageId: 2, ts: now - 1000 }), ev({ messageId: 3, ts: now - 500 }), ev({ messageId: 4, ts: now - 100 })]);
  assert.equal(h.prune({ retentionDays: 30 }, now).removed, 1);
  assert.equal(h.prune({ maxPerChat: 2 }, now).removed, 1);
  assert.deepEqual((await h.query({ bot: 'b1', chatId: -100 })).map((e) => e.messageId), [3, 4]);
});

test('rejects path traversal in bot id', () => {
  const h = new LocalHistory(tmp());
  assert.throws(() => h.appendSync([{ ...ev({ messageId: 1 }), bot: '../x' }]));
});

test('recording transport: sends, debounced edits, files', async () => {
  const recorded: HistoryEvent[] = [];
  let n = 100;
  const inner: Transport = {
    send: async () => ++n,
    edit: async () => {},
    sendFile: async () => {},
    typing: async () => {},
    react: async () => {},
  };
  const t: Target = { chatId: -100, threadId: 7 };
  const tx = new RecordingTransport(inner, { bot: 'b1', sessionFor: () => 'S7', record: (e) => recorded.push(e), editDebounceMs: 20 });
  const id = await tx.send(t, '<b>思考中</b> &amp; more');
  await tx.edit(t, id, 'partial');
  await tx.edit(t, id, '<i>final</i>', { plain: 'final' });
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].text, '思考中 & more');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(recorded.length, 2);
  assert.equal(recorded[1].text, 'final');
  assert.equal(recorded[1].key, recorded[0].key);
  assert.ok(recorded[1].rev >= recorded[0].rev);
  assert.equal(recorded[1].ts, recorded[0].ts);
  assert.equal(recorded[1].threadId, 7);
  assert.equal(recorded[1].sessionId, 'S7');
  await tx.sendFile(t, '/x/report.pdf', 'cap');
  assert.deepEqual(recorded[2].attachments, ['/x/report.pdf']);
  await tx.edit(t, id, 'last');
  tx.flush();
  assert.equal(recorded[3].text, 'last');
  const inb = inboundEvent({ bot: 'b1', target: t, messageId: 5, from: { id: 1, first_name: 'A', last_name: 'B' }, text: 'hi', ts: 1 });
  assert.equal(inb.key, 'b1:-100:5');
  assert.equal(inb.sender.name, 'A B');
});

test('arg parsing', () => {
  const now = T0;
  const a = parseHistoryArgs(['--scope', 'chat', '--limit', '5', '--since', '2h', '--query', 'x', '--json'], now);
  assert.deepEqual(a, { scope: 'chat', limit: 5, since: now - 7_200_000, query: 'x', json: true });
  assert.equal(parseHistoryArgs(['--scope', 'thread']).scope, 'topic');
  assert.equal(parseHistoryArgs(['--limit', '99999']).limit, 1000);
  assert.throws(() => parseHistoryArgs(['--scope', 'all']));
  assert.throws(() => parseHistoryArgs(['--limit', '-1']));
  assert.throws(() => parseHistoryArgs(['--limit', '1', '--limit', '2']));
  assert.equal(parseTime('2026-12-01T00:00:00Z'), T0);
  assert.throws(() => parseTime('yesterday'));
});

test('IPC history: authenticated, scoped to the session own chat/topic', async () => {
  const h = new LocalHistory(tmp());
  seed(h);
  const sessions: Record<string, SessionRec> = {
    S7: { id: 'S7', key: '-100:7', target: { chatId: -100, threadId: 7 }, cwd: '/', agent: 'claude', secret: 'sec7', status: 'active', createdAt: 0, updatedAt: 0 },
  };
  const deps = { getSession: (id: string) => sessions[id], history: h, bot: 'b1' };
  const call = (r: object) => handleHistoryIpc({ op: 'history', session: 'S7', secret: 'sec7', ...r } as any, deps);
  await assert.rejects(call({ secret: 'wrong' }), /bad secret/);
  await assert.rejects(call({ session: 'nope' }), /bad secret/);
  const ids = (es: HistoryEvent[]) => es.map((e) => `${e.chatId}/${e.messageId}`);
  assert.deepEqual(ids(await call({})), ['-100/2', '-100/3', '-100/5']); // default topic
  assert.deepEqual(ids(await call({ scope: 'session' })), ['-100/2', '-100/3']);
  assert.deepEqual(ids(await call({ scope: 'chat' })), ['-100/1', '-100/2', '-100/3', '-100/4', '-100/5']);
  // a client cannot widen the scope by passing other chat ids
  assert.deepEqual(ids(await call({ scope: 'chat', chatId: -200, query: 'other' } as any)), []);
});
