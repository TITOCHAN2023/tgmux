import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-ask-')));
process.env.TGMUX_HOME = path.join(tmp, 'home');
// Short path: sun_path is ~108 bytes.
process.env.TGMUX_SOCK = path.join(os.platform() === 'win32' ? tmp : '/tmp', `tgmux-test-${process.pid}.sock`);
fs.mkdirSync(process.env.TGMUX_HOME, { recursive: true });
const { Manager } = await import('../src/manager.ts');
const { Store } = await import('../src/store.ts');
const { serveIpc } = await import('../src/ipc.ts');
const { BUILTIN_AGENTS } = await import('../src/config.ts');
type Msg = { id: number; html: string; buttons?: { text: string; data: string }[][] };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const msgs = new Map<number, Msg>();
const reacts: string[] = [];
let n = 0;
const tx = {
  send: async (_t: unknown, html: string, o?: any) => (msgs.set(++n, { id: n, html, buttons: o?.buttons }), n),
  edit: async (_t: unknown, id: number, html: string, o?: any) => void msgs.set(id, { id, html, buttons: o?.buttons }),
  sendFile: async () => {},
  typing: async () => {},
  react: async (_t: unknown, _id: number, e: string) => void reacts.push(e),
};
const cfg: any = { agents: BUILTIN_AGENTS, defaultAgent: 'claude', defaultCwd: tmp, permissionMode: 'default', extraArgs: [], idleMinutes: 30, editIntervalMs: 1000, replyMode: "observe", allowedUsers: [], admins: [] };
const store = new Store(path.join(tmp, 'state.json'));
const mgr = new Manager(cfg, store, tx as any, path.join(ROOT, 'bin'));
const target = { chatId: 42 };
const rec = store.create(target, tmp, 'claude');
// Chat-level IPC (ask) needs an open turn when only the session secret is presented (src/turn-cred.ts).
mgr.creds.beginTurn(rec.id);
const server = serveIpc(process.env.TGMUX_SOCK, (req) => mgr.onIpc(req));
after(async () => {
  server.close();
  await mgr.shutdown();
});

const last = () => msgs.get(n)!;
const click = (label: RegExp) => {
  const b = last().buttons!.flat().find((x) => label.test(x.text));
  assert.ok(b, `no button ${label} in ${JSON.stringify(last().buttons)}`);
  return mgr.onButton(b.data);
};
const tick = () => new Promise((r) => setTimeout(r, 20));

test('ipc ask: single, multi (✅ toggle + 送出) and free text via 其他', async () => {
  const p = mgr.onIpc({
    op: 'ask', session: rec.id, secret: rec.secret,
    questions: [
      { question: 'Which DB?', header: 'DB', options: [{ label: 'SQLite' }, { label: 'Postgres', description: 'server' }] },
      { question: 'Features?', multiSelect: true, options: [{ label: 'Auth' }, { label: 'Search' }, { label: 'Logs' }] },
      { question: 'Name?', allowOther: true, options: [{ label: 'demo' }] },
    ],
  } as any);
  await tick();
  assert.match(last().html, /Which DB\?/);
  assert.match(last().html, /Postgres<\/b> — server/);
  await click(/Postgres/);
  assert.match(last().html, /Features/);
  await click(/Auth/);
  await click(/Logs/);
  assert.ok(last().buttons!.flat().some((b) => b.text.startsWith('✅ 1. Auth')));
  await click(/Logs/); // untoggle
  await click(/Search/);
  await click(/送出/);
  await click(/其他/);
  assert.match(last().html, /請直接傳送文字/);
  await mgr.onMessage({ target, text: 'my-proj', messageId: 7 });
  const res: any = await p;
  assert.deepEqual(res.answers, [['Postgres'], ['Auth', 'Search'], ['my-proj']]);
  assert.match(last().html, /DB: Postgres/);
  assert.equal(last().buttons, undefined);
});

