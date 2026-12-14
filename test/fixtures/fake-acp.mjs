// Minimal ACP agent over stdio (JSON-RPC 2.0).
import readline from 'node:readline';
const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
let cost = 0;
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.method === 'initialize') out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === 'session/new') out({ id: m.id, result: { sessionId: 's1' } });
  else if (m.method === 'session/prompt') {
    cost += 0.5;
    out({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } } });
    out({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 1234, size: 200000, cost: { amount: cost, currency: 'USD' } } } });
    out({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 2, totalTokens: 17 } } });
  }
});
