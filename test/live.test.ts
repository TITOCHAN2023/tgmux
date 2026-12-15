/**
 * Live-reply regressions: elapsed ticks, native draft streaming, turns that survive a daemon
 * restart, resend-style live screenshots, the transport decorator chain, busy-aware restarts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-live-'));
process.env.TGMUX_HOME = home;
const { Manager } = await import('../src/manager.ts');
const { Store } = await import('../src/store.ts');
const { ReplyStream, nativeFallback } = await import('../src/reply.ts');
const { DisplayHub } = await import('../src/display.ts');
const { ChatBudget } = await import('../src/chat-budget.ts');
const { TmuxRunner } = await import('../src/runners/tmux.ts');
const { waitIdle } = await import('../src/service.ts');
const { decorateTransport } = await import('../src/tx-chain.ts');
const { BotRouter } = await import('../src/bots.ts');
const { TelegramTransport } = await import('../src/tg.ts');
const { Bot } = await import('grammy');
import type { Runner, RunnerEvents } from '../src/runners/types.ts';
import type { DraftOpts, SendOpts, Transport } from '../src/transport.ts';
import type { Target } from '../src/store.ts';

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- fake Bot API

interface Call {
  method: string;
  body: string;
  json?: any;
}

async function fakeApi(behaviour: { failDelete?: boolean; failDraft?: number } = {}) {
  const calls: Call[] = [];
  let id = 100;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const body = raw.toString('utf8');
      const method = /^\/bot[^/]+\/(\w+)/.exec(req.url || '')?.[1] ?? '';
      let json: any;
      try {
        json = JSON.parse(body);
      } catch {}
      calls.push({ method, body, json });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (method === 'deleteMessage' && behaviour.failDelete) return res.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: message can't be deleted" }));
      if (/Draft$/.test(method) && behaviour.failDraft) return res.end(JSON.stringify({ ok: false, error_code: behaviour.failDraft, description: 'Bad Request: method is not available' }));
      const msg = { message_id: ++id, date: 0, chat: { id: 5, type: 'private' } };
      res.end(JSON.stringify({ ok: true, result: /^send(Photo|Message|RichMessage)$/.test(method) ? msg : true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const bot = new Bot('1:fake', { client: { apiRoot: `http://127.0.0.1:${(server.address() as any).port}` } });
  return {
    calls,
    bot,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** The chain the daemon builds (cli.ts): Telegram → history recorder → observer → router. */
function daemonChain(bot: InstanceType<typeof Bot>) {
  const recorded: any[] = [];
  const router = new BotRouter();
  router.add('main', decorateTransport(new TelegramTransport(bot), { name: 'main', recorder: { bot: '1', sessionFor: () => undefined, record: (e) => recorded.push(e) }, observe: () => {} }));
  return { router, recorded };
}

test('transport chain as cli.ts builds it forwards photos, drafts (can_stop), rich and deletes', async () => {
  const api = await fakeApi();
  try {
    const { router } = daemonChain(api.bot);
    const t: Target = { chatId: 5, bot: 'main' };
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]);
    const pid = await router.sendPhoto(t, png, { caption: 'x' });
    await router.editPhoto(t, pid, png, { caption: 'y' });
    await router.draft(t, 9, '<b>hi</b>', { canStop: true, keepOnStop: true });
    await router.richDraft(t, 9, '<tg-thinking>思考中…</tg-thinking>', { canStop: true });
    await router.deleteMessage(t, pid);
    await router.send(t, '**done**', { rich: true });
    assert.deepEqual(
      api.calls.map((c) => c.method),
      ['sendPhoto', 'editMessageMedia', 'sendMessageDraft', 'sendRichMessageDraft', 'deleteMessage', 'sendRichMessage'],
    );
    const d = api.calls[2].json;
    assert.equal(d.can_stop, true);
    assert.equal(d.keep_on_stop, true);
    const rd = api.calls[3].json;
    assert.equal(rd.can_stop, true);
    assert.equal(rd.rich_message.markdown, '<tg-thinking>思考中…</tg-thinking>');
    assert.equal(api.calls[4].json.message_id, pid);
  } finally {
    api.close();
  }
});

