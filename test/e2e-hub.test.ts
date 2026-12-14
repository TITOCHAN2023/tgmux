/**
 * End to end: two real daemons with the same bot and `hub.primary` against one hub and one fake
 * Telegram. Only the lease holder polls; the standby takes over when the primary stops.
 * See test/fixtures/e2e.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createHubServer } from '../src/hub/server.ts';
import { E2E, waitFor } from './fixtures/e2e.ts';

const a = new E2E('hubA');
const b = new E2E('hubB');
let hub: http.Server | undefined;
after(async () => {
  await b.stop();
  hub?.close();
  await a.close(); // also stops the shared fake Telegram
  await b.close();
});

test('primary / standby: one poller per bot, takeover when the primary stops', async () => {
  const h = createHubServer({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-e2e-hub-')), port: 0, watchMs: 0 });
  hub = h.server;
  const port = await new Promise<number>((r) => h.server.listen(0, '127.0.0.1', () => r((h.server.address() as any).port)));
  const { token } = h.tokens.create('nodes', { bots: ['*'], chats: ['*'], read: true, write: true });
  const hubCfg = (holder: string) => ({ hub: { url: `http://127.0.0.1:${port}`, roster: false, primary: { enabled: true, ttlSeconds: 6, holder } } });

  await a.start({ config: hubCfg('box-a'), env: { TGMUX_HUB_TOKEN: token } });
  assert.match(a.out, /hub lease: primary for bot 111111 \(holder box-a, epoch 1\)/);
  a.say('echo from-a');
  await a.waitMsg(/from-a/);

  // The standby: same fake Telegram and bot, its own home.
  b.tg = a.tg;
  b.bot = a.bot;
  const cfg = JSON.parse(fs.readFileSync(path.join(a.home, 'config.json'), 'utf8'));
  fs.writeFileSync(path.join(b.home, 'config.json'), JSON.stringify({ ...cfg, defaultCwd: b.work, dashboard: { host: '127.0.0.1', port: a.dashPort + 1 }, ...hubCfg('box-b') }), { mode: 0o600 });
  (b as any).opts = { env: { TGMUX_HUB_TOKEN: token } };
  const started = b.spawn(); // resolves once b polls
  await waitFor(() => /telegram: standby \(bot 111111 is polled by box-a/.test(b.out), 20000, 'standby logged');
  assert.doesNotMatch(b.out, /telegram: polling/);

  const [code] = await a.stop();
  assert.equal(code, 0);
  await started;
  assert.match(b.out, /hub lease: primary for bot 111111 \(holder box-b, epoch 2\)/);
  b.say('echo from-b');
  await b.waitMsg(/from-b/);
  const st: any = h.status();
  assert.equal(st.leases[0].holder, 'box-b');
  assert.equal(st.leases[0].active, true);
});
