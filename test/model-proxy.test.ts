/**
 * Model proxy against fake upstream servers (no paid API): session tokens, browser / closed-session
 * refusal, key swap from the secret store, routing by model with fallback, Anthropic JSON + SSE and
 * OpenAI chat / responses usage, budget refusal; Manager integration (ledger, opt-in env).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-mp-'));
process.env.TGMUX_HOME = home;
const { ModelProxy, endpointFor } = await import('../src/proxy/server.ts');
const { routeFor, globMatch, agentProtocols } = await import('../src/proxy/config.ts');
const { UsageTap } = await import('../src/proxy/usage.ts');

type Seen = { name: string; method: string; url: string; headers: http.IncomingHttpHeaders; body: any };
const seen: Seen[] = [];
const servers: http.Server[] = [];

/** A fake upstream: `mode` decides what it answers. */
async function upstream(name: string, mode: () => 'ok' | 'fail' | 'ratelimit'): Promise<string> {
  const s = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const body = b ? JSON.parse(b) : undefined;
      seen.push({ name, method: req.method!, url: req.url!, headers: req.headers, body });
      const m = mode();
      if (m === 'fail') return res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"boom"}');
      if (m === 'ratelimit') return res.writeHead(429, { 'content-type': 'application/json' }).end('{"error":"slow down"}');
      if (req.url === '/v1/messages' && body?.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: body.model, usage: { input_tokens: 11, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 1 } } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } })}\n\n`);
        // split a line across chunks
        const d = `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 42 } })}\n\n`;
        res.write(d.slice(0, 20));
        setTimeout(() => res.end(d.slice(20) + 'event: message_stop\ndata: {"type":"message_stop"}\n\n'), 10);
        return;
      }
      if (req.url === '/v1/messages') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'msg', model: body.model, content: [{ type: 'text', text: `from ${name}` }], usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 } }));
      if (req.url === '/v1/chat/completions' && body?.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: 'x' } }] })}\n\n`);
        if (body.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ model: body.model, choices: [], usage: { prompt_tokens: 30, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 10 } } })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      if (req.url === '/v1/responses') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { model: body.model } })}\n\n`);
        return res.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { model: body.model, usage: { input_tokens: 50, output_tokens: 6, input_tokens_details: { cached_tokens: 20 } } } })}\n\n`);
      }
      if (req.url === '/v1/responses/compact') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: body.model, usage: { input_tokens: 9, output_tokens: 2 } }));
      if (req.url === '/v1/models') return res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}');
      res.writeHead(404).end();
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(s.address() as any).port}`;
}

let primaryMode: 'ok' | 'fail' | 'ratelimit' = 'ok';
let A1 = '';
let A2 = '';
let O1 = '';
before(async () => {
  for (const k of ['TGMUX_PROXY', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'HTTP_PROXY', 'http_proxy']) delete process.env[k];
  A1 = await upstream('a1', () => primaryMode);
  A2 = await upstream('a2', () => 'ok');
  O1 = await upstream('o1', () => 'ok');
});
after(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
});

const usage: { sid: string; u: any }[] = [];
let blocked: string | undefined;
const active = new Set(['sess-1', 'sess-2']);
const secretsMap: Record<string, string> = { 'key-a1': 'sk-ant-test', 'key-o1': 'sk-oai-test' };

function mkProxy(cfgOver: any = {}) {
  const cfg = {
    enabled: true,
    upstreams: {
      a1: { protocol: 'anthropic', baseUrl: A1, keySecret: 'key-a1' },
      a2: { protocol: 'anthropic', baseUrl: A2 }, // no key: CLI credentials pass through
      o1: { protocol: 'openai', baseUrl: O1, keySecret: 'key-o1' },
    },
    routes: [
      { match: 'claude-*', upstream: 'a1', fallback: ['a2'] },
      { match: 'cheap', upstream: 'a2', model: 'claude-small' },
    ],
    ...cfgOver,
  };
  return new ModelProxy(() => cfg as any, Buffer.alloc(32, 7), {
    sessionOk: (sid) => active.has(sid),
    usage: (sid, u) => void usage.push({ sid, u }),
    account: () => true,
    budgetBlock: () => blocked,
    getSecret: (n) => secretsMap[n],
  });
}

test('config helpers: globs, routes, agent opt-in', () => {
  assert.ok(globMatch('claude-*', 'claude-sonnet-4'));
  assert.ok(!globMatch('claude-*', 'gpt-5'));
  const cfg: any = { upstreams: { a: { protocol: 'anthropic', baseUrl: 'http://a' }, b: { protocol: 'anthropic', baseUrl: 'http://b' }, o: { protocol: 'openai', baseUrl: 'http://o' } }, routes: [{ match: ['x-*'], upstream: 'b', fallback: ['o', 'a'] }] };
  assert.deepEqual(routeFor(cfg, 'anthropic', 'x-1'), { chain: ['b', 'a'] }, 'fallbacks of another protocol are dropped');
  assert.deepEqual(routeFor(cfg, 'anthropic', 'y'), { chain: ['a'] });
  assert.deepEqual(routeFor(cfg, 'openai', 'x-1'), { chain: ['o'] });
  assert.deepEqual(routeFor(undefined, 'openai', 'gpt').chain, ['openai'], 'built-in default upstreams');
  assert.equal(agentProtocols(undefined, 'claude-tmux'), undefined);
  assert.deepEqual(agentProtocols(true, 'claude-tmux'), ['anthropic']);
  assert.deepEqual(agentProtocols(true, 'codex-app'), ['openai']);
  assert.deepEqual(agentProtocols({ protocols: ['openai'] }, 'claude-tmux'), ['openai']);
});

test('usage tap: Anthropic and OpenAI shapes', () => {
  const t = new UsageTap('anthropic', 'application/json');
  t.push(Buffer.from(JSON.stringify({ model: 'm', usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } })));
  assert.deepEqual(t.result(), { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, model: 'm' });
  const o = new UsageTap('openai', 'application/json');
  o.push(Buffer.from(JSON.stringify({ model: 'g', usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } } })));
  assert.deepEqual(o.result(), { inputTokens: 6, outputTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 0, model: 'g' });
});

test('proxy: auth, key swap, routing + fallback, streaming usage, budget', async () => {
  const p = mkProxy();
  await p.start();
  try {
    const base = p.baseUrl('sess-1', 'anthropic');
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/s\/sess-1\.[\w-]{32}\/anthropic$/);
    const post = (url: string, body: any, headers: Record<string, string> = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

    // bad token / browser / closed session
    let r = await post(base.replace(/\.[\w-]{32}\//, '.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/') + '/v1/messages', { model: 'claude-x' });
    assert.equal(r.status, 401);
    assert.equal((await r.json()).type, 'error');
    r = await post(`${base}/v1/messages`, { model: 'claude-x' }, { origin: 'http://evil.example' });
    assert.equal(r.status, 403);
    r = await post(`${p.baseUrl('sess-gone', 'anthropic')}/v1/messages`, { model: 'claude-x' });
    assert.equal(r.status, 403);
    assert.match((await r.json()).error.message, /session_closed/);

    // JSON: routed to a1 with the stored key; the CLI's own credentials are removed
    seen.length = 0;
    r = await post(`${base}/v1/messages`, { model: 'claude-x', max_tokens: 5, messages: [] }, { authorization: 'Bearer cli-oauth', 'x-api-key': 'cli-key', 'anthropic-version': '2023-06-01' });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).content[0].text, 'from a1');
    assert.equal(seen[0].name, 'a1');
    assert.equal(seen[0].headers['x-api-key'], 'sk-ant-test');
    assert.equal(seen[0].headers.authorization, undefined);
    assert.equal(seen[0].headers['anthropic-version'], '2023-06-01');
    assert.deepEqual(usage.at(-1), { sid: 'sess-1', u: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1, model: 'claude-x' } });

    // a1 fails → a2 (no key: the CLI's credentials pass through)
    primaryMode = 'fail';
    seen.length = 0;
    r = await post(`${base}/v1/messages`, { model: 'claude-x', messages: [] }, { authorization: 'Bearer cli-oauth' });
    assert.equal((await r.json()).content[0].text, 'from a2');
    assert.deepEqual(seen.map((s) => s.name), ['a1', 'a2']);
    assert.equal(seen[1].headers.authorization, 'Bearer cli-oauth');
    primaryMode = 'ratelimit';
    r = await post(`${base}/v1/messages`, { model: 'claude-x', messages: [] });
    assert.equal((await r.json()).content[0].text, 'from a2', '429 falls back too');
    primaryMode = 'ok';

    // route with a model rewrite; the session token is never forwarded
    seen.length = 0;
    r = await post(`${base}/v1/messages`, { model: 'cheap', messages: [] }, { 'x-api-key': p.token('sess-1') });
    await r.json();
    assert.equal(seen[0].name, 'a2');
    assert.equal(seen[0].body.model, 'claude-small');
    assert.equal(seen[0].headers['x-api-key'], undefined);

    // SSE: bytes pass through; usage from message_start + message_delta (line split across chunks)
    r = await post(`${base}/v1/messages`, { model: 'claude-x', stream: true, messages: [] });
    const text = await r.text();
    assert.match(text, /message_stop/);
    assert.deepEqual(usage.at(-1)!.u, { inputTokens: 11, outputTokens: 42, cacheReadTokens: 100, cacheWriteTokens: 5, model: 'claude-x' });

    // OpenAI chat stream: include_usage is requested; responses API usage
    const ob = p.baseUrl('sess-2', 'openai');
    assert.match(ob, /\/openai\/v1$/);
    seen.length = 0;
    r = await post(`${ob}/chat/completions`, { model: 'gpt-x', stream: true, messages: [] });
    assert.match(await r.text(), /\[DONE\]/);
    assert.equal(seen[0].headers.authorization, 'Bearer sk-oai-test');
    assert.equal(seen[0].body.stream_options.include_usage, true);
    assert.deepEqual(usage.at(-1), { sid: 'sess-2', u: { inputTokens: 20, outputTokens: 4, cacheReadTokens: 10, cacheWriteTokens: 0, model: 'gpt-x' } });
    r = await post(`${ob}/responses`, { model: 'gpt-r', stream: true, input: 'x' });
    await r.text();
    assert.deepEqual(usage.at(-1)!.u, { inputTokens: 30, outputTokens: 6, cacheReadTokens: 20, cacheWriteTokens: 0, model: 'gpt-r' });

    // non-generative calls pass through without usage; GET works
    const n = usage.length;
    r = await fetch(`${ob}/models`);
    assert.equal(r.status, 200);
    assert.equal(usage.length, n);

    // budget used up: generative calls refused (403, not retried by SDKs), others still pass
    blocked = '這個聊天今日 $5.00 / $5.00（100%）';
    r = await post(`${base}/v1/messages`, { model: 'claude-x', messages: [] });
    assert.equal(r.status, 403);
    assert.match((await r.json()).error.message, /budget/);
    r = await fetch(`${ob}/models`);
    assert.equal(r.status, 200);
    blocked = undefined;

    const st = p.status();
    assert.ok(st.requests >= 8 && st.fallbacks >= 2);
    assert.ok(st.recent.some((c: any) => c.tried.join() === 'a1,a2'));
    assert.deepEqual(st.upstreams.find((u: any) => u.name === 'a1'), { name: 'a1', protocol: 'anthropic', baseUrl: A1, key: true });
    assert.ok(!JSON.stringify(st).includes('sk-ant-test'), 'status never shows keys');
  } finally {
    await p.close();
  }
});

test('proxy: only the listed calls go upstream; every generating one is budgeted', async () => {
  const p = mkProxy();
  await p.start();
  const port = p.listening;
  /** Raw request: fetch would resolve `..` before sending. */
  const raw = (method: string, protocol: 'anthropic' | 'openai', sub: string, body = '', headers: Record<string, string> = {}) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method, path: `/s/${p.token('sess-1')}/${protocol}${sub}`, headers }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, text }));
      });
      r.on('error', reject);
      r.end(body);
    });
  const js = { 'content-type': 'application/json' };
  try {
    seen.length = 0;
    for (const [m, proto, sub] of [
      ['GET', 'anthropic', '/v1/files'], ['POST', 'anthropic', '/v1/files'], ['POST', 'anthropic', '/v1/messages/batches'], ['POST', 'anthropic', '/v1/complete'], ['GET', 'anthropic', '/v1/organizations/users'],
      ['GET', 'anthropic', '/v1/messages'], ['DELETE', 'openai', '/v1/models/ft-1'], ['POST', 'openai', '/v1/completions'], ['POST', 'openai', '/v1/images/generations'], ['POST', 'openai', '/v1/embeddings'],
      ['GET', 'openai', '/v1/responses/r1'], ['POST', 'openai', '/v1/messages'], ['POST', 'anthropic', '/v1/chat/completions'], ['GET', 'openai', '/v1/models/../files'], ['GET', 'openai', '/v1/models/%2e%2e/files'], ['GET', 'openai', '/v1/models/%2e%2e'], ['GET', 'openai', ''], ['POST', 'openai', '/v1/responses/'],
    ] as const) {
      const r = await raw(m, proto, sub, m === 'POST' ? '{"model":"claude-x"}' : '', js);
      assert.equal(r.status, 404, `${m} ${proto}${sub}`);
      assert.match(r.text, /not_found/);
    }
    assert.equal(seen.length, 0, 'nothing reached an upstream');

    const generating: ['anthropic' | 'openai', string][] = [['anthropic', '/v1/messages'], ['anthropic', '/v1/messages?beta=true'], ['openai', '/v1/chat/completions'], ['openai', '/v1/responses'], ['openai', '/v1/responses/compact']];
    blocked = 'used up';
    for (const [proto, sub] of generating) for (const h of [js, {}]) assert.equal((await raw('POST', proto, sub, '{"model":"claude-x"}', h)).status, 403, sub);
    assert.equal(seen.length, 0);
    await raw('POST', 'anthropic', '/v1/messages/count_tokens', '{"model":"claude-x"}', js);
    assert.equal(seen.length, 1, 'counting tokens is free');
    blocked = undefined;

    let n = usage.length;
    assert.equal((await raw('POST', 'openai', '/v1/responses/compact', '{"model":"gpt-x"}', js)).status, 200);
    assert.deepEqual(usage[n].u, { inputTokens: 9, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, model: 'gpt-x' });
    // A stream counts even when the client asks for no usage, or hides that the body is JSON.
    for (const [body, h] of [['{"model":"gpt-x","stream":true,"stream_options":{"include_usage":false}}', js], ['{"model":"gpt-x","stream":true}', {}]] as const) {
      n = usage.length;
      await raw('POST', 'openai', '/v1/chat/completions', body, h);
      assert.equal(usage.length, n + 1, body);
    }
    assert.ok(endpointFor('openai', 'GET', '/v1/models/org%2Fmodel:free'));
    assert.ok(endpointFor('anthropic', 'POST', '/messages')?.generates);
  } finally {
    blocked = undefined;
    await p.close();
  }
});

test('proxy: keeps its port across restarts (adopted CLIs keep their env)', async () => {
  const portFile = path.join(home, 'mp.port');
  const p1 = new ModelProxy(() => ({ enabled: true }), Buffer.alloc(32, 1), { sessionOk: () => true, usage() {}, account: () => true, budgetBlock: () => undefined, getSecret: () => undefined }, { portFile });
  const port = await p1.start();
  const tok = p1.token('s');
  await p1.close();
  const p2 = new ModelProxy(() => ({ enabled: true }), Buffer.alloc(32, 1), { sessionOk: () => true, usage() {}, account: () => true, budgetBlock: () => undefined, getSecret: () => undefined }, { portFile });
  assert.equal(await p2.start(), port);
  assert.equal(p2.token('s'), tok, 'same key → same session token');
  assert.equal(p2.verify(tok), 's');
  assert.equal(p2.verify(tok.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))), undefined);
  await p2.close();
});

test('manager: opted-in agents get the proxy env; proxy usage lands in the ledger and budget', async () => {
  const { Manager } = await import('../src/manager.ts');
  const { Store } = await import('../src/store.ts');
  const { UsageLedger } = await import('../src/usage/ledger.ts');
  const { makeProxyWiring } = await import('../src/proxy/wiring.ts');
  const cfg: any = {
    allowedUsers: [1], admins: [], defaultCwd: home, defaultAgent: 'ct', permissionMode: 'default', extraArgs: [], idleMinutes: 30, editIntervalMs: 0, screenshot: { defaultMode: 'hidden' },
    agents: { ct: { driver: 'claude-tmux', command: ['claude'], options: { modelProxy: true } }, plain: { driver: 'claude-tmux', command: ['claude'] } },
    modelProxy: { enabled: true, upstreams: { a2: { protocol: 'anthropic', baseUrl: A2 } } },
    budgets: { chatDaily: { tokens: 100 } },
  };
  const store = new Store(path.join(home, 'st.json'));
  const sent: string[] = [];
  const tx: any = { send: async (_t: any, h: string) => (sent.push(h), 1), edit: async () => {}, sendFile: async () => {}, typing: async () => {}, react: async () => {} };
  const m = new Manager(cfg, store, tx, path.join(home, 'bin'));
  m.runnerFactory = (() => ({ start: async () => {}, send: async () => {}, interrupt: async () => false, stop: async () => {}, alive: () => true, turnStarted() {} })) as any;
  (m as any).tmuxAlive = () => true;
  const ledger = new UsageLedger(path.join(home, 'usage'));
  m.setUsageLedger(ledger, 'bot1');
  const store2: Record<string, string> = {};
  const w = makeProxyWiring({ cfg, runDir: path.join(home, 'run'), secrets: { get: (n) => store2[n], set: (n, v) => void (store2[n] = v) }, isActive: (id) => m.isActiveSession(id), recordUsage: (id, u) => m.recordExternalUsage(id, u), budgetBlock: (id) => m.budgetBlockFor(id), replyMode: () => m.replyMode })!;
  assert.ok(store2['model-proxy-key'], 'token key kept in the secret store');
  m.addSessionExtender(w.extender);
  await w.start();
  try {
    await m.onMessage({ target: { chatId: 5 }, text: 'hi', fromId: 1 });
    const rec = store.activeFor('main/5:0')!;
    const env = m.runnerOptsPublic(rec).env;
    assert.equal(env.ANTHROPIC_BASE_URL, w.proxy.baseUrl(rec.id, 'anthropic'));
    assert.equal(env.OPENAI_BASE_URL, undefined);
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined, 'no client token unless asked');

    const r = await fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-x', messages: [] }) });
    assert.equal(r.status, 200);
    await r.json();
    await new Promise((res) => setTimeout(res, 50));
    const recs = ledger.read().records.filter((x: any) => x.kind !== 'ownership');
    assert.equal(recs.length, 1);
    assert.equal(recs[0].sessionId, rec.id);
    assert.equal(recs[0].inputTokens, 7);
    assert.equal(recs[0].model, 'claude-x');
    assert.equal(store.get(rec.id)!.usage!.outputTokens, 3);

    // push past the token budget: the next model call is refused by the proxy
    for (let i = 0; i < 8; i++) await (await fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"claude-x"}' })).text();
    const blockedRes = await fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"claude-x"}' });
    assert.equal(blockedRes.status, 403);
    assert.ok(sent.some((h) => /預算已用完/.test(h)));

    // an agent that did not opt in gets nothing
    assert.equal(m.runnerOptsPublic({ ...rec, agent: 'plain' }).env.ANTHROPIC_BASE_URL, undefined);
  } finally {
    await w.stop();
    await m.shutdown();
  }
});
