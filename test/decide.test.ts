/**
 * Decision board + steward: options, the card (steward chat / asking chat), dedupe, limits,
 * owner-only buttons, answer → message into the asking conversation, skip / cancel / redeliver,
 * session prompt, dashboard routes, /decisions.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-dc-'));
process.env.TGMUX_HOME = home;
const { DecisionService, parseOptions } = await import('../src/decide/service.ts');
const { routes } = await import('../src/dashboard/routes.ts');

class MemTx {
  msgs: { id: number; target: any; html: string; buttons?: any[][] }[] = [];
  edits: { id: number; html: string; buttons?: any[][] }[] = [];
  async send(target: any, html: string, o: any = {}) {
    const id = 100 + this.msgs.length;
    this.msgs.push({ id, target, html, buttons: o.buttons });
    return id;
  }
  async edit(_t: any, id: number, html: string, o: any = {}) {
    this.edits.push({ id, html, buttons: o.buttons });
  }
  async sendFile() {}
  async typing() {}
  async react() {}
}

function mk(steward: any, over: Partial<{ deliverFails: boolean }> = {}) {
  const tx = new MemTx();
  const delivered: { target: any; text: string; fromId?: number }[] = [];
  let fail = !!over.deliverFails;
  const svc = new DecisionService({
    cfg: { steward } as any,
    home: fs.mkdtempSync(path.join(home, 'h-')),
    primaryBot: 'main',
    tx: tx as any,
    deliver: async (target, text, fromId) => {
      if (fail) throw new Error('chat unreachable');
      delivered.push({ target, text, fromId });
    },
    sessionActive: (id) => id !== 'closed-sess',
    adminsOf: (bot) => (bot === 'main' ? [7] : [8]),
    allowedOf: () => [7, 9],
    boardUrl: () => 'https://dash.example',
  });
  return { svc, tx, delivered, setFail: (v: boolean) => (fail = v) };
}

const rec = (id = 'sess-1', chatId = -100, threadId?: number): any => ({ id, target: { chatId, ...(threadId ? { threadId } : {}), bot: 'worker' }, agent: 'claude', title: '部署任務', secret: 'x' });

test('options parsing', () => {
  assert.deepEqual(parseOptions(['A=部署 → 立刻上線', 'B：先等等']), [{ key: 'A', label: '部署 → 立刻上線' }, { key: 'B', label: '先等等' }]);
  assert.deepEqual(parseOptions(['yes', 'no']), [{ key: 'A', label: 'yes' }, { key: 'B', label: 'no' }]);
  assert.throws(() => parseOptions(['A=x', 'a=y']), /重複/);
});

test('ask → card in the steward chat; owner answers on the card; the answer goes back as a message', async () => {
  const { svc, tx, delivered } = mk({ enabled: true, chatId: 7 });
  const r = await svc.ask(rec(), 'worker', { question: '要部署到正式環境嗎？', options: ['A=部署', 'B=先不要'], recommend: 'b', reason: '週五下午', context: 'CI 全綠' });
  assert.deepEqual(r.card, { chatId: 7, bot: 'main' });
  const card = tx.msgs[0];
  assert.deepEqual(card.target, { chatId: 7, bot: 'main' });
  assert.match(card.html, /待你拍板/);
  assert.match(card.html, /<b>B\.<\/b> 先不要　⭐ 推薦/);
  assert.match(card.html, /推薦理由：週五下午/);
  assert.match(card.html, /來自：worker · 部署任務/);
  assert.match(card.html, /https:\/\/dash\.example\/#decisions/);
  assert.equal(card.buttons!.length, 3);
  assert.equal(card.buttons![1][0].data, `dc:a:${r.id}:1`);
  assert.match(card.buttons![1][0].text, /^⭐ B\. 先不要/);

  // same key again → same decision, card edited in place
  const k1 = await svc.ask(rec(), 'worker', { question: 'v1', options: ['x', 'y'], key: 'deploy' });
  const k2 = await svc.ask(rec(), 'worker', { question: 'v2', options: ['x', 'y', 'z'], key: 'deploy' });
  assert.equal(k1.id, k2.id);
  assert.equal(k2.updated, true);
  assert.ok(tx.edits.some((e) => /v2/.test(e.html)));
  assert.equal(svc.list({ state: 'pending' }).length, 2);

  // only the owner (steward bot admins) may press
  assert.match(await svc.callback(`dc:a:${r.id}:0`, 9), /負責人/);
  assert.match(await svc.callback(`dc:a:${r.id}:1`, 7), /已選 B/);
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0].target, rec().target);
  assert.equal(delivered[0].fromId, 7);
  assert.match(delivered[0].text, new RegExp(`\\[tgmux 決策回覆 #${r.id}\\]`));
  assert.match(delivered[0].text, /決定：B — 先不要/);
  const done = svc.store.get(r.id)!;
  assert.equal(done.state, 'answered');
  assert.equal(done.delivery?.ok, true);
  const last = tx.edits.at(-1)!;
  assert.match(last.html, /已拍板/);
  assert.match(last.html, /已交回會話/);
  assert.deepEqual(last.buttons, []);
  assert.match(await svc.callback(`dc:a:${r.id}:0`, 7), /已經處理過/);

  // skip: the session is told to decide itself
  assert.match(await svc.callback(`dc:s:${k1.id}`, 7), /略過/);
  assert.match(delivered.at(-1)!.text, /略過了這個決策/);
  assert.equal(svc.store.get(k1.id)!.state, 'cancelled');
});

test('no steward chat: card in the asking chat; limits; closed session; failed delivery and redeliver; cancel', async () => {
  const { svc, tx, delivered, setFail } = mk({ enabled: true, maxPendingPerSession: 2 }, { deliverFails: true });
  const a = await svc.ask(rec('closed-sess', -200, 3), 'worker', { question: 'Q1', options: ['A=1'] });
  assert.deepEqual(tx.msgs[0].target, { chatId: -200, threadId: 3, bot: 'worker' });
  await svc.ask(rec('closed-sess', -200, 3), 'worker', { question: 'Q2', options: ['A=1'] });
  await assert.rejects(svc.ask(rec('closed-sess', -200, 3), 'worker', { question: 'Q3', options: ['A=1'] }), /已有 2 個/);
  await assert.rejects(svc.ask(rec(), 'worker', { question: '', options: ['a'] }), /空/);
  await assert.rejects(svc.ask(rec(), 'worker', { question: 'q', options: [] }), /1-8/);
  await assert.rejects(svc.ask(rec(), 'worker', { question: 'q', options: ['A=1'], recommend: 'Z' }), /不在選項/);
  // owners without a steward chat: admins of the asking bot
  assert.ok(svc.canAnswer(8, svc.store.get(a.id)) && !svc.canAnswer(7, svc.store.get(a.id)));

  const d = await svc.answer(a.id, { text: '先寫測試', via: 'dashboard', byName: '管理後台' });
  assert.equal(d.delivery?.ok, false);
  assert.match(tx.edits.at(-1)!.html, /交回會話失敗/);
  setFail(false);
  const again = await svc.redeliver(a.id);
  assert.equal(again.delivery?.ok, true);
  assert.match(delivered[0].text, /說明：先寫測試/);
  assert.match(delivered[0].text, /會話已經關閉/);
  await assert.rejects(svc.answer(a.id, { choice: 'A', via: 'dashboard' }), /已經有答案/);

  const pending = svc.list({ state: 'pending' })[0];
  const c = await svc.cancel(pending.id);
  assert.equal(c.state, 'cancelled');
  assert.match(tx.edits.at(-1)!.html, /已取消/);
  assert.equal(delivered.length, 1, 'cancel by the session sends nothing back');
});

test('session prompt, /decisions, dashboard routes', async () => {
  const { svc, tx, delivered } = mk({ enabled: true, chatId: 7 });
  const ext = svc.extender();
  const worker = ext({ rec: rec(), bot: 'worker', agent: 'claude', spec: undefined, claude: true })!;
  assert.match(worker.systemExtra!, /tgmux decide ask/);
  assert.ok(!/You are the steward/.test(worker.systemExtra!));
  assert.deepEqual(worker.claudeArgs, ['--allowedTools', 'Bash(tgmux decide:*)']);
  const steward = ext({ rec: { ...rec('st', 7), target: { chatId: 7, bot: 'main' } }, bot: 'main', agent: 'claude', spec: undefined, claude: true })!;
  assert.match(steward.systemExtra!, /You are the steward/);
  assert.equal(mk(undefined).svc.extender()({ rec: rec(), bot: 'worker', agent: 'c', spec: undefined, claude: true }), undefined, 'off without steward config');

  const a = await svc.ask(rec(), 'worker', { question: '換資料庫嗎？', options: ['A=換', 'B=不換'] });
  const list = await svc.command({ chatId: 7, bot: 'main' }, '', 7);
  assert.match(list, new RegExp(`<code>${a.id}</code> 換資料庫嗎？`));
  assert.match(await svc.command({ chatId: 7, bot: 'main' }, '', 9), /沒有待拍板/);
  const n = tx.msgs.length;
  assert.equal(await svc.command({ chatId: 7, bot: 'main' }, a.id, 7), '');
  assert.equal(tx.msgs.length, n + 1, 're-posted the card');

  svc.registerApi();
  try {
    const call = async (method: 'GET' | 'POST', p: string, body?: any, who: any = { role: 'owner' }, extra: any = {}) => {
      const hit = routes.match(method, p.split('?')[0]) as any;
      assert.ok(hit && hit !== 'method');
      return hit.def.handler({ params: hit.params, body, url: new URL(`http://x${p}`), who, req: {} as any, remote: '', ...extra });
    };
    assert.equal(routes.match('GET', '/api/decisions') && (routes.match('GET', '/api/decisions') as any).def.role, 'viewer');
    const r = await call('GET', '/api/decisions?state=pending');
    assert.equal(r.decisions.length, 1);
    assert.equal(r.decisions[0].activeSession, true);
    assert.deepEqual(r.steward, { bot: 'main', chatId: 7 });
    await assert.rejects(call('POST', `/api/decisions/${a.id}/answer`, { choice: 'A' }, { role: 'admin', userId: 9 }), /負責人/);
    await assert.rejects(call('POST', `/api/decisions/${a.id}/answer`, {}, { role: 'owner' }), /選一個選項或寫說明/);
    const ok = await call('POST', `/api/decisions/${a.id}/answer`, { choice: 'B', text: '成本太高' }, { role: 'admin', userId: 7 });
    assert.equal(ok.state, 'answered');
    assert.equal(ok.answer.via, 'dashboard');
    assert.match(delivered.at(-1)!.text, /決定：B — 不換\n說明：成本太高/);
    // Withdrawing and sending again follow the same rule as answering.
    for (const op of ['redeliver', 'cancel']) {
      await assert.rejects(call('POST', `/api/decisions/${a.id}/${op}`, {}, { role: 'admin', userId: 9 }), /負責人/);
      await assert.rejects(call('POST', `/api/decisions/${a.id}/${op}`, {}, { role: 'admin' }), /負責人/);
      await assert.rejects(call('POST', `/api/decisions/nope/${op}`), (e: any) => e.status === 404);
    }
    assert.equal((await call('POST', `/api/decisions/${a.id}/redeliver`, {}, { role: 'admin', userId: 7 })).id, a.id);
    // Viewers: no background, no reasons, no free text; nothing of bots they may not use.
    const all = (sees: boolean) => call('GET', '/api/decisions?state=all', undefined, { role: 'viewer', userId: 3 }, { canSee: () => sees });
    const [d] = (await all(true)).decisions;
    assert.deepEqual([d.answer.choice, d.answer.text, d.context, d.reason], ['B', undefined, undefined, undefined]);
    assert.doesNotMatch(JSON.stringify(d), /成本太高/);
    assert.deepEqual(await all(false), { decisions: [], steward: null });
  } finally {
    routes.unregister('/api/decisions');
  }
});
