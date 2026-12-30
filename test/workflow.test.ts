import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// Workflow engine (DAG, gates, loops, revisit, persistence), spec, commands, drafts, dashboard routes.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-wf-'));
process.env.TGMUX_HOME = home;
const { setAuditDir } = await import('../src/audit.ts');
setAuditDir(path.join(home, 'audit'));
const { WorkflowEngine } = await import('../src/workflow/engine.ts');
const spec = await import('../src/workflow/spec.ts');
const { describeDef, boardHtml } = await import('../src/workflow/board.ts');
const { handleWorkflowIpc, parseWorkflowArgv, telegramWorkflow } = await import('../src/workflow/commands.ts');
const { DraftService } = await import('../src/workflow/draft.ts');
const { registerWorkflowRoutes } = await import('../src/workflow/api.ts');
const { RouteRegistry } = await import('../src/dashboard/routes.ts');
import type { Target } from '../src/store.ts';

const { evalCondition, parseWorkflowText, renderTemplate, resolveParams, extractJson, checkResult } = spec;
const tmp = () => fs.mkdtempSync(path.join(home, 't-'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- spec

const WF1 = {
  description: 'demo',
  params: { repo: { default: '.' }, focus: { required: true } },
  steps: [
    { id: 'review', prompt: 'review {{params.repo}} for {{params.focus}}. {{input}}' },
    { id: 'gate', send: 'review said: {{prev.output}}', abortIf: { step: 'review', contains: 'NOTHING' }, abortMessage: 'nothing to do' },
    { id: 'fix', bot: 'coder', prompt: 'fix:\n{{steps.review.output}}', onError: 'continue' },
    { id: 'report', when: { step: 'fix', status: 'ok' }, prompt: 'report {{steps.fix.status}}' },
  ],
};

test('spec v1: validation errors, auto-upgrade to a chain, templates and conditions', () => {
  const def = parseWorkflowText(JSON.stringify(WF1), 'demo');
  assert.equal(def.version, 1);
  assert.equal(def.nodes.length, 4);
  assert.deepEqual(def.nodes[2].depends, ['gate']);
  assert.equal(def.nodes[2].trigger, 'done');
  assert.equal(def.nodes[0].onError, 'fail');
  assert.equal(def.nodes[2].onError, 'continue');
  const bad = (o: any, re: RegExp) => assert.throws(() => parseWorkflowText(JSON.stringify(o), 'demo'), re);
  bad({ steps: [] }, /非空/);
  bad({ steps: [{ id: 'a' }] }, /prompt 或 send/);
  bad({ steps: [{ id: 'a', prompt: 'x', send: 'y' }] }, /prompt 或 send/);
  bad({ steps: [{ id: 'a', prompt: '{{steps.b.output}}' }, { id: 'b', prompt: 'x' }] }, /前面的步驟/);
  bad({ steps: [{ id: 'a', prompt: '{{params.x}}' }] }, /params 宣告/);
  bad({ steps: [{ id: 'a', prompt: 'x', when: { contains: 'a', matches: 'b' } }] }, /剛好有一個/);
  bad({ steps: [{ id: 'a', prompt: 'x', timeout: '1s' }] }, /10s 到 6h/);
  bad({ steps: [{ id: 'a', prompt: 'x', bogus: 1 }] }, /未知欄位/);
  bad({ steps: [{ id: 'a', prompt: 'x' }, { id: 'a', prompt: 'y' }] }, /重複/);
  assert.throws(() => parseWorkflowText('{', 'demo'), /JSON/);
  assert.throws(() => resolveParams(def, {}), /缺少參數 focus/);
  assert.throws(() => resolveParams(def, { focus: 'x', nope: '1' }), /沒有參數 nope/);
  assert.deepEqual(resolveParams(def, { focus: 'sec' }), { repo: '.', focus: 'sec' });
  const ctx = { input: 'IN', params: { repo: 'r' }, nodes: { a: { output: 'x'.repeat(9000), status: 'ok', result: { n: 7, ok: true } } }, runId: 'R' };
  assert.match(renderTemplate('{{params.repo}} {{input}} {{run.id}} {{steps.a.status}}', ctx), /^r IN R ok$/);
  assert.match(renderTemplate('{{steps.a.output}}', ctx), /已截斷/);
  assert.equal(renderTemplate('{{nodes.a.result.n}}', ctx), '7');
  assert.ok(evalCondition({ matches: '^x+$' }, ctx, 'a'));
  assert.ok(evalCondition({ param: 'repo', equals: 'r' }, ctx, undefined));
  assert.ok(evalCondition({ status: 'ok', not: true, step: 'a' }, ctx, undefined) === false);
  assert.ok(evalCondition({ field: 'n', gt: 5 }, ctx, 'a'));
  assert.ok(!evalCondition({ field: 'n', lte: 5 }, ctx, 'a'));
  assert.ok(evalCondition({ field: 'ok', equals: true }, ctx, 'a'));
  assert.ok(evalCondition({ field: 'ok', notEquals: false }, ctx, 'a'));
});

test('spec v2: DAG checks, loops, gates, results, revisit', () => {
  const bad = (o: any, re: RegExp) => assert.throws(() => parseWorkflowText(JSON.stringify(o), 'x'), re);
  bad({ nodes: [{ id: 'a', prompt: 'x', depends: ['b'] }, { id: 'b', prompt: 'y', depends: ['a'] }] }, /循環/);
  bad({ nodes: [{ id: 'a', prompt: 'x', depends: ['zz'] }] }, /不是同一層/);
  bad({ nodes: [{ id: 'a', prompt: 'x' }, { id: 'b', prompt: '{{nodes.a.output}}' }] }, /不是上游/);
  bad({ nodes: [{ id: 'l', type: 'loop', maxIterations: 2, body: [{ id: 'c', prompt: 'x' }] }] }, /until/);
  bad({ nodes: [{ id: 'l', type: 'loop', maxIterations: 2, until: { node: 'c', contains: 'ok' }, body: [{ id: 'c', prompt: 'x', gate: true }] }] }, /不能有人工關卡/);
  bad({ nodes: [{ id: 'l', type: 'loop', maxIterations: 99, until: { node: 'c', contains: 'ok' }, body: [{ id: 'c', prompt: 'x' }] }] }, /maxIterations/);
  bad({ nodes: [{ id: 'a', prompt: 'x' }, { id: 'b', prompt: 'y', depends: [{ from: 'a', when: { field: 'nope', equals: 'x' } }] }] }, /result 欄位/);
  bad({ nodes: [{ id: 'a', prompt: 'x' }, { id: 'b', prompt: 'y', revisitTo: ['a'] }] }, /祖先/);
  bad({ nodes: [{ id: 'a', prompt: 'x' }, { id: 'b', prompt: 'y', depends: ['a'], trigger: { quorum: 2 } }] }, /quorum/);
  bad({ nodes: [{ id: 'g', type: 'gate' }] }, /gate 節點/);
  bad({ nodes: [{ id: 'a', send: 'x', bot: 'b' }] }, /不能設 bot/);
  bad({ nodes: [{ id: 'a', prompt: 'x', cwd: 'rel/dir' }] }, /絕對路徑/);
  bad({ nodes: [{ id: 'a', prompt: 'x', result: { v: { enum: [] } } }] }, /enum/);
  const def = parseWorkflowText(
    JSON.stringify({
      nodes: [
        { id: 'plan', prompt: 'plan', result: { verdict: { enum: ['go', 'stop'] } } },
        { id: 'pick', type: 'gate', gate: { options: ['A', 'B'] } },
        { id: 'fix', depends: [{ from: 'plan', when: { field: 'verdict', equals: 'go' } }, 'pick'], type: 'loop', maxIterations: 3, until: { node: 't', field: 'pass', equals: true }, output: 'c', body: [{ id: 'c', prompt: 'code {{loop.iteration}} {{loop.feedback}} {{nodes.plan.output}}' }, { id: 't', depends: ['c'], prompt: 'test', result: { pass: { type: 'boolean' } } }] },
        { id: 'send', depends: ['fix'], send: '{{nodes.fix.output}} {{nodes.pick.choice}}', gate: true },
        { id: 'audit', depends: ['send'], prompt: 'audit', revisitTo: ['plan'] },
      ],
    }),
    'x',
  );
  assert.equal(def.version, 2);
  assert.equal(spec.nodeKind(def.nodes[2]), 'loop');
  assert.deepEqual([...spec.ancestorsOf(def, 't')].sort(), ['c', 'pick', 'plan']); // the loop itself is not done yet
  assert.deepEqual([...spec.descendantsOf(def, 'plan')].sort(), ['audit', 'fix', 'send']);
  assert.deepEqual(Object.fromEntries(spec.layersOf(def.nodes)), { plan: 0, pick: 0, fix: 1, send: 2, audit: 3 });
  const sum = describeDef(def);
  assert.match(sum, /fix ← plan\[verdict = "go"\], pick — 迴圈 ≤3 輪，直到 t\.pass = true/);
  assert.match(sum, /◦ t ← c/);
  assert.match(sum, /send ← fix — 發訊息 · 需核准/);
  // Structured results.
  assert.deepEqual(extractJson('done\n```json\n{"pass": true}\n```'), { pass: true });
  assert.deepEqual(extractJson('x {"a":1}'), { a: 1 });
  assert.equal(extractJson('no json'), undefined);
  assert.match(checkResult({ pass: { type: 'boolean' } }, { pass: 'yes' })!, /boolean/);
  assert.match(checkResult({ v: { enum: ['a'] } }, { v: 'b' })!, /a/);
  assert.match(checkResult({ v: {} }, undefined)!, /找不到 JSON/);
  assert.equal(checkResult({ v: { required: false } }, {}), undefined);
});

// ---------------------------------------------------------------- engine harness

type Step = { state?: 'done' | 'error' | 'interrupted'; output?: string; hang?: boolean; delay?: number };

function harness(defs: Record<string, unknown>, script: Record<string, (prompt: string, n: number) => Step> = {}, over: Record<string, unknown> = {}) {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'wf'));
  for (const [name, d] of Object.entries(defs)) fs.writeFileSync(path.join(dir, 'wf', `${name}.json`), JSON.stringify(d));
  const sent: { target: Target; text: string; o: any; node: string }[] = [];
  const msgs: { target: Target; html: string; buttons?: any[][]; id: number }[] = [];
  const edits: { target: Target; id: number; html: string; buttons?: any[][] }[] = [];
  const stops: Target[] = [];
  const topics: { chatId: number; name: string }[] = [];
  const calls: Record<string, number> = {};
  let busy = false;
  let inflight = 0;
  let maxInflight = 0;
  const deps: any = {
    dir: path.join(dir, 'wf'),
    runsDir: path.join(dir, 'runs'),
    deliver: async (target: Target, text: string, o: any) => {
      const node = text.match(/(?:節點|· node) ([\w-]+)/)![1];
      sent.push({ target, text, o, node });
      calls[node] = (calls[node] ?? 0) + 1;
      const r = script[node]?.(text, calls[node]) ?? { output: `${node} ok` };
      if (r.hang) return { sessionId: 's', done: new Promise<any>(() => {}), output: Promise.resolve('') };
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      const wait = sleep(r.delay ?? 0).then(() => inflight--);
      return { sessionId: `s-${node}`, done: wait.then(() => r.state ?? 'done'), output: wait.then(() => r.output ?? '') };
    },
    send: async (target: Target, html: string, buttons?: any[][]) => {
      const id = msgs.length + 1;
      msgs.push({ target, html, buttons, id });
      return id;
    },
    edit: async (target: Target, id: number, html: string, buttons?: any[][]) => void edits.push({ target, id, html, buttons }),
    createTopic: async (chatId: number, name: string) => (topics.push({ chatId, name }), 900 + topics.length),
    busy: () => busy,
    stop: async (t: Target) => void stops.push(t),
    hasBot: (b: string) => b === 'main' || b === 'coder',
    pollMs: 5,
    boardMs: 0,
    ...over,
  };
  const eng = new WorkflowEngine(deps);
  const waitEnd = async (id: string, ms = 3000) => {
    const t0 = Date.now();
    while (eng.get(id).status === 'running' && Date.now() - t0 < ms) await sleep(5);
    return eng.get(id);
  };
  const until = async (cond: () => boolean, ms = 3000) => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error('timeout');
      await sleep(5);
    }
  };
  const node = (runId: string, id: string) => eng.node(eng.get(runId), id);
  const card = (re: RegExp) => msgs.find((m) => re.test(m.html));
  return { dir, eng, deps, sent, msgs, edits, stops, topics, calls, waitEnd, until, node, card, setBusy: (b: boolean) => (busy = b), maxInflight: () => maxInflight };
}

