import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import { DisplayHub, textSnapshot, type PaneShot } from '../src/display.ts';
import { nativeFallback, ReplyStream, splitBody } from '../src/reply.ts';
import { cellWidth, layoutCells, loadCanvas, renderAnsiPng, strWidth, ansiToText } from '../src/screenshot.ts';
import { fmtElapsed, statusHeader, statusPanel, toolTimeline, type StatusModel } from '../src/status.ts';
import { Store, type SessionRec, type Target } from '../src/store.ts';
import type { PhotoOpts, SendOpts, Transport } from '../src/transport.ts';

const T: Target = { chatId: 5 };

class MemTx implements Transport {
  n = 0;
  msgs = new Map<number, { html: string; opts?: SendOpts }>();
  photos: { op: 'send' | 'edit'; id: number; bytes: number; caption?: string; buttons?: boolean }[] = [];
  drafts: string[] = [];
  async send(_t: Target, html: string, opts?: SendOpts) {
    this.msgs.set(++this.n, { html, opts });
    return this.n;
  }
  async edit(_t: Target, id: number, html: string, opts?: SendOpts) {
    this.msgs.set(id, { html, opts });
  }
  async sendFile() {}
  async typing() {}
  async react() {}
  async sendPhoto(_t: Target, png: Buffer, o?: PhotoOpts) {
    const id = ++this.n;
    this.photos.push({ op: 'send', id, bytes: png.length, caption: o?.caption, buttons: !!o?.buttons });
    return id;
  }
  async editPhoto(_t: Target, id: number, png: Buffer, o?: PhotoOpts) {
    this.photos.push({ op: 'edit', id, bytes: png.length, caption: o?.caption, buttons: !!o?.buttons });
  }
  last(): string {
    return this.msgs.get(this.n)!.html;
  }
}

/** Let pending promise chains run (safe under mocked timers). */
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
/** Real timers: also let the 0 ms edit throttle fire. */
const settle = async () => {
  await new Promise((r) => setTimeout(r, 10));
  await flush();
};

// ---------------------------------------------------------------- renderer

test('cell widths: CJK and emoji take two cells, combining marks none', () => {
  assert.equal(cellWidth('a'.codePointAt(0)!), 1);
  assert.equal(cellWidth('中'.codePointAt(0)!), 2);
  assert.equal(cellWidth('ア'.codePointAt(0)!), 2);
  assert.equal(cellWidth('한'.codePointAt(0)!), 2);
  assert.equal(cellWidth('🎉'.codePointAt(0)!), 2);
  assert.equal(cellWidth(0x0301), 0);
  assert.equal(cellWidth('─'.codePointAt(0)!), 1);
  assert.equal(strWidth('ab中文'), 6);
});

test('layout: wide chars occupy two cells, colors carried per cell, grid clipped to cols', () => {
  const { grid, cols, rows } = layoutCells('\x1b[31m中\x1b[0ma\néx\n\n\n', { cols: 20 });
  assert.equal(cols, 20);
  assert.equal(rows, 2, 'trailing blank lines trimmed');
  assert.equal(grid[0][0]!.ch, '中');
  assert.equal(grid[0][0]!.w, 2);
  assert.equal(grid[0][0]!.style.fg, 1);
  assert.equal(grid[0][1], null);
  assert.equal(grid[0][2]!.ch, 'a');
  assert.equal(grid[1][0]!.ch, 'é', 'combining mark attached');
  assert.equal(grid[1][1]!.ch, 'x');
  // A wide char cut at the right edge becomes a blank.
  const cut = layoutCells('123456789中', { cols: 10 });
  assert.equal(cut.grid[0].length, 10);
  assert.equal(cut.grid[0][9]!.ch, ' ');
});

test('text snapshot strips ANSI, keeps the tail, escapes HTML', () => {
  assert.equal(ansiToText('\x1b[1mhi\x1b[0m  \n<x>\n\n'), 'hi\n<x>');
  const big = Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n');
  const t = ansiToText(big, 100);
  assert.ok(t.length <= 100 && t.endsWith('line 499'));
  assert.equal(textSnapshot('<b>'), '<pre>&lt;b&gt;</pre>');
});

