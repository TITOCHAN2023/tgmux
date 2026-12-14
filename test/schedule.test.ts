import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setAuditDir } from '../src/audit.ts';
import { instantOf, nextCron, parseCron, wallOf } from '../src/schedule/cron.ts';
import { handleScheduleIpc, parseScheduleArgv, telegramSchedule } from '../src/schedule/commands.ts';
import { Scheduler, type FireOpts, type Schedule } from '../src/schedule/scheduler.ts';
import { parseDuration, parseSpec, parseTimeOfDay, splitSpecPrompt } from '../src/schedule/spec.ts';
import type { SessionRec } from '../src/store.ts';
import { withLocale } from '../src/i18n/index.ts';
import { setTargetLocaleResolver } from '../src/i18n/resolve.ts';
import { formatResult } from '../src/schedule/commands.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-sched-'));
setAuditDir(tmp());

const TPE = 'Asia/Taipei';
const iso = (ms: number) => new Date(ms).toISOString();

test('cron: basic fields, steps, lists, names', () => {
  const c = parseCron('*/15 9-17 * * mon-fri');
  assert.deepEqual([...c.minute].sort((a, b) => a - b), [0, 15, 30, 45]);
  assert.equal(c.hour.size, 9);
  assert.deepEqual([...c.dow].sort(), [1, 2, 3, 4, 5]);
  assert.deepEqual([...parseCron('0 0 * * 7').dow], [0]);
  assert.deepEqual([...parseCron('0 0 1 jan,jul *').month].sort((a, b) => a - b), [1, 7]);
  assert.throws(() => parseCron('60 * * * *'));
  assert.throws(() => parseCron('* * * *'));
  assert.throws(() => parseCron('a b c d e'));
});

test('cron: next run honours the time zone', () => {
  // 2026-12-14 08:00 Taipei = 00:00 UTC
  const now = Date.parse('2026-12-14T00:00:00Z');
  const n = nextCron(parseCron('0 9 * * *'), now, TPE);
  assert.equal(iso(n), '2026-12-14T01:00:00.000Z');
  // UTC zone: 09:00 UTC
  assert.equal(iso(nextCron(parseCron('0 9 * * *'), now, 'UTC')), '2026-12-14T09:00:00.000Z');
  // strictly after
  assert.equal(iso(nextCron(parseCron('0 9 * * *'), n, TPE)), '2026-12-15T01:00:00.000Z');
});

test('cron: weekdays, day-of-month OR day-of-week, month ends', () => {
  const sat = Date.parse('2026-12-12T12:00:00Z'); // Saturday
  assert.equal(iso(nextCron(parseCron('30 8 * * 1-5'), sat, 'UTC')), '2026-12-14T08:30:00.000Z'); // Monday
  // "on the 31st" skips 30-day months
  assert.equal(iso(nextCron(parseCron('0 0 31 * *'), Date.parse('2026-11-01T00:00:00Z'), 'UTC')), '2026-12-31T00:00:00.000Z');
  // Vixie OR: the 1st OR any Friday
  const n = nextCron(parseCron('0 0 1 * 5'), Date.parse('2026-12-01T00:00:00Z'), 'UTC');
  assert.equal(iso(n), '2026-12-04T00:00:00.000Z');
  // Feb 29 only in leap years
  assert.equal(iso(nextCron(parseCron('0 0 29 2 *'), Date.parse('2026-03-01T00:00:00Z'), 'UTC')), '2028-02-29T00:00:00.000Z');
});

test('cron: DST gap is skipped, overlap fires once', () => {
  const ny = 'America/New_York';
  // 2026-03-08 02:30 does not exist in New York.
  assert.equal(instantOf(2026, 3, 8, 2, 30, ny), undefined);
  const n = nextCron(parseCron('30 2 * * *'), Date.parse('2026-03-07T12:00:00Z'), ny);
  assert.equal(wallOf(n, ny).d, 9);
  // 2026-11-01 01:30 happens twice; the earlier (EDT) instant is used.
  const o = nextCron(parseCron('30 1 * * *'), Date.parse('2026-11-01T00:00:00Z'), ny);
  assert.equal(iso(o), '2026-11-01T05:30:00.000Z');
  assert.equal(iso(nextCron(parseCron('30 1 * * *'), o, ny)), '2026-11-02T06:30:00.000Z');
});