const host = { via: 'host' as const };
const T = { chatId: -5, bot: 'main' };

// ---------------------------------------------------------------- v1 compatibility

test('engine v1: sequential steps, outputs, other bot, skip by when, board edited in place', async () => {
  const h = harness({ demo: WF1 }, { review: () => ({ output: 'found 2 bugs' }), fix: () => ({ output: 'fixed' }), report: () => ({ output: 'done!' }) });
  const run = await h.eng.start({ name: 'demo', target: { chatId: -5, threadId: 3, bot: 'main' }, params: { focus: 'security' }, input: 'please', startedBy: { via: 'telegram', userId: 42 } });
  const end = await h.waitEnd(run.id);
  assert.equal(end.status, 'ok');
  assert.deepEqual(end.nodes.map((s) => s.status), ['ok', 'ok', 'ok', 'ok']);
  assert.match(h.sent[0].text, /review \. for security\. please/);
  assert.doesNotMatch(h.sent[0].text, /上游產出/); // v1 steps do not get inputs appended
  assert.equal(h.sent[0].o.fromId, 42);
  assert.match(h.msgs.map((m) => m.html).join('\n'), /review said: found 2 bugs/);
  assert.deepEqual(h.sent[1].target, { chatId: -5, threadId: 3, bot: 'coder' });
  assert.match(h.sent[1].text, /fix:\nfound 2 bugs/);
  assert.match(h.sent[2].text, /report ok/);
  const board = h.msgs[0].id;
  assert.ok(h.edits.length > 2 && h.edits.every((e) => e.id === board || e.id !== board));
  assert.match(h.edits.filter((e) => e.id === board).at(-1)!.html, /完成/);
  h.eng.flush();
  const file = JSON.parse(fs.readFileSync(path.join(h.deps.runsDir, `${run.id}.json`), 'utf8'));
  assert.equal(file.nodes[0].output, 'found 2 bugs');
  assert.equal(fs.statSync(path.join(h.deps.runsDir, `${run.id}.json`)).mode & 0o777, 0o600);
});