test('renderer: PNG of sane size, width follows the grid', async (t) => {
  if (!(await loadCanvas())) return t.skip('@napi-rs/canvas not installed');
  const ansi = '\x1b[1;32m✓ done\x1b[0m 中文測試 abc \x1b[38;5;208m256\x1b[0m \x1b[38;2;255;0;128mtrue\x1b[0m\n\x1b[7m inv \x1b[0m ╭──╮';
  const png = await renderAnsiPng(ansi, { cols: 40, scale: 1 });
  assert.ok(png);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  assert.ok(w > 40 * 6 && w < 40 * 14, `width ${w}`);
  assert.ok(h > 2 * 12 && h < 200, `height ${h}`);
  const wide = await renderAnsiPng(ansi, { cols: 80, scale: 1 });
  assert.ok(wide!.readUInt32BE(16) > w);
  // A full 110x45 pane stays well under Telegram's photo limits.
  const full = await renderAnsiPng(Array.from({ length: 45 }, () => '中文 x'.repeat(20)).join('\n'), { cols: 110, rows: 45 });
  assert.ok(full!.length < 2_000_000);
  assert.ok(full!.readUInt32BE(16) + full!.readUInt32BE(20) < 10_000);
});

// ---------------------------------------------------------------- status formatter

const model = (p: Partial<StatusModel>): StatusModel => ({ phase: 'thinking', agent: 'claude', elapsedMs: 65_000, tools: [], showTools: true, ...p });

test('status header: state, agent, elapsed, current tool', () => {
  assert.equal(fmtElapsed(42_000), '42s');
  assert.equal(fmtElapsed(65_000), '1m05s');
  assert.equal(fmtElapsed(3_720_000), '1h02m');
  const h = statusHeader(model({ phase: 'tool', tools: [{ s: '🔧 Bash: npm test <x>' }] }));
  assert.equal(h, '<b>🔵 執行工具</b> · claude · 1m05s · <code>Bash: npm test &lt;x&gt;</code>');
  assert.match(statusHeader(model({ phase: 'done', tools: [{ s: 'a' }, { s: 'b' }] })), /🟢 完成.*2 個工具/);
  assert.doesNotMatch(statusHeader(model({ phase: 'tool', showTools: false, tools: [{ s: 'Bash: secret' }] })), /secret/);
});

test('tool timeline collapses older calls and marks results', () => {
  const tools = Array.from({ length: 10 }, (_, i) => ({ s: `🔧 Read: f${i}`, ok: i === 2 ? false : i < 9 ? true : undefined }));
  const tl = toolTimeline(model({ phase: 'tool', tools }), 4);
  assert.match(tl, /^<blockquote expandable>/);
  assert.match(tl, /…另外 6 個工具（1 個失敗）/);
  assert.match(tl, /✓ Read: f8/);
  assert.match(tl, /▸ Read: f9/);
  assert.doesNotMatch(tl, /f5/);
  assert.equal(toolTimeline(model({ tools, showTools: false })), '');
});

test('status panel degrades to fit the budget', () => {
  const tools = Array.from({ length: 50 }, (_, i) => ({ s: `Bash: ${'x'.repeat(100)} ${i}` }));
  const m = model({ phase: 'tool', tools, thinking: 'y'.repeat(2000) });
  const big = statusPanel(m, 4000);
  assert.match(big, /💭/);
  for (const budget of [600, 300, 120, 60]) assert.ok(statusPanel(m, budget).length <= Math.max(budget, 20), `budget ${budget}`);
});

