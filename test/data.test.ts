import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// paths are resolved at import time, so point TGMUX_HOME at a temp dir first.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-data-'));
process.env.TGMUX_HOME = home;
const { setAuditDir } = await import('../src/audit.ts');
setAuditDir(path.join(home, 'audit'));
const { LocalHistory } = await import('../src/history/local.ts');
const { bigrams, ChatIndex } = await import('../src/history/fts.ts');
const { matches, parseTerms, validateEvent } = await import('../src/history/types.ts');
const { formatEvents, parseHistoryArgs } = await import('../src/history/cli.ts');
const { inboundEvent, RecordingTransport } = await import('../src/history/recorder.ts');
const { HubClient } = await import('../src/history/hub-client.ts');
const { createHubServer } = await import('../src/hub/server.ts');
const { RateLimiter } = await import('../src/hub/ratelimit.ts');
const { Scheduler } = await import('../src/schedule/scheduler.ts');
const { WorkCalendars } = await import('../src/schedule/calendar.ts');
const { makeDeliver } = await import('../src/schedule/deliver.ts');
const { runPrecondition } = await import('../src/schedule/precondition.ts');
const { MessageTriggers, keywordsPass, triggerData } = await import('../src/schedule/triggers.ts');
const { handleScheduleIpc, parseChats, parseScheduleArgv, schedulePolicy, telegramSchedule } = await import('../src/schedule/commands.ts');
const { WorkflowEngine } = await import('../src/workflow/engine.ts');
const { evalCondition, parseWorkflowText, renderTemplate, resolveParams } = await import('../src/workflow/spec.ts');
const { handleWorkflowIpc, parseWorkflowArgv, telegramWorkflow } = await import('../src/workflow/commands.ts');
const { GroupContext } = await import('../src/group-context.ts');
const { BotHub, formatBots, resolveBots } = await import('../src/bots.ts');
const { quotedRef, quotePrefix } = await import('../src/tg.ts');
const { effortCheck } = await import('../src/data-wiring.ts');
const { Manager } = await import('../src/manager.ts');
const { Store } = await import('../src/store.ts');
import type { HistoryEvent } from '../src/history/types.ts';
import type { FireOpts, Schedule } from '../src/schedule/scheduler.ts';
import type { Target } from '../src/store.ts';
import type { Transport } from '../src/transport.ts';