test('engine v1: abortIf, onError continue + when skip, abort on error, cancel, busy wait', async () => {
  const a = harness({ demo: WF1 }, { review: () => ({ output: 'NOTHING to fix' }) });
  let end = await a.waitEnd((await a.eng.start({ name: 'demo', target: T, params: { focus: 'x' }, startedBy: host })).id);
  assert.equal(end.status, 'aborted');
  assert.equal(end.reason, 'nothing to do');
  assert.deepEqual(end.nodes.map((s) => s.status), ['ok', 'ok', 'skipped', 'skipped']);

  const b = harness({ demo: WF1 }, { fix: () => ({ state: 'error', output: 'oops' }) });
  end = await b.waitEnd((await b.eng.start({ name: 'demo', target: T, params: { focus: 'x' }, startedBy: host })).id);
  assert.equal(end.status, 'ok');
  assert.deepEqual(end.nodes.map((s) => s.status), ['ok', 'ok', 'error', 'skipped']);

  const c = harness({ demo: WF1 }, { review: () => ({ state: 'interrupted' }) });
  end = await c.waitEnd((await c.eng.start({ name: 'demo', target: T, params: { focus: 'x' }, startedBy: host })).id);
  assert.equal(end.status, 'failed');
  assert.match(end.reason!, /review 失敗/);
  assert.match(c.msgs.at(-1)!.html, /失敗/);

  const d = harness({ demo: WF1 }, { review: () => ({ hang: true }) });
  const run = await d.eng.start({ name: 'demo', target: T, params: { focus: 'x' }, startedBy: host });
  await d.until(() => d.sent.length === 1);
  await d.eng.cancel(run.id, 'tester');
  assert.deepEqual(d.stops, [{ chatId: -5, bot: 'main' }]);
  assert.equal(d.eng.get(run.id).status, 'cancelled');
  assert.equal(d.eng.get(run.id).reason, '由 tester 取消');
  assert.equal(d.node(run.id, 'review').attempts[0].status, 'cancelled');

  const e = harness({ demo: WF1 });
  e.setBusy(true);
  const r2 = await e.eng.start({ name: 'demo', target: { chatId: -6, bot: 'main' }, params: { focus: 'x' }, startedBy: host });
  await sleep(30);
  assert.equal(e.sent.length, 0);
  assert.equal(e.node(r2.id, 'review').status, 'queued');
  e.setBusy(false);
  assert.equal((await e.waitEnd(r2.id)).status, 'ok');

  const f = harness({ demo: WF1 });
  f.deps.hasBot = (bb: string) => bb === 'main';
  await assert.rejects(f.eng.start({ name: 'demo', target: T, params: { focus: 'x' }, startedBy: host }), /coder/);
});

test('engine: step timeout stops the turn', async () => {
  let now = 0;
  const h = harness({ t: { steps: [{ id: 'slow', prompt: 'x', timeout: '10s' }] } }, {}, { now: () => now });
  h.deps.deliver = async () => {
    now += 11_000;
    return { sessionId: 's', done: new Promise<any>(() => {}) };
  };
  const eng = new WorkflowEngine(h.deps);
  const run = await eng.start({ name: 't', target: { chatId: -1 }, startedBy: host });
  for (let i = 0; i < 100 && eng.get(run.id).status === 'running'; i++) await sleep(5);
  assert.equal(eng.get(run.id).status, 'failed');
  assert.match(eng.node(eng.get(run.id), 'slow').error!, /逾時/);
  assert.equal(h.stops.length, 1);
});

// ---------------------------------------------------------------- DAG

test('engine DAG: parallel roots on different bots, same-session nodes take turns, join gets inputs', async () => {
  const h = harness(
    {
      par: {
        nodes: [
          { id: 'a', prompt: 'A' },
          { id: 'b', bot: 'coder', prompt: 'B' },
          { id: 'c', prompt: 'C' },
          { id: 'join', depends: ['a', 'b', 'c'], prompt: 'merge them' },
        ],
      },
    },
    { a: () => ({ output: 'out-a', delay: 40 }), b: () => ({ output: 'out-b', delay: 40 }), c: () => ({ output: 'out-c', delay: 10 }) },
  );
  const run = await h.eng.start({ name: 'par', target: T, startedBy: host });
  await h.until(() => h.sent.length >= 2);
  assert.deepEqual(h.sent.slice(0, 2).map((s) => s.node).sort(), ['a', 'b']); // c waits: same session as a
  assert.equal(h.node(run.id, 'c').status, 'queued');
  const end = await h.waitEnd(run.id);
  assert.equal(end.status, 'ok');
  assert.equal(h.maxInflight(), 2);
  const join = h.sent.find((s) => s.node === 'join')!;
  assert.match(join.text, /merge them/);
  assert.match(join.text, /\[上游產出\]\n— a（完成）：\nout-a/);
  assert.match(join.text, /— b（完成）：\nout-b/);
  assert.equal(h.sent.find((s) => s.node === 'b')!.target.bot, 'coder');
});