test('reply stream: state transitions thinking → tool → writing → waiting → done', async () => {
  const tx = new MemTx();
  const r = new ReplyStream(tx, T, { intervalMs: 0, tickMs: 0, agent: 'claude', stopData: 'stop:x', shotData: 'shot:x', termData: 'term:x', retryData: 'retry:x' });
  await r.begin();
  assert.equal(tx.last(), '<b>🔵 思考中</b> · claude · 0s');
  assert.deepEqual(tx.msgs.get(1)!.opts!.buttons![0].map((b) => b.text), ['⏹ 停止', '📸 截圖', '🖥 終端']);
  r.think('let me look at the files');
  await settle();
  assert.match(tx.last(), /💭 let me look/);
  r.tool('🔧 Read: a.ts', 't1');
  r.tool('🔧 Bash: ls', 't2');
  await settle();
  assert.equal(r.state, 'tool');
  assert.match(tx.last(), /🔵 執行工具.*Bash: ls/);
  r.toolResult('t1', true);
  r.toolResult('t2', false);
  await settle();
  assert.match(tx.last(), /✓ Read: a\.ts\n✗ Bash: ls/);
  r.text('Hello **world**');
  await settle();
  assert.equal(r.state, 'writing');
  assert.match(tx.last(), /🔵 回覆中[\s\S]*Hello <b>world<\/b>/);
  assert.doesNotMatch(tx.last(), /💭/, 'thinking of the previous step is replaced once text starts');
  r.waiting(true);
  r.tool('🔧 Edit: b.ts');
  await settle();
  assert.equal(r.state, 'waiting', 'stays waiting until the user answers');
  r.waiting(false);
  assert.equal(r.state, 'tool');
  await r.finish('done', '累計 $0.010');
  r.setUsage('輸入 1k · 輸出 20');
  await settle();
  const final = tx.last();
  assert.match(final, /^<b>🟢 完成<\/b> · claude · 0s · 3 個工具 · 累計 \$0\.010/);
  assert.match(final, /Hello <b>world<\/b>\n\n<i>輸入 1k · 輸出 20<\/i>$/);
  assert.deepEqual(tx.msgs.get(1)!.opts!.buttons![0].map((b) => b.text), ['🔁 重試', '📸 截圖']);
  r.clearButtons();
  await settle();
  assert.equal(tx.msgs.get(1)!.opts!.buttons, undefined);
});

test('reply stream: long output splits under 4096 without losing text', async () => {
  const tx = new MemTx();
  const r = new ReplyStream(tx, T, { intervalMs: 0, tickMs: 0, agent: 'a' });
  for (let i = 0; i < 80; i++) r.tool(`🔧 Bash: step ${i} ${'z'.repeat(150)}`);
  const words = Array.from({ length: 3000 }, (_, i) => `w${i}<&>`);
  r.text(words.join(' ') + '\n```\n' + '<tag>&\n'.repeat(400) + '```');
  r.think('t'.repeat(5000));
  await r.begin();
  await settle();
  const all = [...tx.msgs.values()].map((m) => m.html);
  assert.ok(all.length > 3);
  for (const h of all) assert.ok(h.length <= 4096, `message of ${h.length}`);
  const joined = all.join('\n');
  for (const i of [0, 1500, 2999]) assert.ok(joined.includes(`w${i}&lt;&amp;&gt;`), `lost w${i}`);
  assert.equal((joined.match(/&lt;tag&gt;&amp;/g) || []).length, 400);
  assert.match(all[all.length - 1], /…另外 \d+ 個工具/);
  for (const c of splitBody('x'.repeat(10_000))) assert.ok(c.length <= 2800);
  // Finished (botmux: over the card limit the answer becomes a Markdown file): page 1, the rest folded,
  // the extra pages deleted, and the whole text as answer.md replying to the last message.
  const files: { name: string; text: string; replyTo?: number }[] = [];
  tx.sendFile = async (_t: Target, f: string, _c?: string, o?: { replyTo?: number }) => void files.push({ name: path.basename(f), text: fs.readFileSync(f, 'utf8'), replyTo: o?.replyTo });
  const deleted: number[] = [];
  (tx as any).deleteMessage = async (_t: Target, id: number) => void deleted.push(id);
  await r.finish('done');
  const ids = r.snapshot().msgIds;
  assert.equal(ids.length, 2);
  assert.ok(deleted.length >= 2, `extra pages deleted: ${deleted}`);
  const last = tx.msgs.get(ids[1])!.html;
  assert.ok(last.length <= 4096);
  assert.match(last, /^<b>🟢 完成<\/b>/);
  assert.match(last, /<blockquote expandable>/);
  assert.match(last, /answer\.md/);
  assert.equal(files.length, 1);
  assert.equal(files[0].name, 'answer.md');
  assert.equal(files[0].replyTo, ids[1]);
  for (const i of [0, 1500, 2999]) assert.ok(files[0].text.includes(`w${i}<&>`), `answer.md lost w${i}`);
  assert.equal((files[0].text.match(/<tag>&/g) || []).length, 400);
});