test('spec: durations, intervals, ISO, Chinese', () => {
  const now = Date.parse('2026-12-14T00:00:00Z'); // 08:00 Taipei, Monday
  assert.equal(parseDuration('1h30m'), 5400e3);
  assert.equal(parseDuration('abc'), undefined);
  assert.deepEqual(parseSpec('0 9 * * *', now, TPE), { kind: 'cron', cron: '0 9 * * *' });
  assert.deepEqual(parseSpec('@daily', now, TPE), { kind: 'cron', cron: '@daily' });
  assert.deepEqual(parseSpec('30m', now, TPE), { kind: 'once', at: now + 30 * 60e3 });
  assert.deepEqual(parseSpec('in 2h', now, TPE), { kind: 'once', at: now + 2 * 3600e3 });
  assert.deepEqual(parseSpec('every 30m', now, TPE), { kind: 'cron', cron: '*/30 * * * *' });
  assert.deepEqual(parseSpec('every 2h', now, TPE), { kind: 'cron', cron: '0 */2 * * *' });
  assert.deepEqual(parseSpec('every 7m', now, TPE), { kind: 'every', everyMs: 7 * 60e3, anchor: now });
  assert.deepEqual(parseSpec('2026-12-31T09:00', now, TPE), { kind: 'once', at: Date.parse('2026-12-31T01:00:00Z') });
  assert.deepEqual(parseSpec('2026-12-31T09:00Z', now, TPE), { kind: 'once', at: Date.parse('2026-12-31T09:00:00Z') });
  assert.throws(() => parseSpec('2020-01-01T00:00', now, TPE), /已經過了/);
  assert.deepEqual(parseSpec('每天9:00', now, TPE), { kind: 'cron', cron: '0 9 * * *' });
  assert.deepEqual(parseSpec('每日17:50', now, TPE), { kind: 'cron', cron: '50 17 * * *' });
  assert.deepEqual(parseSpec('每天9點30分', now, TPE), { kind: 'cron', cron: '30 9 * * *' });
  assert.deepEqual(parseSpec('工作日每天9:00', now, TPE), { kind: 'cron', cron: '0 9 * * 1-5' });
  assert.deepEqual(parseSpec('每個工作日9:00', now, TPE), { kind: 'cron', cron: '0 9 * * 1-5' });
  assert.deepEqual(parseSpec('每週一10:00', now, TPE), { kind: 'cron', cron: '0 10 * * 1' });
  assert.deepEqual(parseSpec('每周日下午3点半', now, TPE), { kind: 'cron', cron: '30 15 * * 0' });
  assert.deepEqual(parseSpec('每月1號9:00', now, TPE), { kind: 'cron', cron: '0 9 1 * *' });
  assert.deepEqual(parseSpec('每小時', now, TPE), { kind: 'cron', cron: '0 * * * *' });
  assert.deepEqual(parseSpec('每2小時', now, TPE), { kind: 'cron', cron: '0 */2 * * *' });
  assert.deepEqual(parseSpec('每30分鐘', now, TPE), { kind: 'cron', cron: '*/30 * * * *' });
  assert.deepEqual(parseSpec('30分鐘後', now, TPE), { kind: 'once', at: now + 30 * 60e3 });
  assert.deepEqual(parseSpec('兩小時後', now, TPE), { kind: 'once', at: now + 2 * 3600e3 });
  assert.deepEqual(parseSpec('明天9:00', now, TPE), { kind: 'once', at: Date.parse('2026-12-15T01:00:00Z') });
  assert.deepEqual(parseSpec('7:00', now, TPE), { kind: 'once', at: Date.parse('2026-12-14T23:00:00Z') }); // already past today → tomorrow
  assert.deepEqual(parseTimeOfDay('下午3點'), { h: 15, mi: 0 });
  assert.equal(parseTimeOfDay('25:00'), undefined);
  assert.throws(() => parseSpec('someday', now, TPE), /看不懂/);
});

