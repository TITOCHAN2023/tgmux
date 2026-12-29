import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import type { Line } from '../src/dashboard/ansi.ts';
import { Dashboard, type DashboardBackend, type TerminalIo } from '../src/dashboard/server.ts';
import { detectShift, FrameEncoder, TerminalHub } from '../src/dashboard/termhub.ts';
import type { Screen } from '../src/dashboard/terminal.ts';

const L = (t: string): Line => [{ t }];
const scr = (texts: string[], cursor?: { x: number; y: number }): Screen => ({ lines: texts.map(L), cols: 80, rows: texts.length, cursor });
const keys = (s: Screen) => s.lines.map((l) => JSON.stringify(l));

// ---------------------------------------------------------------- frame encoding

test('frame encoder: full first, then changed rows only, scroll as a shift, periodic full frame', () => {
  let now = 0;
  const enc = new FrameEncoder(15_000, () => now);
  const a = scr(['l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9']);
  assert.equal(enc.encode(a, keys(a))!.type, 'frame');
  assert.equal(enc.encode(a, keys(a)), undefined, 'unchanged → nothing');
  const b = scr(['l0', 'l1', 'l2', 'X3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9'], { x: 1, y: 3 });
  const d = enc.encode(b, keys(b))!;
  assert.equal(d.type, 'delta');
  assert.deepEqual(d.type === 'delta' && d.set, [[3, [{ t: 'X3' }]]]);
  assert.deepEqual(d.cursor, { x: 1, y: 3 });
  // Output scrolled by two lines: shift + the two new rows.
  const c = scr(['l2', 'X3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'n1', 'n2'], { x: 1, y: 3 });
  const d2 = enc.encode(c, keys(c))!;
  assert.equal(d2.type, 'delta');
  if (d2.type === 'delta') {
    assert.equal(d2.shift, 2);
    assert.deepEqual(d2.set.map(([i]) => i), [8, 9]);
    assert.equal(d2.n, 10);
  }
  // Mostly new content → full frame.
  const e = scr(['z0', 'z1', 'z2', 'z3', 'z4', 'z5', 'z6', 'z7', 'z8', 'l9']);
  assert.equal(enc.encode(e, keys(e))!.type, 'frame');
  // Periodic full frame even when little changed.
  now += 15_000;
  const f = scr(['z0', 'z1', 'z2', 'z3', 'z4', 'z5', 'z6', 'z7', 'z8', 'zz']);
  assert.equal(enc.encode(f, keys(f))!.type, 'frame');
  enc.reset();
  assert.equal(enc.encode(f, keys(f))!.type, 'frame', 'resync');
  assert.equal(detectShift(['a', 'b', 'c', 'd'], ['c', 'd', 'e']), 2);
  assert.equal(detectShift(['a', 'b'], ['a', 'b']), 0);
});

/** Apply frames the way web/dashboard/term.js does. */
function apply(cur: string[] | null, f: any): string[] {
  if (f.type === 'frame') return f.lines.map((l: Line) => JSON.stringify(l));
  const out = cur!.slice(f.shift ?? 0);
  out.length = Math.min(out.length, f.n);
  while (out.length < f.n) out.push('[]');
  for (const [i, l] of f.set) out[i] = JSON.stringify(l);
  return out;
}

test('frame encoder: applying deltas always reproduces the screen', () => {
  const enc = new FrameEncoder(1e12);
  let client: string[] | null = null;
  let lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  for (let step = 0; step < 200; step++) {
    const r = (step * 7919) % 13;
    if (r < 4) lines = [...lines.slice(r + 1), ...Array.from({ length: r + 1 }, (_, i) => `new ${step}.${i}`)];
    else if (r < 9) lines[(step * 31) % lines.length] = `edit ${step}`;
    else if (r < 11) lines = lines.slice(0, lines.length - 1);
    else lines = [...lines, `grow ${step}`];
    const s = scr(lines);
    const f = enc.encode(s, keys(s));
    if (f) client = apply(client, f);
    assert.deepEqual(client, keys(s), `step ${step}`);
  }
});

test('terminal hub: one capture loop shared by every viewer of a session', async () => {
  let captures = 0;
  const hub = new TerminalHub(async () => (captures++, scr(['a'])), 30);
  const got: number[] = [0, 0];
  const v = (i: number) => ({ onScreen: () => void got[i]++, onError: () => {} });
  const off1 = hub.subscribe('s1', v(0));
  const off2 = hub.subscribe('s1', v(1));
  assert.equal(hub.running, 1);
  assert.equal(hub.viewers('s1'), 2);
  await new Promise((r) => setTimeout(r, 200));
  off1();
  off2();
  assert.equal(hub.running, 0, 'loop stops with the last viewer');
  // Both viewers saw (about) every capture, but there was only one capture per tick.
  assert.ok(captures >= 3 && captures <= 10, `captures ${captures}`);
  assert.ok(got[0] >= captures - 1 && got[1] >= captures - 1);
  const after = captures;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(captures, after);
  hub.close();
});

// ---------------------------------------------------------------- HTTP: closed sessions + resume, WS deltas

const SID = '0f0f0f0f-1111-2222-3333-444444444444';
const CLOSED = '0e0e0e0e-1111-2222-3333-444444444444';
const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-uidash-')), 'dashboard-token');
const resumed: string[] = [];
let captures = 0;
let screen = scr(['$ ls', 'a b c', '$ ']);
const backend: DashboardBackend = {
  listSessions: () => [],
  closeById: async () => true,
  interruptById: async () => true,
  terminalOf: (id) => (id === SID ? 'tgmux-0f0f0f0f' : undefined),
  isActiveSession: (id) => id === SID,
  listClosed: () => [
    { id: CLOSED, agent: 'fake', target: { chatId: 1, threadId: 3 }, cwd: '/tmp', createdAt: 1, updatedAt: 2, closedAt: 2, cliSession: true, resumable: true, lastPrompt: 'hi' },
  ],
  resumeById: async (id) => (id === CLOSED ? (resumed.push(id), { ok: true, message: '已恢復' }) : { ok: false, message: '找不到這個會話' }),
};
const io: TerminalIo = {
  capture: async () => (captures++, screen),
  keys: async () => {},
  text: async () => {},
  paste: async () => {},
};

let dash: Dashboard;
let base: string;
before(async () => {
  dash = new Dashboard({ agents: {}, defaultAgent: 'x', allowedUsers: [] } as any, backend, { enabled: true, host: '127.0.0.1', port: 0, termLinkMinutes: 1, tokenFile }, io);
  base = `http://127.0.0.1:${await dash.start()}`;
});
after(() => dash.close());

async function login() {
  const r = await fetch(`${base}/?token=${fs.readFileSync(tokenFile, 'utf8').trim()}`, { redirect: 'manual' });
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  const me = await (await fetch(`${base}/api/me`, { headers: { cookie } })).json();
  return { cookie, csrf: me.csrf as string };
}

test('dashboard: closed sessions list and resume (CSRF-protected)', async () => {
  assert.equal((await fetch(`${base}/api/sessions/closed`)).status, 401);
  const { cookie, csrf } = await login();
  const list = await (await fetch(`${base}/api/sessions/closed`, { headers: { cookie } })).json();
  assert.equal(list.sessions[0].id, CLOSED);
  const post = (id: string, h: Record<string, string>) => fetch(`${base}/api/sessions/${id}/resume`, { method: 'POST', headers: { cookie, origin: base, ...h } });
  assert.equal((await post(CLOSED, {})).status, 403, 'no CSRF header');
  const ok = await post(CLOSED, { 'x-tgmux-csrf': csrf });
  assert.equal(ok.status, 200);
  assert.deepEqual(resumed, [CLOSED]);
  const bad = await post('11111111-1111-2222-3333-444444444444', { 'x-tgmux-csrf': csrf });
  assert.equal(bad.status, 409);
  assert.match((await bad.json()).error, /找不到/);
});

test('dashboard terminal: two viewers share one capture loop and get deltas after the first frame', async () => {
  const { cookie } = await login();
  const open = () => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/term/${SID}`, { headers: { cookie, origin: base } });
    const msgs: any[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth' })));
    return { ws, msgs };
  };
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 150 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(cond());
  };
  const a = open();
  const b = open();
  await until(() => a.msgs.some((m) => m.type === 'frame') && b.msgs.some((m) => m.type === 'frame'));
  assert.equal(dash.termHub.running, 1);
  assert.equal(dash.termHub.viewers(SID), 2);
  const c0 = captures;
  await new Promise((r) => setTimeout(r, 900));
  // ~400 ms cadence: two viewers did not double the captures.
  assert.ok(captures - c0 <= 4, `captures ${captures - c0}`);
  screen = scr(['$ ls', 'a b c', '$ echo hi'], { x: 9, y: 2 });
  await until(() => a.msgs.some((m) => m.type === 'delta') && b.msgs.some((m) => m.type === 'delta'));
  const d = a.msgs.find((m) => m.type === 'delta');
  assert.deepEqual(d.set, [[2, [{ t: '$ echo hi' }]]]);
  assert.deepEqual(d.cursor, { x: 9, y: 2 });
  // Resync: the next frame is a full one.
  a.ws.send(JSON.stringify({ type: 'resync' }));
  const before = a.msgs.filter((m) => m.type === 'frame').length;
  await until(() => a.msgs.filter((m) => m.type === 'frame').length > before);
  a.ws.close();
  b.ws.close();
  await until(() => dash.termHub.running === 0);
});

// ---------------------------------------------------------------- i18n: JSON catalogs, i18n.js, served assets

const webDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../web/dashboard');
const readCat = (l: string) => JSON.parse(fs.readFileSync(path.join(webDir, 'i18n', `${l}.json`), 'utf8')) as Record<string, string>;

test('dashboard i18n: every key used by the pages exists in both catalogs', () => {
  const zh = readCat('zh-TW');
  const en = readCat('en');
  const files = ['app.js', 'core.js', 'forms.js', 'features.js', 'palette.js', 'term.js', 'index.html', 'term.html', ...fs.readdirSync(path.join(webDir, 'tabs')).map((f) => `tabs/${f}`)];
  const missing: string[] = [];
  for (const f of files) {
    const src = fs.readFileSync(path.join(webDir, f), 'utf8');
    for (const m of src.matchAll(/\b(?:t|tr)\('([^'$]+)'|data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) {
      const k = m[1] ?? m[2];
      if (!(k in zh) || !(k in en)) missing.push(`${f}: ${k}`);
    }
  }
  assert.deepEqual(missing, []);
  assert.ok(Object.keys(zh).length > 500);
});

test('dashboard i18n: i18n.js formats like the server (plurals, params) and English has no CJK', async () => {
  const { format } = await import('../web/dashboard/i18n.js');
  const en = readCat('en');
  assert.equal(format(en['core.ago.m'], { n: 1 }, 'en'), '1 minute ago');
  assert.equal(format(en['core.ago.m'], { n: 5 }, 'en'), '5 minutes ago');
  assert.equal(format(readCat('zh-TW')['core.ago.m'], { n: 5 }), '5 分鐘前');
  assert.equal(format('{a} / {b}', { a: 1 }), '1 / {b}', 'a missing param stays visible');
  const cjk = /[㐀-䶿一-鿿]/;
  assert.deepEqual(Object.entries(en).filter(([, v]) => cjk.test(v)).map(([k]) => k), []);
});

test('dashboard i18n: catalogs and i18n.js are served; pages carry data-i18n', async () => {
  for (const l of ['en', 'zh-TW']) {
    const r = await fetch(`${base}/assets/i18n/${l}.json`);
    assert.equal(r.status, 200);
    assert.equal((await r.json())['nav.sessions'], l === 'en' ? 'Sessions' : '會話');
  }
  assert.equal((await fetch(`${base}/assets/i18n/fr.json`)).status, 404);
  assert.equal((await fetch(`${base}/assets/i18n.js`)).status, 200);
  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /<select id="lang"/);
  // the theme is set before the stylesheet, so a dark page does not flash white
  assert.ok(html.indexOf('/assets/theme.js') > 0 && html.indexOf('/assets/theme.js') < html.indexOf('/assets/style.css'));
  assert.equal((await fetch(`${base}/assets/theme.js`)).status, 200);
  assert.match(html, /data-i18n="login.title"/);
});

test('dashboard fonts: served with a cache, allowed by the CSP, and the handwriting has every character of the headline', async () => {
  for (const f of ['inter', 'excalifont', 'hand-cjk']) {
    const r = await fetch(`${base}/assets/fonts/${f}.woff2`);
    assert.equal(r.status, 200, f);
    assert.equal(r.headers.get('content-type'), 'font/woff2');
    assert.match(r.headers.get('cache-control')!, /max-age/);
  }
  assert.equal((await fetch(`${base}/assets/fonts/OFL.txt`)).status, 404);
  assert.equal((await fetch(`${base}/assets/inter.woff2`)).status, 404);
  assert.match((await fetch(`${base}/`)).headers.get('content-security-policy')!, /font-src 'self'/);
  const { handCharacters } = await import('../scripts/fonts.mts');
  const have = new Set(fs.readFileSync(new URL('../web/dashboard/fonts/hand-cjk.txt', import.meta.url), 'utf8'));
  assert.deepEqual([...handCharacters()].filter((c) => !have.has(c)), [], 'the headline changed: run scripts/fonts.mts');
});

test('dashboard features: every hook event, role template and update state has its text', async () => {
  const { EVENT_NAMES } = await import('../src/events.ts');
  const src = (f: string) => fs.readFileSync(path.join(webDir, f), 'utf8');
  const roles = /TEMPLATES = \[([^\]]+)\]/.exec(src('tabs/roles.js'))![1].match(/\w+/g)!;
  const keys = [
    ...EVENT_NAMES.map((e) => `hooks.ev.${e}`),
    ...roles.flatMap((r) => [`roles.tpl.${r}`, `roles.tpl.${r}.text`]),
    ...['building', 'waiting', 'applying', 'done', 'rolled-back', 'failed', 'cancelled'].map((s) => `system.update.${s}`),
  ];
  for (const l of ['zh-TW', 'en']) assert.deepEqual(keys.filter((k) => !readCat(l)[k]), [], l);
  // features.js is a page module like the others.
  const missing = [...src('features.js').matchAll(/\bt\('([^']+)'/g)].map((m) => m[1]).filter((k) => !readCat('en')[k]);
  assert.deepEqual(missing, []);
});
