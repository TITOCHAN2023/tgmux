/**
 * Workflow end to end: fake Bot API (TGMUX_TELEGRAM_API) + the real Manager + a fake bash TUI
 * agent in tmux (OSC 7501 turn state, replies with `tgmux send --response-kind final`).
 *
 * `/workflow run` → two parallel nodes, each in its own forum topic (two sessions) → a join node
 * in the main chat that gets their send-mode outputs → a gated `send` node approved with the
 * inline button → done; the board message is edited in place.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-wftg-'));
process.env.TGMUX_HOME = home;
process.env.TGMUX_SOCK = path.join(home, 'tgmux.sock');
process.env.TGMUX_TMUX_SOCKET = `tgmux-wf2t-${process.pid}`;
for (const k of Object.keys(process.env)) if (k.startsWith('BOTMUX_') || k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) delete process.env[k];

let hasTmux = true;
try {
  execFileSync('tmux', ['-V'], { stdio: 'ignore' });
} catch {
  hasTmux = false;
}

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { setAuditDir } = await import('../src/audit.ts');
setAuditDir(path.join(home, 'audit'));
const { paths, loadConfig } = await import('../src/config.ts');
const { Store } = await import('../src/store.ts');
const { Manager } = await import('../src/manager.ts');
const { BotRouter } = await import('../src/bots.ts');
const { serveIpc } = await import('../src/ipc.ts');
const { runTelegram } = await import('../src/tg.ts');
const { makeWorkflowWiring } = await import('../src/workflow/wiring.ts');

let server: http.Server;
const calls: { method: string; body: any }[] = [];
let queue: any[] = [];
let updateId = 1;
let msgId = 100;
let topicId = 500;
const push = (u: any) => queue.push({ update_id: updateId++, ...u });

before(async () => {
  for (const k of ['TGMUX_PROXY', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'HTTP_PROXY', 'http_proxy']) delete process.env[k];
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const m = /^\/bot([^/]+)\/(\w+)/.exec(req.url || '');
      if (!m) return res.writeHead(404).end();
      const json = body ? JSON.parse(body) : {};
      calls.push({ method: m[2], body: json });
      const reply = (result: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
      switch (m[2]) {
        case 'getMe':
          return reply({ id: 555, is_bot: true, first_name: 'b', username: 'bot555', can_read_all_group_messages: true });
        case 'getUpdates': {
          const q = queue;
          queue = [];
          return q.length ? reply(q) : setTimeout(() => reply([]), 50);
        }
        case 'sendMessage':
          return reply({ message_id: ++msgId, date: 0, chat: { id: json.chat_id, type: 'supergroup' }, text: json.text, ...(json.message_thread_id ? { message_thread_id: json.message_thread_id, is_topic_message: true } : {}) });
        case 'createForumTopic':
          return reply({ message_thread_id: ++topicId, name: json.name, icon_color: 0 });
        case 'editMessageText':
          return reply({ message_id: json.message_id, date: 0, chat: { id: json.chat_id, type: 'supergroup' }, text: json.text });
        default:
          return reply(true);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  process.env.TGMUX_TELEGRAM_API = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(() => {
  delete process.env.TGMUX_TELEGRAM_API;
  server?.closeAllConnections();
  server?.close();
  try {
    execFileSync('tmux', ['-L', process.env.TGMUX_TMUX_SOCKET!, 'kill-server'], { stdio: 'ignore' });
  } catch {}
  fs.rmSync(path.join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid?.()}`, process.env.TGMUX_TMUX_SOCKET!), { force: true });
  // A failed run may leave session timers behind; do not let them hold the test process.
  setTimeout(() => process.exit(), 3000).unref();
});

async function until(cond: () => boolean, ms = 60_000, what = 'condition') {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** The fake agent: a bash loop that answers each pasted prompt by node name. */
const AGENT = String.raw`#!/usr/bin/env bash
emit() { printf '\033]7501;state=%s\007' "$1"; }
printf '\033[?2004h' # ask tmux for bracketed paste, so a multi-line prompt arrives as one unit
emit idle
buf=''
while IFS= read -r line; do
  buf+="$line"$'\n'
  case "$line" in *$'\e[201~'*) ;; *) continue ;; esac
  text="$buf"; buf=''
  emit working
  node=$(printf '%s' "$text" | grep -o '· 節點 [A-Za-z0-9_-]*' | head -1 | sed 's/.* //')
  case "$node" in
    research) out="findings $(printf '%s' "$text" | grep -o 'TOPIC-[A-Z]*' | head -1)" ;;
    outline) out="outline 1-2-3" ;;
    write) out="article from [$(printf '%s' "$text" | grep -o 'findings TOPIC-[A-Z]*' | head -1)] and [$(printf '%s' "$text" | grep -o 'outline [0-9-]*' | head -1)]" ;;
    *) out="done $node" ;;
  esac
  echo "answer: $out"
  "$BIN_DIR/tgmux" send --response-kind final --no-mention "$out" >/dev/null 2>"$HOME_LOG/send-$node.err"
  emit done
done
`;