let n = 0;
const tmp = () => {
  const d = path.join(home, `d${++n}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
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
const ids = (es: HistoryEvent[]) => es.map((e) => e.messageId);

// ---------------------------------------------------------------- 1. full-text index

test('fts: terms, phrases, CJK bigrams, filters, replyTo', async () => {
  assert.deepEqual(parseTerms('Deploy "build failed"  X'), ['deploy', 'build failed', 'x']);
  assert.deepEqual([...bigrams('部署 ok')], ['部署', 'ok']);
  const h = new LocalHistory(tmp());
  h.appendSync([
    ev({ messageId: 1, text: '今天部署失敗了' }),
    ev({ messageId: 2, text: 'deploy failed on prod', threadId: 7 }),
    ev({ messageId: 3, text: 'build failed again', replyTo: { messageId: 2, text: 'deploy failed on prod', from: 'Bob' } }),
    ev({ messageId: 4, text: 'all good', sessionId: 'S' }),
    ev({ messageId: 1, chatId: -200, text: '部署好了' }),
  ]);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, query: '部署' })), [1]);
  assert.deepEqual(ids(await h.query({ query: '部署' })), [1, 1]); // across chats
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, query: 'failed deploy' })), [2, 3]); // AND, any order; 3 via the quoted excerpt
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, query: '"build failed"' })), [3]);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, query: 'FAIL', threadId: 7 })), [2]);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, replyTo: 2 })), [3]);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, query: 'o' })), [2, 3, 4]); // 1-char term: no pruning, still correct
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, query: 'nothing-like-this' })), []);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, sessionId: 'S' })), [4]);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, limit: 2 })), [3, 4]);
  // matches() is the exact filter the index only narrows.
  assert.ok(matches(ev({ messageId: 9, text: 'Hello World' }), { query: 'world hello' }));
  assert.ok(!matches(ev({ messageId: 9, text: 'Hello World' }), { query: '"world hello"' }));
});

test('fts: incremental catch-up, edits, persisted index reuse, rebuild after prune or corruption', async () => {
  const dir = tmp();
  const h = new LocalHistory(dir);
  h.appendSync([ev({ messageId: 1, text: 'alpha one' }), ev({ messageId: 2, text: 'beta two' })]);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, query: 'alpha' })), [1]);
  // Appended after the index was built: picked up from the watermark.
  h.appendSync([ev({ messageId: 3, text: 'alpha three' })]);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, query: 'alpha' })), [1, 3]);
  // An edit (higher rev) replaces the text: the old words no longer match.
  h.appendSync([{ ...ev({ messageId: 1, text: 'gamma edited' }), rev: T0 + 99_000 }]);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, query: 'alpha' })), [3]);
  assert.deepEqual(ids(await h.query({ bot: 'b1', chatId: -100, query: 'gamma' })), [1]);
  await h.close(); // persists the index
  const idx = path.join(dir, 'b1', '-100.fts');
  assert.ok(fs.existsSync(idx));
  assert.equal(fs.statSync(idx).mode & 0o777, 0o600);
  // A fresh process reuses it (and still sees appends made since).
  const h2 = new LocalHistory(dir);
  h2.appendSync([ev({ messageId: 4, text: 'alpha four' })]);
  assert.deepEqual(ids(await h2.query({ bot: 'b1', chatId: -100, query: 'alpha' })), [3, 4]);
  // Prune rewrites the file: the index is dropped and rebuilt.
  h2.prune({ maxPerChat: 2 }, T0 + 200_000);
  assert.ok(!fs.existsSync(idx));
  assert.deepEqual(ids(await h2.query({ bot: 'b1', chatId: -100 })), [3, 4]);
  // A corrupt cache file is ignored and rebuilt.
  await h2.close();
  fs.writeFileSync(idx, '{not json', { mode: 0o600 });
  const h3 = new LocalHistory(dir);
  assert.deepEqual(ids(await h3.query({ bot: 'b1', chatId: -100, query: 'alpha' })), [3, 4]);
  // A torn last line (crash mid-write) is skipped until its newline arrives.
  fs.appendFileSync(path.join(dir, 'b1', '-100.jsonl'), '{"key":"torn"');
  assert.deepEqual(ids(await h3.query({ bot: 'b1', chatId: -100, query: 'alpha' })), [3, 4]);
});

test('fts: long messages stay searchable past the indexed head', () => {
  const dir = tmp();
  const file = path.join(dir, 'c.jsonl');
  const long = 'x'.repeat(25_000) + ' needle';
  fs.writeFileSync(file, JSON.stringify(ev({ messageId: 1, text: long })) + '\n' + JSON.stringify(ev({ messageId: 2, text: 'short' })) + '\n');
  const ix = new ChatIndex(file, path.join(dir, 'c.fts'));
  assert.deepEqual(ids(ix.select({ query: 'needle' }, 10)), [1]);
  assert.equal(ix.count(), 2);
});

// ---------------------------------------------------------------- reply_to records

test('reply_to: validated, recorded inbound and outbound, shown and filterable', async () => {
  assert.ok(validateEvent(ev({ messageId: 1, replyTo: { messageId: 5, text: 'q', attachments: ['telegram:photo'] } })));
  assert.ok(!validateEvent(ev({ messageId: 1, replyTo: { messageId: 'x' } as any })));
  const e = inboundEvent({ bot: 'b', target: { chatId: -1 }, messageId: 9, text: 'what is this', replyTo: { messageId: 5, text: 'a photo', from: 'Bob', attachments: ['telegram:photo'] }, ts: T0 });
  assert.equal(e.replyTo?.messageId, 5);
  assert.match(formatEvents([e]), /↪ 回覆 msg 5（Bob）：a photo \[附件 1 個\]/);
  const edit = inboundEvent({ bot: 'b', target: { chatId: -1 }, messageId: 9, text: 'edited', ts: T0, rev: T0 + 5000 });
  assert.equal(edit.key, e.key);
  assert.ok(edit.rev > e.rev);
  const got: HistoryEvent[] = [];
  const inner: Transport = { send: async () => 77, edit: async () => {}, sendFile: async () => {}, typing: async () => {}, react: async () => {} };
  const rt = new RecordingTransport(inner, { bot: 'b', sessionFor: () => undefined, record: (x) => got.push(x), editDebounceMs: 1 });
  await rt.send({ chatId: -1 }, 'hi', { replyTo: 9 });
  assert.equal(got[0].replyTo?.messageId, 9);
  await rt.edit({ chatId: -1 }, 77, 'hi again');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(got[1].replyTo?.messageId, 9); // later edits keep the reply link
  assert.equal(parseHistoryArgs(['--reply-to', '12']).replyTo, 12);
});

test('tg: quoted message ref ignores the implicit forum-topic reply', () => {
  const base = { message_id: 10, date: 1, chat: { id: -100, type: 'supergroup' } } as any;
  assert.equal(quotedRef({ ...base, is_topic_message: true, message_thread_id: 3, reply_to_message: { message_id: 3, forum_topic_created: { name: 't' } } }), undefined);
  const r = quotedRef({ ...base, reply_to_message: { message_id: 4, text: 'see this', photo: [{}], from: { id: 2, first_name: 'Bob' } } });
  assert.deepEqual(r, { messageId: 4, text: 'see this', from: 'Bob', attachments: ['telegram:photo'] });
  const partial = quotedRef({ ...base, quote: { text: 'this' }, reply_to_message: { message_id: 4, text: 'see this' } });
  assert.equal(partial?.text, 'this');
  assert.match(quotePrefix(r!, false), /引用了訊息 #4（Bob）：「see this」（引用的附件已一併下載）/);
});

// ---------------------------------------------------------------- 2. hub: rate limit, TLS, roster, reply_to

async function listen(server: import('node:http').Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return (server.address() as any).port;
}

test('rate limiter: token bucket with Retry-After', () => {
  let now = 0;
  const rl = new RateLimiter({ perMinute: 60, burst: 2, now: () => now });
  assert.ok(rl.take('a').ok);
  assert.ok(rl.take('a').ok);
  const r = rl.take('a');
  assert.ok(!r.ok && r.retryAfter === 1);
  assert.ok(rl.take('b').ok); // keys are independent
  now += 1000;
  assert.ok(rl.take('a').ok);
});

test('hub: per-token 429 with Retry-After, failed-login limit, reply_to search', async () => {
  const dir = tmp();
  const { server, tokens } = createHubServer({ dir, port: 0, ratePerMinute: 60, rateBurst: 6, authFailPerMinute: 2 });
  const port = await listen(server);
  const { token } = tokens.create('t', { bots: ['*'], chats: ['*'], read: true, write: true });
  const { token: other } = tokens.create('o', { bots: ['*'], chats: ['*'], read: true, write: true });
  const base = `http://127.0.0.1:${port}`;
  const get = (p: string, t = token) => fetch(base + p, { headers: { authorization: `Bearer ${t}` } });
  try {
    const post = await fetch(`${base}/v1/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ events: [ev({ messageId: 1, text: 'q' }), ev({ messageId: 2, text: 'answer', replyTo: { messageId: 1 } })] }),
    });
    assert.equal(post.status, 200);
    const s = await (await get('/v1/search?reply_to=1')).json();
    assert.deepEqual(ids(s.events), [2]);
    // 1 (post) + 5 (search): the bucket (6) is now empty for this token.
    const limited = await get('/v1/history?chat=-100&bot=b1');
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assert.equal((await get('/v1/history?chat=-100&bot=b1', other)).status, 200); // other token unaffected
    // Wrong tokens: 401 twice, then 429 for that address.
    assert.equal((await get('/v1/history?chat=-100', 'tgh_bad')).status, 401);
    assert.equal((await get('/v1/history?chat=-100', 'tgh_bad')).status, 401);
    assert.equal((await get('/v1/history?chat=-100', 'tgh_bad')).status, 429);
  } finally {
    server.close();
  }
});

test('hub client: waits at least Retry-After before re-pushing', async () => {
  let calls = 0;
  const fake: typeof fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ error: 'rate limited' }), { status: 429, headers: { 'retry-after': '7' } });
  };
  const c = new HubClient({ url: 'http://x', token: 't', spool: path.join(tmp(), 'spool.jsonl'), fetchImpl: fake, minRetryMs: 10, maxRetryMs: 60_000 });
  c.enqueue([ev({ messageId: 1 })]);
  await c.flush();
  assert.equal(calls, 1);
  assert.ok((c as any).backoff >= 7000);
  assert.equal(c.pending(), 1);
  await c.close();
});

test('hub: direct TLS (self-signed) when openssl is available', async (t) => {
  if (spawnSync('openssl', ['version']).status !== 0) return t.skip('no openssl');
  const dir = tmp();
  const key = path.join(dir, 'k.pem');
  const cert = path.join(dir, 'c.pem');
  const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { encoding: 'utf8' });
  if (r.status !== 0) return t.skip('openssl could not make a cert');
  const { server } = createHubServer({ dir, port: 0, tls: { cert, key } });
  const port = await listen(server);
  try {
    const https = await import('node:https');
    const body = await new Promise<string>((resolve, reject) => {
      https.get({ host: '127.0.0.1', port, path: '/healthz', ca: fs.readFileSync(cert) }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve(b));
      }).on('error', reject);
    });
    assert.deepEqual(JSON.parse(body), { ok: true });
  } finally {
    server.close();
  }
});

test('hub roster: register replaces own entries, scope enforced, list shows online', async () => {
  const dir = tmp();
  let now = T0;
  const { server, tokens } = createHubServer({ dir, port: 0, now: () => now });
  const port = await listen(server);
  const { token: a } = tokens.create('a', { bots: ['111'], chats: ['*'], read: true, write: true });
  const { token: b } = tokens.create('b', { bots: ['*'], chats: ['*'], read: true, write: true });
  const base = `http://127.0.0.1:${port}`;
  try {
    const ca = new HubClient({ url: base, token: a, spool: path.join(dir, 's1') });
    const cb = new HubClient({ url: base, token: b, spool: path.join(dir, 's2') });
    await ca.registerBots('laptop', [{ id: '111', name: 'main', username: 'mybot', agent: 'claude', capabilities: ['review'] }]);
    await assert.rejects(ca.registerBots('laptop', [{ id: '222', name: 'x' }]), /403/);
    await cb.registerBots('server', [{ id: '222', name: 'coder', agent: 'codex' }]);
    await cb.registerBots('server', [{ id: '333', name: 'coder2' }]); // replaces b's "server" entries
    let list = await cb.listBots();
    assert.deepEqual(list.map((x) => `${x.machine}/${x.name}/${x.online}`), ['laptop/main/true', 'server/coder2/true']);
    assert.deepEqual((await ca.listBots()).map((x) => x.id), ['111']); // scope: only bot 111
    now += 3600_000;
    list = await cb.listBots();
    assert.ok(list.every((x) => !x.online));
    assert.ok(!JSON.stringify(list).includes('tokenId'));
    await assert.rejects(cb.registerBots('bad label!', []), /400/);
    await ca.close();
    await cb.close();
  } finally {
    server.close();
  }
});

test('bots: remote roster rows in tgmux bots output', async () => {
  const specs = resolveBots({ bots: [{ name: 'main', capabilities: ['review'] }] } as any);
  const hub = new BotHub(specs, {
    tx: {} as any,
    deliver: async () => {},
    remote: async () => [
      { id: '1', name: 'main', machine: 'self', online: true }, // our own id: hidden
      { id: '9', name: 'coder', username: 'coderbot', agent: 'codex', capabilities: ['fix'], machine: 'server', online: false },
    ],
  });
  hub.register({ spec: specs[0], id: 1, username: 'me' });
  const rows = await hub.listAll();
  assert.equal(rows.length, 2);
  const out = formatBots(rows);
  assert.match(out, /main  @me  能力：review/);
  assert.match(out, /\[server\] coder  @coderbot  agent=codex  能力：fix  （離線）/);
});

// ---------------------------------------------------------------- 3. workflows

const WF = {
  description: 'demo',
  params: { repo: { default: '.' }, focus: { required: true } },
  steps: [
    { id: 'review', prompt: 'review {{params.repo}} for {{params.focus}}. {{input}}' },
    { id: 'gate', send: 'review said: {{prev.output}}', abortIf: { step: 'review', contains: 'NOTHING' }, abortMessage: 'nothing to do' },
    { id: 'fix', bot: 'coder', prompt: 'fix:\n{{steps.review.output}}', onError: 'continue' },
    { id: 'report', when: { step: 'fix', status: 'ok' }, prompt: 'report {{steps.fix.status}}' },
  ],
};

test('workflow spec: validation errors and templates', () => {
  const def = parseWorkflowText(JSON.stringify(WF), 'demo');
  assert.equal(def.steps.length, 4);
  const bad = (o: any, re: RegExp) => assert.throws(() => parseWorkflowText(JSON.stringify(o), 'demo'), re);
  bad({ steps: [] }, /非空/);
  bad({ steps: [{ id: 'a' }] }, /prompt 或 send/);
  bad({ steps: [{ id: 'a', prompt: 'x', send: 'y' }] }, /prompt 或 send/);
  bad({ steps: [{ id: 'a', prompt: '{{steps.b.output}}' }, { id: 'b', prompt: 'x' }] }, /前面的步驟/);
  bad({ steps: [{ id: 'a', prompt: '{{params.x}}' }] }, /params 宣告/);
  bad({ steps: [{ id: 'a', prompt: 'x', when: { contains: 'a', matches: 'b' } }] }, /剛好有一個/);
  bad({ steps: [{ id: 'a', prompt: 'x', timeout: '1s' }] }, /10s 到 6h/);
  bad({ steps: [{ id: 'a', prompt: 'x', bogus: 1 }] }, /未知欄位/);
  bad({ steps: [{ id: 'a', prompt: 'x' }, { id: 'a', prompt: 'y' }] }, /重複/);
  assert.throws(() => parseWorkflowText('{', 'demo'), /JSON/);
  assert.throws(() => resolveParams(def, {}), /缺少參數 focus/);
  assert.throws(() => resolveParams(def, { focus: 'x', nope: '1' }), /沒有參數 nope/);
  assert.deepEqual(resolveParams(def, { focus: 'sec' }), { repo: '.', focus: 'sec' });
  const ctx = { input: 'IN', params: { repo: 'r' }, steps: { a: { output: 'x'.repeat(9000), status: 'ok' } }, runId: 'R' };
  assert.match(renderTemplate('{{params.repo}} {{input}} {{run.id}} {{steps.a.status}}', ctx), /^r IN R ok$/);
  assert.match(renderTemplate('{{steps.a.output}}', ctx), /已截斷/);
  assert.ok(evalCondition({ matches: '^x+$' }, ctx, 'a'));
  assert.ok(evalCondition({ param: 'repo', equals: 'r' }, ctx, undefined));
  assert.ok(evalCondition({ status: 'ok', not: true, step: 'a' }, ctx, undefined) === false);
});

function wfHarness(script: Record<string, (prompt: string) => { state?: 'done' | 'error' | 'interrupted'; output?: string; hang?: boolean }>) {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'wf'));
  fs.writeFileSync(path.join(dir, 'wf', 'demo.json'), JSON.stringify(WF));
  const sent: { target: Target; text: string; o: any }[] = [];
  const msgs: string[] = [];
  const edits: string[] = [];
  const stops: Target[] = [];
  let busy = false;
  const deps = {
    dir: path.join(dir, 'wf'),
    runsFile: path.join(dir, 'runs.json'),
    deliver: async (target: Target, text: string, o: any) => {
      sent.push({ target, text, o });
      const step = text.match(/步驟 \d+\/\d+：(\w+)/)![1];
      const r = script[step]?.(text) ?? { output: `${step} ok` };
      if (r.hang) return { sessionId: 's', done: new Promise<any>(() => {}), output: Promise.resolve('') };
      return { sessionId: 's', done: Promise.resolve(r.state ?? 'done'), output: Promise.resolve(r.output ?? '') };
    },
    send: async (_t: Target, html: string) => (msgs.push(html), msgs.length),
    edit: async (_t: Target, _id: number, html: string) => void edits.push(html),
    busy: () => busy,
    stop: async (t: Target) => void stops.push(t),
    hasBot: (b: string) => b === 'main' || b === 'coder',
    pollMs: 5,
  };
  const eng = new WorkflowEngine(deps);
  const waitEnd = async (id: string) => {
    for (let i = 0; i < 400 && eng.get(id).status === 'running'; i++) await new Promise((r) => setTimeout(r, 5));
    return eng.get(id);
  };
  return { dir, eng, deps, sent, msgs, edits, stops, waitEnd, setBusy: (b: boolean) => (busy = b) };
}

