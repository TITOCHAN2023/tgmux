/**
 * Send-mode CoT side channel (botmux parity): CotEntry → runner events with the per-turn cap, the
 * Claude transcript tail, the Codex App collector, OpenCode CoT rows, draft / card rendering of the
 * thinking, the runtime line; plus the install / doctor screenshot checks and admin menu retry.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-cot-'));
process.env.TGMUX_HOME = home;
const { CotFeed, claudeCot, findClaudeTranscript } = await import('../src/sendmode/cot.ts');
const { CodexAppCotCollector } = await import('../src/botmux/codex-app-cot.ts');
const { extractCotEntries } = await import('../src/botmux/claude-transcript.ts');
const { opencodeCotEntries } = await import('../src/runners/opencode-db.ts');
const { ReplyStream } = await import('../src/reply.ts');
const { contextPct, contextWindowFor, gitBranch, modelLabel, runtimeText } = await import('../src/runtime-info.ts');
const { updatePlan } = await import('../src/update.ts');
const { screenshotChecks } = await import('../src/doctor.ts');
const { CommandMenus } = await import('../src/tg.ts');
const { agentsWithoutUsage } = await import('../src/proxy/config.ts');
import type { Transport } from '../src/transport.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sink() {
  const out: string[] = [];
  return {
    out,
    ev: {
      thinking: (d: string) => void out.push(`think:${d}`),
      tool: (s: string, id?: string) => void out.push(`tool:${s}#${id}`),
      toolResult: (id: string | undefined, ok: boolean) => void out.push(`result:${id}:${ok}`),
    },
  };
}

test('CotFeed: thinking / tool / result become runner events; narration text is dropped; the cap ends with one …', () => {
  const s = sink();
  const f = new CotFeed(s.ev, 60);
  f.push([
    { kind: 'thinking', text: 'first idea' },
    { kind: 'text', text: 'NARRATION must not show' },
    { kind: 'tool_call', id: 't1', name: 'Bash', args: '{"command":"npm test"}' },
    { kind: 'tool_result', id: 't1', result: '✗ exit 1' },
    { kind: 'thinking', text: 'x'.repeat(100) },
    { kind: 'thinking', text: 'after cap' },
  ]);
  assert.deepEqual(s.out, ['think:first idea', 'tool:🔧 Bash: npm test#t1', 'result:t1:false', 'think:\n…']);
  f.reset();
  f.push([{ kind: 'thinking', text: 'new turn' }, { kind: 'tool_call', id: 'x', name: 'Read', args: '', subject: '/a/b.ts' }]);
  assert.deepEqual(s.out.slice(-2), ['think:new turn', 'tool:🔧 Read: /a/b.ts#x']);
});

test('Claude transcript tail: finds <config>/projects/*/<id>.jsonl, reads new lines only, model + usage at turn end', async () => {
  const userHome = fs.mkdtempSync(path.join(home, 'uh-'));
  const env = { HOME: userHome } as NodeJS.ProcessEnv;
  const sid = '11111111-2222-3333-4444-555555555555';
  const s = sink();
  const ch = claudeCot({ cwd: '/w', env, sessionId: sid, marker: 'm', startedAt: Date.now() }, s.ev)!;
  assert.equal(findClaudeTranscript(sid, env), undefined, 'not there yet: the channel waits for it');
  const dir = path.join(userHome, '.claude', 'projects', '-w');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sid}.jsonl`);
  const u = { input_tokens: 100, cache_read_input_tokens: 50_000, output_tokens: 20 };
  const lines = [
    { type: 'user', message: { role: 'user', content: 'hello' } },
    { type: 'assistant', message: { id: 'a', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'thinking', thinking: 'hmm' }], usage: u } },
    { type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'SUBAGENT' }] } },
    { type: 'assistant', message: { id: 'a', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: 'tu', name: 'Read', input: { file_path: '/x.ts' } }], usage: u } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu', content: 'boom', is_error: true }] } },
    { type: 'assistant', message: { id: 'b', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'NARRATION' }], usage: u } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  ch.drain();
  assert.deepEqual(s.out, ['think:hmm', 'tool:🔧 Read: /x.ts#tu', 'result:tu:false']);
  const usage = ch.flushUsage!()!;
  assert.equal(usage.model, 'claude-sonnet-4-5');
  assert.equal(usage.contextUsed, 50_100);
  // Lines written between turns are skipped at the next turn start.
  fs.appendFileSync(file, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'stale' }] } }) + '\n');
  ch.turnStart();
  fs.appendFileSync(file, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'fresh' }] } }) + '\n');
  ch.drain();
  assert.equal(s.out.at(-1), 'think:fresh');
  assert.ok(!s.out.some((x) => x.includes('stale') || x.includes('SUBAGENT') || x.includes('NARRATION')));
  ch.stop();
  // A transcript that already exists when the channel starts is history: read from its end.
  const s2 = sink();
  const ch2 = claudeCot({ cwd: '/w', env, sessionId: sid, marker: 'm', startedAt: Date.now() }, s2.ev)!;
  ch2.drain();
  assert.deepEqual(s2.out, []);
  ch2.stop();
  // No session id → no channel (best effort).
  assert.equal(claudeCot({ cwd: '/w', env, marker: 'm', startedAt: 0 }, s2.ev), undefined);
});

test('botmux extractCotEntries / Codex App collector (ported) produce the CotEntry shapes the feed reads', () => {
  const e = extractCotEntries({ message: { content: [{ type: 'thinking', thinking: 't' }, { type: 'tool_use', id: 'i', name: 'Bash', input: { command: 'ls' } }] } });
  assert.deepEqual(e[0], { kind: 'thinking', text: 't' });
  assert.equal(e[1].kind, 'tool_call');
  const c = new CodexAppCotCollector();
  assert.deepEqual(c.observe('item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'Plan the change.\n' }), [{ kind: 'thinking', text: 'Plan the change.' }]);
  assert.deepEqual(c.observe('item/completed', { item: { type: 'reasoning', id: 'r', summary: ['Plan the change.\nThen test.'] } }), [{ kind: 'thinking', text: 'Then test.' }]);
});

test('OpenCode CoT rows: finished reasoning, tool call + result; text parts never', () => {
  const messages = [{ id: 'm', data: JSON.stringify({ role: 'assistant' }) }, { id: 'u', data: JSON.stringify({ role: 'user' }) }];
  const parts = [
    { id: 'p1', message_id: 'm', data: JSON.stringify({ type: 'reasoning', text: 'think hard', time: { end: 1 } }) },
    { id: 'p2', message_id: 'm', data: JSON.stringify({ type: 'reasoning', text: 'still going', time: {} }) },
    { id: 'p3', message_id: 'm', data: JSON.stringify({ type: 'tool', tool: 'bash', callID: 'c1', state: { status: 'error', input: { command: 'make' } } }) },
    { id: 'p4', message_id: 'm', data: JSON.stringify({ type: 'text', text: 'ANSWER' }) },
    { id: 'p5', message_id: 'u', data: JSON.stringify({ type: 'text', text: 'prompt' }) },
  ];
  const out = opencodeCotEntries(messages, parts);
  assert.deepEqual(out.map((e) => e.kind), ['thinking', 'tool_call', 'tool_result']);
  assert.equal((out[1] as any).subject, 'make');
  assert.equal((out[2] as any).result, '✗');
});

// ---------------------------------------------------------------- rendering

function mkTx() {
  const drafts: string[] = [];
  const msgs = new Map<number, string>();
  let n = 0;
  const tx: Transport = {
    async send(_t, html) {
      msgs.set(++n, html);
      return n;
    },
    async edit(_t, id, html) {
      msgs.set(id, html);
    },
    async sendFile() {},
    async typing() {},
    async react() {},
    async richDraft(_t, _id, md) {
      drafts.push(md);
    },
  } as Transport;
  return { tx, drafts, msgs };
}

test('rich draft: <tg-thinking> carries the CoT while the answer streams; a seconds counter ticks without CoT; the card keeps the thinking', async () => {
  let now = 1_000_000;
  const { tx, drafts, msgs } = mkTx();
  const r = new ReplyStream(tx, { chatId: 5 }, { intervalMs: 0, tickMs: 0, draft: true, rich: true, now: () => now, agent: 'claude' });
  // Nothing from the side channel yet: placeholder with elapsed time, and it moves with the clock.
  const a = r.draftContent();
  now += 7000;
  const b = r.draftContent();
  assert.match(a, /<tg-thinking>思考中… 0s<\/tg-thinking>/);
  assert.match(b, /<tg-thinking>思考中… 7s<\/tg-thinking>/);
  r.think('weighing options');
  r.tool('🔧 Bash: ls', 't');
  assert.match(r.draftContent(), /<tg-thinking>weighing options<\/tg-thinking>/);
  r.replaceText('**final answer**');
  assert.match(r.draftContent(), /<tg-thinking>weighing options<\/tg-thinking>[\s\S]*final answer/, 'thinking stays when the final arrives');
  r.setRuntime('claude-opus-4-5 · high · ctx 12% · proj (main)', 'claude-opus-4-5 · high · proj (main)');
  assert.match(r.draftContent(), /claude-opus-4-5 · high · ctx 12% · proj \(main\)/);
  await r.finish('done');
  const page = [...msgs.values()].pop()!;
  assert.match(page, /weighing options/, 'finished card keeps the thinking folded');
  assert.match(page, /claude-opus-4-5 · high · proj \(main\)/, 'runtime in the footer');
  assert.doesNotMatch(page, /ctx 12%/);
  void drafts;
  // /cot off: no thinking text in the draft, only the placeholder.
  const r2 = new ReplyStream(tx, { chatId: 5 }, { intervalMs: 0, tickMs: 0, draft: true, rich: true, showTools: false, now: () => now });
  r2.think('secret plan');
  assert.doesNotMatch(r2.draftContent(), /secret plan/);
  r2.setShowTools(true); // /cot show while running
  assert.match(r2.draftContent(), /secret plan/);
  await r2.finish('done');
});

test('rich draft: the tick timer keeps re-sending the draft (elapsed counter) when the side channel is silent', async () => {
  const { tx, drafts } = mkTx();
  const r = new ReplyStream(tx, { chatId: 5 }, { intervalMs: 0, tickMs: 40, draft: true, rich: true });
  await r.begin();
  r.think('one');
  await sleep(30);
  const n = drafts.length;
  await sleep(1300); // > 1 s so the elapsed text changes
  assert.ok(drafts.length > n, `drafts kept coming: ${drafts.length} > ${n}`);
  assert.ok(drafts.every((d) => /<tg-thinking>/.test(d)));
  await r.finish('done');
});

test('runtime line: model label (botmux), context window table, git branch from .git/HEAD', () => {
  assert.equal(modelLabel('anthropic/claude-opus-4-5'), 'claude-opus-4-5');
  assert.equal(modelLabel('<synthetic>'), '');
  assert.equal(contextWindowFor('claude-sonnet-4-5[1m]'), 1_000_000);
  assert.equal(contextWindowFor('claude-opus-4-5'), 200_000);
  assert.equal(contextWindowFor('mystery'), undefined);
  assert.equal(contextPct(50_000, undefined, 'claude-opus-4-5'), 25);
  assert.equal(contextPct(50_000, 100_000), 50);
  const repo = fs.mkdtempSync(path.join(home, 'repo-'));
  fs.mkdirSync(path.join(repo, '.git'));
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/feat/x\n');
  fs.mkdirSync(path.join(repo, 'sub'));
  assert.equal(gitBranch(path.join(repo, 'sub')), 'feat/x');
  const wt = fs.mkdtempSync(path.join(home, 'wt-'));
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(repo, '.git')}\n`);
  assert.equal(gitBranch(wt), 'feat/x');
  assert.equal(runtimeText({ model: 'gpt-5', effort: 'high', ctxPct: 3, cwd: '/a/proj', branch: 'main' }), 'gpt-5 · high · ctx 3% · 📁 proj (main)');
  assert.equal(runtimeText({ cwd: '/a/proj' }, { ctx: false }), '📁 proj');
});

