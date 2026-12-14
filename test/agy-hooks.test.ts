import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { agyHookCommand, agyHookInstalled, installAgyHook, uninstallAgyHook } from '../src/runners/agy-hooks.ts';

test('agy hooks.json: install is idempotent and keeps other entries; uninstall removes only ours', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-agy-')), 'config', 'hooks.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const other = { botmux: { PreToolUse: [{ matcher: 'ask_question', hooks: [{ type: 'command', command: 'x' }] }] } };
  fs.writeFileSync(file, JSON.stringify(other));
  assert.equal(installAgyHook('/usr/bin/node', '/opt/tgmux/dist/cli.js', file), true);
  assert.equal(installAgyHook('/usr/bin/node', '/opt/tgmux/dist/cli.js', file), false);
  const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(cur.botmux, other.botmux);
  assert.equal(cur.tgmux.PreToolUse[0].matcher, 'ask_question');
  assert.ok(agyHookInstalled(file));
  assert.ok(fs.existsSync(`${file}.tgmux-backup`));
  assert.equal(uninstallAgyHook(file), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), other);
  assert.ok(!fs.existsSync(`${file}.tgmux-backup`), 'redundant backup removed');
  assert.equal(uninstallAgyHook(file), false);
  fs.writeFileSync(file, '[1]');
  assert.throws(() => installAgyHook('/n', '/c', file), /JSON/);
});

test('agy hook command is guarded and execs', () => {
  const c = agyHookCommand("/p/node", "/p/it's/cli.js");
  assert.match(c, /TGMUX_SESSION/);
  assert.match(c, /exec '\/p\/node' '\/p\/it'\\''s\/cli.js' hook ask-agy/);
  assert.match(c, /cat >\/dev\/null 2>&1 \|\| :$/);
});

test('agy argv: per-process --settings allow list for tgmux commands (send mode too); nothing written; user --settings wins', async () => {
  const { agyProfile, AGY_ALLOWED } = await import('../src/runners/tui.ts');
  const { sendModeRunner } = await import('../src/sendmode/runners.ts');
  const o: any = { command: ['agy'], cwd: '/w', permissionMode: 'default', extraArgs: [], agentOptions: { mode: 'auto' }, systemPrompt: '', env: {} };
  const argv = agyProfile().argv(o);
  const i = argv.indexOf('--settings');
  assert.ok(i > 0, argv.join(' '));
  assert.deepEqual(JSON.parse(argv[i + 1]), { permissions: { allow: AGY_ALLOWED } });
  assert.ok(AGY_ALLOWED.includes('command(tgmux send)'));
  assert.deepEqual(argv.slice(0, 3), ['agy', '--mode', 'auto']);
  // send mode uses the same argv (observers stripped, flags kept)
  const r: any = sendModeRunner({ driver: 'tui', command: ['agy'], options: { profile: 'agy' } } as any, { ...o, sessionName: 'x' }, {} as any);
  assert.ok(r.p.argv(o).includes('--settings'));
  // the user's own --settings (agy takes one) or allowTgmux: false: none of ours
  assert.equal(agyProfile().argv({ ...o, agentOptions: { args: ['--settings', '{}'] } }).filter((a: string) => a === '--settings').length, 1);
  assert.ok(!agyProfile().argv({ ...o, agentOptions: { allowTgmux: false } }).includes('--settings'));
});
