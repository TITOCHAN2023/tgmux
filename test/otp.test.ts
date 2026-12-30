/** Dashboard login with one-time code and device key: src/dashboard/{totp,webauthn,device-login,device-cli,revoked}.ts. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-otp-'));
process.env.TGMUX_HOME = home;
const { base32, fromBase32, hotp, newSecret, otpauthUri, stepAt, verifyTotp } = await import('../src/dashboard/totp.ts');
const { readCbor, verifyAssertion, verifyRegistration } = await import('../src/dashboard/webauthn.ts');
const L = await import('../src/dashboard/device-login.ts');
const { runOtp, needsTerminal } = await import('../src/dashboard/device-cli.ts');
const { RevokedSessions } = await import('../src/dashboard/revoked.ts');
const { Dashboard } = await import('../src/dashboard/server.ts');
const { signInitData } = await import('../src/dashboard/miniapp.ts');
const { rotateToken } = await import('../src/dashboard/auth.ts');
const { sessionKey } = await import('../src/dashboard/shell-gate.ts');
after(() => fs.rmSync(home, { recursive: true, force: true }));

// ---------------------------------------------------------------- software authenticator

const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest();
const u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

function cbor(v: any): Buffer {
  const head = (major: number, n: number) => (n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]));
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  const e = [...(v as Map<any, any>)];
  return Buffer.concat([head(5, e.length), ...e.flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

type Kind = 'ES256' | 'EdDSA' | 'RS256';
interface Tweak {
  origin?: string;
  rpId?: string;
  flags?: number;
  type?: string;
  challenge?: string;
  extra?: object;
  counter?: number;
}

class Authenticator {
  id = crypto.randomBytes(16);
  counter = 0;
  key: crypto.KeyPairKeyObjectResult;
  constructor(public kind: Kind = 'ES256') {
    this.key = kind === 'ES256' ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : kind === 'EdDSA' ? crypto.generateKeyPairSync('ed25519') : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  }
  private cose(): Buffer {
    const j = this.key.publicKey.export({ format: 'jwk' }) as any;
    const b = (s: string) => Buffer.from(s, 'base64url');
    if (this.kind === 'ES256') return cbor(new Map<any, any>([[1, 2], [3, -7], [-1, 1], [-2, b(j.x)], [-3, b(j.y)]]));
    if (this.kind === 'EdDSA') return cbor(new Map<any, any>([[1, 1], [3, -8], [-1, 6], [-2, b(j.x)]]));
    return cbor(new Map<any, any>([[1, 3], [3, -257], [-1, b(j.n)], [-2, b(j.e)]]));
  }
  private data(type: string, o: { challenge: string; origin: string; rpId: string }, w: Tweak, attested?: Buffer): [Buffer, Buffer] {
    const client = Buffer.from(JSON.stringify({ type: w.type ?? type, challenge: w.challenge ?? o.challenge, origin: w.origin ?? o.origin, crossOrigin: false, ...w.extra }));
    const n = Buffer.alloc(4);
    n.writeUInt32BE(w.counter ?? (this.counter += 1));
    return [client, Buffer.concat([sha(w.rpId ?? o.rpId), Buffer.from([w.flags ?? (attested ? 0x45 : 0x05)]), n, attested ?? Buffer.alloc(0)])];
  }
  create(o: { challenge: string; origin: string; rpId: string }, w: Tweak = {}) {
    const len = Buffer.from([0, this.id.length]);
    const [client, auth] = this.data('webauthn.create', o, w, Buffer.concat([Buffer.alloc(16), len, this.id, this.cose()]));
    return { clientDataJSON: u(client), attestationObject: u(cbor(new Map<any, any>([['fmt', 'none'], ['attStmt', new Map()], ['authData', auth]]))) };
  }
  get(o: { challenge: string; origin: string; rpId: string }, w: Tweak = {}) {
    const [client, auth] = this.data('webauthn.get', o, w);
    const sig = crypto.sign(this.kind === 'EdDSA' ? null : 'sha256', Buffer.concat([auth, sha(client)]), this.key.privateKey);
    return { id: u(this.id), clientDataJSON: u(client), authenticatorData: u(auth), signature: u(sig) };
  }
}

// ---------------------------------------------------------------- codes

describe('one-time codes', () => {
  test('RFC 6238 and RFC 4226 vectors', () => {
    const key = Buffer.from('12345678901234567890');
    for (const [time, want] of [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']] as const) {
      assert.equal(hotp(key, Math.floor(time / 30), 8), want, String(time));
    }
    ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'].forEach((c, i) => assert.equal(hotp(key, i), c));
  });

  test('base32 (RFC 4648), secret and link', () => {
    for (const [plain, enc] of [['f', 'MY'], ['fo', 'MZXQ'], ['foo', 'MZXW6'], ['foob', 'MZXW6YQ'], ['fooba', 'MZXW6YTB'], ['foobar', 'MZXW6YTBOI']]) {
      assert.equal(base32(Buffer.from(plain)), enc);
      assert.equal(fromBase32(enc).toString(), plain);
    }
    const s = newSecret();
    assert.match(s, /^[A-Z2-7]{32}$/);
    assert.equal(fromBase32(s).length, 20);
    assert.match(otpauthUri(s, 'my host'), new RegExp(`^otpauth://totp/tgmux%3Amy%20host\\?secret=${s}&issuer=tgmux&algorithm=SHA1&digits=6&period=30$`));
  });

  test('one step of drift each way, and never a step that is used up', () => {
    const s = newSecret();
    const now = 1_800_000_000_000;
    const cur = stepAt(now);
    const code = (d: number) => hotp(fromBase32(s), cur + d);
    assert.equal(verifyTotp(s, code(-1), now), cur - 1);
    assert.equal(verifyTotp(s, code(1), now), cur + 1);
    assert.equal(verifyTotp(s, code(2), now), undefined);
    assert.equal(verifyTotp(s, code(-2), now), undefined);
    assert.equal(verifyTotp(s, code(0), now, cur), undefined);
    assert.equal(verifyTotp(s, code(-1), now, cur), undefined);
    for (const bad of ['', '12345', '1234567', 'abcdef']) assert.equal(verifyTotp(s, bad, now), undefined);
  });
});

// ---------------------------------------------------------------- webauthn

describe('webauthn', () => {
  const o = { challenge: u(crypto.randomBytes(32)), origin: 'https://dash.example.com', rpId: 'dash.example.com' };

  test('ES256, EdDSA and RS256 keys: create, then sign', () => {
    for (const kind of ['ES256', 'EdDSA', 'RS256'] as const) {
      const a = new Authenticator(kind);
      const c = verifyRegistration(a.create(o), o);
      assert.equal(c.credId, u(a.id));
      assert.equal(verifyAssertion(a.get(o), c, o).signCount, 2);
      const forged = { ...a.get(o), signature: new Authenticator(kind).get(o).signature };
      assert.throws(() => verifyAssertion(forged, c, o), /signature/, kind);
    }
  });

  test('refused: anything that is not this ceremony, at this address, with the person verified', () => {
    const a = new Authenticator();
    const key = { ...verifyRegistration(a.create(o), o), signCount: 0 };
    const cases: [Tweak, RegExp][] = [
      [{ origin: 'https://evil.example' }, /origin/],
      [{ origin: 'http://dash.example.com' }, /origin/],
      [{ origin: 'https://dash.example.com:8443' }, /origin/],
      [{ rpId: 'example.com' }, /rpId/],
      [{ challenge: u(crypto.randomBytes(32)) }, /challenge/],
      [{ flags: 0x04 }, /nobody present/],
      [{ flags: 0x01 }, /not verified/],
      [{ extra: { crossOrigin: true } }, /another site/],
      [{ extra: { topOrigin: 'https://web.telegram.org' } }, /another site/],
    ];
    for (const [w, re] of cases) {
      assert.throws(() => verifyAssertion(a.get(o, w), key, o), re, JSON.stringify(w));
      assert.throws(() => verifyRegistration(a.create(o, { ...w, ...(w.flags ? { flags: w.flags | 0x40 } : {}) }), o), re, JSON.stringify(w));
    }
    assert.throws(() => verifyAssertion(a.get(o, { type: 'webauthn.create' }), key, o), /type/);
    assert.throws(() => verifyRegistration(a.create(o, { type: 'webauthn.get' }), o), /type/);
    for (const bad of [{}, { clientDataJSON: 5 }, { ...a.get(o), signature: '' }, { ...a.get(o), authenticatorData: 'AAAA' }]) assert.throws(() => verifyAssertion(bad as any, key, o));
  });

  test('counter: may stay 0, must grow otherwise', () => {
    const a = new Authenticator();
    const key = verifyRegistration(a.create(o, { counter: 0 }), o);
    assert.equal(verifyAssertion(a.get(o, { counter: 0 }), key, o).signCount, 0);
    assert.equal(verifyAssertion(a.get(o, { counter: 9 }), { ...key, signCount: 8 }, o).signCount, 9);
    for (const counter of [0, 7, 8]) assert.throws(() => verifyAssertion(a.get(o, { counter }), { ...key, signCount: 8 }, o), /counter/);
  });

  test('malformed CBOR and keys are errors, not crashes', () => {
    const a = new Authenticator();
    const good = Buffer.from(a.create(o).attestationObject, 'base64url');
    const { clientDataJSON } = a.create(o);
    for (let i = 0; i < good.length; i += 7) assert.throws(() => verifyRegistration({ clientDataJSON, attestationObject: u(good.subarray(0, i)) }, o));
    assert.throws(() => verifyRegistration({ clientDataJSON, attestationObject: u(Buffer.concat([good, Buffer.from([0])])) }, o));
    assert.throws(() => readCbor(Buffer.from('9affffffff', 'hex')), /cut short/); // 4 billion entries
    assert.throws(() => readCbor(Buffer.alloc(50, 0x81)), /too deep/);
    assert.throws(() => readCbor(Buffer.from('a201000100', 'hex')), /map key/); // twice the same
    const off = Buffer.from(good);
    off[off.length - 1] ^= 1; // the point is no longer on the curve
    assert.throws(() => verifyRegistration({ clientDataJSON, attestationObject: u(off) }, o), /key: invalid/);
  });
});

// ---------------------------------------------------------------- where it can be used

test('address: https or localhost, and a name', () => {
  const site = (publicUrl?: string, host = '127.0.0.1') => L.loginSite({ publicUrl, host, port: 7895 }) as any;
  assert.deepEqual(site('https://dash.example.com'), { origin: 'https://dash.example.com', rpId: 'dash.example.com' });
  assert.deepEqual(site(), { origin: 'http://localhost:7895', rpId: 'localhost' });
  assert.equal(site('http://dash.example.com').problem, 'http');
  assert.equal(site('https://192.0.2.4').problem, 'ip');
  assert.equal(site('http://127.0.0.1:7895').problem, 'ip');
  assert.equal(site('https://[2001:db8::1]').problem, 'ip');
  assert.equal(site(undefined, '0.0.0.0').problem, 'ip');
});

// ---------------------------------------------------------------- the whole thing over HTTP

const SID = '0f0f0f0f-1111-2222-3333-444444444444';
const ORIGIN = 'https://dash.example.com';
const RP = 'dash.example.com';
const BOT = '111111:AAAA';

describe('login over HTTP', () => {
  const dir = path.join(home, 'http');
  const files = new L.LoginFiles(path.join(dir, 'dashboard-login'));
  const cfg: any = { agents: {}, defaultAgent: 'x', allowedUsers: [100], admins: [100], bots: [{ name: 'main' }], dashboard: { publicUrl: ORIGIN } };
  const notices: string[] = [];
  let secret: string | undefined;
  let now = Date.now();
  let dash: InstanceType<typeof Dashboard>;
  let base = '';
  let ip = 10;
  let phone: Authenticator;

  const boot = async () => {
    const backend: any = {
      listSessions: () => [{ id: SID, agent: 'x', target: { chatId: 1 }, cwd: '/', status: 'idle', createdAt: 1, updatedAt: 2 }],
      isActiveSession: (id: string) => id === SID,
      terminalOf: () => 'pane',
      botTokens: () => [{ name: 'main', token: BOT }],
      notifyAdmins: async (text: any) => void notices.push(text('en')),
    };
    const io: any = { capture: async () => ({ lines: [[{ t: 'hi' }]], cols: 80, rows: 24, cursor: { x: 0, y: 0 } }) };
    const s: any = { enabled: true, host: '127.0.0.1', port: 0, publicUrl: ORIGIN, termLinkMinutes: 60, tokenFile: path.join(dir, 'dashboard-token') };
    dash = new Dashboard(cfg, backend, s, io, { otpSecret: { has: () => !!secret, get: () => secret } });
    (dash.device as any).d.now = () => now;
    base = `http://127.0.0.1:${await dash.start()}`;
  };
  before(async () => {
    fs.mkdirSync(dir, { recursive: true });
    await boot();
  });
  after(() => dash.close());

  const from = () => ({ 'x-forwarded-for': `192.0.2.${ip}`, 'user-agent': 'Mozilla/5.0 (iPhone) Safari/605' });
  const post = async (p: string, body: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`${base}/api/auth/${p}`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-tgmux-lang': 'en', ...from(), ...headers }, body: JSON.stringify(body) });
    return { status: r.status, cookie: r.headers.get('set-cookie')?.split(';')[0] ?? '', body: (await r.json()) as any };
  };
  const me = async (cookie = '') => (await fetch(`${base}/api/me`, { headers: { cookie } })).json() as any;
  const code = (d = 0) => hotp(fromBase32(secret!), stepAt(now) + d);

  /** What the terminal does; `yes` = the person's answer. */
  const terminal = (args: string[], o: { yes?: string; device?: Authenticator; seen?: string[]; tweak?: Tweak; use?: (code: string) => Promise<void> } = {}) => {
    const said = o.seen ?? [];
    let shown = '';
    return runOtp(args, {
      files,
      site: L.loginSite({ publicUrl: ORIGIN, host: '127.0.0.1', port: 1 }),
      secret: { has: () => !!secret, set: (v) => void (secret = v), delete: () => void (secret = undefined) },
      running: () => true,
      now: () => now,
      say: (x) => void said.push(x),
      ask: async (q) => {
        if (/6/.test(q)) {
          shown = /secret=([A-Z2-7]+)/.exec(said.join('\n'))![1];
          return hotp(fromBase32(shown), stepAt(now));
        }
        return o.yes ?? 'y';
      },
      sleep: async () => {
        const c = /#enroll=([\w-]+)/.exec(said.join('\n'))![1];
        if (o.use) await o.use(c);
        else assert.equal((await enrol(c, o.device!, o.tweak)).status, 200);
        return true;
      },
    });
  };
  const enrol = async (c: string, a: Authenticator, tweak: Tweak = {}) => {
    const s = await post('device/enroll/start', { code: c });
    if (s.status !== 200) return s;
    return post('device/enroll/finish', { id: s.body.id, credential: a.create({ challenge: s.body.challenge, origin: ORIGIN, rpId: RP }, tweak) });
  };
  const login = async (o: { code?: string; device?: Authenticator; tweak?: Tweak; headers?: Record<string, string>; origin?: string } = {}) => {
    const h = o.headers ?? {};
    const s = await post('device/start', {}, h);
    if (s.status !== 200) return s;
    return post('device/login', { id: s.body.id, code: o.code ?? code(), credential: (o.device ?? phone).get({ challenge: s.body.challenge, origin: ORIGIN, rpId: RP }, o.tweak) }, h);
  };
  /** Fresh setup with one device; the code of the setup is used up, so time moves on. */
  const setup = async () => {
    await terminal(['off']);
    fs.rmSync(files.dir, { recursive: true, force: true });
    await dash.close();
    await boot();
    phone = new Authenticator();
    assert.equal(await terminal(['setup'], { device: phone }), 0);
    now += 60_000;
    ip++;
    notices.length = 0;
  };
  beforeEach(setup);

  test('enrol, log in: an owner session, a notice, and nothing secret on disk or in the audit log', async () => {
    assert.equal((await me()).deviceLogin, true);
    const r = await login();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.cookie, /^tgmux_dash=v3\./);
    const m = await me(r.cookie);
    assert.equal(m.role, 'owner');
    assert.match(sessionKey(r.cookie.split('=')[1]), /^[0-9a-f]{64}$/, 'may ask Telegram for the host terminal');
    // CSRF stays in force.
    assert.equal((await fetch(`${base}/api/logout`, { method: 'POST', headers: { cookie: r.cookie, origin: ORIGIN } })).status, 403);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /Safari, iPhone[\s\S]*192\.0\.2\./);
    for (const f of fs.readdirSync(files.dir)) {
      assert.equal(fs.statSync(path.join(files.dir, f)).mode & 0o777, 0o600, f);
      assert.ok(!fs.readFileSync(path.join(files.dir, f), 'utf8').includes(secret!));
    }
    const audit = fs.readdirSync(path.join(home, 'audit')).map((f) => fs.readFileSync(path.join(home, 'audit', f), 'utf8')).join('');
    assert.match(audit, /"via":"device","device":"[0-9a-f]{8}"/);
    assert.ok(!audit.includes(secret!) && !audit.includes(r.cookie.slice(11)));
  });

  test('either factor alone fails, with the same answer', async () => {
    const wrongCode = await login({ code: '000000' === code() ? '000001' : '000000' });
    const wrongKey = await login({ device: new Authenticator() });
    const forged = Object.assign(new Authenticator(), { id: phone.id }); // the id of the device, another key
    const wrongSig = await login({ device: forged });
    const noCode = await login({ code: '' });
    for (const r of [wrongCode, wrongKey, wrongSig, noCode]) {
      assert.equal(r.status, 401);
      assert.deepEqual(r.body, wrongCode.body);
      assert.equal(r.cookie, '');
    }
    assert.equal((await login()).status, 200);
  });

  test('wrong origin, rpId, type; no origin; another site', async () => {
    assert.equal((await login({ tweak: { origin: 'https://evil.example' } })).status, 401);
    assert.equal((await login({ tweak: { rpId: 'evil.example' } })).status, 401);
    assert.equal((await login({ tweak: { flags: 1 } })).status, 401);
    for (const origin of ['https://evil.example', 'null', 'http://dash.example.com', base]) assert.equal((await login({ headers: { origin } })).status, 403);
    const r = await fetch(`${base}/api/auth/device/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 403);
  });

  test('a challenge is answered once and not late; a code works once', async () => {
    const s = await post('device/start', {});
    const answer = { id: s.body.id, code: code(), credential: phone.get({ challenge: s.body.challenge, origin: ORIGIN, rpId: RP }) };
    assert.equal((await post('device/login', answer)).status, 200);
    now += 60_000;
    const again = await post('device/login', { ...answer, code: code() });
    assert.equal(again.status, 401);
    assert.match(again.body.error, /too long/);
    // The assertion under another challenge.
    const s2 = await post('device/start', {});
    assert.equal((await post('device/login', { ...answer, id: s2.body.id, code: code() })).status, 401);
    const s3 = await post('device/start', {});
    now += L.CHALLENGE_MS;
    assert.equal((await post('device/login', { id: s3.body.id, code: code(), credential: phone.get({ challenge: s3.body.challenge, origin: ORIGIN, rpId: RP }) })).status, 401);
    const c = code();
    assert.equal((await login({ code: c })).status, 200);
    assert.equal((await login({ code: c })).status, 401, 'same step');
    assert.equal((await login({ code: code(-1) })).status, 401, 'an older step');
    await dash.close();
    await boot();
    assert.equal((await login({ code: c })).status, 401, 'also after a restart');
    // Two requests at the same time.
    now += 60_000;
    const both = await Promise.all([login(), login()]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 401]);
  });

  test('the code typed at the setup cannot log in', async () => {
    now -= 60_000;
    assert.equal((await login()).status, 401);
  });

  test('a counter that goes back is a copied key', async () => {
    assert.equal((await login({ tweak: { counter: 50 } })).status, 200);
    now += 60_000;
    assert.equal((await login({ tweak: { counter: 50 } })).status, 401);
    assert.equal((await login({ tweak: { counter: 49 } })).status, 401);
    assert.equal((await login({ tweak: { counter: 51 } })).status, 200);
  });

  test('remove, off and rotate end the sessions, the open terminals and the links made in them', async () => {
    const session = async () => {
      now += 60_000;
      const { cookie } = await login();
      const { csrf } = await me(cookie);
      const l = await (await fetch(`${base}/api/sessions/${SID}/term-grant`, { method: 'POST', headers: { cookie, origin: ORIGIN, 'x-tgmux-csrf': csrf, 'content-type': 'application/json' }, body: '{"scope":"write"}' })).json() as any;
      const l2 = await (await fetch(`${base}/api/sessions/${SID}/term-link`, { method: 'POST', headers: { cookie, origin: ORIGIN, 'x-tgmux-csrf': csrf } })).json() as any;
      return { cookie, csrf, links: [l.path, l2.path].map((p: string) => p.split('#k=')[1]) };
    };
    const opens = (auth: object, cookie = '') =>
      new Promise<{ ok: boolean; closed: Promise<number> }>((r) => {
        const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/term/${SID}`, { headers: { cookie } });
        const closed = new Promise<number>((c) => ws.on('close', c));
        ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', ...auth })));
        ws.on('message', (m) => {
          const type = JSON.parse(String(m)).type;
          if (type === 'hello') r({ ok: true, closed });
          if (type === 'closed') r({ ok: false, closed });
        });
      });
    const check = async (s: Awaited<ReturnType<typeof session>>, end: () => unknown) => {
      const open = await Promise.all([opens({}, s.cookie), ...s.links.map((k) => opens({ k }))]);
      assert.ok(open.every((x) => x.ok));
      await end();
      assert.equal((await me(s.cookie)).authed, false);
      assert.deepEqual((await Promise.all([opens({}, s.cookie), ...s.links.map((k) => opens({ k }))])).map((x) => x.ok), [false, false, false]);
      assert.deepEqual(await Promise.all(open.map((x) => x.closed)), [4401, 4401, 4401]);
    };
    const id = files.login()!.devices[0].id;
    await check(await session(), () => terminal(['remove', id]));
    assert.equal((await me()).deviceLogin, false);
    assert.equal((await login()).status, 404);
    // The same device again gets another id: old sessions stay dead.
    const old = (await terminal(['add', 'phone'], { device: phone }), files.login()!.devices[0]);
    assert.notEqual(old.id, id);
    assert.equal(old.name, 'phone');
    await check(await session(), () => terminal(['off']));
    assert.equal(secret, undefined);
    await setup();
    await check(await session(), () => rotateToken(dash.tokens.file));
    // Logout: a copy of the cookie is dead too.
    const s = await session();
    await check(s, () => fetch(`${base}/api/logout`, { method: 'POST', headers: { cookie: s.cookie, origin: ORIGIN, 'x-tgmux-csrf': s.csrf } }));
  });

  test('lockout per address; other addresses and the token link go on', async () => {
    for (let i = 0; i < L.ADDRESS_MAX; i++) assert.equal((await login({ code: 'x' })).status, 401);
    const locked = await login();
    assert.equal(locked.status, 429);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /blocked for 10 minutes/);
    const r = await fetch(`${base}/?token=${dash.tokens.current()}`, { redirect: 'manual', headers: from() });
    assert.equal(r.status, 303);
    ip++;
    assert.equal((await login()).status, 200);
    ip--;
    now += L.ADDRESS_MS;
    assert.equal((await login()).status, 200);
  });

  test('lockout for everybody: many addresses do not help, it survives a restart and grows', async () => {
    const failures = async (n: number) => {
      for (let i = 0; i < n; i++) {
        if (i % 4 === 0) ip++;
        assert.equal((await login({ code: 'x' })).status, 401, String(i));
      }
      ip++;
    };
    await failures(L.GLOBAL_MAX);
    assert.equal((await login()).status, 429);
    assert.match(notices.at(-1)!, /locked for everybody for 5 minutes/);
    await dash.close();
    await boot();
    assert.equal((await login()).status, 429);
    const seen: string[] = [];
    await terminal(['status'], { seen });
    assert.equal(seen.length, 2);
    // An IPv6 network counts as one address.
    now += L.LOCK_MS;
    for (let i = 0; i < L.ADDRESS_MAX; i++) assert.equal((await login({ code: 'x', headers: { 'x-forwarded-for': `2001:db8::${i + 1}` } })).status, 401);
    assert.equal((await login({ headers: { 'x-forwarded-for': '2001:db8::99' } })).status, 429);
    await failures(L.GLOBAL_MAX - L.ADDRESS_MAX);
    assert.match(notices.at(-1)!, /for 10 minutes/);
    now += L.LOCK_MS;
    assert.equal((await login()).status, 429);
    now += L.LOCK_MS;
    assert.equal((await login()).status, 200);
  });

  test('enrolment: only with the code of the terminal, once, in time, and only after its yes', async () => {
    // Nothing waits in a terminal.
    for (let i = 0; i < 8; i++) assert.equal((await enrol('AAAA-BBBB-CCCC', new Authenticator())).status, 403);
    assert.equal(notices.length, 0);
    const before = JSON.stringify(files.login());
    let used = '';
    const stranger = new Authenticator();
    const seen: string[] = [];
    const rc = await terminal(['add'], {
      yes: '',
      seen,
      use: async (c) => {
        used = c;
        assert.ok(!fs.readFileSync(files.file('enroll'), 'utf8').includes(c), 'stored as a hash');
        assert.equal((await enrol('AAAA-BBBB-CCCC', stranger)).status, 403);
        assert.equal((await enrol(c, stranger, { origin: 'https://evil.example' })).status, 403);
        assert.equal((await enrol(c, stranger, { flags: 0x41 })).status, 403);
        assert.equal((await enrol(c, phone)).status, 403, 'already enrolled');
        const ok = await enrol(c.toLowerCase().replaceAll('-', ' '), stranger);
        assert.equal(ok.status, 200);
        assert.equal((await enrol(c, new Authenticator())).status, 403, 'second use');
        // Created, but nobody said yes.
        assert.equal((await login({ device: stranger })).status, 401);
        assert.ok(files.read<any>('pending').check === ok.body.check);
      },
    });
    assert.equal(rc, 1);
    assert.equal(JSON.stringify(files.login()), before);
    assert.equal((await login({ device: stranger })).status, 401);
    assert.equal((await enrol(used, stranger)).status, 403);
    assert.ok(!fs.existsSync(files.file('enroll')) && !fs.existsSync(files.file('pending')));
    // Too late.
    assert.equal(await terminal(['add'], { use: async (c) => ((now += L.ENROLL_MS), assert.equal((await enrol(c, stranger)).status, 403)) }), 1);
  });

  test('text from the device cannot write to the terminal', async () => {
    assert.equal(L.plain('a\u001b[2Jb\r\n\u202ec', 60), 'a[2Jbc');
    assert.equal(L.deviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605 Version/18 Safari/605'), 'Safari, Mac');
  });

  test('admins hear of every device that comes or goes, also when the daemon was down', async () => {
    dash.device.watch();
    notices.length = 0;
    await terminal(['add', '<b>tablet'], { device: new Authenticator() });
    dash.device.watch();
    assert.match(notices.join(), /"&lt;b&gt;tablet" can now log in/);
    await dash.close();
    await terminal(['off']);
    notices.length = 0;
    await boot();
    assert.equal(notices.filter((n) => /can no longer/.test(n)).length, 2);
  });

  test('an unreadable secret store: no login this way, the page still works', async () => {
    const real = (dash as any).opts.otpSecret;
    const { has, get } = real;
    try {
      real.get = () => { throw new Error('broken'); };
      assert.equal((await login()).status, 401);
      real.has = real.get;
      assert.equal((await me()).deviceLogin, false);
      assert.equal((await login()).status, 404);
    } finally {
      Object.assign(real, { has, get });
    }
  });

  test('another public address turns it off: the keys do not follow', async () => {
    (dash.settings as any).publicUrl = 'https://other.example';
    assert.equal((await me()).deviceLogin, false);
    assert.equal((await login({ headers: { origin: 'https://other.example' } })).status, 404);
    assert.equal((await login()).status, 403);
  });

  test('no other route, and settings do not know it', async () => {
    const { cookie } = await login();
    const { csrf } = await me(cookie);
    const h = { cookie, origin: ORIGIN, 'x-tgmux-csrf': csrf, 'content-type': 'application/json', 'x-tgmux-lang': 'en' };
    for (const p of ['device/add', 'device/setup', 'device/off', 'device/enroll', 'device/']) assert.equal((await fetch(`${base}/api/auth/${p}`, { method: 'POST', headers: h, body: '{}' })).status, 404);
    // Even the owner gets no further than anybody else.
    assert.equal((await fetch(`${base}/api/auth/device/enroll/start`, { method: 'POST', headers: h, body: '{"code":""}' })).status, 403);
    for (const field of ['dashboard.otp', 'dashboard.deviceLogin', 'dashboard.otp.enabled']) {
      const r = await fetch(`${base}/api/settings/patch`, { method: 'POST', headers: h, body: JSON.stringify({ ops: [{ path: field, value: true }] }) });
      assert.equal(r.status, 400);
    }
  });

  // ---------------------------------------------------------------- Mini App

  test('Mini App: reloading works, a copy of the initData elsewhere or after the logout does not', async () => {
    const make = (extra = {}) => signInitData({ auth_date: String(Math.floor(Date.now() / 1000)), user: '{"id":100}', query_id: crypto.randomUUID(), ...extra }, BOT);
    const initData = make();
    const phoneUa = { 'user-agent': 'phone' };
    const first = await post('telegram', { initData }, phoneUa);
    assert.equal(first.status, 200);
    assert.equal((await post('telegram', { initData }, phoneUa)).status, 200, 'reload');
    // The same fields in another order are the same initData.
    const shuffled = new URLSearchParams([...new URLSearchParams(initData)].reverse()).toString();
    assert.equal((await post('telegram', { initData: shuffled }, { 'user-agent': 'thief' })).status, 401);
    const mine = ip;
    ip = 200;
    assert.equal((await post('telegram', { initData }, phoneUa)).status, 401, 'another address');
    assert.equal((await post('telegram', { initData }, { ...phoneUa, cookie: first.cookie })).status, 200, 'the phone changed networks');
    ip = mine;
    const m = await me(first.cookie);
    assert.equal(m.role, 'admin');
    const reloaded = await post('telegram', { initData }, phoneUa);
    await fetch(`${base}/api/logout`, { method: 'POST', headers: { cookie: first.cookie, origin: ORIGIN, 'x-tgmux-csrf': m.csrf } });
    assert.equal((await me(first.cookie)).authed, false);
    assert.equal((await me(reloaded.cookie)).authed, false, 'every session of this initData');
    assert.equal((await post('telegram', { initData }, phoneUa)).status, 401);
    assert.equal((await post('telegram', { initData: make() }, phoneUa)).status, 200, 'opened again');
  });
});

