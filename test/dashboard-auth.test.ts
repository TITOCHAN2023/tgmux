import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildSetCookie,
  csrfFor,
  FailureLimiter,
  isSameOrigin,
  loadOrCreateToken,
  mintSessionCookie,
  mintTermGrant,
  parseCookies,
  readTokenFile,
  rotateToken,
  safeEqual,
  TokenSource,
  UnsafeTokenFileError,
  verifyCsrf,
  verifySessionCookie,
  verifyTermGrant,
  wsOriginAllowed,
} from '../src/dashboard/auth.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-dash-'));

test('token file is created 0600, reused, and rotated', () => {
  const f = path.join(tmp(), 'dashboard-token');
  const t1 = loadOrCreateToken(f);
  assert.ok(t1.length >= 43);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal(loadOrCreateToken(f), t1);
  const t2 = rotateToken(f);
  assert.notEqual(t2, t1);
  assert.equal(readTokenFile(f), t2);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
});

test('token file with loose permissions or a symlink is refused', () => {
  const dir = tmp();
  const f = path.join(dir, 'dashboard-token');
  fs.writeFileSync(f, 'abc\n', { mode: 0o644 });
  fs.chmodSync(f, 0o644);
  assert.throws(() => readTokenFile(f), UnsafeTokenFileError);
  assert.throws(() => loadOrCreateToken(f), UnsafeTokenFileError);
  const real = path.join(dir, 'real');
  fs.writeFileSync(real, 'abc\n', { mode: 0o600 });
  const link = path.join(dir, 'link');
  fs.symlinkSync(real, link);
  assert.throws(() => readTokenFile(link), UnsafeTokenFileError);
  // TokenSource fails closed instead of throwing.
  assert.equal(new TokenSource(f).current(), null);
});

test('TokenSource picks up rotation', () => {
  const f = path.join(tmp(), 'dashboard-token');
  const t1 = loadOrCreateToken(f);
  const src = new TokenSource(f);
  assert.equal(src.current(), t1);
  const t2 = rotateToken(f);
  assert.equal(src.current(), t2);
});

test('safeEqual', () => {
  assert.ok(safeEqual('abc', 'abc'));
  assert.ok(!safeEqual('abc', 'abd'));
  assert.ok(!safeEqual('abc', 'abcd'));
  assert.ok(!safeEqual(undefined, 'a'));
});

test('session cookie: valid, tampered, expired, future, rotated', () => {
  const now = Date.now();
  const c = mintSessionCookie('tok', now);
  assert.ok(verifySessionCookie('tok', c, now));
  assert.ok(!verifySessionCookie('other', c, now), 'rotation invalidates');
  assert.ok(!verifySessionCookie('tok', c.slice(0, -1) + (c.endsWith('A') ? 'B' : 'A'), now));
  const [, iat] = c.split('.');
  assert.ok(!verifySessionCookie('tok', c.replace(`.${iat}.`, `.${Number(iat) - 1}.`), now), 'iat is signed');
  assert.ok(!verifySessionCookie('tok', c, now + 31 * 86400_000), 'expires after 30 days');
  assert.ok(!verifySessionCookie('tok', mintSessionCookie('tok', now + 3600_000), now), 'future iat');
  assert.ok(!verifySessionCookie(null, c, now));
  assert.ok(!verifySessionCookie('tok', undefined, now));
});

test('cookie attributes', () => {
  const h = buildSetCookie('v', false);
  assert.match(h, /HttpOnly/);
  assert.match(h, /SameSite=Strict/);
  assert.match(h, /Path=\//);
  assert.doesNotMatch(h, /Secure/);
  assert.match(buildSetCookie('v', true), /; Secure$/);
  assert.deepEqual(parseCookies('a=1; tgmux_dash=x.y; b=2'), { a: '1', tgmux_dash: 'x.y', b: '2' });
});

test('csrf token is bound to session cookie and admin token', () => {
  const c1 = mintSessionCookie('tok');
  const c2 = mintSessionCookie('tok', Date.now() - 5000);
  const x = csrfFor('tok', c1);
  assert.ok(verifyCsrf('tok', c1, x));
  assert.ok(!verifyCsrf('tok', c2, x));
  assert.ok(!verifyCsrf('tok2', c1, x));
  assert.ok(!verifyCsrf('tok', c1, undefined));
});

test('same-origin check', () => {
  assert.ok(isSameOrigin({ host: '127.0.0.1:7895', origin: 'http://127.0.0.1:7895' }));
  assert.ok(!isSameOrigin({ host: '127.0.0.1:7895', origin: 'http://127.0.0.1:8000' }), 'other port');
  assert.ok(!isSameOrigin({ host: '127.0.0.1:7895', origin: 'https://evil.example' }));
  assert.ok(!isSameOrigin({ host: '127.0.0.1:7895', origin: 'null' }));
  assert.ok(isSameOrigin({ host: '127.0.0.1:7895', 'sec-fetch-site': 'same-origin' }));
  assert.ok(!isSameOrigin({ host: '127.0.0.1:7895', 'sec-fetch-site': 'same-site' }));
  assert.ok(!isSameOrigin({ host: '127.0.0.1:7895' }), 'no signal → refuse');
  assert.ok(isSameOrigin({ host: 'internal:7895', origin: 'https://tg.example.com' }, ['https://tg.example.com/']));
  assert.ok(wsOriginAllowed({ host: 'h' }), 'non-browser ws client');
  assert.ok(!wsOriginAllowed({ host: '127.0.0.1:1', origin: 'http://evil' }));
});

test('terminal grant: scope, session binding, expiry, rotation, tamper', () => {
  const now = Date.now();
  const sid = '11111111-2222-3333-4444-555555555555';
  const { grant, exp } = mintTermGrant('tok', sid, 'write', 60_000, now);
  assert.equal(exp, now + 60_000);
  const ok = verifyTermGrant('tok', grant, sid, now + 1000);
  assert.ok(ok.ok && ok.grant.scope === 'write');
  assert.deepEqual(verifyTermGrant('tok', grant, sid, now + 60_000), { ok: false, reason: 'expired' });
  assert.deepEqual(verifyTermGrant('tok', grant, sid.replace('1', '9'), now), { ok: false, reason: 'session_mismatch' });
  assert.deepEqual(verifyTermGrant('rotated', grant, sid, now), { ok: false, reason: 'invalid' });
  // Forge a longer expiry with the old signature.
  const [p, payload, sig] = grant.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), exp: now + 1e9, scope: 'write' })).toString('base64url');
  assert.deepEqual(verifyTermGrant('tok', `${p}.${forged}.${sig}`, sid, now), { ok: false, reason: 'invalid' });
  assert.deepEqual(verifyTermGrant('tok', 'garbage', sid, now), { ok: false, reason: 'malformed' });
  const r = mintTermGrant('tok', sid, 'read', 1000, now);
  const rr = verifyTermGrant('tok', r.grant, sid, now);
  assert.ok(rr.ok && rr.grant.scope === 'read');
});

test('failure limiter', () => {
  const l = new FailureLimiter(3, 1000);
  for (let i = 0; i < 3; i++) l.fail('a', 0);
  assert.ok(l.blocked('a', 10));
  assert.ok(!l.blocked('b', 10));
  assert.ok(!l.blocked('a', 2000));
});