test('spec: split /schedule text into spec + prompt', () => {
  const now = Date.parse('2026-12-14T00:00:00Z');
  assert.deepEqual(splitSpecPrompt('每日17:50 幫我看看新聞', now, TPE), { spec: '每日17:50', prompt: '幫我看看新聞' });
  assert.deepEqual(splitSpecPrompt('每日17:50幫我看看新聞', now, TPE), { spec: '每日17:50', prompt: '幫我看看新聞' });
  assert.deepEqual(splitSpecPrompt('0 9 * * 1-5 standup\nsecond line', now, TPE), { spec: '0 9 * * 1-5', prompt: 'standup\nsecond line' });
  assert.deepEqual(splitSpecPrompt('every 2h check ci', now, TPE), { spec: 'every 2h', prompt: 'check ci' });
  assert.deepEqual(splitSpecPrompt('30m drink water', now, TPE), { spec: '30m', prompt: 'drink water' });
  assert.deepEqual(splitSpecPrompt('"every 2h" check', now, TPE), { spec: 'every 2h', prompt: 'check' });
  assert.throws(() => splitSpecPrompt('hello world', now, TPE), /看不懂/);
});

// ---------------------------------------------------------------- scheduler

function harness(start: string, opts: { fail?: boolean } = {}) {
  const file = path.join(tmp(), 'schedules.json');
  let now = Date.parse(start);
  const fired: { id: string; o: FireOpts }[] = [];
  const mk = () =>
    new Scheduler({
      file,
      tz: TPE,
      now: () => now,
      deliver: async (s: Schedule, o: FireOpts) => {
        fired.push({ id: s.id, o });
        if (opts.fail) throw new Error('boom');
      },
    });
  return { file, fired, mk, set: (t: string | number) => (now = typeof t === 'string' ? Date.parse(t) : t), get now() { return now; } };
}

test('scheduler: cron fires once per slot, persists 0600, survives restart without double fire', async () => {
  const h = harness('2026-12-14T00:00:00Z');
  const sch = h.mk();
  const s = sch.add({ target: { chatId: 1, bot: 'main' }, spec: '0 9 * * *', prompt: 'report' });
  assert.equal(iso(s.nextRun!), '2026-12-14T01:00:00.000Z');
  assert.equal(fs.statSync(h.file).mode & 0o777, 0o600);
  await sch.tick();
  assert.equal(h.fired.length, 0);
  h.set('2026-12-14T01:00:10Z');
  await sch.tick();
  await sch.tick();
  assert.equal(h.fired.length, 1);
  assert.match(h.fired[0].o.prompt, /定時任務 .*第 1 次執行[\s\S]*report/);
  assert.match(h.fired[0].o.notice!, /定時任務/);
  // Restart: the same slot is not fired again.
  const again = h.mk();
  await again.tick();
  assert.equal(h.fired.length, 1);
  assert.equal(iso(again.get(s.id)!.nextRun!), '2026-12-15T01:00:00.000Z');
  assert.equal(again.get(s.id)!.ledger.runs, 1);
});

test('scheduler: missed recurring slots are skipped, one-shots fire late within 24h', async () => {
  const h = harness('2026-12-14T00:00:00Z');
  const sch = h.mk();
  const rec = sch.add({ target: { chatId: 1 }, spec: 'every 2h', prompt: 'r' });
  const once = sch.add({ target: { chatId: 1 }, spec: '1h', prompt: 'o' });
  const old = sch.add({ target: { chatId: 1 }, spec: '30m', prompt: 'old' });
  // Daemon "down" for 3 hours (past both 1h and 30m one-shots, and the 02:00 UTC slot).
  h.set('2026-12-14T03:00:30Z');
  await sch.tick();
  const ids = h.fired.map((f) => f.id).sort();
  assert.deepEqual(ids, [old.id, once.id].sort());
  assert.match(h.fired[0].o.prompt, /延遲補跑/);
  assert.equal(sch.get(rec.id)!.ledger.missed, 1);
  assert.equal(iso(sch.get(rec.id)!.nextRun!), '2026-12-14T04:00:00.000Z');
  assert.equal(sch.get(once.id)!.state, 'finished');
  // A one-shot missed by more than a day is closed as missed.
  const late = sch.add({ target: { chatId: 1 }, spec: '10m', prompt: 'x' });
  h.set(h.now + 2 * 86400e3);
  await sch.tick();
  assert.equal(sch.get(late.id)!.state, 'missed');
});

