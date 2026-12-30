// Admins of a single bot in the dashboard: they act on their own bot only, and no Telegram login gets a shell on the host.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

process.env.TGMUX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-scope-'));
const dir = process.env.TGMUX_HOME;
const { setAuditDir } = await import('../src/audit.ts');
const { Dashboard } = await import('../src/dashboard/server.ts');
const { mintUserCookie, mintSessionCookie, csrfFor } = await import('../src/dashboard/auth.ts');
const { botsOf, canSeeBot, inScope } = await import('../src/dashboard/scope.ts');
const { dashboardSchedules } = await import('../src/schedule/index.ts');
const { Scheduler } = await import('../src/schedule/scheduler.ts');
const { runsSandboxed } = await import('../src/access/opts.ts');
const { applyConfigPatch, readRawConfig } = await import('../src/config-writer.ts');
const { accessEvents } = await import('../src/admin.ts');
setAuditDir(dir);

const MAIN = '00000000-0000-4000-8000-000000000001';
const SIDE = '00000000-0000-4000-8000-000000000002';
const cfg: any = { agents: { a: { command: ['x'] } }, defaultAgent: 'a', allowedUsers: [1, 2], admins: [1], bots: [{ name: 'main' }, { name: 'side', admins: [2] }], dashboard: {} };

describe('scope table', () => {
  const look = { session: (id: string) => ({ [MAIN]: 'main', [SIDE]: 'side' })[id], schedule: (id: string) => (id === 'aaaaaaaa' ? 'main' : id === 'bbbbbbbb' ? 'side' : undefined), request: (t: string) => (t === 'k' ? 'side' : undefined), decision: (t: string) => (t === 'd' ? 'side' : undefined), run: (t: string) => ({ r1: 'main', r2: 'side' })[t] };
  const may = (uid: number, p: string, body?: any, method = 'POST') => {
    const u = new URL(p, 'http://x');
    return inScope(cfg, uid, botsOf(method, u.pathname, u.searchParams, body, look));
  };
  test('an admin of one bot acts on that bot only; what is not listed is refused', () => {
    const cases: [string, any, any][] = [
      [`/api/sessions/${SIDE}/term-grant`, `/api/sessions/${MAIN}/term-grant`, undefined],
      ['/api/schedules/bbbbbbbb/run', '/api/schedules/aaaaaaaa/run', undefined],
      ['/api/chats/side/-100/settings', '/api/chats/main/-100/settings', undefined],
      ['/api/bots/side/profile', '/api/bots/main/profile', undefined],
      ['/api/roles/side:default', '/api/roles/main:default', undefined],
      ['/api/decisions/d/answer', '/api/decisions/x/answer', undefined],
      ['/api/grants/requests/k', '/api/grants/requests/other', undefined],
    ];
    for (const [ok, no] of cases) assert.deepEqual([may(2, ok), may(2, no), may(1, no)], [true, false, true], ok);
    for (const p of ['/api/sessions/start', '/api/dispatch', '/api/grants', '/api/schedules', '/api/group-create']) assert.deepEqual([may(2, p, { bot: 'side' }), may(2, p, { bot: 'main' }), may(2, p, {})], [true, false, false], p);
    assert.deepEqual([may(2, '/api/group-create', { bot: 'side', agents: ['side'] }), may(2, '/api/group-create', { bot: 'side', agents: ['main'] })], [true, false]);
    // An empty list means the defaults of the bot.
    const defaults = { ...look, groupAgents: () => ['main'] };
    assert.equal(inScope(cfg, 2, botsOf('POST', '/api/group-create', new URLSearchParams(), { bot: 'side', agents: [] }, defaults)), false);
    for (const p of [`/api/turns/session/${MAIN}`, '/api/turns/abc', '/api/trigger/abc', '/api/logs']) assert.equal(may(2, p, undefined, 'GET'), false, p);
    assert.equal(may(2, `/api/turns/session/${SIDE}`, undefined, 'GET'), true);
    assert.equal(may(2, '/api/sessions/batch-close', { ids: [SIDE] }), true);
    assert.equal(may(2, '/api/sessions/batch-close', { ids: [SIDE, MAIN] }), false);
    const patch = (...paths: string[]) => may(2, '/api/settings/patch', { ops: paths.map((path) => ({ path, value: 1 })) });
    assert.deepEqual([patch('bots.side.footerSignature'), patch('bots.side.footerSignature', 'bots.main.footerSignature'), patch('defaultAgent'), patch()], [true, false, false, false]);
    for (const p of ['/api/trigger', '/api/customization/system', '/api/system/update', '/api/sessions/cleanup', '/api/skills/x/toggle', '/api/workflows', '/api/anything-new']) assert.equal(may(2, p, { bot: 'side' }), false, p);
    assert.equal(may(2, `/api/sessions/${MAIN}/messages`, undefined, 'GET'), false);
    assert.equal(may(2, '/api/sessions', undefined, 'GET'), true);
    assert.equal(may(2, '/api/history/search?q=x', undefined, 'GET'), false);
    assert.equal(may(2, '/api/history/search?q=x&bot=side', undefined, 'GET'), true);
  });

  test('reads are refused unless listed', () => {
    const get = (p: string, uid = 2) => may(uid, p, undefined, 'GET');
    for (const p of ['/api/sessions', '/api/sessions/closed', '/api/sessions/board', '/api/headless/sessions', '/api/overview', '/api/usage', '/api/insights', '/api/schedules', '/api/chats', '/api/bots', '/api/settings', '/api/grants', '/api/roles', '/api/dispatch', '/api/decisions', '/api/workflows', '/api/whiteboards', '/api/whiteboards/w1', '/api/projects', '/api/feedback', '/api/group-create', '/api/agents', '/api/workflows/runs/r2', '/api/workflows/runs/r2/nodes/n', '/api/schedules/bbbbbbbb/runs', '/api/bots/side/profile', '/api/chats/side/5']) assert.equal(get(p), true, p);
    for (const p of ['/api/config', '/api/logs', '/api/hooks', '/api/connectors', '/api/skills', '/api/customization', '/api/customization/export', '/api/plugins', '/api/model-proxy', '/api/hub', '/api/system', '/api/agents/a', '/api/workflows/library/x', '/api/workflows/runs/r1', '/api/workflows/runs/r1/nodes/n', '/api/workflows/runs/gone', '/api/schedules/aaaaaaaa/runs', '/api/bots/main/profile', '/api/chats/main/6', '/api/anything-new'])
      assert.deepEqual([get(p), get(p, 1)], [false, true], p);
  });

  test('viewers see the bots they may use', () => {
    const c: any = { allowedUsers: [3], admins: [1], bots: [{ name: 'Main' }, { name: 'side', allowedUsers: [4] }] };
    const see = (userId: number, bot?: string) => canSeeBot(c, { role: 'viewer', userId }, bot);
    assert.deepEqual([see(3), see(3, 'main'), see(3, 'side'), see(4, 'side'), see(4), see(4, 'gone')], [true, true, false, true, false, false]);
  });
});