test('reply stream: /cot off hides tools and thinking but keeps the state', async () => {
  const tx = new MemTx();
  const r = new ReplyStream(tx, T, { intervalMs: 0, tickMs: 0, showTools: false });
  r.think('secret thoughts');
  r.tool('🔧 Bash: rm -rf x');
  await settle();
  assert.match(tx.last(), /🔵 執行工具/);
  assert.doesNotMatch(tx.last(), /secret|rm -rf/);
  await r.finish('interrupted');
  assert.match(tx.last(), /🟠 已中斷/);
});

test('reply stream: native draft mode streams header + body via sendMessageDraft, final message at the end', async () => {
  nativeFallback.clear();
  const tx = new MemTx() as MemTx & { draft: Transport['draft'] };
  const dopts: any[] = [];
  tx.draft = async (_t, _id, html, o) => {
    tx.drafts.push(html);
    dopts.push(o);
  };
  const r = new ReplyStream(tx, T, { intervalMs: 0, tickMs: 0, draft: true, agent: 'claude' });
  assert.equal(r.streamLevel, 'html');
  await r.begin();
  r.text('partial answer');
  await settle();
  assert.match(tx.drafts.at(-1)!, /🔵 回覆中.*claude/);
  assert.match(tx.drafts.at(-1)!, /partial answer/);
  assert.equal(tx.msgs.size, 0, 'no message while streaming natively');
  assert.equal(dopts.at(-1).canStop, true);
  assert.ok(r.nativeDraftId);
  await r.finish('done');
  assert.equal(tx.msgs.size, 1);
  assert.match(tx.last(), /🟢 完成/);
  assert.match(tx.last(), /partial answer/);
  assert.equal(r.nativeDraftId, undefined);
  // A refused draft (400) falls back to edits for this chat, remembered for the next reply.
  const T2: Target = { chatId: 77 };
  const tx2 = new MemTx() as MemTx & { draft: Transport['draft'] };
  let tries = 0;
  tx2.draft = async () => {
    tries++;
    throw Object.assign(new Error('Bad Request: method not found'), { error_code: 400 });
  };
  const r2 = new ReplyStream(tx2, T2, { intervalMs: 0, tickMs: 0, draft: true });
  r2.text('hello');
  await settle();
  await settle();
  assert.match(tx2.last(), /hello/);
  assert.equal(r2.streamLevel, 'edit');
  await r2.finish('done');
  const r3 = new ReplyStream(tx2, T2, { intervalMs: 0, tickMs: 0, draft: true });
  assert.equal(r3.streamLevel, 'edit', 'fallback is per chat and sticky');
  assert.equal(tries, 1);
  await r3.finish('done');
  // A transient error does not fall back.
  const tx4 = new MemTx() as MemTx & { draft: Transport['draft'] };
  let n4 = 0;
  tx4.draft = async () => {
    if (++n4 === 1) throw new Error('socket hang up');
  };
  const r4 = new ReplyStream(tx4, { chatId: 78 }, { intervalMs: 0, tickMs: 0, draft: true });
  await r4.begin();
  r4.text('x');
  await settle();
  assert.equal(r4.streamLevel, 'html');
  assert.equal(n4, 2);
  await r4.finish('done');
});

