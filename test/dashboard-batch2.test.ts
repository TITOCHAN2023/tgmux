import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = (process.env.TGMUX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-b2-')));
const { registerAgentRoutes } = await import('../src/dashboard/agents-api.ts');
const { rankBots, registerDispatchRoutes } = await import('../src/dashboard/dispatch-api.ts');
const { registerGrantRoutes } = await import('../src/access/api.ts');
const { GrantStore } = await import('../src/access/grants.ts');
const { MonitorHistory } = await import('../src/monitor.ts');
const { loadConfig } = await import('../src/config.ts');
const { routes } = await import('../src/dashboard/routes.ts');

const call = async (method: string, url: string, body: any = {}) => {
  const hit = routes.match(method, new URL(`http://x${url}`).pathname) as any;
  assert.ok(hit && hit !== 'method', `${method} ${url}`);
  return hit.def.handler({ params: hit.params, body, url: new URL(`http://x${url}`), who: { role: 'owner' }, remote: '127.0.0.1', req: {} });
};
const file = path.join(home, 'config.json');
const raw = () => JSON.parse(fs.readFileSync(file, 'utf8'));

test('agents: edit a built-in, copy it, reset and delete; env values stay on the host', async () => {
  fs.writeFileSync(file, JSON.stringify({ allowedUsers: [1], admins: [1], bots: [{ name: 'main', defaultAgent: 'mine2' }], agents: { mine2: { driver: 'acp', command: ['x'], env: { KEY: 'secret-value' } } } }));
  const cfg = loadConfig();
  registerAgentRoutes({ cfg, inUse: () => ['work'] });
  const optsBefore = structuredClone(cfg.agents.codex.options ?? {});

  await call('POST', '/api/agents/codex', { model: 'small', models: ['small', 'big'] });
  assert.deepEqual(raw().agents.codex, { models: ['small', 'big'], options: { ...optsBefore, model: 'small' } }, 'only the changes are written');
  assert.equal(cfg.agents.codex.options!.model, 'small', 'live at once');
  assert.equal(cfg.agents.codex.command[0], 'codex');
  assert.deepEqual(loadConfig().agents.codex.command, cfg.agents.codex.command, 'the same after a restart');

  await call('POST', '/api/agents/codex/delete');
  assert.equal(raw().agents.codex, undefined);
  assert.equal(cfg.agents.codex.options?.model, undefined);

  assert.deepEqual(await call('POST', '/api/agents', { id: 'Work', from: 'claude', env: { API: 'v1' } }), { id: 'work' });
  assert.equal(loadConfig().agents.work.driver, cfg.agents.claude.driver);
  assert.equal(raw().agents.work.env.API, 'v1');
  await assert.rejects(call('POST', '/api/agents', { id: 'work', from: 'claude' }), { status: 409 });
  await assert.rejects(call('POST', '/api/agents', { id: 'constructor!', from: 'claude' }), { status: 400 });
  await assert.rejects(call('POST', '/api/agents', { id: 'ok', from: 'constructor' }), { status: 404 });
  await assert.rejects(call('POST', '/api/agents/work/delete'), { status: 409 }, 'a session uses it');
  await assert.rejects(call('POST', '/api/agents/mine2/delete'), { status: 409 }, 'a bot starts with it');

  const view = await call('GET', '/api/agents/mine2');
  assert.deepEqual(view.envNames, ['KEY']);
  assert.ok(!JSON.stringify(view).includes('secret-value'));
  await call('POST', '/api/agents/mine2', { env: { KEY: null, B: '2' } });
  assert.deepEqual(raw().agents.mine2.env, { B: '2' });
  await assert.rejects(call('POST', '/api/agents/mine2', { env: { 'A B': 'x' } }), { status: 400 });
  await assert.rejects(call('POST', '/api/agents/mine2', { command: [] }), { status: 400 });

  // The model proxy: the first agent switched on turns the server on, which needs a restart.
  assert.equal((await call('POST', '/api/agents/claude', { modelProxy: true })).restart, true);
  assert.equal(raw().modelProxy.enabled, true);
  await call('POST', '/api/agents/claude', { modelProxy: false });
  assert.equal(cfg.agents.claude.options?.modelProxy, undefined);
  for (const [m, p] of [['GET', '/api/agents/claude'], ['POST', '/api/agents'], ['POST', '/api/agents/claude'], ['POST', '/api/agents/claude/delete']]) assert.equal((routes.match(m, p) as any).def.role, 'owner', `${m} ${p}`);
});

test('dispatch: skills first, then who is free; the task is delivered and recorded', async () => {
  const bots = [
    { name: 'web', online: true, description: 'React pages', capabilities: ['frontend'], busy: 0 },
    { name: 'ops', online: true, description: 'servers', capabilities: ['部署', 'logs'], busy: 1 },
    { name: 'gone', online: false, capabilities: ['frontend'], busy: 0 },
  ];
  assert.deepEqual(rankBots('Fix the frontend', bots).map((b) => b.bot), ['web', 'ops']);
  assert.equal(rankBots('檢查部署失敗的原因', bots)[0].bot, 'ops', 'a skill outweighs being busy');
  assert.equal(rankBots('hello', bots)[0].bot, 'web', 'nothing matches: the free one');

  const sent: any[] = [];
  const f = path.join(home, 'dispatch.json');
  registerDispatchRoutes({
    file: f,
    bots: () => bots.map((b) => ({ ...b, primary: false })),
    chats: () => [{ bot: 'web', chatId: -5 }, { bot: 'gone', chatId: -5 }],
    sessions: () => [{ id: 's1', status: 'busy', target: { bot: 'web', chatId: -5 } }] as any,
    deliver: async (target, text) => (sent.push([target, text]), { sessionId: 's1' }),
  });
  await call('POST', '/api/dispatch', { bot: 'web', chatId: -5, text: ' do it ' });
  assert.deepEqual(sent, [[{ chatId: -5, bot: 'web' }, 'do it']]);
  await assert.rejects(call('POST', '/api/dispatch', { bot: 'web', chatId: -6, text: 'x' }), { status: 404 }, 'only chats tgmux knows');
  await assert.rejects(call('POST', '/api/dispatch', { bot: 'gone', chatId: -5, text: 'x' }), { status: 409 });
  const r = await call('GET', '/api/dispatch');
  assert.equal(r.records[0].status, 'busy');
  assert.equal(r.bots.find((b: any) => b.name === 'web').busy, 1);
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).length, 1);
});

