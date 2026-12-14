// Minimal stand-in for `codex app-server` (JSON-RPC over stdio, no "jsonrpc" field).
import readline from 'node:readline';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const bd = (n) => ({ totalTokens: n * 4, inputTokens: n * 2, cachedInputTokens: n, cacheWriteInputTokens: 0, outputTokens: n, reasoningOutputTokens: 0 });
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.method === 'initialize') out({ id: m.id, result: {} });
  else if (m.method === 'thread/start' || m.method === 'thread/resume') out({ id: m.id, result: { thread: { id: 'th1' } } });
  // An older app-server without thread/name/set is simulated by the name "OLD".
  else if (m.method === 'thread/name/set') out(m.params?.name === 'OLD' ? { id: m.id, error: { code: -32601, message: 'Method not found' } } : m.params?.threadId === 'th1' ? { id: m.id, result: {} } : { id: m.id, error: { code: -32000, message: 'no such thread' } });
  else if (m.method === 'turn/start') {
    out({ id: m.id, result: { turn: { id: 'tu1' } } });
    out({ method: 'turn/started', params: { threadId: 'th1', turn: { id: 'tu1' } } });
    // A thread that already used 100 tokens of each kind before this turn.
    out({ method: 'thread/tokenUsage/updated', params: { threadId: 'th1', turnId: 'tu1', tokenUsage: { total: { ...bd(110) }, last: bd(10), modelContextWindow: 258000 } } });
    out({ id: 900, method: 'item/tool/requestUserInput', params: { threadId: 'th1', turnId: 'tu1', itemId: 'i1', isBlocking: true, questions: [
      { id: 'db', header: 'DB', question: 'Which DB?', isOther: true, options: [{ label: 'SQLite', description: 'file' }, { label: 'Postgres', description: 'server' }] },
      { id: 'name', header: 'Name', question: 'Project name?', options: null },
    ] } });
  } else if (m.id === 900) {
    out({ method: 'item/started', params: { threadId: 'th1', item: { type: 'agentMessage' } } });
    out({ method: 'item/agentMessage/delta', params: { threadId: 'th1', delta: JSON.stringify(m.result ?? { error: m.error?.message }) } });
    out({ method: 'thread/tokenUsage/updated', params: { threadId: 'th1', turnId: 'tu1', tokenUsage: { total: bd(120), last: bd(10), modelContextWindow: 258000 } } });
    out({ method: 'thread/tokenUsage/updated', params: { threadId: 'th1', turnId: 'tu1', tokenUsage: { total: bd(120), last: bd(10), modelContextWindow: 258000 } } });
    out({ method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'tu1', status: 'completed' } } });
  }
});