test('scheduler: pause/resume/update/remove/run', async () => {
  const h = harness('2026-12-14T00:00:00Z');
  const sch = h.mk();
  const s = sch.add({ target: { chatId: 1 }, spec: '0 9 * * *', prompt: 'p', name: 'daily' });
  sch.pause(s.id.slice(0, 4));
  h.set('2026-12-14T01:00:10Z');
  await sch.tick();
  assert.equal(h.fired.length, 0);
  await assert.rejects(sch.runNow(s.id), /暫停/);
  h.set('2026-12-16T00:00:00Z');
  sch.resume(s.id);
  assert.equal(iso(sch.get(s.id)!.nextRun!), '2026-12-16T01:00:00.000Z'); // no catch-up of paused slots
  sch.update(s.id, { spec: 'every 30m', prompt: 'new' });
  assert.equal(iso(sch.get(s.id)!.nextRun!), '2026-12-16T00:30:00.000Z');
  await sch.runNow(s.id);
  assert.equal(h.fired.length, 1);
  assert.match(h.fired[0].o.prompt, /手動觸發[\s\S]*new/);
  assert.equal(iso(sch.get(s.id)!.nextRun!), '2026-12-16T00:30:00.000Z'); // rhythm unchanged
  sch.remove(s.id);
  assert.equal(sch.all().length, 0);
  assert.throws(() => sch.resolve('nope'), /找不到/);
});

test('scheduler: --until-done retries, done closes, deadline makes a final run', async () => {
  const h = harness('2026-12-14T00:00:00Z');
  const sch = h.mk();
  const a = sch.add({ target: { chatId: 1 }, spec: '1h', prompt: 'wait for PR', untilDone: true, retryEvery: '6h' });
  h.set('2026-12-14T01:00:05Z');
  await sch.tick();
  assert.equal(h.fired.length, 1);
  assert.match(h.fired[0].o.prompt, new RegExp(`tgmux schedule done ${a.id}`));
  assert.equal(sch.get(a.id)!.state, 'active');
  assert.equal(iso(sch.get(a.id)!.nextRun!), '2026-12-14T07:00:05.000Z');
  sch.noteDelivered('sess-1', a.id);
  sch.done('self', 'merged', 'sess-1');
  assert.equal(sch.get(a.id)!.state, 'done');
  assert.equal(sch.get(a.id)!.doneNote, 'merged');
  assert.throws(() => sch.resume(a.id), /已結束/);

  const b = sch.add({ target: { chatId: 1 }, spec: 'every 1h', prompt: 'poll', untilDone: true, deadline: '3h' });
  assert.throws(() => sch.done(sch.add({ target: { chatId: 1 }, spec: '1h', prompt: 'x' }).id, undefined), /until-done/);
  h.set('2026-12-14T05:00:00Z'); // past the deadline (04:00:05)
  await sch.tick();
  const last = h.fired.filter((f) => f.id === b.id).pop()!;
  assert.ok(last);
  assert.match(last.o.prompt, /最後一次/);
  assert.equal(sch.get(b.id)!.state, 'expired');
});

test('scheduler: until-done catches up immediately after downtime; failures are counted and retried', async () => {
  const h = harness('2026-12-14T00:00:00Z', { fail: true });
  const sch = h.mk();
  const s = sch.add({ target: { chatId: 1 }, spec: '30m', prompt: 'x', untilDone: true });
  h.set('2026-12-14T05:00:00Z');
  await sch.tick();
  const r = sch.get(s.id)!;
  assert.equal(r.lastResult, 'error');
  assert.equal(r.ledger.failures, 1);
  assert.equal(iso(r.nextRun!), '2026-12-14T06:00:00.000Z'); // retry within the hour
});

