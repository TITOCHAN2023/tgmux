/** End to end: two daemons with different bots in one group hand work over through the hub. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHubServer } from '../src/hub/server.ts';
import { E2E, freePort, waitFor } from './fixtures/e2e.ts';

const a = new E2E('machA');
const b = new E2E('machB');
let hub: http.Server | undefined;
after(async () => {
  await b.stop();
  hub?.closeAllConnections();
  hub?.close();
  await a.close();
  await b.close();
});

test('tgmux handoff reaches a bot that runs on another machine', async () => {
  const h = createHubServer({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-e2e-hub-')), port: 0, watchMs: 0 });
  hub = h.server;
  const port = await new Promise<number>((r) => h.server.listen(0, '127.0.0.1', () => r((h.server.address() as any).port)));
  const { token } = h.tokens.create('nodes', { bots: ['*'], chats: ['*'], read: true, write: true });
  const hubCfg = (machineName: string) => ({ hub: { url: `http://127.0.0.1:${port}`, machineName, acceptHandoffs: true } });
  await a.start({ config: hubCfg('box-a'), env: { TGMUX_HUB_TOKEN: token } });
  b.tg = a.tg;
  b.bot = a.tg.addBot('444444:DDDD', 'farbot');
  const cfg = JSON.parse(fs.readFileSync(path.join(a.home, 'config.json'), 'utf8'));
  b.useConfig({ ...cfg, defaultCwd: b.work, dashboard: { host: '127.0.0.1', port: await freePort() }, ...hubCfg('box-b') });
  (b as any).opts = { env: { TGMUX_HUB_TOKEN: token } };
  await b.spawn();
  await waitFor(() => h.roster.list(() => true).filter((x) => x.acceptsHandoff).length === 2, 15000, 'both bots registered');
  const chat = -1001234500000;
  a.say('/new', { chat });
  a.say('@mainbot echo hi', { chat });
  await a.waitMsg(/hi/, { chat });
  const rec = Object.values(a.state().sessions ?? {}).find((s: any) => s.target.chatId === chat) as any;
  assert.ok(rec, 'a session in the group');
  // Not a.cli(): it blocks this process, and with it the hub.
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts');
  const p = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), src, 'handoff', '@farbot', 'echo', 'taken-over'], { env: { ...a.env(), TGMUX_SESSION: rec.id, TGMUX_SECRET: rec.secret } });
  let err = '';
  p.stderr.on('data', (d) => (err += d));
  const code = await new Promise((r) => p.on('close', r));
  assert.equal(code, 0, err);
  await a.waitMsg(/farbot[\s\S]*taken-over/, { chat });
  await b.waitMsg(/taken-over/, { chat, timeout: 30000 });
});