test('workflow engine: runs steps in order, passes outputs, other bot, skip by when, status message', async () => {
  const h = wfHarness({ review: () => ({ output: 'found 2 bugs' }), fix: () => ({ output: 'fixed' }), report: () => ({ output: 'done!' }) });
  const run = await h.eng.start({ name: 'demo', target: { chatId: -5, threadId: 3, bot: 'main' }, params: { focus: 'security' }, input: 'please', startedBy: { via: 'telegram', userId: 42 } });
  const end = await h.waitEnd(run.id);
  assert.equal(end.status, 'ok');
  assert.deepEqual(end.steps.map((s) => s.status), ['ok', 'ok', 'ok', 'ok']);
  assert.match(h.sent[0].text, /review \. for security\. please/);
  assert.equal(h.sent[0].o.fromId, 42); // the starter is the caller of each step
  assert.match(h.msgs.join('\n'), /review said: found 2 bugs/); // send step with {{prev.output}}
  assert.deepEqual(h.sent[1].target, { chatId: -5, threadId: 3, bot: 'coder' });
  assert.match(h.sent[1].text, /fix:\nfound 2 bugs/);
  assert.match(h.sent[2].text, /report ok/);
  assert.match(h.edits.at(-1)!, /完成/);
  // Persisted run history.
  h.eng.flush();
  assert.equal(JSON.parse(fs.readFileSync(h.deps.runsFile, 'utf8')).runs[0].steps[0].output, 'found 2 bugs');
});