test('reply stream: native draft keeps ticking the elapsed time and re-sends before the 30 s preview expires', async () => {
  nativeFallback.clear();
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 5_000_000 });
  try {
    const tx = new MemTx() as MemTx & { draft: Transport['draft'] };
    tx.draft = async (_t, _id, html) => void tx.drafts.push(html);
    const r = new ReplyStream(tx, T, { intervalMs: 1500, tickMs: 5000, draft: true, agent: 'claude' });
    await r.begin();
    await flush();
    assert.match(tx.drafts.at(-1)!, /思考中.*0s/);
    let prev = 0;
    for (let i = 0; i < 6; i++) {
      mock.timers.tick(5000);
      await flush();
      mock.timers.tick(1500);
      await flush();
      const sec = Number(/思考中.* (\d+)s/.exec(tx.drafts.at(-1)!)?.[1]);
      assert.ok(sec > prev, `elapsed advances without any event (${prev} → ${sec})`);
      prev = sec;
    }
    await r.finish('done');
  } finally {
    mock.timers.reset();
  }
});

test('reply stream: elapsed time refreshes on the tick', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  try {
    const tx = new MemTx();
    const r = new ReplyStream(tx, T, { intervalMs: 1000, tickMs: 5000, agent: 'a' });
    await r.begin();
    assert.match(tx.last(), / 0s/);
    mock.timers.tick(5000);
    await flush();
    mock.timers.tick(1000);
    await flush();
    assert.match(tx.last(), / [56]s/);
    await r.finish('done');
  } finally {
    mock.timers.reset();
  }
});

// ---------------------------------------------------------------- display mode

function tmpStore(): { store: Store; file: string } {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-display-')), 'state.json');
  return { store: new Store(file), file };
}

test('display mode persists on the session record', async () => {
  const { store, file } = tmpStore();
  const rec = store.create(T, '/', 'fake');
  const hub = new DisplayHub({ tx: new MemTx(), capture: async () => undefined, saveMode: (r, m) => store.update(r, { display: m }) });
  assert.equal(hub.mode(rec), 'screenshot', 'live screenshots are the default (botmux parity)');
  assert.equal(new DisplayHub({ tx: new MemTx(), capture: async () => undefined, saveMode: () => {}, defaultMode: 'hidden' }).mode(rec), 'hidden');
  await hub.setMode(rec, 'hidden', false);
  store.flush();
  const again = new Store(file);
  assert.equal(again.get(rec.id)?.display, 'hidden');
  assert.equal(hub.mode(again.get(rec.id)!), 'hidden');
});