test('scheduler: interrupted delivery is not re-fired after restart', async () => {
  const h = harness('2026-12-14T00:00:00Z');
  const sch = h.mk();
  const s = sch.add({ target: { chatId: 1 }, spec: '0 9 * * *', prompt: 'p' });
  // Simulate a crash mid-delivery.
  const raw = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  raw.schedules[0].runningSince = h.now;
  raw.schedules[0].nextRun = Date.parse('2026-12-15T01:00:00Z');
  fs.writeFileSync(h.file, JSON.stringify(raw));
  const again = h.mk();
  assert.equal(again.get(s.id)!.runningSince, undefined);
  assert.equal(again.get(s.id)!.lastResult, 'error');
  await again.tick();
  assert.equal(h.fired.length, 0);
});

// ---------------------------------------------------------------- IPC / commands

const rec = (id: string, chatId: number, bot = 'main', threadId?: number): SessionRec =>
  ({ id, key: `${bot}/${chatId}:${threadId ?? 0}`, target: { chatId, threadId, bot }, cwd: '/', agent: 'fake', secret: 's', status: 'active', createdAt: 0, updatedAt: 0 }) as SessionRec;

test('schedule IPC: sessions are scoped to their own bot + chat', async () => {
  const h = harness('2026-12-14T00:00:00Z');
  const sch = h.mk();
  const a = rec('sa', 100, 'main', 7);
  const b = rec('sb', 200);
  const c = rec('sc', 100, 'other');
  const r: any = await handleScheduleIpc({ op: 'schedule', action: 'add', spec: 'every 1h', prompt: 'hi' }, sch, { rec: a }, 'main');
  assert.deepEqual(r.schedule.target, { chatId: 100, threadId: 7, bot: 'main' });
  const top: any = await handleScheduleIpc({ op: 'schedule', action: 'add', spec: '1h', prompt: 'x', topLevel: true }, sch, { rec: a }, 'main');
  assert.deepEqual(top.schedule.target, { chatId: 100, bot: 'main' });
  const listB: any = await handleScheduleIpc({ op: 'schedule', action: 'list' }, sch, { rec: b }, 'main');
  assert.equal(listB.schedules.length, 0);
  const listC: any = await handleScheduleIpc({ op: 'schedule', action: 'list' }, sch, { rec: c }, 'main');
  assert.equal(listC.schedules.length, 0, 'another bot in the same chat does not see them');
  await assert.rejects(handleScheduleIpc({ op: 'schedule', action: 'remove', id: r.schedule.id }, sch, { rec: b }, 'main'), /找不到/);
  await assert.rejects(handleScheduleIpc({ op: 'schedule', action: 'pause', id: r.schedule.id }, sch, { rec: c }, 'main'), /找不到/);
  const host: any = await handleScheduleIpc({ op: 'schedule', action: 'list' }, sch, {}, 'main');
  assert.equal(host.schedules.length, 2);
  await assert.rejects(handleScheduleIpc({ op: 'schedule', action: 'add', spec: '1h', prompt: 'x' }, sch, {}, 'main'), /--chat/);
  const h2: any = await handleScheduleIpc({ op: 'schedule', action: 'add', spec: '1h', prompt: 'x', chatId: 5 }, sch, {}, 'main');
  assert.deepEqual(h2.schedule.target, { chatId: 5, bot: 'main' });
});

test('schedule CLI argv parsing', () => {
  const r = parseScheduleArgv(['add', 'every 2h', 'check', 'ci', '--silent', '--until-done', '--deadline', '7d'], () => '');
  assert.equal(r.action, 'add');
  assert.equal(r.spec, 'every 2h');
  assert.equal(r.prompt, 'check ci');
  assert.equal(r.silent, true);
  assert.equal(r.untilDone, true);
  assert.equal(r.deadline, '7d');
  assert.deepEqual(parseScheduleArgv(['done', 'self', '--note', 'ok'], () => ''), { action: 'done', id: 'self', note: 'ok' });
  assert.equal(parseScheduleArgv(['update', 'ab12', '--prompt-file', 'f'], () => 'from file').prompt, 'from file');
  assert.throws(() => parseScheduleArgv(['bogus'], () => ''));
  assert.throws(() => parseScheduleArgv(['add', 'x', 'y', '--nope'], () => ''), /未知選項/);
});