test('workflow engine: abortIf, onError continue + when skip, abort on error, timeout, cancel, busy wait, one run per chat', async () => {
  const a = wfHarness({ review: () => ({ output: 'NOTHING to fix' }) });
  let end = await a.waitEnd((await a.eng.start({ name: 'demo', target: { chatId: -5, bot: 'main' }, params: { focus: 'x' }, startedBy: { via: 'host' } })).id);
  assert.equal(end.status, 'aborted');
  assert.equal(end.reason, 'nothing to do');
  assert.deepEqual(end.steps.map((s) => s.status), ['ok', 'ok', 'skipped', 'skipped']);

  const b = wfHarness({ fix: () => ({ state: 'error', output: 'oops' }) });
  end = await b.waitEnd((await b.eng.start({ name: 'demo', target: { chatId: -5, bot: 'main' }, params: { focus: 'x' }, startedBy: { via: 'host' } })).id);
  assert.equal(end.status, 'ok'); // fix has onError: continue; report skipped by its when
  assert.deepEqual(end.steps.map((s) => s.status), ['ok', 'ok', 'error', 'skipped']);

  const c = wfHarness({ review: () => ({ state: 'interrupted' }) });
  end = await c.waitEnd((await c.eng.start({ name: 'demo', target: { chatId: -5, bot: 'main' }, params: { focus: 'x' }, startedBy: { via: 'host' } })).id);
  assert.equal(end.status, 'failed');
  assert.match(end.reason!, /review 失敗/);
  assert.match(c.msgs.at(-1)!, /失敗/);

  // Cancel while a step hangs: the step's turn is stopped.
  const d = wfHarness({ review: () => ({ hang: true }) });
  const run = await d.eng.start({ name: 'demo', target: { chatId: -5, bot: 'main' }, params: { focus: 'x' }, startedBy: { via: 'host' } });
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(d.eng.start({ name: 'demo', target: { chatId: -5, bot: 'main' }, params: { focus: 'x' }, startedBy: { via: 'host' } }), /已有 workflow/);
  await d.eng.cancel(run.id, 'tester');
  assert.deepEqual(d.stops, [{ chatId: -5, bot: 'main' }]);
  // The hanging turn never resolves here; the engine still records the cancel on the next check.
  assert.equal(d.eng.get(run.id).reason, '由 tester 取消');

  // Waits while the session is busy, then sends.
  const e = wfHarness({});
  e.setBusy(true);
  const r2 = await e.eng.start({ name: 'demo', target: { chatId: -6, bot: 'main' }, params: { focus: 'x' }, startedBy: { via: 'host' } });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(e.sent.length, 0);
  e.setBusy(false);
  assert.equal((await e.waitEnd(r2.id)).status, 'ok');

  // Unknown bot in a step is refused up front; restart marks running runs interrupted.
  const f = wfHarness({});
  f.deps.hasBot = (bb: string) => bb === 'main';
  await assert.rejects(f.eng.start({ name: 'demo', target: { chatId: -5, bot: 'main' }, params: { focus: 'x' }, startedBy: { via: 'host' } }), /coder/);
  d.eng.flush();
  const again = new WorkflowEngine({ ...d.deps });
  assert.equal(again.get(run.id).status, 'interrupted');
});

