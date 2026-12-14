// Stand-in for `codex` in tmux (codex-tmux driver): argv = <state dir> app-server ... --listen unix://SOCK
// runs a JSON-RPC app-server over WebSocket on the unix socket; argv = <state dir> -c ... resume ... --remote URL THREAD
// runs the fake TUI (fake-codex-tui.sh). The TUI writes each submitted line to <state dir>/inbox; the
// server turns it into a protocol turn: turn/started, token usage, a spawned collab agent, and
// turn/completed after TURN_MS (state file `turn-ms`, default 2500).
// Like codex 0.163: a thread has a rollout (state file `rollout`) only once a turn completed, and
// `thread/resume` fails without one ("no rollout found"); the thread stays loaded in this process
// (`thread/loaded/list`, `thread/read`); turn notifications go to subscribed connections only
// (the ones that started or resumed the thread).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const [dir, ...args] = process.argv.slice(2);
if (!args.includes('app-server')) {
  const r = spawnSync('bash', [path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-codex-tui.sh'), dir], { stdio: 'inherit' });
  process.exit(r.status ?? 0);
}
const sock = args[args.indexOf('--listen') + 1].replace(/^unix:\/\//, '');
const log = (s) => fs.appendFileSync(path.join(dir, 'server.log'), s + '\n');
const conns = new Set();
const subscribed = new Set();
let loaded = false;
const rolloutFile = path.join(dir, 'rollout');
const send = (ws, o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
const all = (o) => subscribed.forEach((ws) => send(ws, o));
const noRollout = (ws, m) => send(ws, { id: m.id, error: { code: -32600, message: `no rollout found for thread id ${m.params?.threadId}` } });
const bd = (n) => ({ totalTokens: n * 4, inputTokens: n * 2, cachedInputTokens: n, cacheWriteInputTokens: 0, outputTokens: n, reasoningOutputTokens: 0 });
const turns = [];
let status = 'idle';
let n = 0;

const server = http.createServer();
const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  conns.add(ws);
  ws.on('close', () => (conns.delete(ws), subscribed.delete(ws)));
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    log(`<- ${m.method ?? m.id}`);
    if (m.method === 'initialize') send(ws, { id: m.id, result: {} });
    else if (m.method === 'thread/start') {
      loaded = true;
      subscribed.add(ws);
      send(ws, { id: m.id, result: { thread: { id: 'th1', turns: [], status: { type: 'idle' } } } });
    } else if (m.method === 'thread/resume') {
      if (!fs.existsSync(rolloutFile)) return noRollout(ws, m);
      loaded = true;
      subscribed.add(ws);
      send(ws, { id: m.id, result: { thread: { id: 'th1', turns: m.params?.excludeTurns ? [] : turns, status: { type: status } } } });
    } else if (m.method === 'thread/loaded/list') send(ws, { id: m.id, result: { data: loaded ? ['th1'] : [], nextCursor: null } });
    else if (m.method === 'thread/read') {
      if (!loaded && !fs.existsSync(rolloutFile)) return noRollout(ws, m);
      if (m.params?.includeTurns && !fs.existsSync(rolloutFile)) return noRollout(ws, m);
      send(ws, { id: m.id, result: { thread: { id: 'th1', turns: m.params?.includeTurns ? turns : [], status: { type: status } } } });
    }
    else if (m.method === 'turn/start') {
      send(ws, { id: m.id, result: { turn: { id: `tu${n + 1}` } } });
      fs.appendFileSync(path.join(dir, 'protocol-turns'), (m.params?.input?.[0]?.text ?? '') + '\n');
      startTurn(m.params?.input?.[0]?.text ?? '');
    } else if (m.method === 'turn/interrupt') send(ws, { id: m.id, result: {} });
    else if (m.id !== undefined && m.method) send(ws, { id: m.id, result: {} });
  });
});
fs.rmSync(sock, { force: true });
server.listen(sock, () => log('listening'));

const inbox = path.join(dir, 'inbox');
let seen = 0;
setInterval(() => {
  if (!fs.existsSync(inbox)) return;
  const lines = fs.readFileSync(inbox, 'utf8').split('\n').filter(Boolean);
  for (; seen < lines.length; seen++) startTurn(lines[seen]);
}, 100);

function startTurn(text) {
  const id = `tu${++n}`;
  const turn = { id, status: 'inProgress', startedAt: Math.floor(Date.now() / 1000), items: [{ type: 'agentMessage', id: `m${n}`, text: `echo: ${text.slice(0, 40)}` }] };
  turns.push(turn);
  status = 'active';
  all({ method: 'turn/started', params: { threadId: 'th1', turn: { id } } });
  all({ method: 'thread/tokenUsage/updated', params: { threadId: 'th1', turnId: id, tokenUsage: { total: bd(10 * n), last: bd(10), modelContextWindow: 258000 } } });
  all({ method: 'item/started', params: { threadId: 'th1', item: { type: 'collabAgentToolCall', id: `c${n}`, tool: 'spawnAgent', prompt: 'helper', receiverThreadIds: [`kid${n}`], agentsStates: {} } } });
  all({ method: 'item/completed', params: { threadId: 'th1', item: { type: 'collabAgentToolCall', id: `c${n}`, tool: 'spawnAgent', status: 'completed', receiverThreadIds: [`kid${n}`], agentsStates: { [`kid${n}`]: { status: 'running', message: null } } } } });
  const ms = Number(fs.existsSync(path.join(dir, 'turn-ms')) ? fs.readFileSync(path.join(dir, 'turn-ms'), 'utf8') : 2500);
  setTimeout(() => {
    turn.status = 'completed';
    status = 'idle';
    fs.writeFileSync(rolloutFile, 'th1\n');
    all({ method: 'turn/completed', params: { threadId: 'th1', turn: { id, status: 'completed' } } });
    // The helper agent keeps running a while after the main turn: 1.5 s, or with a state file
    // `helper-hold` until the test writes `helper-done` (no race with a slow screen turn end).
    const kid = `kid${id.slice(2)}`;
    const finish = () => all({ method: 'turn/completed', params: { threadId: kid, turn: { id: 'k', status: 'completed' } } });
    if (!fs.existsSync(path.join(dir, 'helper-hold'))) setTimeout(finish, 1500);
    else {
      const t = setInterval(() => fs.existsSync(path.join(dir, 'helper-done')) && (clearInterval(t), finish()), 100);
    }
  }, ms);
}
