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