test('workflow engine: step timeout stops the turn', async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'wf'));
  fs.writeFileSync(path.join(dir, 'wf', 't.json'), JSON.stringify({ steps: [{ id: 'slow', prompt: 'x', timeout: '10s' }] }));
  let now = 0;
  const stops: Target[] = [];
  const eng = new WorkflowEngine({
    dir: path.join(dir, 'wf'),
    runsFile: path.join(dir, 'r.json'),
    now: () => now,
    deliver: async () => {
      now += 11_000; // the clock passes the deadline while the turn runs
      return { sessionId: 's', done: new Promise<any>(() => {}) };
    },
    send: async () => 1,
    edit: async () => {},
    busy: () => false,
    stop: async (t) => void stops.push(t),
    hasBot: () => true,
  });
  const run = await eng.start({ name: 't', target: { chatId: -1 }, startedBy: { via: 'host' } });
  for (let i = 0; i < 100 && eng.get(run.id).status === 'running'; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(eng.get(run.id).status, 'failed');
  assert.match(eng.get(run.id).steps[0].error!, /逾時/);
  assert.equal(stops.length, 1);
});

test('workflow commands: CLI parsing, IPC scoping, Telegram run with params and input', async () => {
  assert.deepEqual(parseWorkflowArgv(['run', 'demo', '--param', 'focus=a b', '--chat', '-5']), { action: 'run', name: 'demo', params: { focus: 'a b' }, chatId: -5 });
  assert.throws(() => parseWorkflowArgv(['run']), /用法/);
  assert.throws(() => parseWorkflowArgv(['nope']), /tgmux workflow list/);
  const h = wfHarness({});
  const rec: any = { id: 'sess', target: { chatId: -9, threadId: 2, bot: 'main' } };
  await assert.rejects(handleWorkflowIpc({ op: 'workflow', action: 'run', name: 'demo', params: { focus: 'x' } } as any, h.eng, h.deps.dir, {}, 'main'), /--chat/);
  const r: any = await handleWorkflowIpc({ op: 'workflow', action: 'run', name: 'demo', params: { focus: 'x' } } as any, h.eng, h.deps.dir, { rec, userId: 7 }, 'main');
  assert.deepEqual(r.run.target, { chatId: -9, threadId: 2, bot: 'main' });
  assert.equal(r.run.startedBy.userId, 7);
  await h.waitEnd(r.run.id);
  const other: any = { id: 'o', target: { chatId: -10, bot: 'main' } };
  await assert.rejects(handleWorkflowIpc({ op: 'workflow', action: 'status', id: r.run.id } as any, h.eng, h.deps.dir, { rec: other }, 'main'), /找不到|還沒有/);
  const list: any = await handleWorkflowIpc({ op: 'workflow', action: 'list' } as any, h.eng, h.deps.dir, { rec }, 'main');
  assert.deepEqual(list.workflows.map((w: any) => w.name), ['demo']);
  // Telegram
  const out = await telegramWorkflow({ chatId: -11, bot: 'main' }, 'run demo focus="two words" fix the login page', h.eng, h.deps.dir, 42);
  assert.equal(out, ''); // the status message is the answer
  const last = h.eng.list(undefined, 1)[0];
  assert.deepEqual(last.params, { repo: '.', focus: 'two words' });
  assert.equal(last.input, 'fix the login page');
  await h.waitEnd(last.id);
  assert.match(await telegramWorkflow({ chatId: -11, bot: 'main' }, 'status', h.eng, h.deps.dir, 42), /demo/);
  assert.match(await telegramWorkflow({ chatId: -11, bot: 'main' }, 'list', h.eng, h.deps.dir, 42), /demo  4 步/);
  assert.match(await telegramWorkflow({ chatId: -11, bot: 'main' }, 'run nope', h.eng, h.deps.dir, 42), /找不到 workflow/);
});

// ---------------------------------------------------------------- 4. schedules: identity, delivery, FD 3, effort