// ---------------------------------------------------------------- live screenshots (botmux resend)

test('transport chain: every wrapper forwards every method of the Transport interface', async () => {
  const { LabeledTransport } = await import('../src/bots.ts');
  const { hideLocalTransport } = await import('../src/chatcmd/hide-local.ts');
  const { RecordingTransport } = await import('../src/history/recorder.ts');
  const { ObservingTransport } = await import('../src/schedule/triggers.ts');
  const { virtualSink } = await import('../src/api/virtual.ts');
  // The interface itself is the list: a method added there without a forwarder fails here.
  const src = fs.readFileSync(path.join(import.meta.dirname, '../src/transport.ts'), 'utf8');
  const body = /export interface Transport \{([\s\S]*?)\n\}/.exec(src)![1];
  const methods = [...body.matchAll(/^\s{2}(\w+)\??\(/gm)].map((m) => m[1]);
  assert.ok(methods.length >= 11 && methods.includes('createTopic') && methods.includes('deleteMessage'), methods.join(','));
  const t: Target = { chatId: 5, bot: 'main' };
  const png = Buffer.from([1]);
  const args: Record<string, unknown[]> = {
    send: [t, 'hi', {}],
    edit: [t, 1, 'hi', {}],
    sendFile: [t, '/dev/null', 'cap'],
    sendMediaGroup: [t, ['/dev/null', '/dev/null'], { caption: 'c' }],
    typing: [t],
    react: [t, 1, '👀'],
    createTopic: [5, 'topic', 'main'],
    sendPhoto: [t, png, { caption: 'c' }],
    editPhoto: [t, 1, png, { caption: 'c' }],
    draft: [t, 1, 'hi', {}],
    richDraft: [t, 1, 'hi', {}],
    deleteMessage: [t, 1],
  };
  for (const m of methods) assert.ok(args[m], `test needs arguments for the new Transport method ${m}`);
  const leaf = () => {
    const calls: string[] = [];
    const tx: any = {};
    for (const m of methods) tx[m] = async () => (calls.push(m), 1);
    return { tx: tx as Transport, calls };
  };
  const recOpts = { bot: '1', sessionFor: () => undefined, record: () => {} };
  const wrappers: [string, (inner: Transport) => Transport][] = [
    ['LabeledTransport', (i) => new LabeledTransport('main', i)],
    ['hideLocalTransport', (i) => hideLocalTransport(i, () => true)],
    ['RecordingTransport', (i) => new RecordingTransport(i, recOpts)],
    ['ObservingTransport', (i) => new ObservingTransport(i, 'main', () => {}, 0)],
    ['BotRouter', (i) => {
      const r = new BotRouter();
      r.add('main', i);
      return r;
    }],
    ['virtualSink', (i) => virtualSink(i)],
    ['decorateTransport', (i) => decorateTransport(i, { name: 'main', recorder: recOpts, observe: () => {} })],
  ];
  const write = process.stdout.write;
  process.stdout.write = (() => true) as any; // LabeledTransport tags stdout
  try {
    for (const [name, wrap] of wrappers) {
      for (const m of methods) {
        const { tx, calls } = leaf();
        const w: any = wrap(tx);
        assert.equal(typeof w[m], 'function', `${name} lacks ${m}`);
        await w[m](...args[m]);
        assert.deepEqual(calls, [m], `${name}.${m} does not reach the platform transport`);
      }
    }
    // The whole chain as cli.ts builds it (console mode, several bots).
    for (const m of methods) {
      const { tx, calls } = leaf();
      const router = new BotRouter();
      router.add('main', decorateTransport(hideLocalTransport(new LabeledTransport('main', tx), () => true), { name: 'main', recorder: recOpts, observe: () => {} }));
      await (virtualSink(router) as any)[m](...args[m]);
      assert.deepEqual(calls, [m], `chain: ${m}`);
    }
  } finally {
    process.stdout.write = write;
  }
});

test('telegram: API calls during shutdown give up after a bounded time', async () => {
  const { shutdownTimeout, boundTelegramCalls } = await import('../src/tg.ts');
  let seen: AbortSignal | undefined;
  const hang = ((_m: string, _p: unknown, s?: AbortSignal) => ((seen = s), new Promise(() => {}))) as any;
  const ok = (async () => ({ ok: true, result: 1 })) as any;
  // Normal operation: untouched.
  assert.deepEqual(await shutdownTimeout(ok, 'sendMessage' as any, {} as any), { ok: true, result: 1 });
  boundTelegramCalls(50);
  const keep = setTimeout(() => {}, 5000); // the fake hang holds no socket: keep the loop alive
  try {
    const t0 = Date.now();
    await assert.rejects(shutdownTimeout(hang, 'editMessageText' as any, {} as any), /no answer within 50 ms during shutdown/);
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(seen?.aborted, true, 'the HTTP request itself is aborted');
    assert.deepEqual(await shutdownTimeout(ok, 'sendMessage' as any, {} as any), { ok: true, result: 1 });
  } finally {
    clearTimeout(keep);
    boundTelegramCalls(0);
  }
});

test('live screenshots: sendPhoto the new frame, then deleteMessage the old one; final frame kept without buttons', async () => {
  const api = await fakeApi();
  try {
    const { router } = daemonChain(api.bot);
    let screen = 'frame-1';
    const rec = { id: 's1', target: { chatId: 5, bot: 'main' } } as any;
    const hub = new DisplayHub({
      tx: router,
      capture: async () => ({ ansi: screen, cols: 80, rows: 24 }),
      saveMode: () => {},
      render: async (a) => Buffer.from(`png:${a}`),
      intervalMs: 80,
      chatGapMs: 0,
    });
    assert.equal(hub.mode(rec), 'screenshot', 'default on');
    hub.turnStart(rec);
    await tick(40);
    screen = 'frame-2';
    await tick(120);
    await tick(100); // identical frame: skipped (hash)
    const seq = () => api.calls.map((c) => (c.method === 'deleteMessage' ? `delete:${c.json.message_id}` : c.method));
    assert.deepEqual(seq(), ['sendPhoto', 'sendPhoto', 'delete:101']);
    await hub.turnEnd(rec);
    assert.deepEqual(seq(), ['sendPhoto', 'sendPhoto', 'delete:101', 'sendPhoto', 'delete:102']);
    const final = api.calls.at(-2)!.body;
    assert.match(final, /最後畫面/);
    assert.doesNotMatch(final, /reply_markup/, 'final frame has no buttons');
    assert.match(api.calls[0].body, /reply_markup/, 'live frames have the hide button');
  } finally {
    api.close();
  }
});

test('live screenshots: deleteMessage refused → edit in place from then on; update "edit" never deletes', async () => {
  const api = await fakeApi({ failDelete: true });
  try {
    const { router } = daemonChain(api.bot);
    let screen = 'a';
    const rec = { id: 's2', target: { chatId: 5, bot: 'main' } } as any;
    const hub = new DisplayHub({ tx: router, capture: async () => ({ ansi: screen, cols: 80, rows: 24 }), saveMode: () => {}, render: async (a) => Buffer.from(a), intervalMs: 60, chatGapMs: 0 });
    hub.turnStart(rec);
    await tick(30);
    screen = 'b';
    await tick(80);
    screen = 'c';
    await tick(80);
    await hub.turnEnd(rec);
    assert.deepEqual(
      api.calls.map((c) => c.method),
      ['sendPhoto', 'sendPhoto', 'deleteMessage', 'editMessageMedia', 'editMessageMedia'],
    );
  } finally {
    api.close();
  }
  const api2 = await fakeApi();
  try {
    const { router } = daemonChain(api2.bot);
    let screen = 'a';
    const rec = { id: 's3', target: { chatId: 5, bot: 'main' } } as any;
    const hub = new DisplayHub({ tx: router, capture: async () => ({ ansi: screen, cols: 80, rows: 24 }), saveMode: () => {}, render: async (a) => Buffer.from(a), intervalMs: 60, chatGapMs: 0, update: 'edit' });
    hub.turnStart(rec);
    await tick(30);
    screen = 'b';
    await tick(80);
    await hub.turnEnd(rec);
    assert.ok(!api2.calls.some((c) => c.method === 'deleteMessage'));
    assert.ok(api2.calls.some((c) => c.method === 'editMessageMedia'));
  } finally {
    api2.close();
  }
});

test('group budget: optional frames and ticks yield, real output is only counted', () => {
  let now = 1_000_000;
  const b = new ChatBudget(20, () => now);
  for (let i = 0; i < 14; i++) assert.ok(b.take(-1));
  assert.equal(b.allow(-1), false, 'reserve of 6 kept for replies');
  b.note(-1);
  assert.ok(b.allow(5), 'private chats are not limited');
  now += 61_000;
  assert.ok(b.allow(-1), 'window slides');
});

// ---------------------------------------------------------------- reply stream

class MemTx implements Transport {
  n = 0;
  msgs = new Map<number, { html: string; opts?: SendOpts }>();
  deleted: number[] = [];
  drafts: { id: number; text: string; o?: DraftOpts }[] = [];
  log: string[] = [];
  async send(_t: Target, html: string, opts?: SendOpts) {
    this.msgs.set(++this.n, { html, opts });
    this.log.push(`send:${this.n}`);
    return this.n;
  }
  async edit(_t: Target, id: number, html: string, opts?: SendOpts) {
    this.msgs.set(id, { html, opts });
    this.log.push(`edit:${id}`);
  }
  async deleteMessage(_t: Target, id: number) {
    this.deleted.push(id);
    this.log.push(`delete:${id}`);
  }
  async sendFile() {}
  async typing() {}
  async react() {}
  html(id = this.n) {
    return this.msgs.get(id)?.html ?? '';
  }
}

class DraftTx extends MemTx {
  async richDraft(_t: Target, id: number, md: string, o?: DraftOpts) {
    this.drafts.push({ id, text: md, o });
  }
  async draft(_t: Target, id: number, html: string, o?: DraftOpts) {
    this.drafts.push({ id, text: html, o });
  }
}

test('reply stream: repost puts the final answer below the live screenshot and deletes the old message', async () => {
  const tx = new MemTx();
  const r = new ReplyStream(tx, { chatId: 5 }, { intervalMs: 0, tickMs: 0 });
  await r.begin();
  r.text('answer');
  await tick(10);
  await r.finish('done', undefined, { repost: true });
  assert.deepEqual(tx.log, ['send:1', 'edit:1', 'send:2', 'delete:1']);
  assert.match(tx.html(2), /answer/);
  assert.match(tx.html(2), /完成/);
});

test('reply stream: resumed after a restart, it edits the same message and keeps the original start time', async () => {
  const tx = new MemTx();
  tx.n = 40;
  const started = Date.now() - 65_000;
  const r = new ReplyStream(tx, { chatId: -5 }, { intervalMs: 0, tickMs: 0, agent: 'claude', resume: { startedAt: started, msgIds: [40] } });
  await r.begin();
  assert.deepEqual(tx.log, ['edit:40']);
  assert.match(tx.html(40), /1m0[5-9]s/, 'elapsed counts from the original start');
  r.text('rebuilt');
  await r.finish('done');
  assert.equal(tx.n, 40, 'no new message');
  assert.match(tx.html(40), /rebuilt/);
});

// ---------------------------------------------------------------- manager: restart-safe turns

class FakeRunner implements Runner {
  sent: string[] = [];
  stopped = false;
  constructor(
    readonly persistent: boolean,
    readonly opts: any,
    readonly ev: RunnerEvents,
    private onStart?: (r: FakeRunner) => void,
  ) {}
  async start() {
    this.ev.init('cli-1', path.join(home, 'transcript.jsonl'));
    this.onStart?.(this);
  }
  async send(text: string) {
    this.sent.push(text);
    queueMicrotask(() => this.ev.text('working on it'));
  }
  position() {
    return { transcript: path.join(home, 'transcript.jsonl'), offset: 1234 };
  }
  turnStarted() {}
  async interrupt() {
    return false;
  }
  async stop() {
    this.stopped = true;
  }
  alive() {
    return !this.stopped;
  }
}

const cfg: any = {
  allowedUsers: [1],
  admins: [],
  defaultCwd: home,
  defaultAgent: 'ct',
  agents: { ct: { driver: 'claude-tmux', command: ['claude'] }, cs: { driver: 'claude-stream', command: ['claude'] }, cx: { driver: 'codex-tmux', command: ['codex'] } },
  permissionMode: 'default',
  extraArgs: [],
  idleMinutes: 30,
  editIntervalMs: 0,
  replyMode: "observe",
  streamMode: 'edit',
  screenshot: { defaultMode: 'hidden' },
};
const managers: InstanceType<typeof Manager>[] = [];
after(async () => {
  for (const m of managers) await m.shutdown().catch(() => {});
});

function mk(file: string, tx: Transport, over: any = {}, onStart?: (r: FakeRunner) => void) {
  const store = new Store(file);
  const m = new Manager({ ...cfg, ...over }, store, tx, path.join(home, 'bin'));
  const runners: FakeRunner[] = [];
  m.runnerFactory = (spec, opts, ev) => {
    const r = new FakeRunner(spec.driver !== 'claude-stream', opts, ev, onStart);
    runners.push(r);
    return r;
  };
  m.tmuxAlive = () => true;
  managers.push(m);
  return { m, store, runners };
}

test('restart mid-turn (claude tmux): the turn is persisted, the restarted daemon re-reads the transcript and finishes the same message', async () => {
  const file = path.join(home, `state-${Math.random()}.json`);
  const tx = new MemTx();
  const T: Target = { chatId: 5 };
  const a = mk(file, tx);
  await a.m.onMessage({ target: T, text: 'hello', messageId: 7 });
  await tick();
  const rec = a.store.activeFor('main/5:0')!;
  assert.ok(rec.turn, 'turn persisted');
  assert.deepEqual(rec.turn!.msgIds, [1]);
  assert.equal(rec.turn!.offset, 1234);
  assert.equal(rec.turn!.replyTo, 7);
  assert.equal(rec.turn!.stream, 'edit');
  assert.match(tx.html(1), /working on it/);
  // SIGTERM: flush, keep the turn.
  await a.m.shutdown();
  assert.ok(new Store(file).get(rec.id)!.turn, 'still in flight on disk');

  // The restarted daemon: Claude finished while it was down; re-reading from the offset replays the turn.
  let resumeOffset: number | undefined;
  const b = mk(file, tx, {}, (r) => {
    resumeOffset = r.opts.resumeOffset;
    queueMicrotask(() => {
      r.ev.text('working on it');
      r.ev.textBreak();
      r.ev.text('final answer');
      r.ev.turnEnd({ ok: true });
    });
  });
  await b.m.restore();
  await tick(60);
  assert.equal(resumeOffset, 1234);
  assert.equal(tx.n, 1, 'no new message: the same reply was finished');
  assert.match(tx.html(1), /🟢 完成/);
  // observe mode delivers like botmux replyDelivery "transcript": only the last assistant message.
  assert.match(tx.html(1), /final answer/);
  assert.doesNotMatch(tx.html(1), /working on it/);
  assert.equal((tx.html(1).match(/final answer/g) ?? []).length, 1, 'nothing duplicated');
  assert.equal(b.store.get(rec.id)!.turn, undefined, 'turn cleared');
});

test('restart mid-turn: codex tmux keeps the open turn; a dead pane closes the reply with a note; headless turns are finished on shutdown', async () => {
  const file = path.join(home, `state-${Math.random()}.json`);
  const tx = new MemTx();
  const T: Target = { chatId: 6 };
  const a = mk(file, tx, { defaultAgent: 'cx' });
  await a.m.onMessage({ target: T, text: 'hi' });
  await tick();
  const started = a.store.activeFor('main/6:0')!.turn!.startedAt;
  await a.m.shutdown();
  // Codex tmux: the runner gets the turn's start (it replays the thread's items) and ends the same message.
  let at: number | undefined;
  const b = mk(file, tx, { defaultAgent: 'cx' }, (r) => {
    at = r.opts.resumeTurnAt;
    queueMicrotask(() => {
      r.ev.text('replayed answer');
      r.ev.turnEnd({ ok: true });
    });
  });
  await b.m.restore();
  await tick(60);
  assert.equal(at, started);
  assert.equal(tx.n, 1, 'same message');
  assert.match(tx.html(1), /🟢 完成/);
  assert.match(tx.html(1), /replayed answer/);

  // The pane is gone: nothing to pick up, the reply is closed with a note.
  const file2 = path.join(home, `state-${Math.random()}.json`);
  const txd = new MemTx();
  const d = mk(file2, txd, { defaultAgent: 'cx' });
  await d.m.onMessage({ target: { chatId: 7 }, text: 'hi' });
  await tick();
  await d.m.shutdown();
  const e = mk(file2, txd, { defaultAgent: 'cx' });
  e.m.tmuxAlive = () => false;
  await e.m.restore();
  await tick();
  assert.equal(txd.n, 1);
  assert.match(txd.html(1), /🟠 已中斷/);
  assert.match(txd.html(1), /daemon 重新啟動/);

  // Headless (claude-stream): the process dies with the daemon, so shutdown closes the reply.
  const tx2 = new MemTx();
  const c = mk(path.join(home, `state-${Math.random()}.json`), tx2, { defaultAgent: 'cs' });
  await c.m.onMessage({ target: { chatId: 8 }, text: 'q' });
  await tick();
  await c.m.shutdown();
  assert.match(tx2.html(1), /🟠 已中斷/);
  assert.match(tx2.html(1), /回合已中斷/);
  assert.equal(c.store.activeFor('main/8:0')!.turn, undefined);
});

test('native streaming (private chat, streamMode auto): draft with can_stop, stop update interrupts, final rich message', async () => {
  nativeFallback.clear();
  const tx = new DraftTx();
  const { m, store } = mk(path.join(home, `state-${Math.random()}.json`), tx, { streamMode: undefined });
  const T: Target = { chatId: 9 };
  await m.onMessage({ target: T, text: 'hello' });
  await tick();
  assert.equal(tx.n, 0, 'nothing persisted while streaming');
  const d = tx.drafts.at(-1)!;
  assert.match(d.text, /working on it/);
  assert.equal(d.o?.canStop, true);
  const rec = store.activeFor('main/9:0')!;
  assert.equal(rec.turn!.stream, 'native');
  assert.equal(rec.turn!.draftId, d.id);
  assert.deepEqual(m.busySessions().map((s) => s.id), [rec.id]);
  await m.onDraftStopped({ chatId: 9 }, d.id);
  await tick();
  assert.equal(tx.n, 1);
  assert.equal(tx.msgs.get(1)!.opts?.rich, true);
  assert.match(tx.html(1), /已中斷/);
  assert.match(tx.html(1), /working on it/);
  assert.deepEqual(m.busySessions(), []);
  // Groups keep the edit path.
  await m.onMessage({ target: { chatId: -9 }, text: 'g' });
  await tick();
  assert.ok(tx.n >= 2);
  assert.equal(tx.msgs.get(2)!.opts?.rich, undefined);
});

// ---------------------------------------------------------------- Claude tmux transcript: missed Stop hook

test('tmux runner: re-reads the transcript from the turn offset and ends the turn on a marker when the Stop hook was missed', async () => {
  const tr = path.join(home, `t-${Math.random()}.jsonl`);
  const before = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'old turn' }] } }) + '\n';
  fs.writeFileSync(tr, before);
  const offset = Buffer.byteLength(before);
  fs.appendFileSync(
    tr,
    [
      { type: 'user', message: { content: 'new question' } },
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hmm' }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'new answer' }] } },
      { type: 'system', subtype: 'stop_hook_summary' },
      { type: 'system', subtype: 'turn_duration' },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n') + '\n',
  );
  const texts: string[] = [];
  let ends = 0;
  const ev: RunnerEvents = {
    init() {},
    text: (d) => texts.push(d),
    textBreak() {},
    tool() {},
    thinking() {},
    turnEnd: () => void ends++,
    exit() {},
  };
  const r = new TmuxRunner({ sessionName: 'tgmux-test-none', hookCommand: 'true', command: [], cwd: home, permissionMode: 'default', extraArgs: [], agentOptions: {}, systemPrompt: '', env: {} } as any, ev);
  (r as any).turnEnded = false;
  (r as any).follow(tr, false, offset);
  (r as any).readNew();
  assert.deepEqual(texts, ['new answer'], 'only the turn after the offset, once');
  await tick(2500 + 1600);
  assert.equal(ends, 1, 'turn ended without a Stop hook call');
  // A late Stop hook for the same turn does not end it twice.
  r.onHook('stop', {});
  await tick(1600);
  assert.equal(ends, 1);
  // Normal flow: Stop hook first, then the marker → one end.
  fs.appendFileSync(tr, JSON.stringify({ type: 'user', message: { content: 'q2' } }) + '\n');
  (r as any).readNew();
  r.onHook('stop', {});
  fs.appendFileSync(tr, JSON.stringify({ type: 'system', subtype: 'turn_duration' }) + '\n');
  await tick(2500 + 1800);
  assert.equal(ends, 2);
  (r as any).cleanup();
  assert.equal(r.position().offset, fs.statSync(tr).size);
});

