import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import { rotateToken } from '../src/dashboard/auth.ts';
import { Dashboard, redact, type DashboardBackend, type TerminalIo } from '../src/dashboard/server.ts';

const SID = '0f0f0f0f-1111-2222-3333-444444444444';
const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-dash-')), 'dashboard-token');
const calls: string[] = [];
let active = true;

const backend: DashboardBackend = {
  listSessions: () => (active ? [{ id: SID, agent: 'fake', target: { chatId: 1 }, cwd: '/tmp', status: 'idle', createdAt: 1, updatedAt: 2, tmux: true }] : []),
  closeById: async (id) => (calls.push(`close:${id}`), true),
  interruptById: async (id) => (calls.push(`interrupt:${id}`), true),
  terminalOf: (id) => (id === SID && active ? 'tgmux-0f0f0f0f' : undefined),
  isActiveSession: (id) => id === SID && active,
};
const io: TerminalIo = {
  capture: async () => ({ lines: [[{ t: 'hello' }]], cols: 80, rows: 24, cursor: { x: 0, y: 0 } }),
  keys: async (_n, keys) => void calls.push(`keys:${keys.join(',')}`),
  text: async (_n, t) => void calls.push(`text:${t}`),
  paste: async (_n, t) => void calls.push(`paste:${t}`),
};
const cfg: any = { agents: { fake: { driver: 'tui', command: ['bash'] } }, defaultAgent: 'fake', allowedUsers: [1], hub: { url: 'x', tokenFile: '/secret/path' } };

let dash: Dashboard;
let base: string;
let origin: string;

before(async () => {
  dash = new Dashboard(cfg, backend, { enabled: true, host: '127.0.0.1', port: 0, termLinkMinutes: 1, tokenFile }, io);
  const port = await dash.start();
  base = `http://127.0.0.1:${port}`;
  origin = base;
});
after(() => dash.close());

const token = () => fs.readFileSync(tokenFile, 'utf8').trim();

async function login(): Promise<{ cookie: string; csrf: string }> {
  const r = await fetch(`${base}/?token=${token()}`, { redirect: 'manual' });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/');
  const set = r.headers.get('set-cookie')!;
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Strict/);
  const cookie = set.split(';')[0];
  const me = await (await fetch(`${base}/api/me`, { headers: { cookie } })).json();
  assert.equal(me.authed, true);
  return { cookie, csrf: me.csrf };
}

test('static shell is public, APIs are not', async () => {
  const r = await fetch(`${base}/`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  assert.equal((await fetch(`${base}/api/sessions`)).status, 401);
  assert.equal((await (await fetch(`${base}/api/me`)).json()).authed, false);
});

test('bad token is refused without a cookie; token is stripped on success', async () => {
  const r = await fetch(`${base}/?token=nope`, { redirect: 'manual' });
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('set-cookie'), null);
  const r2 = await fetch(`${base}/term/${SID}?t=${token()}&x=1`, { redirect: 'manual' });
  assert.equal(r2.status, 303);
  assert.equal(r2.headers.get('location'), `/term/${SID}?x=1`);
});

test('DNS rebinding: foreign Host header refused on loopback bind', async () => {
  const http = await import('node:http');
  const status = await new Promise<number>((resolve) => {
    http.get(`${base}/api/me`, { headers: { host: 'evil.example:1234' } }, (res) => resolve(res.statusCode!)).end();
  });
  assert.equal(status, 421);
});

test('read APIs with cookie; config is redacted', async () => {
  const { cookie } = await login();
  const s = await (await fetch(`${base}/api/sessions`, { headers: { cookie } })).json();
  assert.equal(s.sessions[0].id, SID);
  const c = await (await fetch(`${base}/api/config`, { headers: { cookie } })).json();
  assert.equal(c.config.hub.tokenFile, '••••••');
  const a = await (await fetch(`${base}/api/agents`, { headers: { cookie } })).json();
  assert.equal(a.agents[0].id, 'fake');
  assert.ok(a.agents[0].path, 'bash found on PATH');
});

test('POST requires same origin and csrf', async () => {
  const { cookie, csrf } = await login();
  const post = (headers: Record<string, string>) => fetch(`${base}/api/sessions/${SID}/interrupt`, { method: 'POST', headers: { cookie, ...headers } });
  assert.equal((await post({ origin, 'x-tgmux-csrf': 'wrong' })).status, 403);
  assert.equal((await post({ origin: 'http://evil.example', 'x-tgmux-csrf': csrf })).status, 403);
  assert.equal((await post({ 'x-tgmux-csrf': csrf })).status, 403, 'no origin and no fetch metadata');
  assert.equal((await fetch(`${base}/api/sessions/${SID}/interrupt`, { method: 'POST', headers: { origin, 'x-tgmux-csrf': csrf } })).status, 401);
  const ok = await post({ origin, 'x-tgmux-csrf': csrf });
  assert.equal(ok.status, 200);
  assert.ok(calls.includes(`interrupt:${SID}`));
  const ok2 = await post({ 'sec-fetch-site': 'same-origin', 'x-tgmux-csrf': csrf });
  assert.equal(ok2.status, 200);
});