test('ipc ask: 略過 returns no answers; bad secret refused', async () => {
  const p = mgr.onIpc({ op: 'ask', session: rec.id, secret: rec.secret, questions: [{ question: 'Q', options: [{ label: 'a' }] }] } as any);
  await tick();
  await click(/略過/);
  assert.deepEqual(await p, { answers: null, reason: undefined });
  await assert.rejects(mgr.onIpc({ op: 'ask', session: rec.id, secret: 'nope', questions: [] } as any), /bad secret/);
  assert.equal(await mgr.onButton('aq:deadbeef00:o0'), '這個問題已失效');
});

test('tgmux hook ask-claude end to end over the socket', async () => {
  const payload = { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Color?', multiSelect: false, options: [{ label: 'Red' }, { label: 'Blue' }] }] } };
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'src/cli.ts'), 'hook', 'ask-claude'], {
    env: { ...process.env, TGMUX_SESSION: rec.id, TGMUX_SECRET: rec.secret },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  child.stdin.end(JSON.stringify(payload));
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  const before = n;
  for (let i = 0; i < 200 && n === before; i++) await tick();
  assert.match(last().html, /Color\?/);
  await click(/Blue/);
  await new Promise((r) => child.on('exit', r));
  const d = JSON.parse(out);
  assert.equal(d.hookSpecificOutput.permissionDecision, 'allow');
  assert.deepEqual(d.hookSpecificOutput.updatedInput.answers, { 'Color?': 'Blue' });
});

test('hook outside a tgmux session prints nothing', async () => {
  const env = { ...process.env };
  delete env.TGMUX_SESSION;
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'src/cli.ts'), 'hook', 'ask-agy'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdin.end('{"toolCall":{"name":"ask_question","args":{"questions":[{"question":"q","options":["a","b"]}]}}}');
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 0);
  assert.equal(out, '');
});

test('free-text answers are keyed by the full session key (bot included); /close expires questions', async () => {
  const t2 = { chatId: 42, bot: 'second' };
  const rec2 = store.create(t2 as any, tmp, 'claude');
  mgr.creds.beginTurn(rec2.id);
  const p = mgr.onIpc({ op: 'ask', session: rec2.id, secret: rec2.secret, questions: [{ question: 'Name?', options: [] }] } as any);
  await tick();
  // Same chat id, but the primary bot: must not answer the second bot's question.
  assert.equal(await (mgr as any).answerByText({ target, text: 'wrong-bot', messageId: 8 }), false);
  await mgr.onMessage({ target: t2 as any, text: 'right-bot', messageId: 9 });
  assert.deepEqual((await p as any).answers, [['right-bot']]);

  const p2 = mgr.onIpc({ op: 'ask', session: rec2.id, secret: rec2.secret, questions: [{ question: 'Q', options: [{ label: 'a' }] }] } as any);
  await tick();
  await mgr.command(t2 as any, 'close', '');
  assert.equal((await p2 as any).answers, null);
});

test('runner ask: answered through the generation guard; /restart expires and drops the stale answer', async () => {
  const calls: string[] = [];
  let evs: any[] = [];
  mgr.runnerFactory = (_spec: any, _o: any, ev: any) => {
    const i = evs.push(ev) - 1;
    return {
      persistent: false, alive: () => true, start: async () => {}, stop: async () => {}, interrupt: async () => false,
      send: async () => ev.ask({ id: `q${i}`, questions: [{ question: `G${i}?`, options: [{ label: 'x' }, { label: 'y' }] }] }),
      answerAsk: (id: string, a: unknown) => void calls.push(`${i}:${id}:${JSON.stringify(a)}`),
    } as any;
  };
  const t3 = { chatId: 77 };
  await mgr.onMessage({ target: t3, text: 'go' });
  await tick();
  assert.match(last().html, /G0\?/);
  await click(/2\. y/);
  await tick();
  assert.deepEqual(calls, ['0:q0:[["y"]]']);
  await mgr.onMessage({ target: t3, text: 'again' });
  await tick();
  const stale = last();
  await mgr.command(t3, 'restart', '');
  await tick();
  assert.match(msgs.get(stale.id)!.html, /已失效/);
  // The asking (old) process is told "dismissed"; nothing reaches the restarted one.
  assert.deepEqual(calls.slice(1), ['0:q0:undefined']);
  assert.equal(evs.length, 2);
});