test('send-mode usage: Claude tmux / agy / OpenCode report through the side channel; generic TUIs need the proxy', () => {
  const agents: any = { c: { driver: 'claude-tmux' }, g: { driver: 'tui', options: { profile: 'agy' } }, o: { driver: 'tui', options: { profile: 'opencode' } }, k: { driver: 'tui', options: { profile: 'kimi' } } };
  assert.deepEqual(agentsWithoutUsage({ agents }), ['k']);
  assert.deepEqual(agentsWithoutUsage({ agents, cotEnabled: false }), ['c', 'g', 'o', 'k']);
});

// ---------------------------------------------------------------- install / doctor / menus

test('update plan: canvas stays by default; MTProto is removed unless installed or asked for; --no-screenshots drops canvas', () => {
  const git = (p: string) => p === '/r/.git';
  const plan = updatePlan('/r', git);
  assert.deepEqual(plan.at(-1), ['npm', '--prefix', '/r', 'uninstall', '--no-save', '--no-audit', '--no-fund', 'telegram']);
  assert.ok(!plan.flat().includes('@napi-rs/canvas'));
  assert.ok(!plan.flat().includes('prune'), 'no blanket --omit=optional prune any more');
  assert.equal(updatePlan('/r', (p) => git(p) || p === '/r/node_modules/telegram').length, 3, 'installed MTProto stays');
  assert.equal(updatePlan('/r', git, { mtproto: true }).length, 3);
  assert.deepEqual(updatePlan('/r', git, { noScreenshots: true }).at(-1)!.slice(-2), ['telegram', '@napi-rs/canvas']);
  const sh = fs.readFileSync(path.join(import.meta.dirname, '..', 'install.sh'), 'utf8');
  assert.match(sh, /--no-screenshots\) SCREENSHOTS=0/);
  assert.match(sh, /--with-optional\|--with-mtproto\) MTPROTO=1/);
  assert.doesNotMatch(sh, /prune --omit=optional/);
});

