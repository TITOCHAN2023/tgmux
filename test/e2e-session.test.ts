/**
 * End to end: session commands, send-mode replies (every response kind), display commands and the
 * command menu, through the real daemon (`tgmux start`) against a fake Bot API and a fake Claude TUI.
 * See test/fixtures/e2e.ts.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { E2E, OWNER, waitFor, sleep } from './fixtures/e2e.ts';

const e = new E2E('session');
before(() => e.start());
after(async () => { if (process.env.E2E_DEBUG) { console.log(e.out); console.log(e.fakeLines().filter((l) => /^msg|^send/.test(l)).join('\n')); console.log(JSON.stringify(e.tg.calls.filter((c) => c.method === 'answerCallbackQuery').map((c) => c.body))); } await e.close(); });


test('command menu: valid names, ≤ 100 entries, admin scope adds /admin, /agent offered', async () => {
  const menus = await waitFor(() => {
    const c = e.tg.calls.filter((x) => x.method === 'setMyCommands');
    return c.length >= 2 ? c : undefined;
  });
  for (const c of menus) {
    const cmds: { command: string; description: string }[] = c.body.commands;
    assert.ok(cmds.length <= 100, `${cmds.length} commands`);
    assert.equal(new Set(cmds.map((x) => x.command)).size, cmds.length, 'no duplicates');
    for (const x of cmds) {
      assert.match(x.command, /^[a-z0-9_]{1,32}$/, x.command);
      assert.ok(x.description.length >= 1 && x.description.length <= 256, x.command);
    }
  }
  const base = menus.find((c) => !c.body.scope)!.body.commands.map((x: any) => x.command);
  const admin = menus.find((c) => c.body.scope?.chat_id === OWNER)!.body.commands.map((x: any) => x.command);
  assert.ok(!base.includes('admin'));
  assert.ok(admin.includes('admin'));
  for (const c of ['new', 'stop', 'status', 'agent', 'sessions', 'fork', 'schedule', 'workflow', 'g', 'grant', 'model', 'help']) assert.ok(base.includes(c), c);
  assert.ok(!base.includes('mode'), 'the v0.1 /mode alias is not advertised');
});

test('first message: session starts, final reply lands in the status card with retry / screenshot buttons', async () => {
  const m0 = await e.cmd('/status', /還沒有會話/);
  assert.match(m0.text, /下一則訊息會用 <code>fake<\/code>/);
  e.say('echo hello world');
  const card = await e.waitMsg(/🟢 完成[\s\S]*hello world/);
  const labels = card.buttons.flat().map((b) => b.text);
  assert.ok(labels.includes('🔁 重試') && labels.includes('📸 截圖'), labels.join());
  const st = await e.cmd('/status', /會話 <code>/);
  assert.match(st.text, /Agent：<code>fake<\/code>/);
  assert.match(st.text, /attach：<code>tmux -L tgmux-qa-/);
  // The fake got a --session-id from tgmux (fresh session).
  assert.ok(e.fakeLines().some((l) => /--session-id [0-9a-f-]{36}/.test(l)));
});

test('send mode: progress, auxiliary, buttons (press → new turn), file, image, dm caller', async () => {
  let after = e.lastId();
  e.say('progress done-p');
  const p = await e.waitMsg(/🟢 完成[\s\S]*done-p/, { after });
  assert.ok(p);

  after = e.lastId();
  e.say('aux done-a');
  await e.waitMsg(/^side note$/, { after });
  const a = await e.waitMsg(/🟢 完成[\s\S]*done-a/, { after });
  assert.match(a.text, /補充：side note/);

  after = e.lastId();
  e.say('buttons');
  const b = await e.waitMsg(/pick one/, { after });
  assert.deepEqual(b.buttons[0].map((x) => x.text), ['甲', '乙']);
  await sleep(4500); // let the turn end
  after = e.lastId();
  const toast = await e.press(b, '乙');
  assert.equal(toast, "已選：乙");
  const echoed = await e.waitMsg(/🟢 完成[\s\S]*點了按鈕「乙」/, { after });
  assert.ok(echoed);

  after = e.lastId();
  e.say('file');
  await e.waitMsg(/here is the file/, { after });
  const doc = await waitFor(() => e.visible().find((m) => m.id > after && m.kind === 'document'));
  assert.equal(doc.fileName, 'report.txt');

  after = e.lastId();
  e.say('image');
  await e.waitMsg(/here is the image/, { after });
  await waitFor(() => e.visible().find((m) => m.id > after && m.kind === 'photo'));

  after = e.lastId();
  e.say('dm private-note');
  await e.waitMsg(/^private-note$/, { after });
});

test('send mode: no final → one reminder pasted into the CLI, then the answer', async () => {
  await e.idle();
  const after = e.lastId();
  e.say('silent quietly');
  const m = await e.waitMsg(/🟢 完成[\s\S]*tgmux_reminder/, { after, timeout: 30000 });
  assert.ok(m);
  assert.ok(e.fakeLines().some((l) => /^msg <tgmux_reminder>/.test(l)));
});

test('a permission dialog in the TUI (bullet blinking) reaches the chat as buttons; pressing one answers it', async () => {
  await e.idle();
  const after = e.lastId();
  e.say('perm cleanup');
  // The dialog's own heading is the title (not the notification text); the result names the option.
  const ask = await e.waitMsg(/在等你確認：Bash command<\/b>[\s\S]*Do you want to proceed/, { after, timeout: 30000 });
  assert.ok(ask.buttons.flat().some((b) => /^1\. Yes/.test(b.text)), JSON.stringify(ask.buttons));
  await e.press(ask, /^1\. Yes/);
  await e.waitMsg(/🟢 完成[\s\S]*allowed cleanup/, { after, timeout: 30000 });
  assert.match(e.visible().find((m) => m.id === ask.id)!.text, /✅ 已選 Yes/);
});

test('/stop interrupts a running turn; card says interrupted', async () => {
  await e.idle();
  const after = e.lastId();
  e.say('slow 30 never-sent');
  await waitFor(() => e.fakeLines().some((l) => l === 'msg slow 30 never-sent'));
  await sleep(500);
  e.say('/stop');
  const m = await e.waitMsg(/已中斷/, { after });
  assert.ok(m);
  await waitFor(() => e.fakeLines().includes('interrupted'));
  const none = await e.cmd('/stop', /沒有執行中的回合/);
  assert.ok(none);
});

test('/retry, /rename, /restart (resumes the CLI session), /cot, /usage', async () => {
  await e.idle();
  let after = e.lastId();
  e.say('echo again');
  await e.waitMsg(/🟢 完成[\s\S]*again/, { after });
  await sleep(4500);
  after = e.lastId();
  e.say('/retry');
  await e.waitMsg(/🟢 完成[\s\S]*again/, { after, timeout: 30000 });
  await sleep(4500);

  const r = await e.cmd('/rename 測試會話', /改名為「測試會話」/);
  assert.ok(r);
  const rs = await e.cmd('/restart', /已重新啟動 CLI/);
  const cliId = /CLI 會話 <code>([0-9a-f]{8})/.exec(rs.text)?.[1];
  assert.ok(cliId);
  await waitFor(() => e.fakeLines().some((l) => new RegExp(`--resume ${cliId}`).test(l)));

  const cot = await e.cmd('/cot off', /隱藏|關閉/);
  assert.ok(cot);
  await e.cmd('/cot on', /顯示/);
  const u = await e.cmd('/usage', /用量/);
  assert.match(u.text, /目前會話/);
});

test('/fork → new topic with a native fork; /forklist lists it', async () => {
  await sleep(3000);
  const after = e.lastId();
  e.say('/fork echo forked-reply');
  await e.waitMsg(/分叉出新會話/, { after });
  const where = await e.waitMsg(/已分叉到新話題/, { after });
  assert.ok(where);
  const reply = await e.waitMsg(/🟢 完成[\s\S]*forked-reply/, { after });
  assert.ok(reply.threadId, 'the fork answers in its own topic');
  assert.ok(e.fakeLines().some((l) => /--fork-session/.test(l)));
  const fl = await e.cmd('/forklist', /的分叉/);
  assert.match(fl.text, /原生分叉/);
});

test('/sessions, /close, /resume (button and id), /new, /cd, /agent', async () => {
  await e.idle();
  // botmux session-closed card: title, ▶️ resume, the CLI's own resume command, the directory.
  const cl = await e.cmd('/close', /🛑 <b>會話已關閉<\/b>/);
  const id = /<code>([0-9a-f]{8})<\/code>/.exec(cl.text)![1];
  assert.match(cl.text, /<pre>claude --resume [0-9a-f-]{36}<\/pre>/);
  assert.match(cl.text, /📁 工作目錄：<code>/);
  assert.deepEqual(cl.buttons.flat().map((b) => b.text), ['▶️ 恢復會話']);
  const list = await e.cmd('/sessions', /最近關閉/);
  const btn = list.buttons.flat().find((b) => b.text.includes(id));
  assert.ok(btn, 'a resume button for the closed session');
  const after = e.lastId();
  const toast = await e.press(list, new RegExp(id));
  assert.ok(toast);
  await e.waitMsg(new RegExp(`已恢復會話 <code>${id}`), { after }).catch(async () => {
    // some versions answer only with a toast; then the status shows the session again
    const st = await e.cmd('/status', new RegExp(id));
    assert.ok(st);
  });
  await e.cmd('/close', /會話已關閉/);
  const res = await e.cmd(`/resume ${id}`, /已恢復會話/);
  assert.match(res.text, /接續上下文/);
  // ▶️ on the close card resumes too.
  const card = await e.cmd('/close', /會話已關閉/);
  const before = e.lastId();
  await e.press(card, '▶️ 恢復會話');
  await e.waitMsg(new RegExp(`已恢復會話 <code>${id}`), { after: before });

  const n = await e.cmd('/new', /已開新會話 <code>([0-9a-f]{8})/);
  assert.ok(!n.text.includes(id));
  const cd = await e.cmd('/cd /tmp', /已切換到 <code>\/tmp<\/code>/);
  assert.ok(cd);
  const st = await e.cmd('/status', /目錄：<code>\/tmp<\/code>/);
  assert.ok(st);
  const ag = await e.cmd('/agent', /用法：\/agent/);
  assert.match(ag.text, /▸ <code>fake<\/code>/);
  const bad = await e.cmd('/agent nope', /沒有這個 agent：nope/);
  assert.ok(bad);
  const sw = await e.cmd('/agent fake', /已切換為 <code>fake<\/code>/);
  assert.ok(sw);
  const at = await e.cmd('/attach', /tmux -L tgmux-qa-[\w-]+ attach -t tgmux-/);
  assert.ok(at);
});

test('display: /screenshot, /display, /term, /keys, /card', async () => {
  await e.cmd('/cd ' + e.work, /已切換到/);
  const after = e.lastId();
  e.say('echo for-screens');
  await e.waitMsg(/🟢 完成[\s\S]*for-screens/, { after });
  const shotAfter = e.lastId();
  e.say('/screenshot');
  await waitFor(() => e.visible().find((m) => m.id > shotAfter && m.kind === 'photo'), 20000, 'screenshot photo');
  const d = await e.cmd('/display', /終端截圖目前/);
  assert.match(d.text, /隱藏/);
  await e.cmd('/display screenshot', /已開啟即時截圖/);
  await e.cmd('/display hidden', /已隱藏即時截圖/);
  const term = await e.cmd('/term', /可寫網頁終端/);
  assert.match(term.text, /http:\/\/127\.0\.0\.1:\d+\/term\//);
  const keys = await e.cmd('/keys', /按鍵|終端/);
  assert.ok(keys.buttons.flat().length >= 4, 'a key panel');
  const card = await e.cmd('/card', /用法：\/card pin/);
  assert.ok(card);
  await e.cmd('/card pin status', /置頂|pin/i);
});

test('/help and /start show the help', async () => {
  const h = await e.cmd('/help', /<b>Tgmux<\/b>/);
  assert.match(h.text, /\/fork/);
  await e.cmd('/start', /<b>Tgmux<\/b>/);
});