describe('over HTTP', () => {
  const sch = new Scheduler({ file: path.join(dir, 's.json'), tz: 'UTC', deliver: async () => {}, precondition: async () => ({ ok: true, code: 0, output: 'host output' }) as any });
  const mine = sch.add({ target: { chatId: 5, bot: 'side' }, spec: 'every 1h', prompt: 'p' });
  const other = sch.add({ target: { chatId: 6, bot: 'main' }, spec: 'every 1h', prompt: 'p', precondition: 'true' });
  const calls: string[] = [];
  const rows = [{ id: MAIN, target: { chatId: 6, bot: 'main' } }, { id: SIDE, target: { chatId: 5, bot: 'side' } }] as any[];
  const backend: any = { listSessions: () => rows, closeById: async (id: string) => (calls.push(id), true), interruptById: async () => true, terminalOf: () => 'x', isActiveSession: () => true, botTokens: () => [], chats: () => [{ bot: 'side', chatId: 5 }, { bot: 'side', chatId: 7 }, { bot: 'side', chatId: 9, scheduleOnly: true }, { bot: 'main', chatId: 6 }], schedules: dashboardSchedules(sch, { bots: ['main', 'side'], primaryBot: 'main' }) };
  let dash: any;
  let base = '';
  before(async () => {
    dash = new Dashboard(cfg, backend, { enabled: true, host: '127.0.0.1', port: 0, termLinkMinutes: 1, tokenFile: path.join(dir, 'tok'), publicUrl: 'https://dash.example' });
    base = `http://127.0.0.1:${await dash.start()}`;
  });
  after(() => dash.close());
  const post = async (uid: number, p: string, body?: unknown) => {
    const token = dash.tokens.current()!;
    const cookie = uid ? mintUserCookie(token, { role: 'admin', userId: uid, bot: 'side' }) : mintSessionCookie(token);
    const r = await fetch(base + p, { method: 'POST', headers: { host: 'dash.example', origin: 'https://dash.example', cookie: `tgmux_dash=${cookie}`, 'x-tgmux-csrf': csrfFor(token, cookie), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return r.status;
  };
  const form = (x: object = {}) => ({ bot: 'side', chatId: 5, spec: 'every 2h', prompt: 'p', ...x });

  test('sessions and schedules of another bot are out of reach', async () => {
    assert.deepEqual([await post(2, `/api/sessions/${MAIN}/term-link`), await post(2, `/api/sessions/${SIDE}/term-link`), await post(1, `/api/sessions/${MAIN}/term-link`)], [403, 200, 200]);
    assert.deepEqual([await post(2, `/api/sessions/${MAIN}/close`), await post(2, `/api/sessions/${SIDE}/close`)], [403, 200]);
    assert.deepEqual(calls, [SIDE]);
    assert.deepEqual([await post(2, `/api/schedules/${other.id}/run`), await post(2, `/api/schedules/${mine.id}/run`)], [403, 200]);
    assert.equal(await post(2, '/api/schedules', form({ bot: undefined })), 403); // the primary bot
    assert.equal(await post(2, `/api/schedules/${other.id}/update`, { prompt: 'x' }), 403);
  });

  test('schedules go to chats the bot has seen, not to one that only a schedule names', async () => {
    assert.equal(await post(2, '/api/schedules', form({ chats: '7' })), 200);
    for (const bad of [{ chatId: 6 }, { chatId: 9 }, { chatId: 123 }, { chatId: undefined }, { chats: '6' }, { chats: '7, 9' }, { chats: '7/3, 123' }]) assert.equal(await post(2, '/api/schedules', form(bad)), 403, JSON.stringify(bad));
    assert.equal(await post(2, '/api/schedules', form({ chats: 'nonsense' })), 400);
    assert.deepEqual([await post(2, `/api/schedules/${mine.id}/update`, { chats: '6' }), await post(2, `/api/schedules/${mine.id}/update`, { chats: '7' })], [403, 200]);
    // Owner and global admins: any chat, as before.
    for (const uid of [0, 1]) assert.equal(await post(uid, '/api/schedules', form({ chatId: 123, chats: '9' })), 200);
  });

  test('a precondition runs on the host: token login only, unchanged ones pass', async () => {
    assert.equal(await post(2, '/api/schedules', form({ precondition: 'id' })), 403);
    assert.equal(await post(1, '/api/schedules', form({ precondition: 'id' })), 403);
    assert.equal(await post(1, `/api/schedules/${other.id}/update`, { precondition: 'id' }), 403);
    assert.equal(await post(1, `/api/schedules/${other.id}/update`, { precondition: 'true', prompt: 'new' }), 200);
    assert.equal(sch.get(other.id)!.prompt, 'new');
    assert.equal(await post(2, '/api/schedules', form({ precondition: '', ifTimeout: '' })), 200);
    assert.equal(await post(0, '/api/schedules', form({ precondition: 'id' })), 200);
  });

  test('tasks run with the rights of the admin of one bot, not of somebody else', async () => {
    assert.equal(await post(2, '/api/schedules', form({ runAs: 1 })), 403);
    assert.equal(await post(2, '/api/schedules', form({ creatorId: '1' })), 403);
    assert.equal(await post(2, '/api/schedules', form({ runAs: 2, creatorId: '' })), 200);
    // Rewriting what somebody else set up must not run with that person's rights.
    const s = sch.add({ target: { chatId: 5, bot: 'side' }, spec: 'every 1h', prompt: 'p', createdBy: { via: 'telegram', userId: 1 } as any });
    assert.equal(sch.view(s).runAs, 1);
    assert.equal(await post(2, `/api/schedules/${s.id}/update`, { prompt: 'mine', creatorId: 3 }), 403);
    assert.equal(await post(2, `/api/schedules/${s.id}/update`, { prompt: 'mine', creatorId: 1 }), 200);
    assert.equal(sch.get(s.id)!.createdBy!.userId, 1);
    assert.equal(await post(2, '/api/schedules', form({ spec: '', onMessage: 'deploy', creatorId: 2 })), 200);
    assert.equal(sch.view(sch.get(s.id)!).runAs, 2);
  });

  test('web terminal: only sessions of their bot, and a link ends with the person it was made for', async () => {
    const { default: WebSocket } = await import('ws');
    const first = (sid: string, uid: number, k?: string) =>
      new Promise<any>((resolve, reject) => {
        const cookie = mintUserCookie(dash.tokens.current()!, { role: 'admin', userId: uid, bot: 'side' });
        const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/term/${sid}`, { headers: { host: 'dash.example', origin: 'https://dash.example', ...(k ? {} : { cookie: `tgmux_dash=${cookie}` }) } });
        ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', ...(k ? { k } : {}) })));
        ws.on('message', (m: Buffer) => (resolve(JSON.parse(String(m))), ws.terminate()));
        ws.on('error', reject);
      });
    assert.equal((await first(MAIN, 2)).type, 'closed');
    assert.equal((await first(SIDE, 2)).type, 'hello');
    assert.equal((await first(MAIN, 1)).type, 'hello');
    const k = dash.termLink(SIDE, 'write', 2).url.split('#k=')[1];
    assert.equal((await first(SIDE, 2, k)).writable, true);
    const was = [cfg.bots[1].admins, cfg.allowedUsers];
    cfg.bots[1].admins = [1];
    cfg.allowedUsers = [1];
    assert.equal((await first(SIDE, 2, k)).type, 'closed');
    [cfg.bots[1].admins, cfg.allowedUsers] = was;
    // A guest is on no list: the link names them and works until it expires.
    const g = dash.termLink(SIDE, 'read', 77).url.split('#k=')[1];
    const { verifyTermGrant } = await import('../src/dashboard/auth.ts');
    const v: any = verifyTermGrant(dash.tokens.current(), g, SIDE);
    assert.deepEqual([v.ok, v.grant.uid, v.grant.guest], [true, 77, true]);
    assert.equal((await first(SIDE, 77, g)).type, 'hello');
    assert.match(fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join(''), /dashboard\.term_link_guest.*77/);
    assert.equal((verifyTermGrant(dash.tokens.current(), k, SIDE) as any).grant.guest, undefined);
  });
});

describe('lists and logins', () => {
  const keys = crypto.generateKeyPairSync('ed25519');
  const telegramKey = keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const c: any = {
    agents: { a: { command: ['cli', '--api-key', 'k3y', '--token=t0k', 'MY_SECRET=s3c'], description: 'd' } }, defaultAgent: 'a', allowedUsers: [1, 2, 3], admins: [1],
    bots: [{ name: 'main' }, { name: 'side', admins: [2, 5] }, { name: 'third', admins: [5], allowedUsers: [5] }], budgets: { botDaily: { usd: 5 } }, dashboard: { miniApp: { viewers: true } },
  };
  const tokens = c.bots.map((b: any, i: number) => ({ name: b.name, token: `${111 * (i + 1)}:SECRET${i}` }));
  const tg = (bot: string, chatId: number) => ({ chatId, bot });
  const sess = (id: string, bot: string, chatId: number) => ({ id, title: `s-${bot}`, agent: 'a', target: tg(bot, chatId), status: 'busy', updatedAt: 1, cwd: '/secret/dir', attach: 'tmux attach', lastPrompt: 'typed text' });
  const row = (key: string, turns: number) => ({ key, turns, sessions: 1, inputTokens: turns, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  const used: Record<string, number> = { 111: 5, 222: 3, 333: 1 };
  const sch = new Scheduler({ file: path.join(dir, 'lists.json'), tz: 'UTC', deliver: async () => {} });
  for (const [bot, chatId] of [['main', 6], ['side', 5]] as const) sch.add({ target: tg(bot, chatId), spec: 'every 1h', prompt: `prompt-${bot}` });
  const stored: any = {};
  const backend: any = {
    listSessions: () => [sess(MAIN, 'main', 6), sess(SIDE, 'side', 5)],
    listClosed: () => [sess(MAIN.replace(/1$/, '3'), 'main', 6), sess(SIDE.replace(/2$/, '4'), 'side', 5)],
    closeById: async () => true, interruptById: async () => true, terminalOf: () => 'x', isActiveSession: () => true,
    botTokens: () => tokens,
    bots: () => c.bots.map((b: any) => ({ name: b.name, primary: b.name === 'main', online: true, description: `desc-${b.name}` })),
    chats: () => [{ bot: 'main', chatId: 6 }, { bot: 'side', chatId: 5 }, { bot: 'side', chatId: -5 }, { bot: 'side', chatId: 9, scheduleOnly: true }],
    usageBot: (n: string) => tokens.find((x: any) => x.name === n).token.split(':')[0],
    usageSummary: (q: any) => {
      const n = q.bot ? used[q.bot] : 9;
      return { by: q.by, rows: [row('x', n)], total: row('total', n), invalid: 0 };
    },
    insights: { read: () => ['main', 'side'].map((bot) => ({ at: Date.now(), sessionId: 's', bot, agent: 'a', tool: `tool-${bot}`, kind: 'tool', ok: true, ms: 5 })) },
    schedules: dashboardSchedules(sch, { bots: ['main', 'side', 'third'], primaryBot: 'main' }),
  };
  let dash: any;
  let base = '';
  before(async () => {
    const { registerRoutes } = await import('../src/dashboard/routes.ts');
    const { registerGrantRoutes } = await import('../src/access/api.ts');
    const { GrantStore } = await import('../src/access/grants.ts');
    const { registerRoleRoutes } = await import('../src/roles/api.ts');
    const { RoleStore } = await import('../src/roles/store.ts');
    const { registerFeedbackRoutes } = await import('../src/feedback/api.ts');
    const { FeedbackStore } = await import('../src/feedback/store.ts');
    const { registerDispatchRoutes } = await import('../src/dashboard/dispatch-api.ts');
    const { registerGroupRoutes } = await import('../src/group/dashboard.ts');
    const { registerChatSetting, chatSettings } = await import('../src/dashboard/core-api.ts');
    const names = () => ['main', 'side', 'third'];
    const grants = new GrantStore(path.join(dir, 'grants.json'));
    const roles = new RoleStore(path.join(dir, 'roles'));
    const fb = new FeedbackStore(path.join(dir, 'fb'));
    const records: any[] = [];
    for (const [bot, chatId] of [['main', 6], ['side', 5]] as const) {
      grants.grant(bot, chatId, 50, {});
      grants.setChatAll(bot, chatId, true);
      grants.setBlocked(bot, chatId, 60, true, 'test');
      roles.set(bot, undefined, `role-${bot}`, { mode: 'replace', by: 'test' });
      fb.add({ t: 'rate', at: Date.now(), bot, chatId, sessionId: 's', messageId: chatId, semantic: 'positive' } as any);
      records.push({ id: bot, at: 1, target: tg(bot, chatId), text: `task-${bot}`, by: 'x' });
    }
    fs.writeFileSync(path.join(dir, 'dispatch.json'), JSON.stringify(records));
    registerGrantRoutes(c, grants, names);
    registerRoleRoutes(roles, names);
    registerFeedbackRoutes(fb);
    registerDispatchRoutes({ file: path.join(dir, 'dispatch.json'), bots: backend.bots, chats: backend.chats, sessions: backend.listSessions, deliver: async () => ({}) });
    registerGroupRoutes({ formInfo: () => ({ bots: names().map((name) => ({ name, online: true })), backend: 'topic', loggedIn: false }) } as any, c, () => []);
    // Packages that know nothing of bots: stand-ins with the shapes of src/api, src/whiteboard and src/chatcmd.
    registerRoutes('/api/headless', [{ method: 'GET', path: '/sessions', handler: () => ({ ok: true, sessions: [{ bot: 'main' }, { bot: 'side' }] }) }]);
    registerRoutes('/api/whiteboards', [
      { method: 'GET', path: '', handler: () => ({ enabled: true, boards: [-5, 5, 6, 9].map((chatId) => ({ id: `w${chatId}`, chatId })) }) },
      { method: 'GET', path: '/:id', handler: (x: any) => ({ id: x.params.id, chatId: Number(x.params.id.slice(1)), content: 'text' }) },
    ]);
    registerRoutes('/api/projects', [{ method: 'GET', path: '', handler: () => ({ projects: [{ chatId: -5 }, { chatId: 5 }, { chatId: 6 }] }) }]);
    registerRoutes('/api/hooks', [{ method: 'GET', path: '', handler: () => ({ hooks: [{ target: 'notify --token abc123 x' }, { target: 'https://h.example/x?api_key=abc123' }] }) }]);
    if (!chatSettings().some((p) => p.key === 'contextSharing')) registerChatSetting({ key: 'contextSharing', label: 'x', type: 'bool', global: true, get: () => true, set: (_b, _c, v) => void (stored.shared = v) });
    registerChatSetting({ key: 'own', label: 'own', type: 'bool', get: () => true, set: (_b, _c, v) => void (stored.own = v) });
    dash = new Dashboard(c, backend, { enabled: true, host: '127.0.0.1', port: 0, termLinkMinutes: 1, tokenFile: path.join(dir, 'tok2'), publicUrl: 'https://dash.example' }, undefined, { telegramKey });
    base = `http://127.0.0.1:${await dash.start()}`;
  });
  after(() => dash.close());

  const cookieOf = (uid: number, role = 'admin') => (uid ? mintUserCookie(dash.tokens.current()!, { role: role as any, userId: uid, bot: 'side' }) : mintSessionCookie(dash.tokens.current()!));
  const get = async (uid: number, p: string, role?: string): Promise<any> => {
    const r = await fetch(base + p, { headers: { host: 'dash.example', cookie: `tgmux_dash=${cookieOf(uid, role)}` } });
    return r.ok ? r.json() : r.status;
  };
  const post = async (uid: number, p: string, body: unknown) => {
    const cookie = cookieOf(uid);
    const r = await fetch(base + p, { method: 'POST', headers: { host: 'dash.example', origin: 'https://dash.example', cookie: `tgmux_dash=${cookie}`, 'x-tgmux-csrf': csrfFor(dash.tokens.current(), cookie), 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return r.status;
  };
  const botsIn = (list: any[]) => list.map((x) => x.bot ?? x.target?.bot ?? x.name ?? x.scope?.bot);

  test('an admin of one bot gets the entries of that bot only', async () => {
    const lists: [string, (r: any) => any[]][] = [
      ['/api/sessions', (r) => r.sessions], ['/api/sessions/closed', (r) => r.sessions], ['/api/sessions/board', (r) => [...r.sessions, ...r.closed]], ['/api/headless/sessions', (r) => r.sessions],
      ['/api/schedules', (r) => r.schedules], ['/api/chats', (r) => r.chats], ['/api/bots', (r) => r.bots], ['/api/overview', (r) => [...r.bots, ...r.running]],
      ['/api/grants', (r) => [...r.grants, ...r.chatAll, ...r.blocked]], ['/api/roles', (r) => r.roles], ['/api/dispatch', (r) => [...r.bots, ...r.records]], ['/api/feedback', (r) => r.recent], ['/api/group-create', (r) => r.bots],
    ];
    for (const [p, pick] of lists) {
      assert.deepEqual([...new Set(botsIn(pick(await get(2, p))))], ['side'], p);
      for (const uid of [0, 1]) assert.ok(botsIn(pick(await get(uid, p))).includes('main'), `${p} ${uid}`);
    }
    assert.deepEqual((await get(2, '/api/sessions/board')).bots, ['side']);
    assert.deepEqual((await get(2, '/api/schedules')).meta.bots, ['side']);
    assert.deepEqual((await get(2, '/api/chats')).chats.map((x: any) => x.chatId).sort(), [-5, 5]);
    const o = await get(2, '/api/overview');
    assert.deepEqual([o.counts.active, o.schedules.enabled, o.usageToday.turns, o.budgets], [1, 1, 3, undefined]);
    assert.ok((await get(1, '/api/overview')).budgets);
    assert.doesNotMatch(JSON.stringify(await get(2, '/api/insights')), /tool-main/);
    assert.match(JSON.stringify(await get(1, '/api/insights')), /tool-main/);
    assert.deepEqual((await get(2, '/api/projects')).projects, [{ chatId: -5 }]);
    assert.deepEqual((await get(2, '/api/whiteboards')).boards.map((b: any) => b.chatId), [-5]); // 5: a private chat, 9: only a schedule names it
    assert.deepEqual([await get(2, '/api/whiteboards/w6'), await get(2, '/api/whiteboards/w9'), (await get(2, '/api/whiteboards/w-5')).content, (await get(1, '/api/whiteboards/w6')).content], [403, 403, 'text', 'text']);
    // An admin of two bots gets both.
    assert.deepEqual(botsIn((await get(5, '/api/bots')).bots), ['side', 'third']);
  });

  test('usage counts their bots only, and is refused when the ledger cannot tell them apart', async () => {
    assert.deepEqual([(await get(2, '/api/usage?by=agent')).total.turns, (await get(5, '/api/usage?by=agent')).rows[0].turns, (await get(1, '/api/usage?by=agent')).total.turns], [3, 4, 9]);
    const fn = backend.usageBot;
    delete backend.usageBot;
    assert.deepEqual([await get(2, '/api/usage?by=agent'), (await get(1, '/api/usage?by=agent')).total.turns], [403, 9]);
    backend.usageBot = fn;
  });

  test('settings: own bot, no global lists; agents: names, no command lines', async () => {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(c));
    const s = await get(2, '/api/settings');
    assert.deepEqual([s.values.global, Object.keys(s.values.bots), s.fields.every((f: any) => f.path.startsWith('bots.'))], [{}, ['side'], true]);
    assert.deepEqual((await get(1, '/api/settings')).values.global.admins, [1]);
    assert.deepEqual((await get(2, '/api/agents')).agents, [{ id: 'a', description: 'd' }]);
    for (const uid of [0, 1]) {
      const { command } = (await get(uid, '/api/agents')).agents[0];
      assert.match(command, /^cli --api-key /);
      assert.doesNotMatch(command, /k3y|t0k|s3c/);
    }
    assert.doesNotMatch(JSON.stringify(await get(0, '/api/hooks')), /abc123/);
    for (const p of ['/api/config', '/api/logs', '/api/hooks']) assert.equal(await get(2, p), 403, p);
  });

  test('a setting for every bot in the chat needs a global admin', async () => {
    assert.equal(await post(2, '/api/chats/side/5/settings', { own: false, contextSharing: false }), 403);
    assert.deepEqual(stored, {}); // refused as a whole
    assert.equal(await post(2, '/api/chats/side/5/settings', { own: false }), 200);
    assert.equal(await post(1, '/api/chats/side/5/settings', { contextSharing: false }), 200);
    assert.deepEqual(stored, { own: false, shared: false });
  });

  test('steward settings belong to the owner', async () => {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(c));
    const patch = (uid: number) => post(uid, '/api/settings/patch', { ops: [{ path: 'steward.chatId', value: 5 }] });
    assert.deepEqual([await patch(1), await patch(0)], [403, 200]);
  });

  test('viewers: bots they may use, no paths, no prompts', async () => {
    // 5 may use side (admin) and third; 3 is on the global list, which third does not use.
    c.bots[1].allowedUsers = [4];
    for (const p of ['/api/sessions', '/api/sessions/closed', '/api/sessions/board']) {
      const r = await get(3, p, 'viewer');
      const all = [...r.sessions, ...(r.closed ?? [])];
      assert.deepEqual([...new Set(botsIn(all))], ['main'], p);
      assert.ok(all.every((s) => s.cwd === '' && !s.attach && !s.lastPrompt), p);
    }
    const s = await get(3, '/api/schedules', 'viewer');
    assert.deepEqual(botsIn(s.schedules), ['main']);
    assert.doesNotMatch(JSON.stringify(s), /prompt-/);
    const id = (bot: string) => sch.all().find((x: any) => x.target.bot === bot)!.id;
    assert.deepEqual([(await get(3, `/api/schedules/${id('main')}/runs`, 'viewer')).runs, await get(3, `/api/schedules/${id('side')}/runs`, 'viewer')], [[], 403]);
    assert.deepEqual([(await get(3, '/api/usage?by=agent', 'viewer')).total.turns, botsIn((await get(3, '/api/bots', 'viewer')).bots)], [5, ['main']]);
    delete c.bots[1].allowedUsers;
  });

  // ---- logins
  const initData = (bot: string, uid: number, sign?: crypto.KeyObject) => {
    const token = tokens.find((x: any) => x.name === bot).token;
    const f: Record<string, string> = { auth_date: String(Math.floor(Date.now() / 1000)), query_id: crypto.randomUUID(), user: JSON.stringify({ id: uid }) };
    const lines = () => Object.keys(f).sort().map((k) => `${k}=${f[k]}`).join('\n');
    if (sign) f.signature = crypto.sign(null, Buffer.from(`${token.split(':')[0]}:WebAppData\n${lines()}`), sign).toString('base64url');
    f.hash = crypto.createHmac('sha256', crypto.createHmac('sha256', 'WebAppData').update(token).digest()).update(lines()).digest('hex');
    return new URLSearchParams(f).toString();
  };
  const appLogin = async (data: string, from = '203.0.113.1') => {
    const r = await fetch(`${base}/api/auth/telegram`, { method: 'POST', headers: { host: 'dash.example', origin: 'https://dash.example', 'content-type': 'application/json', 'x-forwarded-for': from }, body: JSON.stringify({ initData: data }) });
    return [r.status, (await r.json()) as any] as const;
  };

  test('a login through another bot needs the signature of Telegram for whoever manages more than that bot', async () => {
    assert.equal((await appLogin(initData('main', 1)))[0], 200);
    const [status, body] = await appLogin(initData('side', 1));
    assert.equal(status, 403);
    assert.match(body.error, /main/);
    assert.equal((await appLogin(initData('side', 1, crypto.generateKeyPairSync('ed25519').privateKey)))[0], 403); // self-signed
    assert.equal((await appLogin(initData('side', 1, keys.privateKey)))[0], 200);
    assert.equal((await appLogin(initData('side', 2)))[0], 200); // manages side only
    assert.equal((await appLogin(initData('side', 5)))[0], 403); // side and third
    assert.equal((await appLogin(initData('side', 5, keys.privateKey)))[0], 200);
  });

  test('the signature of Telegram covers the bot and every field', async () => {
    const { verifySignature } = await import('../src/dashboard/miniapp.ts');
    const { hash: _h, ...f } = Object.fromEntries(new URLSearchParams(initData('side', 1, keys.privateKey)));
    assert.equal(verifySignature(f, '222', telegramKey), true);
    assert.deepEqual([verifySignature(f, '111', telegramKey), verifySignature({ ...f, user: '{"id":2}' }, '222', telegramKey), verifySignature(f, '222'), verifySignature({ ...f, signature: '' }, '222', telegramKey), verifySignature(f, '222', 'zz')], [false, false, false, false, false]);
  });

  test('login limiter: the right token always gets in, others are counted by address', async () => {
    const login = async (tok: string, from: string) => (await fetch(`${base}/?token=${tok}`, { redirect: 'manual', headers: { host: 'dash.example', 'x-forwarded-for': from } })).status;
    let last = 0;
    for (let i = 0; i < 30 && last !== 429; i++) last = await login('wrong', '198.51.100.1');
    assert.equal(last, 429);
    assert.notEqual(await login('wrong', '198.51.100.2'), 429);
    assert.ok((await login(dash.tokens.current(), '198.51.100.1')) < 400);
    let app = 0;
    for (let i = 0; i < 30 && app !== 429; i++) [app] = await appLogin('hash=x', '198.51.100.1');
    assert.equal(app, 429);
    assert.equal((await appLogin(initData('main', 1), '198.51.100.2'))[0], 200);
  });
});

test('redact: secrets in command lines and addresses', async () => {
  const { redactArgs, redactText } = await import('../src/dashboard/redact.ts');
  assert.deepEqual(redactArgs(['x', '--api-key', 'a b', '--token=c', 'DB_PASSWORD=d e', '--model', 'opus']), ['x', '--api-key', '••••••', '--token=••••••', 'DB_PASSWORD=••••••', '--model', 'opus']);
  assert.equal(redactText('run --model opus /opt/auth/x.js'), 'run --model opus /opt/auth/x.js');
  for (const s of ['x --api-key abc123', 'API_TOKEN=abc123 x', 'curl -H "Authorization: Bearer abc123" h', 'https://u:abc123@h/x', 'https://h/x?access_key=abc123']) assert.doesNotMatch(redactText(s), /abc123/, s);
});

test('assistant mode counts as a sandbox', () => {
  const c: any = { agents: { a: { command: ['x'] }, b: { command: ['x'], sandbox: true } }, bots: [{ name: 'main' }, { name: 'help', assistantMode: true }] };
  assert.deepEqual([runsSandboxed(c, 'a', 'main'), runsSandboxed(c, 'a', 'help'), runsSandboxed(c, 'b', 'main')], [false, true, true]);
});

test('the revision after a change includes what listeners wrote', async () => {
  const file = path.join(dir, 'rev.json');
  fs.writeFileSync(file, JSON.stringify({ allowedUsers: [1, 3], admins: [1, 3], agents: { a: { command: ['x'] } }, defaultAgent: 'a' }));
  const on = () => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), touched: true }));
  accessEvents.once('admins', on);
  const live: any = { allowedUsers: [1, 3], admins: [1, 3], agents: {} };
  const r = applyConfigPatch({ ops: [{ path: 'admins', value: [1] }, { path: 'allowedUsers', value: [1, 4] }] }, { file, live });
  assert.equal(r.rev, readRawConfig(file).rev);
  assert.deepEqual([live.allowedUsers, live.admins], [[1, 4], [1]]);
  // Swapping the only user of a bot's own list must not fall back to the global list.
  fs.writeFileSync(file, JSON.stringify({ allowedUsers: [1, 8], admins: [1], agents: { a: { command: ['x'] } }, defaultAgent: 'a', bots: [{ name: 'main' }, { name: 'side', allowedUsers: [3] }] }));
  const l2: any = JSON.parse(fs.readFileSync(file, 'utf8'));
  applyConfigPatch({ ops: [{ path: 'bots.side.allowedUsers', value: [4] }] }, { file, live: l2 });
  assert.deepEqual(l2.bots[1].allowedUsers, [4]);
});