test('engine DAG: conditional edges, any / quorum joins, node when', async () => {
  const h = harness(
    {
      br: {
        nodes: [
          { id: 'review', prompt: 'r', result: { verdict: { enum: ['ok', 'fix'] } } },
          { id: 'fix', depends: [{ from: 'review', when: { field: 'verdict', equals: 'fix' } }], prompt: 'fix it' },
          { id: 'ship', depends: [{ from: 'review', when: { field: 'verdict', equals: 'ok' } }], prompt: 'ship it' },
          { id: 'after', depends: ['fix', 'ship'], trigger: 'any', prompt: 'after' },
          { id: 'both', depends: ['fix', 'ship'], prompt: 'both' },
          { id: 'q', depends: ['review', 'fix', 'ship'], trigger: { quorum: 2 }, prompt: 'q' },
          { id: 'cond', depends: ['review'], when: { node: 'review', contains: 'URGENT' }, prompt: 'never' },
        ],
      },
    },
    { review: () => ({ output: 'looks bad\n```json\n{"verdict": "fix"}\n```' }) },
  );
  const run = await h.eng.start({ name: 'br', target: T, startedBy: host });
  const end = await h.waitEnd(run.id);
  assert.equal(end.status, 'ok');
  const st = Object.fromEntries(end.nodes.map((n) => [n.id, n.status]));
  assert.deepEqual(st, { review: 'ok', fix: 'ok', ship: 'skipped', after: 'ok', both: 'skipped', q: 'ok', cond: 'skipped' });
  assert.deepEqual(h.node(run.id, 'review').result, { verdict: 'fix' });
  assert.match(h.sent[0].text, /```json 區塊/); // the result instruction
  assert.match(h.node(run.id, 'ship').error!, /分支條件/);
});

test('engine: structured result missing blocks the node; retry / skip from the card', async () => {
  const h = harness(
    { r: { nodes: [{ id: 'a', prompt: 'a', result: { n: { type: 'number' } } }, { id: 'b', depends: ['a'], prompt: 'b' }] } },
    { a: (_p, n) => ({ output: n === 1 ? 'no json here' : '```json\n{"n": 3}\n```' }) },
  );
  const run = await h.eng.start({ name: 'r', target: T, startedBy: host });
  await h.until(() => h.node(run.id, 'a').status === 'blocked');
  const blocked = h.card(/受阻/)!;
  assert.match(blocked.html, /結構化結果不符/);
  assert.deepEqual(blocked.buttons!.flat().map((b: any) => b.data), [`wf:rt:${run.id}:a`, `wf:sk:${run.id}:a`, `wf:cx:${run.id}`]);
  assert.match(await h.eng.onCallback(`wf:rt:${run.id}:a`, 7), /已重試/);
  const end = await h.waitEnd(run.id);
  assert.equal(end.status, 'ok');
  assert.equal(h.node(run.id, 'a').attempt, 2);
  assert.match(h.sent[1].text, /上一次嘗試失敗/);
  assert.ok(h.edits.some((e) => e.id === blocked.id && /已處理/.test(e.html) && !e.buttons)); // card retired

  const s = harness({ r: { nodes: [{ id: 'a', prompt: 'a', retries: 1 }, { id: 'b', depends: ['a'], prompt: 'b' }] } }, { a: () => ({ state: 'error', output: 'boom' }) });
  const r2 = await s.eng.start({ name: 'r', target: T, startedBy: host });
  await s.until(() => s.node(r2.id, 'a').status === 'blocked');
  assert.equal(s.calls.a, 2); // one automatic retry first
  assert.match(await s.eng.onCallback(`wf:sk:${r2.id}:a`, 7), /已略過/);
  const e2 = await s.waitEnd(r2.id);
  assert.deepEqual(e2.nodes.map((n) => n.status), ['skipped', 'skipped']);
});

// ---------------------------------------------------------------- loops

const LOOP = {
  nodes: [
    { id: 'spec', prompt: 'spec' },
    {
      id: 'fix',
      depends: ['spec'],
      type: 'loop',
      maxIterations: 2,
      until: { node: 'test', field: 'pass', equals: true },
      output: 'code',
      body: [
        { id: 'code', prompt: 'code round {{loop.iteration}}' },
        { id: 'test', depends: ['code'], prompt: 'test', result: { pass: { type: 'boolean' } } },
      ],
    },
    { id: 'done', depends: ['fix'], prompt: 'report {{nodes.fix.output}}' },
  ],
};

test('engine loops: repeat until the condition, feedback to the next round, output of the chosen node', async () => {
  const h = harness({ l: LOOP }, { code: (_p, n) => ({ output: `patch ${n}` }), test: (_p, n) => ({ output: n === 1 ? 'FAIL: 2 tests\n```json\n{"pass": false}\n```' : '```json\n{"pass": true}\n```' }) });
  const run = await h.eng.start({ name: 'l', target: T, startedBy: host });
  const end = await h.waitEnd(run.id);
  assert.equal(end.status, 'ok');
  assert.deepEqual(h.sent.map((s) => s.node), ['spec', 'code', 'test', 'code', 'test', 'done']);
  assert.match(h.sent[3].text, /code round 2/);
  assert.match(h.sent[3].text, /上一輪的結果（未達成結束條件）\]\nFAIL: 2 tests/);
  assert.match(h.sent[3].text, /迴圈 fix 第 2\/2 輪/);
  assert.match(h.sent[5].text, /report patch 2/);
  assert.equal(h.node(run.id, 'fix').iteration, 2);
  assert.deepEqual(h.node(run.id, 'code').attempts.map((a) => a.iteration), [1, 2]);
  assert.match(boardHtml(end as any), /fix<\/code>.*第 2\/2 輪/);
});

test('engine loops: limit reached blocks; grant one more round from the card; accept last result', async () => {
  const pass = { v: false };
  const h = harness({ l: LOOP }, { test: () => ({ output: `\`\`\`json\n{"pass": ${pass.v}}\n\`\`\`` }) });
  const run = await h.eng.start({ name: 'l', target: T, startedBy: host });
  await h.until(() => h.node(run.id, 'fix').status === 'blocked');
  const c = h.card(/跑滿 2 輪/)!;
  assert.deepEqual(c.buttons!.flat().map((b: any) => b.text), ['➕ 追加 1 輪', '✅ 用最後結果', '⏭ 略過', '⏹ 取消 run']);
  pass.v = true;
  assert.match(await h.eng.onCallback(`wf:gr:${run.id}:fix`, 7), /第 3\/3 輪/);
  assert.equal((await h.waitEnd(run.id)).status, 'ok');
  assert.equal(h.calls.code, 3);

  const k = harness({ l: LOOP }, { test: () => ({ output: '```json\n{"pass": false}\n```' }) });
  const r2 = await k.eng.start({ name: 'l', target: T, startedBy: host });
  await k.until(() => k.node(r2.id, 'fix').status === 'blocked');
  await k.eng.accept(r2.id, 'fix', { by: 'tester' });
  assert.equal((await k.waitEnd(r2.id)).status, 'ok');
  assert.equal(k.node(r2.id, 'fix').output, 'code ok');
});

// ---------------------------------------------------------------- gates

test('engine gates: approval card, approve / reject / edit through buttons and a reply, approvers', async () => {
  const wf = {
    nodes: [
      { id: 'draft', prompt: 'write the post' },
      { id: 'post', depends: ['draft'], send: 'POST: {{nodes.draft.output}}', gate: { prompt: '要發出去嗎？', approvers: [7, 8] } },
      { id: 'deploy', prompt: 'deploy', gate: true },
      { id: 'after', depends: ['deploy'], prompt: 'after' },
    ],
  };
  const h = harness({ g: wf }, { draft: () => ({ output: 'hello world' }) });
  const run = await h.eng.start({ name: 'g', target: T, startedBy: host });
  await h.until(() => h.node(run.id, 'post').status === 'gate' && h.node(run.id, 'deploy').status === 'gate' && !!h.node(run.id, 'post').gate?.messageId);
  const pc = h.card(/節點 <code>post<\/code>/)!;
  assert.match(pc.html, /要發出去嗎？/);
  assert.match(pc.html, /即將發出的訊息[\s\S]*POST: hello world/);
  assert.deepEqual(pc.buttons!.flat().map((b: any) => b.text), ['✅ 通過', '❌ 拒絕', '✏️ 修改']);
  assert.match(await h.eng.onCallback(`wf:ap:${run.id}:post:0`, 99), /核准人名單/);
  // Nobody slips past the approvers by skipping, and an agent decides nothing.
  assert.match(await h.eng.onCallback(`wf:sk:${run.id}:post`, 99), /核准人名單/);
  for (const act of ['approve', 'reject', 'skip'] as const) await assert.rejects(h.eng[act](run.id, 'post', { userId: 7, session: true }), /要由人決定/, act);
  await assert.rejects(h.eng.editGate(run.id, 'post', 'x', { userId: 7, session: true }), /要由人決定/);
  // ✏️ then the person's reply replaces the message.
  assert.equal(await h.eng.onCallback(`wf:ed:${run.id}:post`, 7), '請回覆修改內容');
  assert.equal(h.eng.route({ target: { chatId: -5, bot: 'main' }, text: 'POST: edited text', fromId: 8 }), false); // someone else
  assert.equal(h.eng.route({ target: { chatId: -5, bot: 'main' }, text: 'POST: edited text', fromId: 7 }), true);
  await h.until(() => h.edits.some((e) => e.id === pc.id && /POST: edited text/.test(e.html)));
  assert.match(await h.eng.onCallback(`wf:ap:${run.id}:post:0`, 7), /已核准/);
  await h.until(() => h.node(run.id, 'post').status === 'ok');
  assert.ok(h.msgs.some((m) => m.html === 'POST: edited text'));
  assert.ok(h.edits.some((e) => e.id === pc.id && /已由 使用者 7 核准/.test(e.html)));
  // Reject: the node is rejected, its dependents skip.
  assert.match(await h.eng.onCallback(`wf:rj:${run.id}:deploy`, 7), /已拒絕/);
  const end = await h.waitEnd(run.id);
  assert.equal(end.status, 'ok');
  assert.equal(h.node(run.id, 'deploy').status, 'rejected');
  assert.equal(h.node(run.id, 'after').status, 'skipped');
  assert.ok(!h.sent.some((s) => s.node === 'deploy'));
  assert.equal(await h.eng.onCallback(`wf:ap:${run.id}:post:0`, 7), '節點 post 沒有在等待核准（完成）');
});