// ---------------------------------------------------------------- tgmux stop / restart wait for busy sessions

test('stop/restart wait for busy sessions (up to a limit), --force skips', async () => {
  const out: string[] = [];
  let polls = 0;
  const busy = async () => (++polls < 3 ? [{ id: 'abcdef123456', agent: 'claude' }] : []);
  assert.equal(await waitIdle({ busy, pollMs: 5, waitMs: 1000, out: (s) => out.push(s) }), true);
  assert.match(out[0], /abcdef12 claude/);
  assert.equal(await waitIdle({ busy: async () => [{ id: 'x', agent: 'a' }], pollMs: 5, waitMs: 30, out: (s) => out.push(s) }), false);
  let called = false;
  assert.equal(await waitIdle({ force: true, busy: async () => ((called = true), []) }), true);
  assert.equal(called, false);
});

test('observe mode (botmux replyDelivery "transcript"): only the last message; the sentinel posts nothing; a final sent with tgmux send stops forwarding', async () => {
  const tx = new MemTx();
  const { m, store } = mk(path.join(home, `state-${Math.random()}.json`), tx);
  const run = async (chatId: number, script: (r: FakeRunner, rec: any) => Promise<void> | void) => {
    await m.onMessage({ target: { chatId }, text: 'go' });
    await tick();
    const rec = store.activeFor(`main/${chatId}:0`)!;
    const live: any = (m as any).live.get(rec.id);
    await script(live.runner as FakeRunner, rec);
    await tick(30);
  };
  // Two assistant messages: only the last one stays.
  await run(21, (r) => {
    r.ev.textBreak();
    r.ev.text('second message');
    r.ev.turnEnd({ ok: true });
  });
  let html = [...tx.msgs.values()].at(-1)!.html;
  assert.match(html, /second message/);
  assert.doesNotMatch(html, /working on it/);
  // The sentinel: nothing forwarded.
  const before = tx.n;
  await run(22, (r) => {
    r.ev.textBreak();
    r.ev.text('TGMUX_NOTHING_TO_SEND');
    r.ev.turnEnd({ ok: true });
  });
  html = tx.html(before + 1);
  assert.doesNotMatch(html, /TGMUX_NOTHING_TO_SEND|working on it/);
  assert.match(html, /沒有要回覆的內容/);
  // tgmux send --response-kind final during the turn: the transcript text is not forwarded.
  await run(23, async (r, rec) => {
    await m.sendMode.handleSend(rec, { kind: 'final', text: 'sent answer' });
    r.ev.textBreak();
    r.ev.text('transcript answer');
    r.ev.turnEnd({ ok: true });
  });
  const all = [...tx.msgs.values()].map((x) => x.html).join('\n');
  assert.match(all, /sent answer/);
  assert.doesNotMatch(all, /transcript answer/);
  assert.match(all, /已用 tgmux send 回覆/);
});
