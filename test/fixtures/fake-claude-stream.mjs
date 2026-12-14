// Minimal stand-in for `claude -p --input-format stream-json --output-format stream-json`.
import readline from 'node:readline';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let turn = 0;
const ask = { questions: [{ question: 'Color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: 'cool' }] }] };
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.type === 'user') {
    turn++;
    out({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    out({ type: 'assistant', message: { model: 'claude-test', usage: { input_tokens: 3, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 7 }, content: [{ type: 'tool_use', name: 'AskUserQuestion', input: ask }] } });
    out({ type: 'control_request', request_id: `r${turn}`, request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: ask } });
  } else if (m.type === 'control_response') {
    out({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: JSON.stringify(m.response.response) } } });
    out({
      type: 'result', subtype: 'success', is_error: false, result: 'ok',
      total_cost_usd: 0.01 * turn,
      usage: { input_tokens: 5, output_tokens: 9, cache_read_input_tokens: 200, cache_creation_input_tokens: 30 },
      modelUsage: { 'claude-test': { contextWindow: 200000 } },
    });
  }
});