test('live screenshots: 10 s cadence, +1 s after an action, hash dedupe, final frame, per-chat gap', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 2_000_000 });
  try {
    const tx = new MemTx();
    let screen = 'frame-1';
    let captures = 0;
    const rec = { id: 'sess-1', target: T, display: 'screenshot' } as SessionRec;
    const hub = new DisplayHub({
      tx,
      capture: async (): Promise<PaneShot> => {
        captures++;
        return { ansi: screen, cols: 80, rows: 24 };
      },
      saveMode: (r, m) => {
        r.display = m;
      },
      render: async (ansi) => Buffer.from(`png:${ansi}`),
    });
    hub.turnStart(rec);
    await flush();
    assert.equal(tx.photos.length, 1);
    assert.equal(tx.photos[0].op, 'send');
    assert.ok(tx.photos[0].buttons, 'live photo has the hide button');

    // Same screen: captured but not re-sent.
    mock.timers.tick(10_000);
    await flush();
    assert.equal(captures, 2);
    assert.equal(tx.photos.length, 1);

    // New screen on the next tick: edited in place.
    screen = 'frame-2';
    mock.timers.tick(10_000);
    await flush();
    assert.deepEqual(tx.photos.map((p) => p.op), ['send', 'edit']);
    assert.equal(tx.photos[1].id, tx.photos[0].id);

    // An action: one frame 1 s later (not waiting for the 10 s tick).
    mock.timers.tick(5000);
    await flush();
    screen = 'frame-3';
    hub.poke(rec);
    mock.timers.tick(999);
    await flush();
    assert.equal(tx.photos.length, 2);
    mock.timers.tick(1);
    await flush();
    assert.equal(tx.photos.length, 3);

    // Per-chat gap: a change right after a frame waits for a later tick.
    screen = 'frame-4';
    hub.poke(rec);
    mock.timers.tick(1000);
    await flush();
    assert.equal(tx.photos.length, 3, 'skipped: within 3 s of the previous upload');
    mock.timers.tick(10_000);
    await flush();
    assert.equal(tx.photos.length, 4);

    // Turn end: a final frame without buttons, then nothing more.
    const end = hub.turnEnd(rec);
    mock.timers.tick(3000);
    await flush();
    await end;
    assert.equal(tx.photos.length, 5);
    assert.equal(tx.photos[4].buttons, false);
    assert.match(tx.photos[4].caption!, /最後畫面/);
    screen = 'frame-5';
    mock.timers.tick(30_000);
    await flush();
    assert.equal(tx.photos.length, 5);
    assert.equal(hub.isLive(rec), false);

    // Hidden mode: no live message on the next turn.
    await hub.setMode(rec, 'hidden', false);
    hub.turnStart(rec);
    mock.timers.tick(20_000);
    await flush();
    assert.equal(tx.photos.length, 5);
  } finally {
    mock.timers.reset();
  }
});

test('one-shot screenshot falls back to a <pre> text snapshot without canvas', async () => {
  const tx = new MemTx();
  const rec = { id: 's', target: T } as SessionRec;
  const hub = new DisplayHub({ tx, capture: async () => ({ ansi: '\x1b[32m$ ls\x1b[0m\nfile<1>', cols: 80, rows: 24 }), saveMode: () => {}, render: async () => undefined });
  assert.equal(await hub.oneShot(rec), '');
  assert.equal(tx.photos.length, 0);
  assert.match(tx.last(), /<pre>\$ ls\nfile&lt;1&gt;<\/pre>/);
  const none = new DisplayHub({ tx, capture: async () => undefined, saveMode: () => {} });
  assert.match(await none.oneShot(rec), /沒有終端畫面/);
});

// ---------------------------------------------------------------- Telegram transport (fake Bot API)

test('telegram transport: sendPhoto / editMessageMedia upload PNGs, sendMessageDraft', async () => {
  const http = await import('node:http');
  const { Bot } = await import('grammy');
  const { TelegramTransport } = await import('../src/tg.ts');
  const calls: { method: string; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('latin1');
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const method = /^\/bot[^/]+\/(\w+)/.exec(req.url || '')?.[1] ?? '';
      calls.push({ method, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: method === 'sendPhoto' ? { message_id: 77, date: 0, chat: { id: 5, type: 'private' } } : true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    const bot = new Bot('1:fake', { client: { apiRoot: `http://127.0.0.1:${(server.address() as any).port}` } });
    const tx = new TelegramTransport(bot);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const id = await tx.sendPhoto({ chatId: 5, threadId: 9 }, png, { caption: '<b>x</b>', buttons: [[{ text: '🙈', data: 'disp:a:hidden' }]] });
    assert.equal(id, 77);
    await tx.editPhoto({ chatId: 5 }, 77, png, { caption: 'y' });
    await tx.draft({ chatId: 5 }, 42, '<b>partial</b>');
    assert.deepEqual(calls.map((c) => c.method), ['sendPhoto', 'editMessageMedia', 'sendMessageDraft']);
    assert.match(calls[0].body, /screen\.png/);
    assert.match(calls[0].body, /disp:a:hidden/);
    assert.match(calls[0].body, /message_thread_id/);
    assert.match(calls[1].body, /attach:\/\//);
    const draft = JSON.parse(calls[2].body);
    assert.equal(draft.draft_id, 42);
    assert.equal(draft.parse_mode, 'HTML');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