test('/schedule in Telegram: add, list, keyword silent, manage only own chat', async () => {
  const h = harness('2026-12-14T00:00:00Z');
  const sch = h.mk();
  const t = { chatId: 9, threadId: 3, bot: 'main' };
  const out = await telegramSchedule(t, '每天9:00 靜默 檢查服務', sch, 42);
  assert.match(out, /已建立定時任務/);
  const s = sch.all()[0];
  assert.equal(s.silent, true);
  assert.equal(s.prompt, '檢查服務');
  assert.deepEqual(s.target, t);
  assert.equal(s.createdBy?.userId, 42);
  assert.match(await telegramSchedule(t, '', sch), new RegExp(s.id));
  assert.match(await telegramSchedule({ chatId: 10, bot: 'main' }, `remove ${s.id}`, sch), /找不到/);
  assert.match(await telegramSchedule(t, `暫停 ${s.id}`, sch), /已暫停/);
  assert.match(await telegramSchedule(t, 'blah blah', sch), /看不懂/);
  assert.match(await telegramSchedule(t, `remove ${s.id}`, sch), /已刪除/);
});

test('English: /schedule replies, list, errors, English spec forms, and fires in the chat locale', async () => {
  const cjk = /[\u3400-\u9fff\uff00-\uffef\u3000-\u303f]/;
  const now = Date.parse('2026-12-14T00:00:00Z');
  // English spec forms (Chinese forms keep working, see above).
  assert.equal((parseSpec('daily 9:00', now, TPE) as any).cron, '0 9 * * *');
  assert.equal((parseSpec('weekdays at 18:30', now, TPE) as any).cron, '30 18 * * 1-5');
  assert.equal(iso((parseSpec('tomorrow 9:00', now, TPE) as any).at), '2026-12-15T01:00:00.000Z');
  assert.deepEqual(splitSpecPrompt('daily 9:00 check the service', now, TPE), { spec: 'daily 9:00', prompt: 'check the service' });

  const h = harness('2026-12-14T00:00:00Z');
  const sch = h.mk();
  const t = { chatId: 9, bot: 'main' };
  await withLocale('en', async () => {
    const out = await telegramSchedule(t, 'daily 9:00 check the service', sch, 42);
    assert.match(out, /^Created schedule [0-9a-f]{8} \(cron 0 9 \* \* \*\)\nNext run: 2026-12-14 09:00 \(Asia\/Taipei\)/);
    assert.ok(!cjk.test(out), out);
    const list = await telegramSchedule(t, '', sch);
    assert.match(list, /<b>Schedules<\/b>[\s\S]*enabled[\s\S]*Next: 2026-12-14 09:00/);
    assert.ok(!cjk.test(list.replace(/<code>\/schedule daily[^<]*<\/code>/, '')), list);
    const bad = await telegramSchedule(t, 'blah blah', sch);
    assert.match(bad, /Unrecognized time: blah[\s\S]*Supported time formats/);
    assert.ok(!cjk.test(bad), bad);
    assert.throws(() => sch.add({ target: t, spec: '0 9 * * *', prompt: 'x', deadline: '1d' }), /--deadline \/ --retry-every only work with --until-done/);
    assert.match(formatResult('runs', { schedule: sch.view(sch.all()[0]), runs: [], tz: TPE }), /^Runs of [0-9a-f]{8} \(newest first, time zone Asia\/Taipei\)\nNo runs yet\.$/);
  });

  // A timer fire runs in the chat's locale, not the process default (zh-TW in tests).
  setTargetLocaleResolver((tg) => (tg.chatId === 9 ? 'en' : 'zh-TW'));
  try {
    h.set('2026-12-14T01:00:10Z');
    await sch.tick();
    assert.equal(h.fired.length, 1);
    assert.match(h.fired[0].o.prompt, /^\[Scheduled task [0-9a-f]{8}, run #1\]\ncheck the service$/);
    assert.match(h.fired[0].o.notice!, /^⏰ Schedule <code>/);
  } finally {
    setTargetLocaleResolver(undefined);
  }
});
