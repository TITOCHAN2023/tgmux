/**
 * Chat-core loop (botmux parity): failure classification and the failure card, Markdown in HTML
 * mode (tables, rules, task lists, details, images), inbound entities / forwards / albums, and the
 * reply's long-answer and starting states. Pure units; the e2e counterparts are in
 * test/e2e-chatcore.test.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { classifyFailure, detectUsageLimit, parseProviderRetryAtMs, turnRetryOffer } from '../src/error-classify.ts';
import { batchMarkdown, entitiesToMarkdown, InboundCoalescer, renderForwardedXml, type InMsg } from '../src/inbound.ts';
import { markdownImagePaths, mdToHtml, tableHtml } from '../src/render.ts';
import { ReplyStream, sendReplyFiles } from '../src/reply.ts';
import type { Target } from '../src/store.ts';
import type { FileOpts, SendOpts, Transport } from '../src/transport.ts';

const T: Target = { chatId: -5 };

class MemTx implements Transport {
  n = 0;
  msgs = new Map<number, { html: string; opts?: SendOpts }>();
  files: { file: string; caption?: string; opts?: FileOpts }[] = [];
  albums: { files: string[]; opts?: FileOpts & { caption?: string } }[] = [];
  async send(_t: Target, html: string, opts?: SendOpts) {
    this.msgs.set(++this.n, { html, opts });
    return this.n;
  }
  async edit(_t: Target, id: number, html: string, opts?: SendOpts) {
    this.msgs.set(id, { html, opts });
  }
  async sendFile(_t: Target, file: string, caption?: string, opts?: FileOpts) {
    this.files.push({ file, caption, opts });
  }
  async sendMediaGroup(_t: Target, files: string[], opts?: FileOpts & { caption?: string }) {
    this.albums.push({ files, opts });
  }
  async typing() {}
  async react() {}
  last() {
    return this.msgs.get(this.n)!;
  }
}

const settle = async () => {
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
};

// ---------------------------------------------------------------- error classification (botmux)

test('classify: quota / rate limit with reset time, overload, auth, context overflow, network, unknown', () => {
  const now = new Date('2026-12-15T10:00:00Z');
  const q = classifyFailure('Claude usage limit reached. Your limit resets in 2h.', now);
  assert.equal(q.state, 'limited');
  assert.equal(q.code, 'provider_usage_limited');
  assert.equal(q.retryAtMs, now.getTime() + 2 * 3600_000);
  // A wall-clock reset ("3pm") is read in the host time zone, as botmux does.
  assert.equal(new Date(classifyFailure('usage limit reached, resets 3pm', now).retryAtMs!).getHours(), 15);
  assert.equal(q.retryable, false);
  const r = classifyFailure('API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of requests exceeded"}}', now);
  assert.equal(r.code, 'provider_rate_limited');
  assert.equal(r.state, 'limited');
  assert.ok(r.retryAtMs! - now.getTime() > 5 * 60_000 - 1 && r.retryAtMs! - now.getTime() <= 10 * 60_000, 'hard 429: 5–10 min cooldown');
  const rel = detectUsageLimit("You've hit your usage limit. Resets in 3h20m.", now)!;
  assert.equal(rel.kind, 'usage');
  assert.equal(rel.retryAtMs, now.getTime() + (3 * 60 + 20) * 60_000);

  const o = classifyFailure('API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', now);
  assert.equal(o.code, 'provider_server_error');
  assert.equal(o.state, 'error');
  assert.equal(o.retryable, true);
  assert.equal(turnRetryOffer(o), 'caveated');
  assert.equal(classifyFailure('API Error: 503 no eligible upstream account; expected to be available at 2026-12-15T10:30:00Z', now).retryAtMs, Date.parse('2026-12-15T10:30:00Z'));

  const a = classifyFailure('API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}} · Please run /login', now);
  assert.equal(a.code, 'provider_authentication_failed');
  assert.equal(turnRetryOffer(a), 'none', 'no retry for auth');
  assert.equal(classifyFailure('API Error: 400 prompt is too long: 210000 tokens > 200000 maximum', now).code, 'provider_context_overflow');
  assert.equal(classifyFailure('API Error: 400 {"type":"invalid_request_error"}', now).code, 'provider_invalid_request');
  assert.equal(classifyFailure('request failed: getaddrinfo ENOTFOUND api.example.test', now).code, 'connection_failed');
  assert.equal(classifyFailure('API Error: Connection lost mid-response.', now).code, 'provider_server_error');
  const u = classifyFailure('something odd', now);
  assert.equal(u.code, 'unknown');
  assert.equal(turnRetryOffer(u), 'caveated');
  assert.equal(parseProviderRetryAtMs('Retry-After: 30', 1000), 31_000);
});

// ---------------------------------------------------------------- failure card

test('failure card: human reason in the header, raw error collapsed, 🔁 only when retrying can help', async () => {
  const tx = new MemTx();
  const r = new ReplyStream(tx, T, { intervalMs: 0, tickMs: 0, agent: 'claude', retryData: 'retry:x', shotData: 'shot:x' });
  r.text('partial');
  await r.finish('error', 'raw', { failure: classifyFailure('API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}') });
  await settle();
  const m = tx.last();
  assert.match(m.html, /^<b>🔴 出錯<\/b> · claude · \ds · 連不上模型接口/);
  assert.ok(!/^[^\n]*API Error/.test(m.html), 'the raw error is not in the header');
  assert.match(m.html, /<blockquote expandable>API Error: 529/);
  assert.deepEqual(m.opts!.buttons!.flat().map((b) => b.text), ['🔁 重試', '📸 截圖']);

  const tx2 = new MemTx();
  const r2 = new ReplyStream(tx2, T, { intervalMs: 0, tickMs: 0, agent: 'claude', retryData: 'retry:x' });
  await r2.finish('error', undefined, { failure: classifyFailure('API Error: 401 authentication_error invalid x-api-key') });
  await settle();
  assert.match(tx2.last().html, /鑑權失敗/);
  assert.equal(tx2.last().opts?.buttons, undefined, 'no 🔁 for an auth failure');
});

test('failure card: 限額已達 → 可重試 at the reset time; 🔁 only then', async () => {
  let now = Date.parse('2026-12-15T10:00:00Z');
  const tx = new MemTx();
  const r = new ReplyStream(tx, T, { intervalMs: 0, tickMs: 0, agent: 'codex', retryData: 'retry:x', now: () => now, timeZone: 'UTC' });
  await r.finish('error', undefined, { failure: classifyFailure("You've hit your usage limit. Resets in 1h30m.", new Date(now)) });
  await settle();
  assert.equal(r.state, 'limited');
  assert.match(tx.last().html, /^<b>🔴 限額已達<\/b> · codex · 0s · 模型額度用盡 · 預計 11:30 可重試/);
  assert.equal(tx.last().opts?.buttons, undefined);
  now += 90 * 60_000;
  r.markRetryReady();
  await settle();
  assert.equal(r.state, 'retryReady');
  assert.match(tx.last().html, /^<b>🟢 可重試<\/b>/);
  assert.deepEqual(tx.last().opts!.buttons!.flat().map((b) => b.text), ['🔁 重試']);
  r.dispose();
});

test('starting: the card opens as 啟動中 on a cold start and turns to 思考中 once the CLI is up', async () => {
  const tx = new MemTx();
  const r = new ReplyStream(tx, T, { intervalMs: 0, tickMs: 0, agent: 'claude', starting: true });
  await r.begin();
  assert.match(tx.last().html, /^<b>🟡 啟動中…<\/b>/);
  r.started();
  await new Promise((res) => setTimeout(res, 30));
  await settle();
  assert.match(tx.last().html, /^<b>🔵 思考中<\/b>/);
  await r.finish('interrupted', '由 Alice 按 ⏹ 停止');
  await settle();
  assert.match(tx.last().html, /^<b>🟠 已中斷<\/b> · claude · \ds · 由 Alice 按 ⏹ 停止/);
});

// ---------------------------------------------------------------- Markdown in HTML mode

test('markdown: tables as aligned <pre> (CJK width), wide tables as blocks, rules, task lists, details, images', () => {
  const html = mdToHtml('| col | 中文 |\n|:--|--:|\n| 1 | 二二 |\n| **x** | `y` |\n\n---\n\n- [ ] todo\n- [x] done\n\n<details><summary>More</summary>\nhidden **b**\n</details>\n\n![chart](/tmp/c.png) ![web](https://e.test/x.png)');
  assert.match(html, /<pre>col │ 中文\n────┼─────\n1   │ 二二\nx   │    y<\/pre>/);
  assert.match(html, /\n──────────\n/);
  assert.match(html, /☐ todo\n☑ done/);
  assert.match(html, /<b>▸ More<\/b>\n<blockquote expandable>hidden <b>b<\/b><\/blockquote>/);
  assert.match(html, /🖼 chart <a href="https:\/\/e\.test\/x\.png">🖼 web<\/a>/);
  assert.ok(!html.includes('|'), 'no raw table pipes');
  const wide = tableHtml([['name', 'value'], ['a'.repeat(50), 'b'.repeat(30)]]);
  assert.equal(wide, `<b>name</b>: ${'a'.repeat(50)}\n<b>value</b>: ${'b'.repeat(30)}`);
  // Inside code fences nothing changes.
  assert.match(mdToHtml('```\n| a | b |\n|---|---|\n---\n- [ ] x\n```'), /<pre><code>\| a \| b \|\n\|---\|---\|\n---\n- \[ \] x<\/code><\/pre>/);
  assert.deepEqual(markdownImagePaths('![a](/x/a.png) ![b](https://e/b.png) `![c](/c.png)` ![d](/d.txt)'), ['/x/a.png']);
});

// ---------------------------------------------------------------- inbound

test('entities → Markdown: hidden links, text mentions, code and pre, formatting hugs the text', () => {
  const text = 'see docs and ask Bob, run npm test\nconst a = 1;\nbold ';
  const i = (s: string) => text.indexOf(s);
  const md = entitiesToMarkdown(text, [
    { type: 'text_link', offset: i('docs'), length: 4, url: 'https://example.test/docs' },
    { type: 'text_mention', offset: i('Bob'), length: 3, user: { id: 42, first_name: 'Bob' } },
    { type: 'code', offset: i('npm test'), length: 8 },
    { type: 'pre', offset: i('const'), length: 'const a = 1;'.length, language: 'ts' },
    { type: 'bold', offset: i('bold'), length: 5 },
  ]);
  assert.equal(md, 'see [docs](https://example.test/docs) and ask [Bob](tg://user?id=42), run `npm test`\n```ts\nconst a = 1;\n```\n**bold** ');
  assert.equal(entitiesToMarkdown('x', undefined), 'x');
  // Nested: a link inside bold.
  assert.equal(entitiesToMarkdown('go here now', [{ type: 'bold', offset: 0, length: 11 }, { type: 'text_link', offset: 3, length: 4, url: 'https://h.test' }]), '**go [here](https://h.test) now**');
});

test('forwards: origin and date in a <forwarded_messages> block; the comment first; albums merge captions', () => {
  const base = { chat: { id: 1 }, from: { id: 9 }, date: 0 };
  const items: InMsg[] = [
    { ...base, message_id: 1, text: 'first', forward_origin: { type: 'user', date: 1765792800, sender_user: { id: 7, first_name: 'Ann' } } },
    { ...base, message_id: 2, text: 'second\nline', forward_origin: { type: 'channel', date: 1765792860, chat: { id: -100, title: 'News' } } },
    { ...base, message_id: 3, text: 'what do you think?' },
  ];
  const md = batchMarkdown(items);
  assert.match(md, /^what do you think\?\n\n<forwarded_messages>/);
  assert.match(md, /<p id_alias="A" id="7" type="user" name="Ann" \/>/);
  assert.match(md, /<p id_alias="B" id="-100" type="channel" name="News" \/>/);
  assert.match(md, /<msg from="A" date="2025-12-15T10:00:00Z">first<\/msg>/);
  assert.match(md, /<msg from="B" date="2025-12-15T10:01:00Z">\n {4}second\n {4}line\n {2}<\/msg>/);
  assert.equal(renderForwardedXml([]), '<forwarded_messages />');
  assert.equal(batchMarkdown([{ ...base, message_id: 5, location: { latitude: 25.03, longitude: 121.56 } }]), '[位置：25.03, 121.56]');
});

test('coalescer: an album and a forward burst (+ the comment after it) arrive as one batch', async () => {
  const got: number[][] = [];
  const c = new InboundCoalescer<InMsg>((items) => got.push(items.map((m) => m.message_id)), 40);
  const m = (id: number, extra: Partial<InMsg>): InMsg => ({ message_id: id, date: 0, chat: { id: 1 }, from: { id: 9 }, ...extra });
  assert.equal(c.offer(m(3, { media_group_id: 'g' })), true);
  assert.equal(c.offer(m(2, { media_group_id: 'g', caption: 'look' })), true);
  assert.equal(c.offer(m(10, { text: 'plain' })), false, 'an ordinary message is not held');
  assert.equal(c.offer(m(4, { forward_origin: { type: 'hidden_user', sender_user_name: 'X' } })), true);
  assert.equal(c.offer(m(5, { forward_origin: { type: 'hidden_user', sender_user_name: 'X' } })), true);
  assert.equal(c.offer(m(6, { text: 'thoughts?' })), true, 'the comment right after a forward burst joins it');
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(got.sort((a, b) => a[0] - b[0]), [[2, 3], [4, 5, 6]]);
  assert.equal(c.size, 0);
});

// ---------------------------------------------------------------- files of a reply

test('reply files: images as an album replying to the answer, one image alone, documents with the caption', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-cc-'));
  const f = (n: string) => (fs.writeFileSync(path.join(dir, n), 'x'), path.join(dir, n));
  const tx = new MemTx();
  await sendReplyFiles(tx, T, [f('a.png'), f('b.jpg'), f('r.txt')], 77, '<b>cap</b>');
  assert.deepEqual(tx.albums.map((a) => [a.files.map((x) => path.basename(x)), a.opts?.replyTo, a.opts?.caption]), [[['a.png', 'b.jpg'], 77, '<b>cap</b>']]);
  assert.deepEqual(tx.files.map((x) => [path.basename(x.file), x.opts?.replyTo, x.caption]), [['r.txt', 77, undefined]]);
  const tx2 = new MemTx();
  await sendReplyFiles(tx2, T, [f('c.png')], 8);
  assert.deepEqual(tx2.files.map((x) => [path.basename(x.file), x.opts?.replyTo]), [['c.png', 8]]);
  assert.equal(tx2.albums.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('reply: local images of the answer (![](/path)) go out after it when allowed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-cc-'));
  const ok = path.join(dir, 'plot.png');
  fs.writeFileSync(ok, 'x');
  const tx = new MemTx();
  const r = new ReplyStream(tx, T, { intervalMs: 0, tickMs: 0, agent: 'a', allowFile: (p) => (p.startsWith(dir) ? p : undefined) });
  r.text(`Here: ![plot](${ok}) and ![secret](/etc/secret.png)`);
  await r.finish('done');
  await settle();
  assert.deepEqual(tx.files.map((x) => [x.file, x.opts?.replyTo]), [[ok, r.snapshot().msgIds.at(-1)]]);
  fs.rmSync(dir, { recursive: true, force: true });
});