test('workflow e2e: /workflow run → parallel topic nodes → join with send-mode outputs → gate button → done', { skip: !hasTmux && 'tmux not installed', timeout: 180_000 }, async () => {
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const tsx = import.meta.resolve('tsx');
  fs.writeFileSync(path.join(bin, 'tgmux'), `#!/usr/bin/env sh\nexec "${process.execPath}" --import "${tsx}" "${path.join(repo, 'src', 'cli.ts')}" "$@"\n`, { mode: 0o755 });
  const agent = path.join(home, 'agent.sh');
  fs.writeFileSync(agent, AGENT.replace('$HOME_LOG', home).replace('$BIN_DIR', bin), { mode: 0o755 });
  const work = path.join(home, 'work');
  fs.mkdirSync(work);
  fs.writeFileSync(
    paths.config,
    JSON.stringify({
      allowedUsers: [7],
      admins: [7],
      defaultCwd: work,
      defaultAgent: 'fake',
      agents: { fake: { driver: 'tui', command: ['bash', agent], options: { profile: 'kimi', adapter: false } } },
      editIntervalMs: 0,
      screenshot: { defaultMode: 'hidden' },
      workflows: { boardMs: 0, pollMs: 200 },
    }),
    { mode: 0o600 },
  );
  const cfg = loadConfig();
  fs.mkdirSync(path.join(home, 'workflows'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'workflows', 'article.json'),
    JSON.stringify({
      description: '研究、大綱並行，合併寫作，發布前核准',
      nodes: [
        { id: 'research', title: '研究', prompt: '研究 {{params.topic}}', target: 'topic' },
        { id: 'outline', title: '大綱', prompt: '列大綱', target: 'topic' },
        { id: 'write', depends: ['research', 'outline'], prompt: '寫作' },
        { id: 'publish', depends: ['write'], send: '發布：{{nodes.write.output}}', gate: true },
      ],
      params: { topic: { default: 'TOPIC-ALPHA' } },
    }),
  );

  const store = new Store(paths.state);
  const router = new BotRouter();
  const manager = new Manager(cfg, store, router, bin);
  const wf = makeWorkflowWiring({ cfg, home, dir: path.join(home, 'workflows'), bots: [{ name: 'main', agent: 'fake' }], manager, router });
  const ipc = serveIpc(paths.sock, async (req: any) => manager.onIpc(req));
  const stop = await runTelegram(cfg, '555:AAA', (tx) => (router.add('main', tx), manager), {
    bot: { name: 'main' },
    commands: wf.commands,
    callbacks: { wf: wf.callback },
    route: (m) => wf.route(m),
    lifecycle: false,
  });
  try {
    const group = { id: -100123, type: 'supergroup', title: 'g', is_forum: true };
    const from = { id: 7, is_bot: false, first_name: 'Ann' };
    push({ message: { message_id: 1, date: Math.floor(Date.now() / 1000), chat: group, from, text: '/workflow run article' } });
    await until(() => wf.engine.list(undefined, 1).length === 1, 10_000, 'run start');
    const run = wf.engine.list(undefined, 1)[0];
    const node = (id: string) => wf.engine.node(wf.engine.get(run.id), id);
    // Two forum topics, one per parallel node, both running at once.
    await until(() => calls.filter((c) => c.method === 'createForumTopic').length === 2, 20_000, 'topics');
    assert.deepEqual(calls.filter((c) => c.method === 'createForumTopic').map((c) => c.body.name).sort(), ['🧩 大綱 · article', '🧩 研究 · article']);
    // The join node gets both outputs (send-mode finals) and runs in the main chat.
    await until(() => node('write').status === 'ok', 90_000, 'write');
    // Both topic nodes ran at the same time (their run windows overlap). Checked from the recorded
    // times, not by catching both "running" at one poll: a fast node may already be done by then.
    const r = node('research');
    const o = node('outline');
    assert.ok(r.startedAt! < o.finishedAt! && o.startedAt! < r.finishedAt!, `not parallel: ${JSON.stringify([r.startedAt, r.finishedAt, o.startedAt, o.finishedAt])}`);
    assert.equal(node('research').output, 'findings TOPIC-ALPHA');
    assert.equal(node('outline').output, 'outline 1-2-3');
    assert.equal(node('write').output, 'article from [findings TOPIC-ALPHA] and [outline 1-2-3]');
    assert.notEqual(node('research').sessionId, node('outline').sessionId);
    assert.equal(node('write').threadId, undefined);
    // The gate card has inline buttons; pressing ✅ sends the message.
    await until(() => node('publish').status === 'gate' && !!node('publish').gate?.messageId, 10_000, 'gate');
    const card = calls.find((c) => c.method === 'sendMessage' && /需要核准/.test(c.body.text))!;
    const kb = card.body.reply_markup.inline_keyboard.flat();
    assert.deepEqual(kb.map((b: any) => b.text), ['✅ 通過', '❌ 拒絕', '✏️ 修改']);
    push({ callback_query: { id: 'q1', from, chat_instance: 'x', data: kb[0].callback_data, message: { message_id: card.body.message_id ?? 1, date: 0, chat: group } } });
    await until(() => wf.engine.get(run.id).status !== 'running', 20_000, 'run end');
    assert.equal(wf.engine.get(run.id).status, 'ok');
    await until(() => calls.some((c) => c.method === 'answerCallbackQuery' && /已核准/.test(c.body.text)), 20_000, 'gate toast');
    await until(() => calls.some((c) => c.method === 'sendMessage' && c.body.text.includes('發布：article from [findings TOPIC-ALPHA]')), 20_000, 'published message');
    // Node cards in the topics, the board edited in place (same message id) to 完成.
    assert.ok(calls.some((c) => c.method === 'sendMessage' && c.body.message_thread_id && /節點 <code>research<\/code>/.test(c.body.text)));
    const boardId = wf.engine.get(run.id).statusMessageId;
    const boardEdit = (re: RegExp) => calls.some((c) => c.method === 'editMessageText' && c.body.message_id === boardId && re.test(c.body.text));
    // The final board edit goes out after the run ends (an async Telegram call): wait for it.
    await until(() => boardEdit(/完成/), 20_000, 'board edited to done');
    assert.ok(calls.filter((c) => c.method === 'editMessageText' && c.body.message_id === boardId).length >= 3);
    // Persisted on disk.
    wf.engine.flush();
    const onDisk = JSON.parse(fs.readFileSync(path.join(home, 'workflow-runs', `${run.id}.json`), 'utf8'));
    assert.equal(onDisk.status, 'ok');
  } finally {
    wf.stop();
    await stop();
    await manager.shutdown().catch(() => {});
    ipc.close();
  }
});