test('engine gates: a gate node with options drives a branch; agent edit becomes extra instructions', async () => {
  const wf = {
    nodes: [
      { id: 'pick', type: 'gate', gate: { prompt: '選方案', options: ['快', '穩'] } },
      { id: 'fast', depends: [{ from: 'pick', when: { field: 'choice', equals: '快' } }], prompt: 'go fast', gate: true },
      { id: 'safe', depends: [{ from: 'pick', when: { field: 'choice', equals: '穩' } }], prompt: 'go safe' },
    ],
  };
  const h = harness({ g: wf });
  const run = await h.eng.start({ name: 'g', target: T, startedBy: host });
  await h.until(() => !!h.node(run.id, 'pick').gate?.messageId);
  const c = h.card(/選方案/)!;
  assert.deepEqual(c.buttons!.flat().map((b: any) => b.text), ['✅ 快', '✅ 穩', '❌ 拒絕']);
  await h.eng.onCallback(`wf:ap:${run.id}:pick:0`, 1);
  await h.until(() => h.node(run.id, 'fast').status === 'gate');
  await h.eng.editGate(run.id, 'fast', '只改 README', { userId: 1 });
  await h.eng.approve(run.id, 'fast', { userId: 1 });
  const end = await h.waitEnd(run.id);
  assert.equal(h.node(run.id, 'pick').choice, '快');
  assert.equal(h.node(run.id, 'safe').status, 'skipped');
  assert.equal(end.status, 'ok');
  assert.match(h.sent.find((s) => s.node === 'fast')!.text, /\[使用者核准前的修改指示\]\n只改 README/);
});

// ---------------------------------------------------------------- revisit

test('engine revisit: a node sends an ancestor back once, the budget then blocks, a grant allows one more', async () => {
  const wf = {
    nodes: [
      { id: 'plan', prompt: 'plan' },
      { id: 'build', depends: ['plan'], prompt: 'build' },
      { id: 'review', depends: ['build'], prompt: 'review', revisitTo: ['plan'] },
    ],
  };
  const h = harness({ rv: wf }, { review: (_p, n) => ({ output: n <= 2 ? `bad plan\n\`\`\`json\n{"revisit": "plan", "reason": "missing step ${n}"}\n\`\`\`` : 'LGTM' }) });
  const run = await h.eng.start({ name: 'rv', target: T, startedBy: host });
  await h.until(() => h.node(run.id, 'review').status === 'blocked');
  assert.deepEqual(h.sent.map((s) => s.node), ['plan', 'build', 'review', 'plan', 'build', 'review']);
  assert.match(h.sent[3].text, /\[退回重做\]\n下游節點 review 把這一步退回重做，原因：missing step 1/);
  assert.match(h.sent[2].text, /"revisit": "<節點 id>"/);
  const c = h.card(/回溯次數用完/)!;
  assert.deepEqual(c.buttons!.flat().map((b: any) => b.text), ['➕ 准許回溯 +1', '➡️ 不退回，繼續', '⏹ 取消 run']);
  assert.match(await h.eng.onCallback(`wf:gr:${run.id}:review`, 7), /已准許/);
  const end = await h.waitEnd(run.id);
  assert.equal(end.status, 'ok');
  assert.equal(h.calls.plan, 3);
  assert.deepEqual(end.revisits.pairs, { 'review>plan': 2 });
});

// ---------------------------------------------------------------- topics, persistence

test('engine topics: a node with target "topic" gets its own forum topic and node card', async () => {
  const h = harness({ tp: { nodeTarget: 'topic', nodes: [{ id: 'a', title: '調研', prompt: 'a' }, { id: 'b', target: 'here', depends: ['a'], prompt: 'b' }] } });
  const run = await h.eng.start({ name: 'tp', target: { chatId: -1001234, bot: 'main' }, startedBy: host });
  const end = await h.waitEnd(run.id);
  assert.equal(end.status, 'ok');
  assert.deepEqual(h.topics, [{ chatId: -1001234, name: '🧩 調研 · tp' }]);
  assert.deepEqual(h.sent[0].target, { chatId: -1001234, threadId: 901, bot: 'main' });
  assert.equal(h.sent[0].o.notice, undefined);
  assert.deepEqual(h.sent[1].target, { chatId: -1001234, bot: 'main' });
  const nodeCard = h.msgs.find((m) => m.target.threadId === 901)!;
  assert.match(nodeCard.html, /節點 <code>a<\/code> 調研/);
  assert.ok(h.edits.some((e) => e.id === nodeCard.id && /完成/.test(e.html)));
  assert.match(boardHtml(end as any), /href="https:\/\/t\.me\/c\/1234\/901"/);
});

test('engine persistence: a run survives a restart; in-flight nodes re-run, gates keep waiting', async () => {
  const wf = { nodes: [{ id: 'a', prompt: 'a' }, { id: 'g', depends: ['a'], prompt: 'g', gate: true }, { id: 'z', depends: ['g'], prompt: 'z' }] };
  const h = harness({ p: wf }, { a: (_p, n) => (n === 1 ? { hang: true } : { output: 'a2' }) });
  const run = await h.eng.start({ name: 'p', target: T, startedBy: { via: 'telegram', userId: 5 } });
  await h.until(() => h.sent.length === 1);
  h.eng.stop();
  const again = new WorkflowEngine(h.deps);
  assert.equal(again.get(run.id).status, 'running');
  assert.equal(again.resume(), 1);
  const nodeA = () => again.node(again.get(run.id), 'a');
  for (let i = 0; i < 200 && again.node(again.get(run.id), 'g').status !== 'gate'; i++) await sleep(5);
  assert.equal(nodeA().attempt, 2);
  assert.equal(nodeA().attempts[0].status, 'cancelled');
  assert.ok(again.get(run.id).events.some((e) => e.kind === 'node.resume'));
  for (let i = 0; i < 200 && !again.node(again.get(run.id), 'g').gate?.messageId; i++) await sleep(5);
  again.flush();
  // Restart again while the gate waits: the old card's button still works.
  const third = new WorkflowEngine(h.deps);
  third.resume();
  assert.equal(third.node(third.get(run.id), 'g').status, 'gate');
  await third.onCallback(`wf:ap:${run.id}:g:0`, 5);
  for (let i = 0; i < 200 && third.get(run.id).status === 'running'; i++) await sleep(5);
  assert.equal(third.get(run.id).status, 'ok');
  // The board message is the same one, edited.
  assert.equal(third.get(run.id).statusMessageId, h.msgs[0].id);
});

