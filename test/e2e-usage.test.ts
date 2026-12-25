/** End to end, /usage: tgmux's numbers, then a picture of the CLI's own usage screen, never typed into a running turn. */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { E2E, sleep, waitFor } from './fixtures/e2e.ts';
import { readUsageScreen, usageCommandOf } from '../src/usage/screen.ts';

const e = new E2E('usage');
before(() => e.start());
after(() => e.close());

test('/usage: picture when idle; after the running turn when busy; the session keeps working', async () => {
  const none = await e.cmd('/usage', /用量/);
  assert.doesNotMatch(none.text, /📸/);
  e.say('echo first');
  await e.waitMsg(/🟢 完成[\s\S]*first/);
  await e.idle();
  const u = await e.cmd('/usage', /目前會話/);
  await e.waitMsg(/📊 fake · \/usage/, { after: u.id });

  // Right after /restart (the new CLI is still starting) the picture comes too.
  await e.cmd('/restart', /已重新啟動 CLI/);
  const r = await e.cmd('/usage', /目前會話/);
  await e.waitMsg(/📊 fake · \/usage/, { after: r.id });

  const from = e.lastId();
  e.say('slow 5 slow-done');
  await waitFor(() => e.fakeLines().some((l) => /slow 5/.test(l)));
  await e.cmd('/usage', /這輪結束後補上/);
  await sleep(1500);
  assert.ok(!e.visible().some((m) => m.id > from && /📊/.test(m.text)));
  await e.waitMsg(/🟢 完成[\s\S]*slow-done/, { after: from });
  await e.waitMsg(/📊 fake · \/usage/, { after: from, timeout: 40000 });
  const next = e.lastId();
  e.say('echo after-usage'); // typed while the screen may still be closing: it must wait
  await e.waitMsg(/🟢 完成[\s\S]*after-usage/, { after: next });
});

test('usage screen: waits out loading, closes with one Escape, leaves other CLIs alone', async () => {
  const frames = ['> /usage', 'Loading usage…', 'Loading usage…', 'Week 42% used · esc to close', 'Week 42% used · esc to close'];
  const keys: string[] = [];
  let i = 0;
  const shot = await readUsageScreen(
    {
      capture: async () => ({ ansi: keys.includes('Escape') ? '>' : frames[Math.min(i++, frames.length - 1)], cols: 80, rows: 24 }),
      type: async () => {},
      key: async (k) => void keys.push(k),
      sleep: async () => {},
    },
    '/usage',
  );
  assert.match(shot!.ansi, /42%/);
  assert.deepEqual(keys, ['Enter', 'Escape']);
  assert.equal(usageCommandOf({ driver: 'adapter', cli: 'claude-code' }), '/usage');
  assert.equal(usageCommandOf({ driver: 'adapter', cli: 'opencode' }), undefined);
  assert.equal(usageCommandOf({ driver: 'adapter', cli: 'opencode', options: { usageCommand: '/quota' } }), '/quota');
  assert.equal(usageCommandOf({ driver: 'adapter', cli: 'claude-code', options: { usageCommand: false } }), undefined);
});

test('usage screen: a lost Enter takes the typed command back out', async () => {
  const keys: string[] = [];
  const shot = await readUsageScreen({ capture: async () => ({ ansi: '> /usage', cols: 80, rows: 24 }), type: async () => {}, key: async (k) => void keys.push(k), sleep: async () => {} }, '/usage');
  assert.equal(shot, undefined);
  assert.deepEqual(keys, ['Enter', 'C-u']);
});
