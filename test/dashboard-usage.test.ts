import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Dashboard, type DashboardBackend } from '../src/dashboard/server.ts';
import { summarize, UsageLedger } from '../src/usage/ledger.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-dash-usage-'));
const tokenFile = path.join(tmp, 'dashboard-token');
const ledger = new UsageLedger(path.join(tmp, 'usage'));
ledger.turn({ bot: 'b', sessionId: 's', agent: 'claude', chatId: 1 }, undefined, { inputTokens: 10, outputTokens: 3 });
const seen: any[] = [];
const backend: DashboardBackend = {
  listSessions: () => [],
  closeById: async () => false,
  interruptById: async () => false,
  terminalOf: () => undefined,
  isActiveSession: () => false,
  usageSummary: (q) => (seen.push(q), summarize(ledger.read(q).records, q.by, q)),
};
let dash: Dashboard;
let base: string;
before(async () => {
  dash = new Dashboard({ agents: {}, defaultAgent: 'x' } as any, backend, { enabled: true, host: '127.0.0.1', port: 0, termLinkMinutes: 1, tokenFile });
  base = `http://127.0.0.1:${await dash.start()}`;
});
after(() => dash.close());

test('GET /api/usage needs login and returns the ledger summary', async () => {
  assert.equal((await fetch(`${base}/api/usage`)).status, 401);
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  const r = await fetch(`${base}/?token=${token}`, { redirect: 'manual' });
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  const ok = await fetch(`${base}/api/usage?since=1d&by=agent`, { headers: { cookie } });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.rows[0].key, 'claude');
  assert.equal(body.total.inputTokens, 10);
  assert.equal(seen[0].by, 'agent');
  assert.ok(Date.now() - seen[0].since >= 86400_000 - 5000);
  assert.equal((await fetch(`${base}/api/usage?by=evil`, { headers: { cookie } })).status, 400);
  assert.equal((await fetch(`${base}/api/usage?since=bogus`, { headers: { cookie } })).status, 400);
  assert.equal((await fetch(`${base}/api/usage?since=400d`, { headers: { cookie } })).status, 400);
});