test('engine stop: shutdown suspends in-flight nodes (resumed on restart); an explicit stop cancels runs', async () => {
  const wf = { nodes: [{ id: 'a', prompt: 'a' }, { id: 'z', depends: ['a'], prompt: 'z' }] };
  // The first attempt's turn is interrupted by the daemon shutdown shortly after stop().
  const h = harness({ p: wf }, { a: (_p, n) => (n === 1 ? { state: 'interrupted', delay: 40 } : { output: 'a2' }) });
  const run = await h.eng.start({ name: 'p', target: T, startedBy: { via: 'host' } });
  await h.until(() => h.sent.length === 1);
  await h.eng.stop();
  await sleep(100); // the interrupted turn ends after the stop: not a node failure
  assert.equal(h.node(run.id, 'a').status, 'running', 'still in flight, not failed / blocked');
  assert.equal(h.stops.length, 0, 'a suspend does not interrupt turns itself');
  const onDisk = JSON.parse(fs.readFileSync(path.join(h.deps.runsDir, `${run.id}.json`), 'utf8'));
  assert.equal(onDisk.status, 'running');
  assert.ok(onDisk.events.some((e: any) => e.kind === 'run.suspend'));
  const again = new WorkflowEngine(h.deps);
  assert.equal(again.resume(), 1);
  for (let i = 0; i < 300 && again.get(run.id).status === 'running'; i++) await sleep(5);
  assert.equal(again.get(run.id).status, 'ok');
  assert.equal(again.node(again.get(run.id), 'a').output, 'a2');

  // Explicit stop: running workflows are cancelled and their turns interrupted.
  const h2 = harness({ p: wf }, { a: () => ({ hang: true }) });
  const run2 = await h2.eng.start({ name: 'p', target: T, startedBy: { via: 'host' } });
  await h2.until(() => h2.sent.length === 1);
  await h2.eng.stop({ mode: 'cancel' });
  assert.equal(h2.eng.get(run2.id).status, 'cancelled');
  assert.equal(h2.node(run2.id, 'a').status, 'cancelled');
  assert.equal(h2.stops.length, 1, 'the node turn was interrupted');
  assert.equal(new WorkflowEngine(h2.deps).resume(), 0, 'nothing to resume after a cancel');
});

test('engine: a failed run can be retried (revived); v1 history is imported once', async () => {
  const h = harness({ f: { nodes: [{ id: 'a', prompt: 'a', onError: 'fail' }, { id: 'b', depends: ['a'], prompt: 'b' }] } }, { a: (_p, n) => (n === 1 ? { state: 'error' } : { output: 'ok' }) });
  const run = await h.eng.start({ name: 'f', target: T, startedBy: host });
  assert.equal((await h.waitEnd(run.id)).status, 'failed');
  assert.match(await h.eng.retry(run.id), /已重試 a/);
  assert.equal((await h.waitEnd(run.id)).status, 'ok');

  const dir = tmp();
  const legacy = path.join(dir, 'workflow-runs.json');
  fs.writeFileSync(legacy, JSON.stringify({ version: 1, runs: [{ id: 'abcd1234', workflow: 'old', target: T, params: {}, input: '', status: 'running', startedAt: 1, startedBy: { via: 'host' }, steps: [{ id: 's1', status: 'ok', output: 'x' }, { id: 's2', status: 'running' }] }] }));
  const eng = new WorkflowEngine({ ...h.deps, runsDir: path.join(dir, 'runs'), legacyRunsFile: legacy });
  const old = eng.get('abcd1234');
  assert.equal(old.status, 'interrupted');
  assert.deepEqual(old.nodes.map((n) => n.status), ['ok', 'cancelled']);
  assert.ok(fs.existsSync(`${legacy}.migrated`) && !fs.existsSync(legacy));
  assert.ok(fs.existsSync(path.join(dir, 'runs', 'abcd1234.json')));
});

// ---------------------------------------------------------------- commands, drafts, dashboard

function drafts(h: ReturnType<typeof harness>) {
  const delivered: { target: Target; text: string }[] = [];
  const ds = new DraftService({
    file: path.join(h.dir, 'drafts.json'),
    engine: h.eng,
    libraryDir: h.deps.dir,
    deliver: async (target, text) => {
      delivered.push({ target, text });
      return { sessionId: 's', done: Promise.resolve('done' as const), output: Promise.resolve('我先問一個問題：範圍？') };
    },
    send: h.deps.send,
    edit: h.deps.edit,
    bots: () => [{ name: 'main', agent: 'claude' }, { name: 'coder', agent: 'codex' }],
    agents: () => ['claude', 'codex'],
  });
  return { ds, delivered, ctx: { engine: h.eng, drafts: ds, dir: h.deps.dir } };
}

