import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-quiet-'));
process.env.TGMUX_HOME = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
const Q = await import('../src/update-quiet.ts');

const MIN = 60_000;

test('quiet: no turn, no background task, no recent activity; no answer is not quiet', () => {
  const now = 100 * MIN;
  const q = (rows: any, seen = 0) => Q.isQuiet(rows, seen, now, 10 * MIN);
  assert.equal(q([{ id: 'a', lastActive: now - 11 * MIN }]), true);
  assert.equal(q([]), true);
  assert.equal(q(undefined), false);
  assert.equal(q([{ id: 'a', lastActive: now - 9 * MIN }]), false);
  assert.equal(q([{ id: 'a', busy: true, lastActive: 0 }]), false);
  assert.equal(q([{ id: 'a', background: 1, lastActive: 0 }]), false);
  assert.equal(q([{ id: 'a' }], now - 5 * MIN), false, 'daemon without lastActive: what the worker saw counts');
  assert.deepEqual(['90s', '10m', '1h', '5', 'x', undefined].map(Q.parseIdle), [90_000, 10 * MIN, 60 * MIN, 5 * MIN, undefined, undefined]);
});

/** An installed checkout at v1 and a staged v2. */
function fixture(name: string) {
  const root = path.join(home, name);
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  const git = (...a: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(root, '.gitignore'), 'dist*/\n');
  fs.writeFileSync(path.join(root, 'v'), '1');
  fs.writeFileSync(path.join(root, 'dist', 'v'), '1');
  git('add', '.');
  git('commit', '-qm', '1');
  const from = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(root, 'v'), '2');
  git('commit', '-qam', '2');
  const to = git('rev-parse', 'HEAD');
  git('reset', '-q', '--hard', from);
  const stage = path.join(home, 'update', 'stage', 'dist');
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  fs.writeFileSync(path.join(stage, 'v'), '2');
  fs.writeFileSync(path.join(home, 'update', 'status.json'), JSON.stringify({ state: 'waiting', root, from, to, idleMs: 50, at: 0 }));
  const versions = () => [fs.readFileSync(path.join(root, 'v'), 'utf8'), fs.readFileSync(path.join(root, 'dist', 'v'), 'utf8')];
  return { root, git, versions };
}
const deps = (over: any) => ({ rows: async () => [], running: () => true, stopped: () => false, restart: async () => true, pollMs: 5, absentMs: 200, log: () => {}, ...over });

test('worker waits while a session is busy, then swaps and restarts once', async () => {
  const f = fixture('ok');
  let polls = 0;
  const restarts: string[][] = [];
  const rc = await Q.quietWorker(deps({
    rows: async () => {
      const busy = ++polls < 5;
      if (busy) assert.deepEqual(f.versions(), ['1', '1'], 'nothing changes while a turn runs');
      return [{ id: 'a', busy }];
    },
    restart: async () => (restarts.push(f.versions()), true),
  }));
  assert.equal(rc, 0);
  assert.ok(polls > 5);
  assert.deepEqual(restarts, [['2', '2']]);
  assert.equal(Q.readQuietStatus()!.state, 'done');
});

test('a turn that starts during the swap is finished before the restart', async () => {
  const f = fixture('late');
  let busy = 0;
  const rc = await Q.quietWorker(deps({
    rows: async () => [{ id: 'a', busy: f.versions()[1] === '2' && ++busy < 4 }],
    restart: async () => (assert.equal(busy, 4), true),
  }));
  assert.equal(rc, 0);
});

test('a daemon that does not come back gets the old version again', async () => {
  const f = fixture('bad');
  const restarts: string[][] = [];
  const rc = await Q.quietWorker(deps({ restart: async () => (restarts.push(f.versions()), f.versions()[1] === '1') }));
  assert.equal(rc, 1);
  assert.deepEqual(restarts, [['2', '2'], ['1', '1']]);
  assert.equal(Q.readQuietStatus()!.state, 'rolled-back');
});

test('local edits or a moved checkout stop the update without a restart', async () => {
  const f = fixture('dirty');
  fs.writeFileSync(path.join(f.root, 'v'), 'mine');
  const restart = async () => assert.fail('no restart');
  assert.equal(await Q.quietWorker(deps({ restart })), 1);
  assert.deepEqual(f.versions(), ['mine', '1']);
  assert.equal(Q.readQuietStatus()!.state, 'failed');
});

