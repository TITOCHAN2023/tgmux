// Stand-in for `codex` in tmux (codex-tmux driver): argv = <state dir> app-server ... --listen unix://SOCK
// runs a JSON-RPC app-server over WebSocket on the unix socket; argv = <state dir> -c ... resume ... --remote URL THREAD
// runs the fake TUI (fake-codex-tui.sh). The TUI writes each submitted line to <state dir>/inbox; the
// server turns it into a protocol turn: turn/started, token usage, a spawned collab agent, and
// turn/completed after TURN_MS (state file `turn-ms`, default 2500).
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
const send = (ws, o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
const all = (o) => conns.forEach((ws) => send(ws, o));
const bd = (n) => ({ totalTokens: n * 4, inputTokens: n * 2, cachedInputTokens: n, cacheWriteInputTokens: 0, outputTokens: n, reasoningOutputTokens: 0 });
const turns = [];
let status = 'idle';
let n = 0;

const server = http.createServer();
const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  conns.add(ws);
  ws.on('close', () => conns.delete(ws));
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    log(`<- ${m.method ?? m.id}`);
    if (m.method === 'initialize') send(ws, { id: m.id, result: {} });
    else if (m.method === 'thread/start') send(ws, { id: m.id, result: { thread: { id: 'th1', turns: [], status: { type: 'idle' } } } });
    else if (m.method === 'thread/resume') send(ws, { id: m.id, result: { thread: { id: 'th1', turns, status: { type: status } } } });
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
    all({ method: 'turn/completed', params: { threadId: 'th1', turn: { id, status: 'completed' } } });
    // The helper agent keeps running a while after the main turn.
    setTimeout(() => all({ method: 'turn/completed', params: { threadId: `kid${n}`, turn: { id: 'k', status: 'completed' } } }), 1500);
  }, ms);
}