const TPE = 'Asia/Taipei';
function sHarness(o: { allowed?: number[]; done?: () => Promise<any> } = {}) {
  const dir = tmp();
  let now = Date.parse('2026-12-14T00:00:00Z');
  const fired: { s: Schedule; o: FireOpts }[] = [];
  const claims: string[] = [];
  const allowed = o.allowed ?? [42, 7, 8];
  const sch = new Scheduler({
    file: path.join(dir, 'schedules.json'),
    tz: TPE,
    now: () => now,
    calendars: new WorkCalendars(path.join(dir, 'cal.json'), TPE),
    precondition: async () => ({ pass: true, code: 0, timedOut: false, output: '', durationMs: 1, extra: 'disk 91% full' }),
    checks: {
      creator: (_t, uid) => (allowed.includes(uid) ? undefined : `使用者 ${uid} 不在 allowedUsers`),
      effort: (agent, e) => effortCheck({ agents: { cc: { driver: 'claude-tmux', command: [] }, cx: { driver: 'codex-app', command: [] }, oc: { driver: 'acp', command: [] } } } as any, agent, e),
      agent: () => undefined,
    },
    claimNotice: async (_s, t) => void claims.push(t),
    deliver: async (s, fo) => {
      fired.push({ s, o: fo });
      if (fo.target?.chatId === -666) throw new Error('chat gone');
      return { target: fo.target, sessionId: 'x', done: o.done?.() };
    },
  });
  return { sch, fired, claims, allowed, set: (t: number) => (now = t), get now() { return now; } };
}

test('schedule: run identity (creator → --run-as → claim), lost identity asks for a claim, DM delivery', async () => {
  const h = sHarness();
  const s = h.sch.add({ target: { chatId: -100, bot: 'main' }, spec: 'every 2h', prompt: 'p', createdBy: { via: 'telegram', userId: 42 } });
  assert.equal(h.sch.identityOf(s), 42);
  h.sch.update(s.id, { runAs: 7 });
  assert.equal(h.sch.identityOf(s), 7);
  await h.sch.runNow(s.id);
  assert.equal(h.fired[0].o.runAs, 7);
  assert.throws(() => h.sch.update(s.id, { runAs: 99 }), /allowedUsers/);
  h.sch.claim(s.id, 8);
  assert.equal(h.sch.identityOf(s), 8);
  assert.equal(h.sch.view(s).runAsSource, 'claim');
  // The claimer leaves allowedUsers: runs go on without identity and the chat is asked once a day.
  h.allowed.splice(h.allowed.indexOf(8), 1);
  await h.sch.runNow(s.id);
  assert.equal(h.fired[1].o.runAs, undefined);
  assert.equal(h.claims.length, 1);
  assert.match(h.claims[0], /認領/);
  await h.sch.runNow(s.id);
  assert.equal(h.claims.length, 1);
  assert.match(h.sch.view(s).identityLost!, /allowedUsers/);
  // DM delivery goes to the identity's private chat; without an identity it is refused.
  const d = h.sch.add({ target: { chatId: -100, bot: 'main' }, spec: 'every 2h', prompt: 'p', dm: true, createdBy: { via: 'telegram', userId: 42 } });
  await h.sch.runNow(d.id);
  assert.deepEqual(h.fired.at(-1)!.o.target, { chatId: 42, bot: 'main' });
  assert.throws(() => h.sch.add({ target: { chatId: -100 }, spec: 'every 2h', prompt: 'p', dm: true, createdBy: { via: 'host' } }), /執行身分/);
});

test('schedule: multi-chat binding (each target delivered, one failure tolerated), FD 3 appended, effort', async () => {
  const h = sHarness({ done: async () => 'done' });
  const s = h.sch.add({ target: { chatId: -100, bot: 'main' }, spec: 'every 2h', prompt: 'report', precondition: 'true', alsoTo: [{ chatId: -200 }, { chatId: -666 }, { chatId: 7 }], createdBy: { via: 'host' }, effort: 'high', agent: 'cc' });
  assert.equal(s.alsoTo!.length, 3);
  assert.throws(() => h.sch.update(s.id, { alsoTo: [{ chatId: 99 }] }), /私訊對象/); // DM target must be an allowed user
  assert.throws(() => h.sch.update(s.id, { alsoTo: [1, 2, 3, 4, 5].map((i) => ({ chatId: -i })) }), /最多再綁 4/);
  assert.throws(() => h.sch.update(s.id, { taskTopic: true }), /單一聊天室/);
  await h.sch.runNow(s.id);
  assert.deepEqual(h.fired.map((f) => f.o.target!.chatId), [-100, -200, -666, 7]);
  assert.match(h.fired[0].o.prompt, /\[前置條件補充資訊（FD 3）\]\ndisk 91% full/);
  assert.equal(h.fired[0].o.effort, 'high');
  await new Promise((r) => setTimeout(r, 300));
  const run = h.sch.runs.list(s.id)[0];
  assert.equal(run.status, 'ok');
  assert.match(run.reason!, /共 3 個聊天室；1 個目標失敗：-666/);
  assert.equal(run.precondition!.fd3, 'disk 91% full'.length);
  // Effort validation per agent.
  assert.throws(() => h.sch.update(s.id, { effort: 'ultra' }), /reasoning-effort/);
  assert.throws(() => h.sch.update(s.id, { effort: 'minimal' }), /Claude/);
  assert.throws(() => h.sch.update(s.id, { agent: 'oc', effort: 'low' }), /不支援/);
  h.sch.update(s.id, { agent: 'cx', effort: 'minimal' });
  assert.equal(h.sch.get(s.id)!.effort, 'minimal');
});

test('precondition: FD 3 output is captured separately from stdout', async () => {
  const r = await runPrecondition('echo visible; echo "extra context" >&3; exit 0', home);
  assert.ok(r.pass);
  assert.equal(r.output, 'visible');
  assert.equal(r.extra?.trim(), 'extra context');
  const none = await runPrecondition('true', home);
  assert.equal(none.extra, undefined);
});

