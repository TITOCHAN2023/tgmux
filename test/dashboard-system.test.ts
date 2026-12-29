import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

process.env.TGMUX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-sys-'));
const { parseCommits, registerSystemRoutes } = await import('../src/dashboard/system-api.ts');
const { routes } = await import('../src/dashboard/routes.ts');
const { RouteRegistry } = await import('../src/dashboard/routes.ts');
const { registerCoreRoutes } = await import('../src/dashboard/core-api.ts');

const call = async (reg: any, method: string, url: string, body: any = {}) => {
  const hit = reg.match(method, url);
  assert.ok(hit && hit !== 'method', `${method} ${url}`);
  return hit.def.handler({ params: hit.params, body, url: new URL(`http://x${url}`), who: { role: 'owner' }, remote: '127.0.0.1', req: {} } as any);
};

test('commit titles: a merged pull request shows its own title', () => {
  assert.deepEqual(parseCommits('Merge pull request #7 from a/b\x1fAdd charts\n\x1e\nFix a typo\x1f\x1e'), ['Add charts', 'Fix a typo']);
  assert.deepEqual(parseCommits(''), []);
});

test('/api/system: version, what is new upstream, update and restart run outside the daemon', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-sysrepo-'));
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'pipe' });
  const up = path.join(dir, 'up');
  fs.mkdirSync(up);
  git(up, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(up, 'package.json'), '{"version":"9.8.7"}');
  git(up, 'add', '-A');
  git(up, 'commit', '-qm', 'first');
  const root = path.join(dir, 'app');
  execFileSync('git', ['clone', '-q', up, root]);
  git(up, 'commit', '-q', '--allow-empty', '-m', 'second');

  const ran: string[][] = [];
  registerSystemRoutes({ root, busy: () => 2, run: (a) => void ran.push(a) });
  const s = await call(routes, 'GET', '/api/system');
  assert.equal(s.version, '9.8.7');
  assert.match(s.commit, /^[0-9a-f]{7,}$/);
  assert.equal(s.busy, 2);
  assert.equal(s.auto, false);
  assert.deepEqual(await call(routes, 'POST', '/api/system/check'), { commits: ['second'] });
  assert.deepEqual(await call(routes, 'POST', '/api/system/auto', { on: true }), { auto: true });
  await call(routes, 'POST', '/api/system/update');
  await call(routes, 'POST', '/api/system/restart');
  assert.deepEqual(ran, [['update', '--when-idle', '--idle', '1m'], ['restart']]);
  assert.deepEqual(await call(routes, 'POST', '/api/system/cancel'), { cancelled: false });
  for (const p of ['', '/check', '/update', '/restart', '/auto']) assert.equal((routes.match(p ? 'POST' : 'GET', `/api/system${p}`) as any).def.role, undefined, 'admins only (the default)');
});

test('sessions: rename and start from the dashboard', async () => {
  const reg = new RouteRegistry();
  const id = '11111111-1111-4111-8111-111111111111';
  const open = { id, title: 'old', agent: 'claude', status: 'idle', target: { bot: 'main', chatId: -5 }, cwd: '/', updatedAt: 1 };
  const did: any[] = [];
  registerCoreRoutes(reg, {
    cfg: { agents: {} },
    backend: {
      listSessions: () => [open],
      isActiveSession: (x: string) => x === id,
      chats: () => [{ bot: 'main', chatId: -5 }, { bot: 'main', chatId: -6 }],
      renameById: async (x: string, title: string) => (did.push(['rename', x, title]), ''),
      startSession: async (to: any, text: string) => (did.push(['start', to.chatId, text]), { sessionId: 'new' }),
    },
  } as any);
  assert.deepEqual(await call(reg, 'POST', `/api/sessions/${id}/rename`, { title: '  new \n name ' }), { title: 'new name' });
  await assert.rejects(call(reg, 'POST', `/api/sessions/${id}/rename`, { title: ' ' }), { status: 400 });
  assert.deepEqual(await call(reg, 'POST', '/api/sessions/start', { bot: 'main', chatId: -6, text: ' go ' }), { sessionId: 'new' });
  await assert.rejects(call(reg, 'POST', '/api/sessions/start', { bot: 'main', chatId: -5, text: 'go' }), { status: 409 });
  await assert.rejects(call(reg, 'POST', '/api/sessions/start', { bot: 'main', chatId: -7, text: 'go' }), { status: 404 }, 'only chats tgmux knows');
  assert.deepEqual(did, [['rename', id, 'new name'], ['start', -6, 'go']]);
});