// ---------------------------------------------------------------- ended sessions

test('ended sessions: kept over a restart, cleaned up, and a broken file ends everything', () => {
  const file = path.join(home, 'ended', 'ended.json');
  let now = 1_800_000_000_000;
  const open = () => new RevokedSessions(file, () => now);
  const iat = now / 1000;
  open().add(['a']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(open().has('a', iat) && !open().has('b', iat));
  now += 31 * 86400_000;
  open().add(['c']);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('"a"'));
  fs.writeFileSync(file, '{');
  assert.ok(open().has('b', iat));
  assert.ok(open().has('b', iat), 'remembered');
  assert.ok(!open().has('new', now / 1000));
});

// ---------------------------------------------------------------- who may run the command

test('command: not in a bot session, not without a terminal', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const cli = (args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(root, 'src/cli.ts'), 'dashboard', 'otp', ...args], { cwd: root, encoding: 'utf8', timeout: 60_000, env: { ...process.env, TGMUX_HOME: path.join(home, 'cli'), TGMUX_LOCALE: 'en', ...env } });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  assert.match(cli(['status'], { TGMUX_SESSION: 'x' }).out, /cannot run inside a bot session/);
  assert.match(cli(['setup']).out, /needs a person at an interactive terminal/);
  assert.match(cli(['add']).out, /needs a person at an interactive terminal/);
  const st = cli(['status']);
  assert.equal(st.code, 0);
  assert.match(st.out, /Not set up/);
  assert.deepEqual(['setup', 'add', 'status', 'devices', 'remove', 'off', undefined].map((x) => needsTerminal(x)), [true, true, false, false, false, false, false]);
});