test('commands: CLI parsing, IPC scoping, Telegram run / save / clone / delete', async () => {
  assert.deepEqual(parseWorkflowArgv(['run', 'demo', '--param', 'focus=a b', '--chat', '-5']), { action: 'run', name: 'demo', params: { focus: 'a b' }, chatId: -5 });
  assert.deepEqual(parseWorkflowArgv(['approve', 'r1', 'post', '--option', '1']), { action: 'approve', id: 'r1', node: 'post', option: 1 });
  assert.deepEqual(parseWorkflowArgv(['draft', 'abc', '--file', 'x.json']), { action: 'draft', id: 'abc', file: 'x.json' });
  assert.throws(() => parseWorkflowArgv(['draft']), /--file/);
  assert.throws(() => parseWorkflowArgv(['run']), /用法/);
  assert.throws(() => parseWorkflowArgv(['nope']), /tgmux workflow list/);
  const h = harness({ demo: WF1 });
  const { ctx } = drafts(h);
  const rec: any = { id: 'sess', target: { chatId: -9, threadId: 2, bot: 'main' } };
  await assert.rejects(handleWorkflowIpc({ op: 'workflow', action: 'run', name: 'demo', params: { focus: 'x' } } as any, ctx, {}, 'main'), /--chat/);
  const r: any = await handleWorkflowIpc({ op: 'workflow', action: 'run', name: 'demo', params: { focus: 'x' } } as any, ctx, { rec, userId: 7 }, 'main');
  assert.deepEqual(r.run.target, { chatId: -9, threadId: 2, bot: 'main' });
  assert.equal(r.run.startedBy.userId, 7);
  await h.waitEnd(r.run.id);
  const other: any = { id: 'o', target: { chatId: -10, bot: 'main' } };
  await assert.rejects(handleWorkflowIpc({ op: 'workflow', action: 'status', id: r.run.id } as any, ctx, { rec: other }, 'main'), /找不到/);
  await assert.rejects(handleWorkflowIpc({ op: 'workflow', action: 'delete', name: 'demo' } as any, ctx, { rec }, 'main'), /只能在主機/);
  const list: any = await handleWorkflowIpc({ op: 'workflow', action: 'list' } as any, ctx, { rec }, 'main');
  assert.deepEqual(list.workflows.map((w: any) => w.name), ['demo']);
  // Telegram
  const t = { chatId: -11, bot: 'main' };
  assert.equal(await telegramWorkflow(t, 'run demo focus="two words" fix the login page', ctx, 42), '');
  const last = h.eng.list(undefined, 1)[0];
  assert.deepEqual(last.params, { repo: '.', focus: 'two words' });
  assert.equal(last.input, 'fix the login page');
  await h.waitEnd(last.id);
  assert.match(await telegramWorkflow(t, 'status', ctx, 42), /demo/);
  assert.match(await telegramWorkflow(t, 'list', ctx, 42), /demo  4 個節點（v1）/);
  assert.match(await telegramWorkflow(t, 'show demo', ctx, 42), /review — agent/);
  assert.match(await telegramWorkflow(t, 'run nope', ctx, 42), /找不到 workflow/);
  assert.match(await telegramWorkflow(t, 'save last demo2', ctx, 42), /已把 run \w+ 的流程存成「demo2」/);
  const saved = JSON.parse(fs.readFileSync(path.join(h.deps.dir, 'demo2.json'), 'utf8'));
  assert.equal(saved.version, 2);
  assert.equal(saved.nodes.length, 4);
  assert.match(await telegramWorkflow(t, 'save last demo2', ctx, 42), /已經存在/);
  assert.equal(await telegramWorkflow(t, 'clone demo2 demo3', { ...ctx, canWriteLibrary: (u: number) => u === 1 }, 42), '只有管理者能修改流程庫');
  await assert.rejects(handleWorkflowIpc({ op: 'workflow', action: 'save', id: 'last', name: 'x1' } as any, ctx, { rec }, 'main'), /流程庫只能在主機/);
  assert.match(await telegramWorkflow(t, 'clone demo2 demo3', ctx, 42), /已複製/);
  assert.match(await telegramWorkflow(t, 'delete demo3', ctx, 42), /已刪除/);
  assert.ok(!fs.existsSync(path.join(h.deps.dir, 'demo3.json')));
  // The saved copy runs like the original.
  const r3 = await h.eng.start({ name: 'demo2', target: T, params: { focus: 'y' }, startedBy: host });
  assert.equal((await h.waitEnd(r3.id)).status, 'ok');
});

test('drafts: /workflow <goal> briefs the agent; a submitted spec gets a confirm card; start / edit / save', async () => {
  const h = harness({});
  const { ds, delivered, ctx } = drafts(h);
  const t = { chatId: -20, bot: 'main' };
  assert.equal(await telegramWorkflow(t, '調研三家競品的定價，整理成對比表', ctx, 42), '');
  const dr = ds.list()[0];
  assert.equal(dr.status, 'drafting');
  assert.match(delivered[0].text, new RegExp(`\\[Workflow 草稿 ${dr.id}\\]`));
  assert.match(delivered[0].text, /tgmux workflow draft [0-9a-f]+ --file/);
  assert.match(delivered[0].text, /main（claude）、coder（codex）/);
  assert.equal(ds.latestFor({ chatId: -20, threadId: 5, bot: 'main' })?.id, dr.id);
  // A bad spec is refused with the reason (the agent fixes it and sends again).
  await assert.rejects(ds.submit(dr.id, '{"nodes": [{"id": "a"}]}'), /gate 節點/);
  const specJson = { name: 'pricing', nodes: [{ id: 'a', prompt: 'A 公司' }, { id: 'b', prompt: 'B 公司' }, { id: 'sum', depends: ['a', 'b'], prompt: '整理' }] };
  const res = await ds.submit(dr.id, JSON.stringify(specJson));
  assert.match(res.summary, /sum ← a, b/);
  const card = h.card(/Workflow 草稿/)!;
  assert.deepEqual(card.buttons!.flat().map((b: any) => b.data), [`wf:dg:${dr.id}`, `wf:de:${dr.id}`, `wf:ds:${dr.id}`, `wf:dx:${dr.id}`]);
  // ✏️: the reply goes back to the agent.
  assert.equal(await ds.onCallback('de', dr.id, 42), '請回覆修改意見');
  assert.equal(h.eng.route({ target: t, text: '再加一家 C 公司', fromId: 42 }), true);
  await h.until(() => delivered.length === 2);
  assert.match(delivered[1].text, /使用者要求修改流程：\n再加一家 C 公司/);
  const v2 = { ...specJson, nodes: [...specJson.nodes.slice(0, 2), { id: 'c', prompt: 'C 公司' }, { id: 'sum', depends: ['a', 'b', 'c'], prompt: '整理' }] };
  await ds.submit(dr.id, JSON.stringify(v2));
  assert.ok(h.edits.some((e) => e.id === card.id && /第 2 版/.test(e.html)));
  assert.match(await ds.onCallback('ds', dr.id, 42), /已存成 workflow「pricing」/);
  assert.ok(fs.existsSync(path.join(h.deps.dir, 'pricing.json')));
  assert.match(await ds.onCallback('dg', dr.id, 42), /已開始 run/);
  const run = h.eng.list(undefined, 1)[0];
  assert.equal(run.workflow, 'pricing');
  assert.equal(run.source?.draft, dr.id);
  assert.equal(run.input, dr.goal);
  assert.equal((await h.waitEnd(run.id)).status, 'ok');
  assert.match(await ds.onCallback('dg', dr.id, 42), /已開始執行/);
  // Fallback: a ```json block in the first reply counts as the submission.
  const h2 = harness({});
  const d2 = new DraftService({
    file: path.join(h2.dir, 'd.json'),
    engine: h2.eng,
    libraryDir: h2.deps.dir,
    deliver: async () => ({ sessionId: 's', done: Promise.resolve('done' as const), output: Promise.resolve('好的\n```json\n{"nodes":[{"id":"x","prompt":"x"}]}\n```') }),
    send: h2.deps.send,
    edit: h2.deps.edit,
    bots: () => [],
    agents: () => [],
  });
  const dd = await d2.create({ goal: 'g', target: t, createdBy: { via: 'host' } });
  await h2.until(() => d2.get(dd.id).status === 'ready');
  assert.equal(d2.get(dd.id).name, `adhoc-${dd.id}`);
});

