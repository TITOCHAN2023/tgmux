import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setAuditDir } from '../src/audit.ts';
import { Dashboard, type DashboardBackend } from '../src/dashboard/server.ts';
import { dashboardSchedules } from '../src/schedule/index.ts';
import { Scheduler } from '../src/schedule/scheduler.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-dsched-'));
setAuditDir(dir);
const fired: string[] = [];
const sch = new Scheduler({ file: path.join(dir, 'schedules.json'), tz: 'UTC', deliver: async (s) => void fired.push(s.id) });
const s1 = sch.add({ target: { chatId: 1, bot: 'main' }, spec: 'every 1h', prompt: 'hello' });

const backend: DashboardBackend = {
  listSessions: () => [],
  closeById: async () => false,
  interruptById: async () => false,
  terminalOf: () => undefined,
  isActiveSession: () => false,
  schedules: dashboardSchedules(sch),
};

let dash: Dashboard;
let base: string;
before(async () => {
  dash = new Dashboard({ agents: {}, defaultAgent: 'x', allowedUsers: [] } as any, backend, { enabled: true, host: '127.0.0.1', port: 0, termLinkMinutes: 1, tokenFile: path.join(dir, 'tok') });
  base = `http://127.0.0.1:${await dash.start()}`;
});
after(() => dash.close());

async function login() {
  const token = fs.readFileSync(path.join(dir, 'tok'), 'utf8').trim();
  const r = await fetch(`${base}/?token=${token}`, { redirect: 'manual' });
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  const me = await (await fetch(`${base}/api/me`, { headers: { cookie } })).json();
  return { cookie, csrf: me.csrf as string };
}

test('schedules API: auth, list, pause/resume/run/remove with CSRF', async () => {
  assert.equal((await fetch(`${base}/api/schedules`)).status, 401);
  const { cookie, csrf } = await login();
  const list = await (await fetch(`${base}/api/schedules`, { headers: { cookie } })).json();
  assert.equal(list.tz, 'UTC');
  assert.equal(list.schedules[0].id, s1.id);
  const post = (p: string, h: Record<string, string> = { origin: base, 'x-tgmux-csrf': csrf }) => fetch(`${base}${p}`, { method: 'POST', headers: { cookie, ...h } });
  assert.equal((await post(`/api/schedules/${s1.id}/pause`, { origin: base, 'x-tgmux-csrf': 'bad' })).status, 403);
  assert.equal((await post(`/api/schedules/${s1.id}/pause`, { origin: 'http://evil.example', 'x-tgmux-csrf': csrf })).status, 403);
  assert.equal((await post(`/api/schedules/${s1.id}/pause`)).status, 200);
  assert.equal(sch.get(s1.id)!.enabled, false);
  const r = await post(`/api/schedules/${s1.id}/run`);
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /暫停/);
  assert.equal((await post(`/api/schedules/${s1.id}/resume`)).status, 200);
  assert.equal((await post(`/api/schedules/${s1.id}/run`)).status, 200);
  assert.deepEqual(fired, [s1.id]);
  assert.equal((await post(`/api/schedules/deadbeef/remove`)).status, 404);
  assert.equal((await post(`/api/schedules/${s1.id}/remove`)).status, 200);
  assert.equal(sch.all().length, 0);
});
