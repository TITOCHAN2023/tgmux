import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ReplyStream } from '../src/reply.ts';
import { isRichUnsupported, panelToRich, richSafeMarkdown, richState } from '../src/rich.ts';
import { isSubtask, PHASE_LABEL, runningSubtasks, statusHeader, statusPanel, STALL_MS, type StatusModel } from '../src/status.ts';
import type { Target } from '../src/store.ts';
import type { SendOpts, Transport } from '../src/transport.ts';

const T: Target = { chatId: 5 };

class MemTx implements Transport {
  n = 0;
  msgs = new Map<number, { html: string; opts?: SendOpts }>();
  fail?: (html: string, opts?: SendOpts) => Error | undefined;
  async send(_t: Target, html: string, opts?: SendOpts) {
    const err = this.fail?.(html, opts);
    if (err) throw err;
    this.msgs.set(++this.n, { html, opts });
    return this.n;
  }
  async edit(_t: Target, id: number, html: string, opts?: SendOpts) {
    const err = this.fail?.(html, opts);
    if (err) throw err;
    this.msgs.set(id, { html, opts });
  }
  async sendFile() {}
  async typing() {}
  async react() {}
  last() {
    return this.msgs.get(this.n)!;
  }
}

const settle = async () => {
  await new Promise((r) => setTimeout(r, 10));
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

const model = (p: Partial<StatusModel>): StatusModel => ({ phase: 'thinking', agent: 'claude', elapsedMs: 300_000, tools: [], showTools: true, ...p });

// ---------------------------------------------------------------- header: colors, stall, subtasks

test('header colors follow the botmux palette', () => {
  assert.match(PHASE_LABEL.thinking, /^🔵/);
  assert.match(PHASE_LABEL.tool, /^🔵/);
  assert.match(PHASE_LABEL.waiting, /^🟡/);
  assert.match(PHASE_LABEL.done, /^🟢/);
  assert.match(PHASE_LABEL.error, /^🔴/);
  assert.match(PHASE_LABEL.interrupted, /^🟠/);
});

test('stalled header: ⚠️ 長時間無進展 · 最後動作 Xm 前, with a hint; never while waiting on the user or finished', () => {
  const h = statusHeader(model({ phase: 'tool', stalledMs: 185_000, tools: [{ s: 'Bash: sleep 999' }] }));
  assert.match(h, /^<b>⚠️ 長時間無進展<\/b> · 最後動作 3m 前 · claude · 5m00s/);
  assert.match(statusPanel(model({ stalledMs: STALL_MS, stallHint: '可以試試：📸 看目前畫面' }), 4000), /<i>可以試試：📸 看目前畫面<\/i>/);
  assert.doesNotMatch(statusHeader(model({ phase: 'waiting', stalledMs: 600_000 })), /長時間無進展/);
  assert.doesNotMatch(statusHeader(model({ phase: 'done', stalledMs: 600_000 })), /長時間無進展/);
  assert.doesNotMatch(statusHeader(model({ stalledMs: STALL_MS - 1 })), /長時間無進展/);
});

test('subtask count: Claude Task / Agent and Codex collab calls in flight', () => {
  assert.ok(isSubtask('🔧 Task: review the diff'));
  assert.ok(isSubtask('Agent: explore'));
  assert.ok(isSubtask('🔧 collab: spawn_agent'));
  assert.ok(!isSubtask('🔧 Bash: task list'));
  assert.ok(!isSubtask('TaskList'));
  const tools = [{ s: '🔧 Task: a' }, { s: '🔧 Task: b', ok: true }, { s: '🔧 Agent: c' }, { s: '🔧 Bash: ls' }];
  assert.equal(runningSubtasks({ tools }), 2);
  assert.match(statusHeader(model({ phase: 'tool', tools })), /🧩 子任務 2 個執行中/);
  assert.doesNotMatch(statusHeader(model({ phase: 'done', tools })), /子任務/);
});

test('reply stream: stall detection from the last event, hint names the buttons, 🔄 restart offered', async () => {
  let now = 1_000_000;
  const tx = new MemTx();
  const r = new ReplyStream(tx, T, { intervalMs: 0, tickMs: 0, agent: 'gemini', stopData: 'stop:x', shotData: 'shot:x', restartData: 'restart:x', now: () => now });
  await r.begin();
  r.tool('🔧 Shell: make', 't1');
  await settle();
  now += 119_000;
  assert.equal(r.stalled, false);
  now += 2_000;
  assert.equal(r.stalled, true);
  r.text('x'); // any output is progress
  assert.equal(r.stalled, false);
  now += 150_000;
  r.waiting(true);
  assert.equal(r.stalled, false, 'waiting on the user is not a stall');
  r.waiting(false);
  now += 130_000;
  await r.begin(); // force a flush
  const m = tx.last();
  assert.match(m.html, /⚠️ 長時間無進展<\/b> · 最後動作 2m 前/);
  assert.match(m.html, /📸 看目前畫面.*🔄 重啟 CLI.*⏹ 停止後再 🔁 重試/);
  assert.deepEqual(m.opts!.buttons!.map((row) => row.map((b) => b.data)), [['stop:x', 'shot:x'], ['restart:x']]);
  await r.finish('done');
  assert.doesNotMatch(tx.last().html, /長時間無進展/);
});

// ---------------------------------------------------------------- rich messages

test('rich markdown: prose made safe, code untouched', () => {
  const md = 'Costs $5 and $10, ||not a spoiler||, a==b, <div> & <b>ok</b>\n`echo $HOME` stays\n```sh\necho $PATH || true\n```\n| a | b |\n|---|---|\n| 1 | 2 |';
  const out = richSafeMarkdown(md);
  assert.match(out, /Costs \\\$5 and \\\$10/);
  assert.match(out, /\\\|\\\|not a spoiler\\\|\\\|/);
  assert.match(out, /a\\=\\=b/);
  assert.match(out, /&lt;div> & <b>ok<\/b>/);
  assert.match(out, /`echo \$HOME` stays/);
  assert.match(out, /```sh\necho \$PATH \|\| true\n```/);
  assert.match(out, /\| a \| b \|/, 'tables untouched');
});

test('rich panel: markdown specials as character references, quotes on one line', () => {
  const html = statusPanel(model({ phase: 'tool', tools: [{ s: 'Bash: ls *.ts | wc', ok: true }, { s: 'Read: a_b.ts' }], thinking: 'x' }), 4000);
  const rich = panelToRich(html);
  assert.doesNotMatch(rich.replace(/<[^>]+>/g, ''), /[*_|]/);
  assert.match(rich, /&#42;\.ts &#124; wc/);
  assert.match(rich, /<blockquote expandable>✓ Bash: ls &#42;\.ts &#124; wc<br>▸ Read: a&#95;b\.ts<\/blockquote>/);
});

test('reply stream rich mode: one big message with opts.rich; refused → HTML from then on', async () => {
  richState.unsupported = false;
  const tx = new MemTx();
  const r = new ReplyStream(tx, T, { intervalMs: 0, tickMs: 0, agent: 'claude', rich: true });
  r.text('# Title\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n' + 'word '.repeat(1500));
  await r.finish('done');
  assert.equal(tx.msgs.size, 1, '7.5k chars fit in one rich message');
  const m = tx.last();
  assert.equal(m.opts!.rich, true);
  assert.match(m.html, /^<b>🟢 完成<\/b>/);
  assert.match(m.html, /# Title\n\n\| a \| b \|/);
  assert.match(m.opts!.plain!, /🟢 完成/);

  // The server does not know the method: this reply re-sends as HTML; later replies skip rich.
  const tx2 = new MemTx();
  tx2.fail = (_h, o) => (o?.rich ? Object.assign(new Error('Not Found'), { error_code: 404 }) : undefined);
  const r2 = new ReplyStream(tx2, T, { intervalMs: 0, tickMs: 0, rich: true });
  r2.text('hello **x**');
  await r2.finish('done');
  assert.match(tx2.last().html, /hello <b>x<\/b>/);
  assert.equal(tx2.last().opts!.rich, undefined);
  assert.equal(r2.rich, false);
  assert.ok(isRichUnsupported(Object.assign(new Error('Not Found'), { error_code: 404 })));
  assert.ok(!isRichUnsupported({ description: 'Bad Request: message to edit not found', error_code: 400 }));
  assert.ok(!isRichUnsupported({ description: "Bad Request: can't parse rich message", error_code: 400 }));
  richState.unsupported = true;
  assert.equal(new ReplyStream(new MemTx(), T, { intervalMs: 0, tickMs: 0, rich: true }).rich, false);
  richState.unsupported = false;
});

test('reply stream rich mode in private chats streams via sendRichMessageDraft', async () => {
  richState.unsupported = false;
  const tx = new MemTx() as MemTx & { richDraft: Transport['richDraft'] };
  const drafts: string[] = [];
  tx.richDraft = async (_t, _id, md) => void drafts.push(md);
  const r = new ReplyStream(tx, T, { intervalMs: 0, tickMs: 0, rich: true, draft: true });
  await r.begin();
  r.text('partial $5');
  await settle();
  assert.equal(drafts.at(-1), 'partial \\$5');
  assert.doesNotMatch(tx.last().html, /partial/);
  await r.finish('done');
  assert.match(tx.last().html, /partial \\\$5/);
});
