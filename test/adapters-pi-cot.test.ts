// Ported from botmux (MIT), test/pi-cot.test.ts. See THIRD_PARTY_NOTICES.md.
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from './fixtures/vitest-shim.js';
import { drainPiTranscript, resetPiPendingTurnState } from '../src/adapters/services/pi-transcript.js';
import type { CotEntry } from '../src/adapters/types.js';

const SESSION_ID = 'eef935b5-4201-4e59-8bc7-06f03aa3388c';
const NOW = Date.parse('2026-09-29T04:00:00Z');
let root: string;
let path: string;

function row(message: Record<string, unknown>, time = NOW): object {
  return { type: 'message', timestamp: new Date(time).toISOString(), message };
}
function user(text: string, time = NOW): object {
  return row({ role: 'user', content: [{ type: 'text', text }] }, time);
}
function assistant(content: object[], stopReason = 'toolUse', time = NOW): object {
  return row({ role: 'assistant', content, stopReason }, time);
}
function append(...rows: object[]): void {
  appendFileSync(path, rows.map(value => JSON.stringify(value)).join('\n') + '\n');
}
function entries(): CotEntry[] {
  return drainPiTranscript(path, 0).events.flatMap(event => event.cotEntries ?? []);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'botmux-pi-cot-'));
  path = join(root, `2026-09-29T04-00-00Z_${SESSION_ID}.jsonl`);
  writeFileSync(path, '');
  resetPiPendingTurnState();
});
afterEach(() => {
  resetPiPendingTurnState();
  rmSync(root, { recursive: true, force: true });
});

describe('Pi activity through the structured bridge', () => {




  it('extracts a long command/path before truncating arguments and bounds tool results', () => {
    const command = `echo ${'x'.repeat(700)}`;
    append(assistant([
      { type: 'toolCall', id: 'bash-1', name: 'bash', arguments: { command } },
      { type: 'toolCall', id: 'write-1', name: 'write', arguments: { content: 'x'.repeat(2000), path: 'src/large.ts' } },
    ]), row({ role: 'toolResult', toolCallId: 'bash-1', content: [{ type: 'text', text: 'x'.repeat(2000) }] }));
    expect(entries()).toMatchObject([
      { kind: 'tool_call', subject: command, args: expect.stringMatching(/…$/) },
      { kind: 'tool_call', subject: 'src/large.ts', args: expect.stringMatching(/…$/) },
      { kind: 'tool_result', result: `${'x'.repeat(800)}…` },
    ]);
    expect(entries().filter(entry => entry.kind === 'tool_call').every(entry => entry.args.length === 601)).toBe(true);
  });

  it('keeps empty/image-only results so the matching tool can finish', () => {
    append(row({ role: 'toolResult', toolCallId: 'image-1', content: [{ type: 'image', data: 'private-bytes' }] }));
    expect(entries()).toEqual([{ kind: 'tool_result', id: 'image-1', result: '' }]);
  });

  it('ignores envelopes, redacted thinking, signatures, malformed blocks and retry errors', () => {
    append(
      user('<botmux_routing>hidden</botmux_routing>'),
      row({ role: 'system', content: [{ type: 'text', text: 'system rules' }] }),
      { type: 'custom', data: { content: 'internal extension state' } },
      row({ role: 'bashExecution', content: [{ type: 'text', text: 'local command' }] }),
      assistant([
        { type: 'thinking', thinking: 'redacted-content', redacted: true },
        { type: 'thinking', thinkingSignature: 'secret-signature' },
        { type: 'text', text: '  \n ' },
        { type: 'toolCall', name: 'bash' },
        { type: 'toolCall', id: 'broken', name: 123 },
        { type: 'image', data: 'private-image' },
      ]),
      assistant([{ type: 'thinking', thinking: 'partial error' }, { type: 'text', text: 'provider error' }], 'error'),
      assistant([{ type: 'text', text: 'interrupted partial' }], 'aborted'),
      row({ role: 'toolResult', content: [{ type: 'text', text: 'orphan' }] }),
    );
    expect(entries()).toEqual([]);
  });



  it('waits for a complete UTF-8 JSONL line and delivers activity once across drains', () => {
    append(user('读取文件'));
    const first = drainPiTranscript(path, 0);
    const line = JSON.stringify(assistant([{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: '中文.ts' } }]));
    const bytes = Buffer.from(line + '\n');
    const split = bytes.indexOf(Buffer.from('中文')) + 1;
    appendFileSync(path, bytes.subarray(0, split));
    const partial = drainPiTranscript(path, first.newOffset);
    expect(partial.events).toEqual([]);
    expect(partial.newOffset).toBe(first.newOffset);
    appendFileSync(path, bytes.subarray(split));
    const completed = drainPiTranscript(path, partial.newOffset);
    expect(completed.events[0].cotEntries).toMatchObject([{ kind: 'tool_call', subject: '中文.ts' }]);
    expect(drainPiTranscript(path, completed.newOffset).events).toEqual([]);
  });
});
