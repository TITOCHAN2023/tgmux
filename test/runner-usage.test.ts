import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AcpUsage, AgyUsage, ClaudeStreamUsage, ClaudeTranscriptUsage, CodexUsage } from '../src/runners/usage.ts';

test('claude transcript: one count per message id, context from the last message', () => {
  const t = new ClaudeTranscriptUsage();
  const u1 = { input_tokens: 2, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: 5 };
  // Same API message written as two entries (text + tool_use).
  t.onEntry({ type: 'assistant', message: { id: 'm1', model: 'claude-x', usage: u1 } });
  t.onEntry({ type: 'assistant', message: { id: 'm1', model: 'claude-x', usage: u1 } });
  t.onEntry({ type: 'assistant', isSidechain: true, message: { id: 'side', usage: u1 } });
  t.onEntry({ type: 'assistant', message: { id: 'm2', model: 'claude-x', usage: { input_tokens: 1, cache_read_input_tokens: 120, output_tokens: 8 } } });
  assert.deepEqual(t.flush(), { inputTokens: 3, outputTokens: 13, cacheReadTokens: 220, cacheWriteTokens: 10, contextUsed: 121, model: 'claude-x' });
  assert.equal(t.flush(), undefined);
});

test('claude stream: cost is turned into a per-turn delta; window from modelUsage', () => {
  const s = new ClaudeStreamUsage();
  s.onAssistant({ model: 'm', usage: { input_tokens: 1, cache_read_input_tokens: 50 } });
  const a = s.onResult({ usage: { input_tokens: 4, output_tokens: 6 }, total_cost_usd: 0.004, modelUsage: { m: { contextWindow: 1000000 } } })!;
  assert.equal(a.costUsd, 0.004);
  assert.equal(a.contextUsed, 51);
  assert.equal(a.contextWindow, 1000000);
  const b = s.onResult({ usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0.01, modelUsage: { m: {} } })!;
  assert.ok(Math.abs(b.costUsd! - 0.006) < 1e-9);
  assert.equal(b.contextUsed, undefined);
});

const bd = (n: number) => ({ totalTokens: n * 4, inputTokens: n * 2, cachedInputTokens: n, cacheWriteInputTokens: 0, outputTokens: n, reasoningOutputTokens: 0 });

test('codex: turn usage = latest total - (first total - first last), duplicates ignored', () => {
  const c = new CodexUsage();
  c.onUpdate({ tokenUsage: { total: bd(110), last: bd(10), modelContextWindow: 1000 } });
  c.onUpdate({ tokenUsage: { total: bd(120), last: bd(10) } });
  c.onUpdate({ tokenUsage: { total: bd(120), last: bd(10) } });
  // delta = bd(20): input 40 of which cached 20 -> fresh 20
  assert.deepEqual(c.flush(), { inputTokens: 20, outputTokens: 20, cacheReadTokens: 20, contextUsed: 30, contextWindow: 1000 });
  assert.equal(c.flush(), undefined);
  c.onUpdate({ tokenUsage: { total: bd(200), last: bd(10) } });
  c.onUpdate({ tokenUsage: { total: bd(150), last: bd(10) } }); // regression -> drop
  assert.equal(c.flush(), undefined);
});

test('acp: usage_update context + cumulative cost delta, prompt result tokens', () => {
  const a = new AcpUsage();
  a.onUpdate({ used: 100, size: 1000, cost: { amount: 0.5, currency: 'USD' } });
  assert.deepEqual(a.flush({ usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 2 } }), { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, contextUsed: 100, contextWindow: 1000, costUsd: 0.5 });
  a.onUpdate({ used: 150, size: 1000, cost: { amount: 0.75, currency: 'USD' } });
  assert.equal(a.flush({}).costUsd, 0.25);
  assert.equal(new AcpUsage().flush({ stopReason: 'end_turn' }), undefined);
});

test('agy: sums PLANNER_RESPONSE steps', () => {
  const g = new AgyUsage();
  g.onEntry({ source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'g', input_tokens: 100, cache_read_tokens: 0, output_tokens: 5 });
  g.onEntry({ source: 'USER', type: 'USER_INPUT', input_tokens: 999 });
  g.onEntry({ source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'g', input_tokens: 10, cache_read_tokens: 90, output_tokens: 7 });
  assert.deepEqual(g.flush(), { inputTokens: 110, cacheReadTokens: 90, outputTokens: 12, contextUsed: 107, model: 'g' });
  assert.equal(g.flush(), undefined);
});
