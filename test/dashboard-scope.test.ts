// Admins of a single bot in the dashboard: they act on their own bot only, and no Telegram login gets a shell on the host.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

process.env.TGMUX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-scope-'));
const dir = process.env.TGMUX_HOME;
const { setAuditDir } = await import('../src/audit.ts');
const { Dashboard } = await import('../src/dashboard/server.ts');
const { mintUserCookie, mintSessionCookie, csrfFor } = await import('../src/dashboard/auth.ts');
const { botsOf, inScope } = await import('../src/dashboard/scope.ts');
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
  const look = { session: (id: string) => ({ [MAIN]: 'main', [SIDE]: 'side' })[id], schedule: (id: string) => (id === 'aaaaaaaa' ? 'main' : id === 'bbbbbbbb' ? 'side' : undefined), request: (t: string) => (t === 'k' ? 'side' : undefined), decision: (t: string) => (t === 'd' ? 'side' : undefined) };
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
});

describe('over HTTP', () => {
  const sch = new Scheduler({ file: path.join(dir, 's.json'), tz: 'UTC', deliver: async () => {}, precondition: async () => ({ ok: true, code: 0, output: 'host output' }) as any });
  const mine = sch.add({ target: { chatId: 5, bot: 'side' }, spec: 'every 1h', prompt: 'p' });
  const other = sch.add({ target: { chatId: 6, bot: 'main' }, spec: 'every 1h', prompt: 'p', precondition: 'true' });
  const calls: string[] = [];
  const rows = [{ id: MAIN, target: { chatId: 6, bot: 'main' } }, { id: SIDE, target: { chatId: 5, bot: 'side' } }] as any[];
  const backend: any = { listSessions: () => rows, closeById: async (id: string) => (calls.push(id), true), interruptById: async () => true, terminalOf: () => 'x', isActiveSession: () => true, botTokens: () => [], schedules: dashboardSchedules(sch, { bots: ['main', 'side'], primaryBot: 'main' }) };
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
  });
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