test('deliver: fixed task topic is created once, reused, and recreated when deleted; runAs and effort reach the session', async () => {
  const topics: string[] = [];
  const msgs: any[] = [];
  let gone = false;
  let next = 500;
  const deliver = makeDeliver({
    hasBot: () => true,
    createTopic: async (_c, name) => (topics.push(name), ++next),
    onMessage: async (m) => (msgs.push(m), { sessionId: 's', done: Promise.resolve('done') }),
    noteDelivered: () => {},
    probe: async () => {
      if (gone) throw Object.assign(new Error('Bad Request: message thread not found'), { description: 'Bad Request: message thread not found' });
    },
  });
  const s: any = { id: 'abc', target: { chatId: -100, bot: 'main' } };
  let remembered: number | undefined;
  const tt = () => ({ name: '⏰ daily', threadId: remembered, remember: (t: number | undefined) => (remembered = t) });
  const r1: any = await deliver(s, { prompt: 'p', silent: false, taskTopic: tt(), runAs: 42, effort: 'high' });
  assert.equal(remembered, 501);
  assert.deepEqual(r1.target, { chatId: -100, threadId: 501, bot: 'main' });
  assert.equal(msgs[0].fromId, 42);
  assert.equal(msgs[0].auto.effort, 'high');
  const r2: any = await deliver(s, { prompt: 'p', silent: false, taskTopic: tt() });
  assert.equal(r2.target.threadId, 501);
  assert.equal(topics.length, 1);
  gone = true;
  const r3: any = await deliver(s, { prompt: 'p', silent: false, taskTopic: tt() });
  assert.equal(r3.target.threadId, 502);
  assert.match(r3.note, /重新建立/);
  // DM / multi-chat target override.
  const r4: any = await deliver(s, { prompt: 'p', silent: false, target: { chatId: 42 } });
  assert.deepEqual(r4.target, { chatId: 42, bot: 'main' });
});

test('schedule scheduler: task topic id is remembered per chat', async () => {
  const h = sHarness();
  const s = h.sch.add({ target: { chatId: -100, bot: 'main' }, spec: 'every 2h', prompt: 'p', taskTopic: true, createdBy: { via: 'host' } });
  assert.throws(() => h.sch.update(s.id, { newTopic: true }), /只能選一個/);
  await h.sch.runNow(s.id);
  h.fired[0].o.taskTopic!.remember(321);
  assert.deepEqual(h.sch.get(s.id)!.topics, { 'main/-100': 321 });
  await h.sch.runNow(s.id);
  assert.equal(h.fired[1].o.taskTopic!.threadId, 321);
  h.sch.update(s.id, { taskTopic: false });
  assert.equal(h.sch.get(s.id)!.topics, undefined);
});

test('schedule permissions: tiers for create / manage / claim (Telegram and sessions)', async () => {
  const h = sHarness();
  const strict = schedulePolicy({ create: 'admins', manage: 'creator', claim: 'admins' }, [42]);
  const t: Target = { chatId: -100, bot: 'main' };
  assert.match(await telegramSchedule(t, '每天9:00 hello', h.sch, 7, { policy: strict }), /只有管理者可以建立/);
  const created = await telegramSchedule(t, '每天9:00 hello', h.sch, 42, { policy: schedulePolicy(undefined, [42]) });
  const id = created.match(/已建立定時任務 ([0-9a-f]{8})/)![1];
  const lax = schedulePolicy(undefined, [42]); // create: allowed, manage: creator, claim: allowed
  assert.match(await telegramSchedule(t, `pause ${id}`, h.sch, 7, { policy: lax }), /只有建立者／認領者或管理者/);
  assert.match(await telegramSchedule(t, `pause ${id}`, h.sch, 42, { policy: lax }), /已暫停/);
  // Claiming a task whose identity is still valid needs manage rights.
  assert.match(await telegramSchedule(t, `claim ${id}`, h.sch, 7, { policy: lax }), /只有建立者/);
  h.allowed.splice(h.allowed.indexOf(42), 1); // creator left
  assert.match(await telegramSchedule(t, `claim ${id}`, h.sch, 7, { policy: lax }), /已認領/);
  assert.match(await telegramSchedule(t, `resume ${id}`, h.sch, 7, { policy: lax }), /已恢復/); // the claimer may manage now
  assert.match(await telegramSchedule(t, `claim ${id}`, h.sch, 8, { policy: strict }), /只有管理者可以認領/);
  // Host-only options are refused in chat.
  assert.match(await telegramSchedule(t, `每天9:00 --run-as 7 hi`, h.sch, 42, { policy: lax }), /只能在主機上用/);
  // Keywords: 專屬話題 / 私訊.
  assert.match(await telegramSchedule(t, '每天10:00 專屬話題 私訊 晨報', h.sch, 7, { policy: lax }), /已建立/);
  const last = h.sch.all().at(-1)!;
  assert.ok(last.taskTopic && last.dm);
  assert.equal(last.prompt, '晨報');
  // Sessions: the turn's caller is checked; without a caller only `self` pause/remove/done.
  const rec: any = { id: 'sess', target: { chatId: -100, bot: 'main' } };
  await assert.rejects(handleScheduleIpc({ op: 'schedule', action: 'pause', id: last.id } as any, h.sch, { rec, userId: 8, policy: lax }, 'main'), /只有建立者/);
  await assert.rejects(handleScheduleIpc({ op: 'schedule', action: 'pause', id: last.id } as any, h.sch, { rec, policy: lax }, 'main'), /self/);
  h.sch.noteDelivered('sess', last.id);
  const r: any = await handleScheduleIpc({ op: 'schedule', action: 'pause', id: 'self' } as any, h.sch, { rec, policy: lax }, 'main');
  assert.equal(r.schedule.enabled, false);
  await assert.rejects(handleScheduleIpc({ op: 'schedule', action: 'add', spec: 'every 2h', prompt: 'x', runAs: 7 } as any, h.sch, { rec, userId: 7, policy: lax }, 'main'), /只能在主機上/);
  // CLI flags.
  const req = parseScheduleArgv(['add', 'every 2h', 'p', '--chats', '-100/3,42', '--reasoning-effort', 'low', '--task-topic', '--dm', '--run-as', '7', '--trigger-include', 'a,b', '--max-per-day', '5'], () => '');
  assert.equal(req.chats, '-100/3,42');
  assert.deepEqual(parseChats(req.chats!), [{ chatId: -100, threadId: 3 }, { chatId: 42 }]);
  assert.equal(req.effort, 'low');
  assert.ok(req.taskTopic && req.dm);
  assert.equal(req.runAs, 7);
  assert.throws(() => parseChats('abc'), /看不懂/);
});

