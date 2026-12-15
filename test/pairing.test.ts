import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// paths are resolved at import time, so point TGMUX_HOME at a temp dir first.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-pair-'));
process.env.TGMUX_HOME = home;
const P = await import('../src/pairing.ts');
const { paths } = await import('../src/config.ts');

const readCfg = () => JSON.parse(fs.readFileSync(paths.config, 'utf8'));

test('code is stored hashed with 0600 and is one-time', () => {
  const { code } = P.mintPairingCode();
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
  const raw = fs.readFileSync(P.pairingFile(), 'utf8');
  assert.ok(!raw.includes(code));
  assert.equal(fs.statSync(P.pairingFile()).mode & 0o777, 0o600);

  fs.writeFileSync(paths.config, JSON.stringify({ defaultCwd: '~/x', custom: 1 }));
  const lim = new P.PairLimiter();
  const r = P.handlePairMessage(`/pair ${P.formatCode(code).toLowerCase()}`, 111, lim);
  assert.equal(r?.paired, true);
  const cfg = readCfg();
  assert.deepEqual(cfg.allowedUsers, [111]);
  assert.deepEqual(cfg.admins, [111]);
  assert.equal(cfg.custom, 1); // other fields kept
  assert.equal(cfg.defaultCwd, '~/x');
  assert.equal(fs.statSync(paths.config).mode & 0o777, 0o600);
  // consumed
  assert.equal(P.redeemPairingCode(222, code, lim).ok, false);
});

test('second paired user is not admin', () => {
  const { code } = P.mintPairingCode();
  const r = P.redeemPairingCode(333, code, new P.PairLimiter());
  assert.deepEqual(r, { ok: true, admin: false });
  assert.deepEqual(readCfg().allowedUsers, [111, 333]);
  assert.deepEqual(readCfg().admins, [111]);
});

test('expired code is refused and removed', () => {
  const { code } = P.mintPairingCode(1000, 60_000);
  const r = P.redeemPairingCode(444, code, new P.PairLimiter(), 1000 + 60_001);
  assert.deepEqual(r, { ok: false, reason: 'expired' });
  assert.equal(fs.existsSync(P.pairingFile()), false);
});

test('per-user rate limit blocks even the right code', () => {
  const { code } = P.mintPairingCode();
  const lim = new P.PairLimiter(3, 60_000);
  const now = Date.now();
  for (let i = 0; i < 3; i++) assert.equal((P.redeemPairingCode(555, 'WRONGWRO', lim, now) as any).reason, 'wrong');
  const r = P.redeemPairingCode(555, code, lim, now + 1);
  assert.equal(r.ok, false);
  assert.equal((r as any).reason, 'rate-limited');
  // window passes -> allowed again
  assert.equal(P.redeemPairingCode(555, code, lim, now + 60_001).ok, true);
});

test('code is burned after too many wrong attempts overall', () => {
  P.mintPairingCode();
  const lim = new P.PairLimiter(100, 60_000);
  let last: any;
  for (let i = 0; i < P.CODE_MAX_FAILS; i++) last = P.redeemPairingCode(1000 + i, 'AAAAAAAA', lim);
  assert.equal(last.reason, 'burned');
  assert.equal(fs.existsSync(P.pairingFile()), false);
});

test('handlePairMessage ignores other text and explains usage', () => {
  const lim = new P.PairLimiter();
  assert.equal(P.handlePairMessage('hello', 1, lim), undefined);
  assert.equal(P.handlePairMessage('/pairing x', 1, lim), undefined);
  assert.match(P.handlePairMessage('/pair', 1, lim)!.reply, /請傳配對碼/);
  // The message after a bare /pair is taken as the code (once).
  assert.match(P.handlePairMessage('ZZZZ-ZZZZ', 1, lim)!.reply, /沒有有效/);
  assert.equal(P.handlePairMessage('ZZZZ-ZZZZ', 1, lim), undefined);
  // Another user's bare /pair does not arm it for user 1; long text is never a code.
  P.handlePairMessage('/pair', 2, lim);
  assert.equal(P.handlePairMessage('ZZZZ-ZZZZ', 1, lim), undefined);
  P.handlePairMessage('/pair', 1, lim);
  assert.equal(P.handlePairMessage('please let me in, I am the owner of this bot', 1, lim), undefined);
  assert.match(P.handlePairMessage('/pair@my_bot ZZZZZZZZ', 1, lim)!.reply, /沒有有效/);
});

test('pairing through a bot with its own non-empty allowedUsers / admins writes that bot\'s lists, not the global ones', () => {
  fs.writeFileSync(paths.config, JSON.stringify({ allowedUsers: [1], admins: [1], bots: [{ name: 'main' }, { name: 'Work', allowedUsers: [5], admins: [5] }] }));
  const { code } = P.mintPairingCode();
  const r = P.handlePairMessage(`/pair ${code}`, 77, new P.PairLimiter(), Date.now(), 'work');
  assert.equal(r?.paired, true);
  const cfg = readCfg();
  assert.deepEqual(cfg.allowedUsers, [1], 'other bots do not gain the user');
  assert.deepEqual(cfg.admins, [1]);
  assert.deepEqual(cfg.bots[1].allowedUsers, [5, 77]);
  assert.deepEqual(cfg.bots[1].admins, [5]);
  // a bot without its own list still uses the global one
  const c2 = P.mintPairingCode().code;
  assert.equal(P.handlePairMessage(`/pair ${c2}`, 78, new P.PairLimiter(), Date.now(), 'main')?.paired, true);
  assert.deepEqual(readCfg().allowedUsers, [1, 78]);
});

test('pairing through a bot whose own lists are empty ([]) goes to the global lists: one pairing covers every such bot', async () => {
  fs.writeFileSync(paths.config, JSON.stringify({ allowedUsers: [], admins: [], bots: [{ name: 'main' }, { name: 'two', allowedUsers: [], admins: [] }, { name: 'own', allowedUsers: [9] }] }));
  const { code } = P.mintPairingCode();
  assert.equal(P.handlePairMessage(`/pair ${code}`, 42, new P.PairLimiter(), Date.now(), 'two')?.paired, true);
  const cfg = readCfg();
  assert.deepEqual(cfg.allowedUsers, [42]);
  assert.deepEqual(cfg.admins, [42], 'the first paired user becomes the (global) admin');
  assert.deepEqual(cfg.bots[1].allowedUsers, [], 'the empty per-bot list is not "its own"');
  const { allowedFor, adminsFor, hasOwnUsers } = await import('../src/admin.ts');
  for (const bot of ['main', 'two']) {
    assert.ok(allowedFor(cfg, bot).includes(42), `allowed on ${bot}`);
    assert.ok(adminsFor(cfg, bot).includes(42), `admin on ${bot}`);
  }
  assert.ok(!allowedFor(cfg, 'own').includes(42), 'a bot with its own non-empty list stays separate');
  assert.equal(hasOwnUsers(cfg, 'two'), false);
  assert.equal(hasOwnUsers(cfg, 'own'), true);
});
