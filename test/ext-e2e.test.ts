/**
 * End to end through a real daemon (`src/cli.ts start` under tsx, no build needed): fake Bot API, a
 * fake bash TUI agent on an isolated tmux server (TGMUX_TMUX_SOCKET=tgmux-plg-<pid>), a fake model
 * upstream.
 *
 *  - plugin installed + enabled with the CLI: auto host service, Telegram /plug_hi answered by it,
 *    command in the menu, plugin skill listed in the session prompt and readable from the session;
 *  - model proxy: the session gets ANTHROPIC_BASE_URL, a call goes to the fake upstream with the key
 *    from the secret store, its usage lands in the ledger;
 *  - decisions: the agent runs `tgmux decide ask`, the card shows in the steward chat, the owner
 *    taps an option, the answer arrives in the session as a new message.
 *
 * Needs tmux.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');
const TSX = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
// Per process: node --test runs files in parallel, and other checkouts may run the suite at the same time.
const TMUX_SOCKET = `tgmux-plg-${process.pid}`;
const hasTmux = spawnSync('tmux', ['-V']).status === 0;

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-e2e-'));
const home = path.join(base, 'home');
const out = path.join(base, 'out');
const work = path.join(base, 'work');
for (const d of [home, out, work]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TGMUX_|BOTMUX_|CLAUDE_CODE_)/.test(k) && k !== 'CLAUDECODE' && k !== 'BASH_ENV' && k !== 'ENV' && !/proxy/i.test(k))),
  TGMUX_HOME: home,
  TGMUX_SOCK: path.join(base, 'd.sock'),
  TGMUX_TMUX_SOCKET: TMUX_SOCKET,
  TGMUX_BOT_TOKEN: '555:XYZ',
  TGMUX_MASTER_KEY: 'a'.repeat(64),
  // tmux runs pane commands through $SHELL: keep a plain one (an outer harness may wrap it and reset PATH).
  SHELL: '/bin/bash',
  PATH: (process.env.PATH ?? '').split(':').filter((d) => d && !d.includes('.botmux')).join(':'),
};

const NODE_ARGS = ['--import', TSX, CLI];
const cli = (args: string[], input?: string) => execFileSync(process.execPath, [...NODE_ARGS, ...args], { env, input, encoding: 'utf8', timeout: 60_000 });

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const p = (s.address() as any).port;
  await new Promise((r) => s.close(r));
  return p;
}

async function until<T>(fn: () => T | undefined | false, ms = 30_000, what = 'condition'): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

// ---- fake Bot API
const calls: { method: string; body: any }[] = [];
let queue: any[] = [];
let updateId = 1;
let msgId = 5000;
let tg: http.Server;
// ---- fake model upstream
const upstreamSeen: { headers: http.IncomingHttpHeaders; body: any }[] = [];
let up: http.Server;
let daemon: ChildProcess | undefined;
let daemonLog = '';

before(async () => {
  tg = http.createServer((req, res) => {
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
          return q.length ? reply(q) : setTimeout(() => reply([]), 100);
        }
        case 'sendMessage':
          return reply({ message_id: ++msgId, date: 0, chat: { id: json.chat_id, type: json.chat_id > 0 ? 'private' : 'supergroup' }, text: json.text });
        case 'getChat':
          return reply({ id: json.chat_id, type: 'private' });
        default:
          return reply(true);
      }
    });
  });
  await new Promise<void>((r) => tg.listen(0, '127.0.0.1', () => r()));
  env.TGMUX_TELEGRAM_API = `http://127.0.0.1:${(tg.address() as any).port}`;

  up = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      upstreamSeen.push({ headers: req.headers, body: b ? JSON.parse(b) : undefined });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'm1', model: 'claude-e2e', content: [{ type: 'text', text: 'pong' }], usage: { input_tokens: 21, output_tokens: 4 } }));
    });
  });
  await new Promise<void>((r) => up.listen(0, '127.0.0.1', () => r()));
});

after(async () => {
  if (daemon && daemon.exitCode === null) {
    daemon.kill('SIGTERM');
    await new Promise((r) => {
      const t = setTimeout(() => (daemon!.kill('SIGKILL'), r(undefined)), 8000);
      daemon!.once('exit', () => (clearTimeout(t), r(undefined)));
    });
  }
  spawnSync('tmux', ['-L', TMUX_SOCKET, 'kill-server']);
  fs.rmSync(path.join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid?.()}`, TMUX_SOCKET), { force: true });
  tg?.closeAllConnections();
  tg?.close();
  up?.closeAllConnections();
  up?.close();
});

// Absolute path: tmux gives panes the PATH of the tmux client, not the session env (see the routing block).
const AGENT = `#!/usr/bin/env bash
OUT=${JSON.stringify(out)}
tgmux() { ${JSON.stringify(process.execPath)} --import ${JSON.stringify(TSX)} ${JSON.stringify(CLI)} "$@"; }
emit() { printf '\\033]7501;state=%s\\007' "$1"; }
printf '\\033[?2004h'
emit idle
buf=''
n=0
while IFS= read -r line; do
  buf+="$line"$'\\n'
  case "$line" in *$'\\e[201~'*) ;; *) continue ;; esac
  text="$buf"; buf=''
  emit working
  n=$((n+1))
  printf '%s' "$text" > "$OUT/msg-$n.txt"
  case "$text" in
    *PROXY*)
      env > "$OUT/env.txt"
      node -e 'fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": "cli-own-key" }, body: JSON.stringify({ model: "claude-e2e", max_tokens: 5, messages: [{ role: "user", content: "ping" }] }) }).then(r => r.text()).then(t => process.stdout.write(t), e => process.stdout.write(String(e)))' > "$OUT/proxy.json" 2>&1
      tgmux plugin skill e2e/e2e-skill > "$OUT/skill.txt" 2>&1
      ;;
    *DECIDE*)
      tgmux decide ask "要部署到正式環境嗎？" --option "A=部署" --option "B=先不要" --recommend B > "$OUT/ask.json" 2> "$OUT/ask.err"
      ;;
  esac
  um="\${text##*<user_message>}" # the instructions mention the reply format too: look at the message only
  case "$um" in *決策回覆*) printf '%s' "$text" > "$OUT/answer.txt" ;; esac
  tgmux send --response-kind final "ok $n" >/dev/null 2>>"$OUT/send.err"
  emit done
done
`;

const SERVICE = `
const http = require('node:http');
const fs = require('node:fs');
fs.writeFileSync(process.env.TGMUX_PLUGIN_HOME + '/env.json', JSON.stringify(Object.keys(process.env)));
http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', () => {
    if (req.headers.authorization !== 'Bearer ' + process.env.TGMUX_PLUGIN_TOKEN) return res.writeHead(401).end();
    const j = JSON.parse(b);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ schemaVersion: 1, reply: { text: 'plugin says: ' + j.args + ' (' + j.sender.userId + ')' } }));
  });
}).listen(Number(process.env.PORT), '127.0.0.1');
`;

const push = (u: any) => queue.push({ update_id: updateId++, ...u });
const dm = (text: string) => push({ message: { message_id: ++msgId, date: Math.floor(Date.now() / 1000), chat: { id: 7, type: 'private' }, from: { id: 7, is_bot: false, first_name: 'Owner' }, text, ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] } : {}) } });
const read = (f: string) => (fs.existsSync(path.join(out, f)) ? fs.readFileSync(path.join(out, f), 'utf8') : '');

test('daemon: plugin command + service, plugin skill, model proxy usage, decision card round trip', { skip: !hasTmux ? 'needs tmux' : false, timeout: 240_000 }, async () => {
  const agentFile = path.join(base, 'agent.sh');
  fs.writeFileSync(agentFile, AGENT, { mode: 0o700 });

  // plugin package
  const plug = path.join(base, 'plugin');
  const svcPort = await freePort();
  fs.mkdirSync(path.join(plug, 'skills', 'e2e-skill'), { recursive: true });
  fs.mkdirSync(path.join(plug, 'service'), { recursive: true });
  fs.mkdirSync(path.join(plug, 'commands'), { recursive: true });
  fs.writeFileSync(path.join(plug, 'skills', 'e2e-skill', 'SKILL.md'), '---\nname: e2e-skill\ndescription: "E2E helper"\n---\n\nE2E SKILL BODY\n');
  fs.writeFileSync(path.join(plug, 'service', 'server.cjs'), SERVICE);
  fs.writeFileSync(path.join(plug, 'commands', 'index.json'), JSON.stringify({ commands: [{ name: '/plug_hi', description: 'say hi' }] }));
  fs.writeFileSync(path.join(plug, 'package.json'), JSON.stringify({ name: 'tgmux-plugin-e2e', version: '0.1.0', keywords: ['tgmux-plugin'], tgmux: { id: 'e2e', service: { mode: 'auto', command: ['node', './service/server.cjs'], port: svcPort } } }));

  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({
      allowedUsers: [7],
      admins: [7],
      defaultCwd: work,
      defaultAgent: 'fake',
      agents: { fake: { driver: 'tui', command: ['/bin/bash', agentFile], options: { profile: 'kimi', adapter: false, modelProxy: { protocols: ['anthropic'] } } } },
      screenshot: { defaultMode: 'hidden' },
      dashboard: { enabled: false },
      history: { enabled: false },
      welcomeDm: false,
      streamMode: 'edit',
      modelProxy: { enabled: true, upstreams: { fakeant: { protocol: 'anthropic', baseUrl: `http://127.0.0.1:${(up.address() as any).port}`, keySecret: 'proxy-fakeant' } } },
      steward: { enabled: true, chatId: 7 },
    }),
    { mode: 0o600 },
  );
  assert.match(cli(['plugin', 'install', plug]), /已安裝 e2e 0\.1\.0/);
  assert.match(cli(['plugin', 'enable', 'e2e']), /已啟用 e2e/);
  assert.match(cli(['plugin', 'list']), /e2e\s+0\.1\.0\s+所有 bot\s+skills\(1\) commands\(1\) service\(auto\)/);
  assert.match(cli(['model-proxy', 'key', 'set', 'fakeant'], 'sk-e2e-key\n'), /已加密存入 proxy-fakeant/);
  assert.ok(!fs.readFileSync(path.join(home, 'secrets.json'), 'utf8').includes('sk-e2e-key'));

  daemon = spawn(process.execPath, [...NODE_ARGS, 'start'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  daemon.stdout!.on('data', (c) => (daemonLog += c));
  daemon.stderr!.on('data', (c) => (daemonLog += c));
  try {
    // Started: polling and IPC (CLI calls below need the socket; the menu can be set before it listens).
    await until(() => /telegram: polling/.test(daemonLog) && /ipc listening/.test(daemonLog), 60_000, 'daemon start');
    // menu carries the plugin command and /decisions
    const menu = await until(() => calls.filter((c) => c.method === 'setMyCommands').map((c) => c.body.commands.map((x: any) => x.command)).find((l: string[]) => l.includes('plug_hi')), 60_000, 'menu');
    assert.ok(menu.includes('decisions'));
    assert.match(cli(['plugin', 'service', 'status']), /e2e\s+running\s+auto/);

    // 1. plugin slash command → host service → reply (no session)
    await until(() => fs.existsSync(path.join(home, 'plugins', 'home', 'e2e', 'env.json')), 30_000, 'service');
    const svcEnv: string[] = JSON.parse(fs.readFileSync(path.join(home, 'plugins', 'home', 'e2e', 'env.json'), 'utf8'));
    assert.ok(svcEnv.includes('TGMUX_PLUGIN_TOKEN') && !svcEnv.includes('TGMUX_BOT_TOKEN') && !svcEnv.includes('TGMUX_MASTER_KEY'));
    dm('/plug_hi world');
    await until(() => calls.find((c) => c.method === 'sendMessage' && /plugin says: world \(7\)/.test(c.body.text)), 30_000, 'plugin reply');

    // 2. a turn that uses the model proxy and reads the plugin skill
    dm('PROXY please');
    await until(() => read('proxy.json').includes('pong') && read('skill.txt'), 90_000, 'proxy call');
    const first = read('msg-1.txt');
    assert.match(first, /e2e\/e2e-skill：E2E helper/, 'plugin skills listed in the prompt');
    assert.match(first, /tgmux decide ask/, 'decision hint in the prompt');
    assert.match(read('skill.txt'), /E2E SKILL BODY/);
    const sessEnv = read('env.txt');
    assert.match(sessEnv, /ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:\d+\/s\/[\w-]+\.[\w-]{32}\/anthropic/);
    assert.ok(!/OPENAI_BASE_URL/.test(sessEnv));
    assert.equal(upstreamSeen[0].headers['x-api-key'], 'sk-e2e-key', 'key swapped in from the secret store');
    const ledgerDir = path.join(home, 'usage');
    const usage = await until(() => {
      const recs = fs.existsSync(ledgerDir) ? fs.readdirSync(ledgerDir).flatMap((f) => fs.readFileSync(path.join(ledgerDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))) : [];
      return recs.find((r) => r.inputTokens === 21 && r.outputTokens === 4);
    }, 30_000, 'ledger');
    assert.equal(usage.model, 'claude-e2e');
    await until(() => calls.some((c) => /^(sendMessage|editMessageText)$/.test(c.method) && /ok 1\n\n<i>(?:[^<]* · )?輸入 21 · 輸出 4<\/i>/.test(c.body.text)), 60_000, 'final 1 with the proxy usage in the footer');

    // 3. decision: ask from the session → card with buttons in the steward chat → tap → answer in the session
    dm('DECIDE now');
    const ask = await until(() => {
      try {
        return JSON.parse(read('ask.json'));
      } catch {
        return undefined;
      }
    }, 90_000, `decide ask (${read('ask.err')})`);
    assert.equal(ask.success, true);
    const card = await until(() => calls.find((c) => c.method === 'sendMessage' && /待你拍板/.test(c.body.text)), 30_000, 'card');
    assert.equal(card.body.chat_id, 7);
    const buttons = card.body.reply_markup.inline_keyboard.flat();
    const b = buttons.find((x: any) => x.callback_data === `dc:a:${ask.id}:1`);
    assert.ok(b, JSON.stringify(buttons));
    await until(() => calls.some((c) => /^(sendMessage|editMessageText)$/.test(c.method) && /ok 2/.test(c.body.text)), 60_000, 'final 2');
    push({ callback_query: { id: 'cb1', chat_instance: 'x', from: { id: 7, is_bot: false, first_name: 'Owner' }, message: { message_id: 1, date: 0, chat: { id: 7, type: 'private' } }, data: b.callback_data } });
    await until(() => calls.find((c) => c.method === 'answerCallbackQuery' && /已選 B/.test(c.body.text)), 30_000, 'callback');
    const answer = await until(() => read('answer.txt'), 90_000, 'answer in session');
    assert.match(answer, new RegExp(`tgmux 決策回覆 #${ask.id}`));
    assert.match(answer, /決定：B — 先不要/);
    await until(() => calls.find((c) => c.method === 'editMessageText' && /已拍板/.test(c.body.text) && /已交回會話/.test(c.body.text)), 30_000, 'card edited');
  } catch (e) {
    console.error(daemonLog.slice(-4000));
    console.error(JSON.stringify(calls.filter((c) => !/getUpdates/.test(c.method)).map((c) => [c.method, c.body.text ?? c.body.commands?.length]), null, 0).slice(-3000));
    throw e;
  } finally {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const exited = new Promise((r) => daemon!.once('exit', r));
      daemon.kill('SIGTERM');
      await exited;
    }
  }
  // shutdown stopped the host service
  const listening = () => new Promise<boolean>((r) => net.connect(svcPort, '127.0.0.1').once('connect', function (this: net.Socket) { this.destroy(); r(true); }).once('error', () => r(false)));
  const t0 = Date.now();
  while (await listening()) {
    if (Date.now() - t0 > 10_000) throw new Error('host service still running after daemon stop');
    await new Promise((r) => setTimeout(r, 100));
  }
});