function openWs(headers: Record<string, string>, auth: Record<string, unknown>) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/term/${SID}`, { headers });
  const msgs: any[] = [];
  const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.on('close', (code, r) => resolve({ code, reason: r.toString() })));
  ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
  ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', ...auth })));
  const waitFor = async (pred: (m: any) => boolean) => {
    for (let i = 0; i < 100; i++) {
      const m = msgs.find(pred);
      if (m) return m;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('timeout waiting for message: ' + JSON.stringify(msgs));
  };
  return { ws, msgs, closed, waitFor };
}

test('terminal: cookie gives read-only; writes are ignored', async () => {
  const { cookie } = await login();
  const c = openWs({ cookie, origin }, {});
  const hello = await c.waitFor((m) => m.type === 'hello');
  assert.equal(hello.writable, false);
  await c.waitFor((m) => m.type === 'frame');
  calls.length = 0;
  c.ws.send(JSON.stringify({ type: 'text', text: 'rm -rf /' }));
  await c.waitFor((m) => m.type === 'mode' && m.writable === false);
  assert.deepEqual(calls, []);
  c.ws.close();
});

test('terminal: no credentials or foreign origin are refused', async () => {
  const c = openWs({ origin }, {});
  assert.equal((await c.closed).code, 4401);
  const bad = new WebSocket(`${base.replace('http', 'ws')}/ws/term/${SID}`, { headers: { origin: 'http://evil.example' } });
  await new Promise<void>((resolve) => bad.on('error', () => resolve()));
});

test('terminal: writable grant sends validated keys, text and paste', async () => {
  const link = dash.termLink(SID, 'write');
  assert.equal(link.minutes, 1);
  const k = new URL(link.url).hash.slice(3);
  const c = openWs({ origin }, { k });
  const hello = await c.waitFor((m) => m.type === 'hello');
  assert.equal(hello.writable, true);
  calls.length = 0;
  c.ws.send(JSON.stringify({ type: 'keys', keys: ['C-c', 'Enter'] }));
  c.ws.send(JSON.stringify({ type: 'text', text: 'ls' }));
  c.ws.send(JSON.stringify({ type: 'paste', text: 'a\nb' }));
  for (let i = 0; i < 50 && calls.length < 3; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls, ['keys:C-c,Enter', 'text:ls', 'paste:a\nb']);
  c.ws.close();
});

test('terminal: grant for another session, rotated token, closed session', async () => {
  const other = dash.termLink('99999999-1111-2222-3333-444444444444', 'write');
  const c1 = openWs({ origin }, { k: new URL(other.url).hash.slice(3) });
  assert.equal((await c1.closed).code, 4401);

  const link = dash.termLink(SID, 'write');
  const c2 = openWs({ origin }, { k: new URL(link.url).hash.slice(3) });
  await c2.waitFor((m) => m.type === 'hello');
  rotateToken(tokenFile);
  const closed = await c2.closed;
  assert.equal(closed.code, 4401, 'rotation kicks open sockets');

  const link2 = dash.termLink(SID, 'write');
  active = false;
  const c3 = openWs({ origin }, { k: new URL(link2.url).hash.slice(3) });
  assert.equal((await c3.closed).code, 4401);
  active = true;
});

test('rotation invalidates browser sessions', async () => {
  const { cookie } = await login();
  rotateToken(tokenFile);
  assert.equal((await fetch(`${base}/api/sessions`, { headers: { cookie } })).status, 401);
});

test('redact masks secret keys, env maps and secret CLI flags', () => {
  assert.deepEqual(redact({ a: 1, apiToken: 'x', options: { env: { K: 'v' } }, command: ['x', '--api-key', 's', '--token=t', '--model', 'm'] }), {
    a: 1,
    apiToken: '••••••',
    options: { env: { K: '••••••' } },
    command: ['x', '--api-key', '••••••', '--token=••••••', '--model', 'm'],
  });
});

test('i18n: /api/me carries the locale; X-Tgmux-Lang picks the language of API errors and pages', async () => {
  const { cookie, csrf } = await login();
  const me = await (await fetch(`${base}/api/me`, { headers: { cookie, 'x-tgmux-lang': 'en' } })).json();
  assert.equal(me.locale, 'en');
  assert.ok(me.defaultLocale === 'en' || me.defaultLocale === 'zh-TW');
  assert.equal((await (await fetch(`${base}/api/me`, { headers: { 'x-tgmux-lang': 'zh-TW' } })).json()).locale, 'zh-TW');
  const gone = '00000000-0000-4000-8000-000000000000';
  const post = (lang: string) => fetch(`${base}/api/sessions/${gone}/close`, { method: 'POST', headers: { cookie, origin, 'x-tgmux-csrf': csrf, 'x-tgmux-lang': lang } });
  const en = await post('en');
  assert.equal(en.status, 404);
  assert.equal((await en.json()).error, 'Session not found (it may have been closed)');
  assert.equal((await (await post('zh-TW')).json()).error, '找不到這個會話（可能已關閉）');
  const page = await (await fetch(`${base}/?token=nope`, { headers: { cookie: 'tgmux_lang=en' } })).text();
  assert.match(page, /<html lang="en">/);
  assert.doesNotMatch(page, /[一-鿿]/);
});