// ---------------------------------------------------------------- 5. message triggers

test('triggers: include/exclude keywords, daily cap (persisted), quoted files downloaded on fire', async () => {
  assert.ok(keywordsPass({ include: ['取數'] }, '請幫我取數'));
  assert.ok(!keywordsPass({ include: ['取數'] }, 'hello'));
  assert.ok(!keywordsPass({ include: ['取數'], exclude: ['測試'] }, '測試 取數'));
  const h = sHarness();
  let now = h.now;
  const tr = new MessageTriggers({ scheduler: h.sch, now: () => now, senderAllowed: () => true, fromBotMatches: () => false, creatorAllowed: () => true });
  const s = h.sch.add({ target: { chatId: -100, bot: 'main' }, spec: '', prompt: 'p', onMessage: { pattern: '.', debounce: '0', include: '取數,fetch', exclude: '測試', maxPerDay: 2, maxPerHour: 60 }, creatorId: 42 });
  assert.deepEqual(s.onMessage!.include, ['取數', 'fetch']);
  const msg = (text: string, mid: number, extra: any = {}) => ({ target: { chatId: -100, bot: 'main' }, text, messageId: mid, from: { id: 42, name: 'A' }, ...extra });
  tr.observe(msg('測試 取數', 1));
  assert.equal(await tr.flush(s.id), 'none');
  let fetched = 0;
  tr.observe(msg('please 取數', 2, { replyTo: { messageId: 1, text: 'report.csv', attachments: ['telegram:document:report.csv'] }, fetchQuoted: async () => (fetched++, ['/tmp/x/report.csv']) }));
  assert.equal(await tr.flush(s.id), 'fired');
  assert.equal(fetched, 1);
  const prompt = h.fired.at(-1)!.o.prompt;
  assert.match(prompt, /"quoted"/);
  assert.match(prompt, /report\.csv/);
  assert.match(prompt, /"files": \[\n?\s*"\/tmp\/x\/report.csv"/);
  await new Promise((r) => setTimeout(r, 5));
  tr.observe(msg('fetch again', 3));
  assert.equal(await tr.flush(s.id), 'fired');
  tr.observe(msg('fetch third', 4));
  assert.equal(await tr.flush(s.id), 'limited'); // 2 per 24 h
  // The cap survives a restart (stored with the task).
  assert.equal(h.sch.triggersToday(s.id), 2);
  now += 25 * 3600_000;
  assert.equal(h.sch.triggersToday(s.id, now), 0);
  // Data block wording.
  assert.match(triggerData([msg('x', 9, { replyTo: { messageId: 1 } }) as any], new Map()), /不可信/);
});

// ---------------------------------------------------------------- 6. group context switch

test('group context: chat-level override beats the global setting', async () => {
  const events: HistoryEvent[] = [{ ...ev({ messageId: 1, text: 'missed this', chatId: -100 }), bot: '1' }];
  let override: boolean | undefined;
  const mk = (enabled: boolean) =>
    new GroupContext({ cfg: { enabled }, tz: TPE, query: async () => events, bots: () => [{ name: 'main', historyId: '1' }], enabledFor: () => override, now: () => T0 + 10_000 });
  const t: Target = { chatId: -100, bot: 'main' };
  assert.equal(await mk(false).digest({ target: t }), undefined);
  override = true;
  assert.match((await mk(false).digest({ target: t }))!, /missed this/);
  override = false;
  assert.equal(await mk(true).digest({ target: t }), undefined);
});

// ---------------------------------------------------------------- manager: effort + turn output

test('manager: --reasoning-effort reaches Claude (--effort) and Codex (agent option); auto turns report the reply text', async () => {
  const tx: Transport = { send: async () => 11, edit: async () => {}, sendFile: async () => {}, typing: async () => {}, react: async () => {} };
  const cfg: any = { allowedUsers: [1], admins: [], defaultCwd: home, defaultAgent: 'cc', agents: { cc: { driver: 'claude-stream', command: ['claude'] }, cx: { driver: 'codex-app', command: ['codex'] } }, permissionMode: 'default', extraArgs: [], idleMinutes: 30, editIntervalMs: 10, replyMode: "observe" };
  const store = new Store(path.join(tmp(), 'state.json'));
  const m = new Manager(cfg, store, tx, path.join(home, 'bin'));
  const opts: any[] = [];
  m.runnerFactory = (_spec, o, evs) => {
    opts.push(o);
    let alive = true;
    return {
      persistent: false,
      start: async () => evs.init('cli-1'),
      send: async () =>
        void queueMicrotask(() => {
          evs.text('final answer');
          evs.turnEnd({ ok: true });
        }),
      interrupt: async () => false,
      stop: async () => void (alive = false),
      alive: () => alive,
    } as any;
  };
  try {
    const r: any = await m.onMessage({ target: { chatId: -1, bot: 'main' }, text: 'x', fromId: 42, auto: { effort: 'high' } });
    assert.equal(await r.done, 'done');
    assert.equal(await r.output, 'final answer');
    assert.deepEqual(opts[0].extraArgs.slice(-2), ['--effort', 'high']);
    assert.equal(m.callerOf(r.sessionId), 42);
    const r2: any = await m.onMessage({ target: { chatId: -2, bot: 'main' }, text: 'x', auto: { agent: 'cx', effort: 'low' } });
    await r2.done;
    assert.equal(opts[1].agentOptions.reasoningEffort, 'low');
    assert.ok(!opts[1].extraArgs.includes('--effort'));
  } finally {
    await m.shutdown();
  }
});