test('dashboard routes: list, run detail (viewer redaction), node log, actions, start, library', async () => {
  const h = harness({ demo: WF1, g: { nodes: [{ id: 'a', prompt: 'secret prompt', gate: true }] } });
  const { ctx } = drafts(h);
  const reg = new RouteRegistry();
  registerWorkflowRoutes(reg, { ...ctx, primaryBot: 'main', bots: () => ['main', 'coder'] });
  const call = async (method: 'GET' | 'POST', p: string, role: 'viewer' | 'admin' | 'owner' = 'owner', body?: any) => {
    const hit = reg.match(method, p);
    if (!hit || hit === 'method') throw new Error(`no route ${method} ${p}`);
    const need = hit.def.role ?? 'admin';
    if (need !== 'viewer' && role === 'viewer') throw Object.assign(new Error('forbidden'), { status: 403 });
    return hit.def.handler({ req: {} as any, url: new URL(`http://x${p}`), params: hit.params, body, who: { role }, canSee: () => true, remote: 'test' } as any) as Promise<any>;
  };
  const started = await call('POST', '/api/workflows/start', 'owner', { name: 'g', chatId: -30 });
  const id = started.run.id;
  await h.until(() => h.node(id, 'a').status === 'gate');
  const list = await call('GET', '/api/workflows', 'viewer');
  assert.deepEqual(list.workflows.map((w: any) => w.name), ['demo', 'g']);
  assert.equal(list.runs[0].attention, 'gate');
  assert.equal(list.dir, undefined);
  const asViewer = await call('GET', `/api/workflows/runs/${id}`, 'viewer');
  assert.equal(asViewer.run.def.nodes[0].prompt, '（僅管理者可見）');
  const asAdmin = await call('GET', `/api/workflows/runs/${id}`, 'admin');
  assert.equal(asAdmin.run.def.nodes[0].prompt, 'secret prompt');
  await assert.rejects(call('GET', `/api/workflows/runs/${id}/nodes/a`, 'viewer'), /forbidden/);
  const approved = await call('POST', `/api/workflows/runs/${id}/approve`, 'admin', { node: 'a' });
  assert.match(approved.message, /已核准/);
  await h.waitEnd(id);
  const log = await call('GET', `/api/workflows/runs/${id}/nodes/a`, 'admin');
  assert.match(log.node.attempts[0].prompt, /secret prompt/);
  assert.ok(log.events.some((e: any) => e.kind === 'gate.approved'));
  await assert.rejects(call('POST', '/api/workflows/start', 'owner', { name: 'g', chatId: -30, bot: 'ghost' }), /沒有 bot/);
  await assert.rejects(call('POST', '/api/workflows/start', 'owner', { name: 'nope', chatId: -30 }), (e: any) => e.status === 404);
  // Library: validate, save, read back, clone, delete.
  await assert.rejects(call('POST', '/api/workflows/validate', 'admin', { def: { nodes: [] } }), (e: any) => e.status === 400 && /非空/.test(e.message));
  const v = await call('POST', '/api/workflows/validate', 'admin', { def: { nodes: [{ id: 'x', prompt: 'x' }] } });
  assert.match(v.summary, /x — agent/);
  await call('POST', '/api/workflows/library/new1', 'admin', { def: { nodes: [{ id: 'x', prompt: 'x' }] } });
  await assert.rejects(call('POST', '/api/workflows/library/new1', 'admin', { def: { nodes: [{ id: 'x', prompt: 'x' }] } }), /已經存在/);
  const got = await call('GET', '/api/workflows/library/new1', 'admin');
  assert.deepEqual(got.raw, { nodes: [{ id: 'x', prompt: 'x' }] });
  await call('POST', '/api/workflows/library/new1/clone', 'admin', { to: 'new2' });
  await call('POST', '/api/workflows/library/new1/delete', 'admin');
  assert.deepEqual(fs.readdirSync(h.deps.dir).sort(), ['demo.json', 'g.json', 'new2.json']);
  const saved = await call('POST', `/api/workflows/runs/${id}/save`, 'admin', { name: 'from-run' });
  assert.match(saved.message, /from-run/);
});

// ---------------------------------------------------------------- English

test('i18n: English validation, summaries, commands; engine texts follow the chat locale', async () => {
  const { withLocale } = await import('../src/i18n/index.ts');
  const { setTargetLocaleResolver } = await import('../src/i18n/resolve.ts');
  const cjk = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;
  withLocale('en', () => {
    assert.throws(() => parseWorkflowText(JSON.stringify({ steps: [{ id: 'a' }] }), 'demo'), /must have exactly one of prompt or send/);
    assert.throws(() => parseWorkflowText(JSON.stringify({ nodes: [{ id: 'a', prompt: 'x', depends: ['zz'] }] }), 'x'), /is not a node at the same level/);
    assert.throws(() => resolveParams(parseWorkflowText(JSON.stringify(WF1), 'demo'), {}), /Missing parameter focus/);
    const sum = describeDef(parseWorkflowText(JSON.stringify(WF1), 'demo'));
    assert.match(sum, /Params: repo=\. focus \(required\)/);
    assert.doesNotMatch(sum, cjk);
    assert.match(checkResult({ ok: { type: 'boolean' } }, undefined)!, /No JSON result block/);
    assert.throws(() => parseWorkflowArgv(['run']), /Usage: tgmux workflow run <name>/);
  });
  const h = harness({ g: { nodes: [{ id: 'draft', prompt: 'write' }, { id: 'post', depends: ['draft'], send: 'POST {{nodes.draft.output}}', gate: true }] } });
  setTargetLocaleResolver((t) => (t.chatId === -6 ? 'en' : 'zh-TW'));
  try {
    // Started from a zh-TW context, but the chat is English: everything posted there is English.
    const run = await h.eng.start({ name: 'g', target: { chatId: -6, bot: 'main' }, startedBy: host });
    await h.until(() => h.node(run.id, 'post').status === 'gate' && !!h.node(run.id, 'post').gate?.messageId);
    assert.match(h.sent[0].text, /^\[Workflow g \(run \w+\) · node draft\. Your final reply/);
    const gate = h.card(/Approval needed/)!;
    assert.deepEqual(gate.buttons!.flat().map((b: any) => b.text), ['✅ Approve', '❌ Reject', '✏️ Edit']);
    assert.equal(await withLocale('en', () => h.eng.onCallback(`wf:ap:${run.id}:post:0`, 7)), 'Approved post');
    const end = await h.waitEnd(run.id);
    assert.equal(end.status, 'ok');
    const board = h.edits.filter((e) => e.id === h.msgs[0].id).at(-1)!.html;
    assert.match(board, /Workflow <b>g<\/b> \(run <code>\w+<\/code>\) — done/);
    for (const m of [...h.msgs.map((x) => x.html), ...h.edits.map((x) => x.html), ...h.sent.map((x) => x.text)]) assert.doesNotMatch(m, cjk, m);
    for (const e of end.events) if (e.text) assert.doesNotMatch(e.text, cjk, e.text);
  } finally {
    setTargetLocaleResolver(undefined);
  }
  const ctx = { engine: h.eng, drafts: { list: () => [] } as any, dir: path.join(h.dir, 'empty') };
  const out = await withLocale('en', () => telegramWorkflow({ chatId: -6, bot: 'main' }, 'list', ctx, 1));
  assert.match(out, /Workflow library[\s\S]*The library is empty/);
  assert.doesNotMatch(out, cjk);
  assert.match(await withLocale('en', () => telegramWorkflow({ chatId: -6, bot: 'main' }, 'runs', ctx, 1)), /g {2}done/);
  assert.match(await withLocale('en', () => telegramWorkflow({ chatId: -7, bot: 'main' }, 'runs', ctx, 1)), /No workflow runs in this chat yet/);
});