test('grants: every chat of a bot, message quota, and answering a request', async () => {
  const g = new GrantStore(path.join(home, 'grants.json'));
  const decided: any[] = [];
  registerGrantRoutes({ allowedUsers: [1], admins: [1] } as any, g, () => ['main'], async (tok, act, by) => (decided.push([tok, act, by]), 'ok'));
  await call('POST', '/api/grants', { bot: 'main', chatId: 'global', userIds: [7], quota: { messages: 2 } });
  assert.equal(g.find('main', -99, 7)?.scope, 'global');
  assert.equal(g.find('main', -99, 7)?.grant.quota, 2);
  await call('POST', '/api/grants/revoke', { bot: 'main', chatId: 'global', userId: 7 });
  assert.equal(g.find('main', -99, 7), undefined);
  await assert.rejects(call('POST', '/api/grants', { bot: 'main', chatId: 0, userIds: [7] }), { status: 400 });

  const q = g.openRequest({ bot: 'main', chatId: -5, userId: 8, text: 'hi', minutes: 60, quota: 3 });
  assert.equal((await call('GET', '/api/grants')).requests[0].tok, q.tok);
  await assert.rejects(call('POST', `/api/grants/requests/${q.tok}`, {}), { status: 400 });
  await call('POST', `/api/grants/requests/${q.tok}`, { approve: true });
  assert.deepEqual(decided, [[q.tok, 'ok', 0]]);
  await assert.rejects(call('POST', '/api/grants/requests/nope', { approve: true }), { status: 404 });
  // The members page sends what the API reads.
  assert.match(fs.readFileSync(new URL('../web/dashboard/tabs/groups.js', import.meta.url), 'utf8'), /quota: \{ messages: Number/);
});

test('monitor history: one day of samples, kept across restarts', () => {
  const f = path.join(home, 'monitor-history.json');
  const o = { file: f, counts: () => ({ active: 3, busy: 1, idle: 2, stopped: 0, needsYou: 0 }) };
  const h = new MonitorHistory(o);
  const now = Date.now();
  h.sample(now - 25 * 3600_000);
  h.sample(now - 1000);
  h.sample(now);
  assert.equal(h.list().length, 2, 'older than a day is dropped');
  assert.equal(h.list(now)[0].busy, 1);
  h.stop();
  assert.equal(new MonitorHistory(o).list().length, 2);
});

test('charts: round axis steps that cover the data', async () => {
  (globalThis as any).localStorage ??= { getItem: () => null, setItem: () => {} };
  const src = fs.readFileSync(new URL('../web/dashboard/charts.js', import.meta.url), 'utf8');
  const { ticks } = await import(`data:text/javascript,${encodeURIComponent(src.replace(/^import .*$/m, ''))}`);
  assert.deepEqual(ticks(100), [0, 25, 50, 75, 100]);
  assert.deepEqual(ticks(0), [0, 1]);
  for (const m of [0.3, 1, 7, 93, 1234, 5.5e6]) {
    const x = ticks(m);
    assert.ok(x.at(-1) >= m && x.length <= 6, `${m}: ${x}`);
  }
});
