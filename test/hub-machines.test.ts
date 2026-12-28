/** Bots on several machines: shared group history, hand-offs through the hub, and leases without a hub. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setAuditDir } from '../src/audit.ts';
import { BotHub, type RemoteBot } from '../src/bots.ts';
import { GroupContext } from '../src/group-context.ts';
import { formatEvents, handleHistoryIpc } from '../src/history/cli.ts';
import { HubClient } from '../src/history/hub-client.ts';
import { HistoryService } from '../src/history/index.ts';
import { LocalHistory } from '../src/history/local.ts';
import { inboundEvent } from '../src/history/recorder.ts';
import type { HistoryEvent } from '../src/history/types.ts';
import { becomePrimary, defaultHolder } from '../src/hub/primary.ts';
import { createHubServer } from '../src/hub/server.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-hubmach-'));
let n = 0;
const tmp = () => fs.mkdtempSync(path.join(root, `d${n++}-`));
setAuditDir(tmp());
const GROUP = -1001234567890;

let h: ReturnType<typeof createHubServer>;
let base = '';
let token = '';
before(async () => {
  h = createHubServer({ dir: tmp(), port: 0, watchMs: 0 });
  await new Promise<void>((r) => h.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(h.server.address() as any).port}`;
  token = h.tokens.create('two', { bots: ['1', '2'], chats: ['*'], read: true, write: true }).token;
});
after(() => {
  (h.server as http.Server).closeAllConnections();
  h.server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const client = (o: Partial<ConstructorParameters<typeof HubClient>[0]> = {}) => new HubClient({ url: base, token, spool: path.join(tmp(), 's.jsonl'), ...o });
const ev = (bot: string, id: number, text: string, o: Partial<HistoryEvent> = {}): HistoryEvent => ({
  key: `${bot}:${o.chatId ?? GROUP}:${id}`, rev: 1, bot, chatId: GROUP, messageId: id, direction: 'in', sender: { id: 9, name: 'Ann' }, text, ts: 1_000_000 + id * 1000, ...o,
});
const rec = (chatId: number): any => ({ id: 's1', secret: 'x', target: { chatId, bot: 'one' }, status: 'active' });

test('group history shows what the bots of other machines recorded, each message once', async () => {
  const other = client();
  other.enqueue([ev('2', 1, 'to both'), ev('2', 2, 'only two saw this'), ev('2', 3, 'answer of two', { direction: 'out', sender: { isBot: true, name: 'two' } }), ev('2', 4, 'private', { chatId: 77 })]);
  await other.flush();
  const s = new HistoryService(new LocalHistory(tmp()), client());
  await s.append([ev('1', 1, 'to both'), ev('1', 5, 'private with one', { chatId: 77 })]);
  await s.hub!.flush();
  const read = (chatId: number, shared: boolean, extra = {}) =>
    handleHistoryIpc({ op: 'history', session: 's1', secret: 'x', scope: 'chat', ...extra }, { getSession: () => rec(chatId), history: s, bot: '1', auth: () => rec(chatId), shared: () => shared });
  assert.deepEqual((await read(GROUP, true)).map((e) => e.text), ['to both', 'only two saw this', 'answer of two']);
  assert.equal((await read(GROUP, true))[0].bot, '1', 'our own record wins');
  assert.deepEqual((await read(GROUP, false)).map((e) => e.text), ['to both']);
  assert.deepEqual((await read(77, true)).map((e) => e.text), ['private with one'], 'private chats stay with their bot');
  assert.deepEqual((await read(GROUP, true, { messageId: 2 })).map((e) => e.text), ['only two saw this']);
  assert.match(formatEvents(await read(GROUP, true)), /bot two \(msg 3\): answer of two/);
  await s.close();
  await other.close();
});

test('while the hub hangs, only the first read waits', async () => {
  let asked = 0;
  const hang = ((_u: any, init: any) => {
    asked++;
    return new Promise((_r, rej) => init.signal.addEventListener('abort', () => rej(new Error('timeout'))));
  }) as unknown as typeof fetch;
  const s = new HistoryService(new LocalHistory(tmp()), client({ fetchImpl: hang, readTimeoutMs: 100 }));
  s.local.appendSync([ev('1', 1, 'local')]);
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) assert.equal((await s.query({ bot: '1', chatId: GROUP })).length, 1);
  assert.equal(asked, 1);
  assert.ok(Date.now() - t0 < 1500);
});

test('history follows a group that became a supergroup, also after a restart', async () => {
  const dir = tmp();
  const s = new HistoryService(new LocalHistory(dir));
  await s.append([ev('1', 1, 'before', { chatId: -55 }), ev('1', 2, 'after')]);
  s.chatMoved(-55, GROUP);
  assert.deepEqual((await s.query({ bot: '1', chatId: GROUP })).map((e) => e.text), ['before', 'after']);
  assert.equal((await new HistoryService(new LocalHistory(dir)).query({ bot: '1', chatId: GROUP })).length, 2);
});

test('two edits within one second are both kept', () => {
  const at = Math.floor(Date.now() / 1000) * 1000;
  const l = new LocalHistory(tmp());
  const mk = (text: string, editedAt?: number) => inboundEvent({ bot: '1', target: { chatId: GROUP }, messageId: 1, text, ts: at, editedAt });
  l.appendSync([mk('first')]);
  l.appendSync([mk('second', at)]);
  const t = Date.now();
  while (Date.now() === t); // the next millisecond
  l.appendSync([mk('third', at)]);
  assert.equal(l.querySync({ bot: '1', chatId: GROUP })[0].text, 'third');
});

test('digest: late records are shown once, and bots of other machines are included', async () => {
  let now = 2_000_000;
  const db = [ev('1', 1, 'hello', { ts: 1_990_000 })];
  const gc = new GroupContext({
    tz: 'UTC',
    now: () => now,
    bots: () => [{ name: 'one', historyId: '1', username: 'one_bot' }],
    others: async () => [{ name: 'two@far', historyId: '2', username: 'two_bot' }],
    query: async (q) => db.filter((e) => e.bot === q.bot && e.ts >= (q.since ?? 0)),
  });
  const target = { chatId: GROUP, bot: 'one' };
  assert.match((await gc.digest({ target, messageId: 9 }))!, /hello/);
  gc.seen(target);
  assert.equal(await gc.digest({ target }), undefined);
  // Sent before our turn, but its record arrived after it.
  db.push(ev('2', 2, 'late from far', { ts: 1_999_000, direction: 'out', sender: { isBot: true } }));
  now += 1000;
  const d = (await gc.digest({ target }))!;
  assert.match(d, /@two_bot.*late from far/);
  assert.doesNotMatch(d, /hello/);
  gc.seen(target);
  assert.equal(await gc.digest({ target }), undefined);
});

test('hand-off to a bot of another machine: queued at the hub, delivered once, refused where it may not go', async () => {
  const far = client();
  const near = client();
  await far.registerBots('far', [{ id: '2', name: 'two', username: 'two_bot', acceptsHandoff: true }]);
  const sent: string[] = [];
  const got: any[] = [];
  const make = (id: number, name: string, member: boolean, remote?: () => Promise<RemoteBot[]>) => {
    const b = new BotHub([{ name, primary: true } as any], {
      deliver: async (target, text) => void got.push({ target, text }),
      tx: { send: async (_t: any, html: string) => (sent.push(html), 1) } as any,
      ...(remote ? { remote, sendRemote: (x) => near.sendHandoff(x) } : {}),
    });
    b.register({ spec: { name } as any, id, username: `${name}_bot`, canPost: async () => member } as any);
    return b;
  };
  const one = make(1, 'one', true, () => near.listBots());
  const two = make(2, 'two', true);
  await assert.rejects(one.handoff(rec(55), '@two_bot', 'go'), /群組/);
  const r = await one.handoff(rec(GROUP), 'two@far', 'please review');
  assert.equal(r.username, 'two_bot');
  assert.match(sent[0], /@two_bot[\s\S]*please review/);
  const items = await far.inbox(['2'], [], 0);
  assert.equal(items.length, 1);
  assert.equal((await far.inbox(['2'], [], 0)).length, 0, 'leased, not handed out twice');
  assert.equal(await make(2, 'two', false).receive(items[0]), false, 'the bot is not in that group');
  assert.equal(await two.receive({ ...items[0], chatId: 55 }), false, 'never into a private chat');
  assert.equal(got.length, 0);
  assert.equal(await two.receive(items[0]), true);
  assert.deepEqual(got[0].target, { chatId: GROUP, bot: 'two' });
  assert.match(got[0].text, /@one_bot[\s\S]*please review/);
  await far.inbox(['2'], [items[0].id], 0);

  // The receiving machine did not opt in.
  await far.registerBots('far', [{ id: '2', name: 'two', username: 'two_bot' }]);
  await assert.rejects(one.handoff(rec(GROUP), '@two_bot', 'go'), /acceptHandoffs/);
  await assert.rejects(near.sendHandoff({ from: '1', fromLabel: 'x', to: '2', chatId: GROUP, text: 'go' }), /409/);
  // Scope: a token cannot act for, or read, a bot it does not cover.
  const only1 = client({ token: h.tokens.create('one', { bots: ['1'], chats: ['*'], read: true, write: true }).token });
  await assert.rejects(only1.sendHandoff({ from: '2', fromLabel: 'x', to: '1', chatId: GROUP, text: 'go' }), /403/);
  await assert.rejects(only1.inbox(['2'], [], 0), /403/);
});

test('primary: goes on while the hub is away, gives way when another daemon polls', async () => {
  let now = 0;
  let up = true;
  const lost: string[] = [];
  const hub = {
    lease: async (_n: string, holder: string) => {
      if (!up) throw new Error('unreachable');
      return { held: true, lease: { holder, expiresAt: now + 5000, epoch: 1 } };
    },
    releaseLease: async () => true,
  };
  const p = await becomePrimary({ hub, name: '1', holder: 'a', ttlSeconds: 5, log: () => {}, onLost: (w) => lost.push(w), now: () => now });
  p.conflict();
  assert.equal(lost.length, 0, 'the lease is confirmed: the other poller is the intruder');
  up = false;
  now = 60_000;
  await new Promise((r) => setTimeout(r, 1900)); // one renewal attempt
  assert.equal(lost.length, 0);
  p.conflict();
  assert.equal(lost.length, 1);
  await p.stop();

  const strict: string[] = [];
  now = 0;
  up = true;
  const q = await becomePrimary({ hub, name: '1', holder: 'a', ttlSeconds: 5, stopWithoutHub: true, log: () => {}, onLost: (w) => strict.push(w), now: () => now });
  up = false;
  now = 60_000;
  await new Promise((r) => setTimeout(r, 1900));
  assert.equal(strict.length, 1);
  await q.stop();
});

test('lease holder: same after a restart, different for two machines with one host name', () => {
  const a = tmp();
  assert.equal(defaultHolder(a, 'box'), defaultHolder(a, 'box'));
  assert.notEqual(defaultHolder(a, 'box'), defaultHolder(tmp(), 'box'));
  assert.match(defaultHolder(a, 'my box'), /^my-box:[0-9a-f]{8}$/);
});
