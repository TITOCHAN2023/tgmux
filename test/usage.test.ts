import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { deltaOf, footerText, formatSummary, summarize, UsageLedger } from '../src/usage/ledger.ts';
import { usageCmd } from '../src/usage/cli.ts';

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-usage-'));
const ctx = { bot: 'b', sessionId: 's1', agent: 'claude', chatId: 1, threadId: 2, callerId: 9 };

test('ledger: daily files, zero deltas skipped, totals cumulative, ownership excluded from sums', () => {
  const l = new UsageLedger(dir());
  const day1 = Date.UTC(2026, 0, 1, 23, 0);
  const day2 = Date.UTC(2026, 0, 2, 1, 0);
  l.ownership(ctx, undefined, day1);
  let t = l.turn(ctx, undefined, { inputTokens: 10, outputTokens: 5, costUsd: 0.01 }, day1);
  assert.ok(t.record);
  assert.equal(l.turn(ctx, t.totals, { inputTokens: 0, outputTokens: -3 }, day1).record, undefined);
  t = l.turn(ctx, t.totals, { inputTokens: 1, outputTokens: 1, cacheReadTokens: 100, costUsd: 0.02 }, day2);
  assert.equal(t.record!.totalInputTokens, 11);
  assert.equal(t.record!.totalCacheReadTokens, 100);
  assert.equal(t.record!.totalCostUsd, 0.03);
  assert.deepEqual(fs.readdirSync(l.dir).sort(), ['usage-2026-01-01.jsonl', 'usage-2026-01-02.jsonl']);

  const all = l.read();
  assert.equal(all.records.length, 3);
  const s = summarize(all.records, 'agent');
  assert.equal(s.total.turns, 2);
  assert.equal(s.total.inputTokens, 11);
  assert.equal(s.total.costUsd, 0.03);
  // range filter skips files outside the day range
  assert.equal(l.read({ since: Date.UTC(2026, 0, 2) }).records.length, 1);

  // duplicate recordId lines (replay) count once; garbage lines are counted as invalid
  const f = path.join(l.dir, 'usage-2026-01-02.jsonl');
  fs.appendFileSync(f, fs.readFileSync(f, 'utf8') + 'not json\n{"x":1}\n');
  const again = l.read();
  assert.equal(again.invalid, 2);
  assert.equal(summarize(again.records, 'day').total.turns, 2);
  assert.match(formatSummary(summarize(again.records, 'chat', { invalid: again.invalid })), /1\/2[\s\S]*合計[\s\S]*2 行格式無效/);
});

test('deltaOf sanitizes; footerText never estimates', () => {
  assert.deepEqual(deltaOf({ inputTokens: -1, outputTokens: 2.6, cacheWriteTokens: NaN }), { inputTokens: 0, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.equal(footerText(undefined, undefined), '');
  assert.equal(footerText({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), '');
  assert.equal(footerText(undefined, { used: 12_345 }), '上下文 12k');
});

test('english: footer and summary table', async () => {
  const { withLocale } = await import('../src/i18n/index.ts');
  withLocale('en', () => {
    assert.equal(footerText({ inputTokens: 1000, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 }, { used: 50_000, window: 200_000 }), 'in 1.0k · out 20 · context 50k/200k (25%)');
    const table = formatSummary(summarize([], 'chat', { invalid: 1 }));
    assert.match(table, /Turns[\s\S]*Total[\s\S]*1 invalid line was skipped/);
    assert.doesNotMatch(table, /[　-鿿＀-￯]/);
  });
});

test('tgmux usage CLI', () => {
  const d = dir();
  const l = new UsageLedger(d);
  const now = Date.now();
  l.turn(ctx, undefined, { inputTokens: 1500, outputTokens: 20 }, now - 3600_000);
  l.turn({ ...ctx, agent: 'codex' }, undefined, { inputTokens: 1, outputTokens: 1 }, now - 10 * 86400_000);
  const lines: string[] = [];
  const orig = console.log;
  console.log = (s: string) => void lines.push(s);
  try {
    assert.equal(usageCmd(['--by', 'agent', '--json'], now, d), 0);
    const j = JSON.parse(lines.pop()!);
    assert.equal(j.rows.length, 1, '--since defaults to 7d');
    assert.equal(j.rows[0].key, 'claude');
    assert.equal(usageCmd(['--since', '30d', '--by', 'agent'], now, d), 0);
    assert.match(lines.join('\n'), /codex/);
    assert.throws(() => usageCmd(['--by', 'nope'], now, d));
  } finally {
    console.log = orig;
  }
});