test('daily check: off by default, once a day, switched in config.json without touching other keys', () => {
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ locale: 'en' }));
  const now = Date.now();
  assert.equal(Q.autoDue(now), false);
  Q.setAuto(true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')), { locale: 'en', update: { auto: true } });
  assert.equal(Q.autoDue(now), true);
  assert.equal(Q.autoDue(now + 23 * 60 * MIN), false);
  assert.equal(Q.autoDue(now + 24 * 60 * MIN), true);
  Q.setAuto(false);
  assert.equal(Q.autoDue(now + 72 * 60 * MIN), false);
});

test('an installed copy that is ahead of upstream is up to date', async () => {
  const f = fixture('ahead');
  f.git('branch', 'up');
  f.git('checkout', '-q', '-b', 'mine');
  f.git('commit', '-q', '--allow-empty', '-m', 'local');
  f.git('branch', '-q', '--set-upstream-to=up');
  fs.rmSync(path.join(home, 'update', 'status.json'));
  assert.equal(await Q.updateWhenIdle(f.root, {}), 0);
  assert.equal(Q.readQuietStatus(), undefined, 'nothing scheduled');
});

test('a daemon that is gone for a moment is waited for; one stopped on purpose is updated and stays stopped', async () => {
  const f = fixture('gap');
  let n = 0;
  const rc = await Q.quietWorker(deps({
    running: () => ![3, 4].includes(++n),
    rows: async () => {
      if (n < 15) assert.deepEqual(f.versions(), ['1', '1'], 'no swap during the gap');
      return [{ id: 'a', busy: n < 15 }];
    },
  }));
  assert.equal(rc, 0);
  assert.ok(n >= 15);

  const g = fixture('stopped');
  const t0 = Date.now();
  assert.equal(await Q.quietWorker(deps({ running: () => false, stopped: () => true, restart: async () => assert.fail('stays stopped') })), 0);
  assert.ok(Date.now() - t0 >= 200);
  assert.deepEqual(g.versions(), ['2', '2']);
});

test('a daemon that comes up during the swap is restarted: it may have loaded the old files', async () => {
  const f = fixture('late-up');
  let restarts = 0;
  await Q.quietWorker(deps({ running: () => f.versions()[1] === '2', restart: async () => (restarts++, true) }));
  assert.equal(restarts, 1);
});

test('cancel: the worker stops by itself, also when its saved pid now belongs to another program', async () => {
  const f = fixture('cancel');
  const w = Q.quietWorker(deps({ rows: async () => [{ id: 'a', busy: true }] }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(Q.cancelQuiet(), true);
  assert.equal(await w, 1);
  assert.deepEqual(f.versions(), ['1', '1']);
  assert.equal(Q.readQuietStatus()!.state, 'cancelled');

  const other = spawn('sleep', ['20']);
  try {
    assert.equal(Q.isUpdater(other.pid), false);
    const file = path.join(home, 'update', 'status.json');
    for (const state of ['waiting', 'applying', 'building']) {
      fs.writeFileSync(file, JSON.stringify({ state, root: f.root, from: 'a', to: 'b', idleMs: 1, at: 0, pid: other.pid }));
      assert.equal(Q.cancelQuiet(), false);
    }
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(other.exitCode ?? other.signalCode, null, 'not killed');
    fs.writeFileSync(path.join(home, 'update', 'lock'), String(other.pid));
    const unlock = Q.lockUpdate();
    assert.ok(unlock, 'a lock of a dead updater is taken over');
    assert.equal(Q.lockUpdate(), undefined, 'one at a time');
    assert.equal(await Q.updateWhenIdle(f.root, { ref: 'HEAD' }), 1, 'a second run is refused');
    unlock();
  } finally {
    other.kill();
  }
});

test('cancel while building: nothing is scheduled', async () => {
  const f = fixture('cancel-build');
  const status = () => Q.readQuietStatus()!;
  fs.writeFileSync(path.join(f.root, 'package.json'), JSON.stringify({ scripts: { build: `node -e "const f='${path.join(home, 'update', 'status.json')}',fs=require('fs'),s=JSON.parse(fs.readFileSync(f));if(s.state!=='building')process.exit(1);fs.writeFileSync(f,JSON.stringify({...s,state:'cancelled'}))"` } }));
  f.git('add', '.');
  f.git('commit', '-qm', 'build script');
  f.git('branch', 'next');
  f.git('commit', '-q', '--allow-empty', '-m', 'tip');
  const to = f.git('rev-parse', 'HEAD');
  f.git('reset', '-q', '--hard', 'next');
  fs.mkdirSync(path.join(f.root, 'node_modules'));
  assert.equal(await Q.updateWhenIdle(f.root, { ref: to }), 1);
  assert.equal(status().state, 'cancelled');
  assert.equal(status().pid === undefined || status().pid === process.pid, true);
});