test('doctor: canvas missing → warning with the one-line fix; fonts in use; no CJK font → warning', () => {
  const [miss] = screenshotChecks({}, { canvas: () => 'not installed', root: '/app' });
  assert.equal(miss.status, 'warn');
  assert.match(miss.hint!, /cd \/app && npm install --no-save --no-audit --no-fund @napi-rs\/canvas/);
  const [ok] = screenshotChecks({}, { canvas: () => undefined, fonts: { mono: '/f/DejaVuSansMono.ttf', cjk: '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc' } });
  assert.equal(ok.status, 'ok');
  assert.match(ok.detail!, /wqy-microhei\.ttc/);
  const [noCjk] = screenshotChecks({}, { canvas: () => undefined, fonts: { mono: '/f/m.ttf' } });
  assert.equal(noCjk.status, 'warn');
  assert.match(noCjk.hint!, /fonts-noto-cjk|fonts-wqy-microhei/);
});

test('admin command menu: "chat not found" waits quietly and is retried when the admin first writes to the bot', async () => {
  const calls: any[] = [];
  let reachable = false;
  const api = {
    setMyCommands: async (_c: any[], o?: any) => {
      if (o?.scope?.chat_id === 7 && !reachable) throw Object.assign(new Error('Bad Request: chat not found'), { description: 'Bad Request: chat not found' });
      calls.push(['set', o?.scope?.chat_id ?? 'default']);
    },
    deleteMyCommands: async () => {},
  };
  const warns: string[] = [];
  const orig = console.error;
  const origW = console.warn;
  console.error = (...a: unknown[]) => void warns.push(a.join(' '));
  console.warn = console.error;
  try {
    const m = new CommandMenus({ api } as any, [{ command: 'help', description: 'h' }], () => [7], () => []);
    await m.init();
    await m.refresh();
    assert.deepEqual(calls, [['set', 'default']]);
    assert.ok(!warns.some((w) => /setMyCommands \(admin 7\)/.test(w)), warns.join('\n'));
    reachable = true;
    await m.seen(8); // someone else: nothing
    assert.equal(calls.length, 1);
    await m.seen(7);
    assert.deepEqual(calls.at(-1), ['set', 7]);
    await m.seen(7); // once only
    assert.equal(calls.length, 2);
  } finally {
    console.error = orig;
    console.warn = origW;
  }
});
