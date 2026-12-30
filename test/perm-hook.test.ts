import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

// `tgmux hook perm-claude` / `ask-opencode` end to end over the socket, authenticated only with
// the per-launch session token file and the turn token file (no TGMUX_SECRET in the env).
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-perm-')));
process.env.TGMUX_HOME = path.join(tmp, 'home');
process.env.TGMUX_SOCK = path.join('/tmp', `tgmux-perm-${process.pid}.sock`);
fs.mkdirSync(process.env.TGMUX_HOME, { recursive: true });
const { Manager } = await import('../src/manager.ts');
const { Store } = await import('../src/store.ts');
const { serveIpc } = await import('../src/ipc.ts');
const { BUILTIN_AGENTS } = await import('../src/config.ts');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
type Msg = { html: string; buttons?: { text: string; data: string }[][] };
const msgs = new Map<number, Msg>();
let n = 0;
const tx = {
  send: async (_t: unknown, html: string, o?: any) => (msgs.set(++n, { html, buttons: o?.buttons }), n),
  edit: async (_t: unknown, id: number, html: string, o?: any) => void msgs.set(id, { html, buttons: o?.buttons }),
  sendFile: async () => {},
  typing: async () => {},
  react: async () => {},
};
const cfg: any = { agents: BUILTIN_AGENTS, defaultAgent: 'claude', defaultCwd: tmp, permissionMode: 'default', extraArgs: [], idleMinutes: 30, editIntervalMs: 1000, replyMode: "observe", allowedUsers: [1], admins: [], ipc: { sessionSecret: 'never' } };
const store = new Store(path.join(tmp, 'state.json'));
const mgr = new Manager(cfg, store, tx as any, path.join(ROOT, 'bin'));
const rec = store.create({ chatId: 77 }, tmp, 'claude');
const turnFile = mgr.creds.prepare(rec.id);
mgr.creds.mintProcess(rec.id, true);
mgr.creds.beginTurn(rec.id);
const server = serveIpc(process.env.TGMUX_SOCK, (req) => mgr.onIpc(req));
after(async () => {
  server.close();
  await mgr.shutdown();
});
const tick = () => new Promise((r) => setTimeout(r, 20));

function runHook(event: string, payload: unknown): { out: () => string; exit: Promise<unknown> } {
  const env: NodeJS.ProcessEnv = { ...process.env, TGMUX_SESSION: rec.id, TGMUX_TURN_FILE: turnFile };
  delete env.TGMUX_SECRET;
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'src/cli.ts'), 'hook', event], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdin.end(JSON.stringify(payload));
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  return { out: () => out, exit: new Promise((r) => child.on('exit', r)) };
}

async function waitFor(re: RegExp): Promise<Msg> {
  for (let i = 0; i < 300; i++) {
    const m = [...msgs.values()].reverse().find((x) => re.test(x.html) && x.buttons);
    if (m) return m;
    await tick();
  }
  throw new Error(`no message ${re}`);
}

test('hook perm-claude: Telegram "always" -> allow with session-scoped updatedPermissions', async () => {
  const payload = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/claude-permission-request.json'), 'utf8'));
  const h = runHook('perm-claude', payload);
  const m = await waitFor(/要求權限：Bash/);
  const b = m.buttons!.flat().find((x) => /一律允許/.test(x.text))!;
  await mgr.onButton(b.data);
  await h.exit;
  const d = JSON.parse(h.out());
  assert.equal(d.hookSpecificOutput.hookEventName, 'PermissionRequest');
  assert.equal(d.hookSpecificOutput.decision.behavior, 'allow');
  assert.ok(d.hookSpecificOutput.decision.updatedPermissions.every((u: any) => u.destination === 'session'));
});

test('hook perm-claude: deny', async () => {
  const payload = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/claude-permission-request.json'), 'utf8'));
  const h = runHook('perm-claude', { ...payload, tool_name: 'Write', permission_suggestions: [] });
  const m = await waitFor(/要求權限：Write/);
  assert.equal(m.buttons!.flat().length, 2, 'no "always" without suggestions');
  await mgr.onButton(m.buttons!.flat().find((x) => /拒絕/.test(x.text))!.data);
  await h.exit;
  assert.equal(JSON.parse(h.out()).hookSpecificOutput.decision.behavior, 'deny');
});

test('hook perm-claude: a text reply while the card is open denies with that text as the reason (botmux)', async () => {
  const payload = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/claude-permission-request.json'), 'utf8'));
  const h = runHook('perm-claude', { ...payload, tool_name: 'Edit', permission_suggestions: [] });
  const m = await waitFor(/要求權限：Edit/);
  const reacted: string[] = [];
  const react = tx.react;
  tx.react = async (_t: unknown, _id: number, e: string) => void reacted.push(e);
  try {
    await mgr.onMessage({ target: { chatId: 77 }, text: 'do not touch that file', messageId: 555, fromId: 1 } as any);
    await h.exit;
  } finally {
    tx.react = react;
  }
  const d = JSON.parse(h.out()).hookSpecificOutput.decision;
  assert.equal(d.behavior, 'deny');
  assert.match(d.message, /do not touch that file/);
  assert.deepEqual(reacted, ['✍']);
  const closed = [...msgs.values()].find((x) => x.html.startsWith(m.html.split('\n')[0]) && /已拒絕：do not touch that file/.test(x.html));
  assert.ok(closed, 'the card says what was said');
});

test('hook ask-opencode: answers directive for the plugin', async () => {
  const h = runHook('ask-opencode', {
    hook_event_name: 'question.asked',
    question_id: 'que_9',
    tool_input: { questions: [{ question: 'Which?', options: [{ label: 'left' }, { label: 'right' }] }] },
  });
  const m = await waitFor(/Which\?/);
  await mgr.onButton(m.buttons!.flat().find((x) => /right/.test(x.text))!.data);
  await h.exit;
  assert.deepEqual(JSON.parse(h.out()), { answers: [['right']] });
});

test('without valid credentials the hook prints nothing (Claude keeps its own dialog)', async () => {
  mgr.creds.revoke(rec.id); // /close, /restart
  const payload = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/claude-permission-request.json'), 'utf8'));
  const h = runHook('perm-claude', payload);
  await h.exit;
  assert.equal(h.out(), '');
});
