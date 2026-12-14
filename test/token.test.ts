import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// config.ts reads TGMUX_HOME at import time; node --test runs each file in its own process.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-tok-'));
process.env.TGMUX_HOME = home;
delete process.env.TGMUX_BOT_TOKEN;
delete process.env.TGMUX_MASTER_KEY;
const cfg = await import('../src/config.ts');

test('legacy plain token file is migrated into the encrypted store and deleted', () => {
  fs.writeFileSync(path.join(home, 'token'), '111:legacy\n', { mode: 0o600 });
  assert.equal(cfg.loadToken(), '111:legacy');
  assert.ok(!fs.existsSync(path.join(home, 'token')));
  assert.ok(!fs.readFileSync(path.join(home, 'secrets.json'), 'utf8').includes('legacy'));
  assert.equal(cfg.loadToken(), '111:legacy');
  const audit = fs.readdirSync(path.join(home, 'audit')).map((f) => fs.readFileSync(path.join(home, 'audit', f), 'utf8')).join('');
  assert.match(audit, /secret\.migrate/);
  assert.ok(!audit.includes('111:legacy'));
});

test('insecure legacy token file is refused', () => {
  fs.writeFileSync(path.join(home, 'token'), '222:x\n', { mode: 0o644 });
  fs.chmodSync(path.join(home, 'token'), 0o644);
  assert.throws(() => cfg.loadToken(), /chmod 600/);
  fs.unlinkSync(path.join(home, 'token'));
});

test('storeBotToken overwrites; env override wins', () => {
  cfg.storeBotToken('333:new');
  assert.equal(cfg.loadToken(), '333:new');
  assert.ok(cfg.hasBotToken());
  process.env.TGMUX_BOT_TOKEN = '444:env';
  assert.equal(cfg.loadToken(), '444:env');
  delete process.env.TGMUX_BOT_TOKEN;
});
