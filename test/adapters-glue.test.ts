/**
 * tgmux glue around botmux's adapters: tmux argv helpers of the pipe backend, the hook commands
 * (bin/tgmux launcher) and hook installation side by side with botmux's own entries.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A private HOME: nothing here may touch the developer's ~/.claude (botmux owns hooks there).
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-adp-'));
process.env.HOME = home;
process.env.TGMUX_HOME = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

const { literalSendKeysArgs, splitLiteralTextChunks, batchTmuxInputCommands, tmuxCommandBytes } = await import('../src/adapters/backend/tmux-pipe-backend.ts');
const { hookCommandFor, sessionReadyHookCommand, statuslineHookCommand, tgmuxLauncher } = await import('../src/adapters/hook-command.ts');
const { installHook } = await import('../src/adapters/hook-installer.ts');
const { createCliAdapterSync } = await import('../src/adapters/cli/registry.ts');
const { driverKind } = await import('../src/config.ts');

test('literalSendKeysArgs: a trailing ";" goes as send-keys -H 3b (tmux would read it as a separator)', () => {
  assert.deepEqual(literalSendKeysArgs('=s:', 'hi'), ['send-keys', '-t', '=s:', '-l', '--', 'hi']);
  assert.deepEqual(literalSendKeysArgs('=s:', 'a;;'), ['send-keys', '-t', '=s:', '-l', '--', 'a', ';', 'send-keys', '-t', '=s:', '-H', '3b', '3b']);
  assert.deepEqual(literalSendKeysArgs('=s:', ';'), ['send-keys', '-t', '=s:', '-H', '3b']);
});

test('splitLiteralTextChunks keeps code points whole and the byte budget', () => {
  const text = '中'.repeat(1000);
  const chunks = splitLiteralTextChunks(text, 100);
  assert.equal(chunks.join(''), text);
  for (const c of chunks) assert.ok(Buffer.byteLength(c) <= 100);
  const batches = batchTmuxInputCommands([['a'], ['b'], ['c']], (b) => tmuxCommandBytes(b.flat()), 4);
  assert.deepEqual(batches, [[['a'], ['b']], [['c']]]);
});

test('hook commands run the tgmux launcher (basename tgmux, never cli.js like botmux)', () => {
  const bin = tgmuxLauncher();
  assert.equal(path.basename(bin), 'tgmux');
  assert.match(hookCommandFor('claude-code'), /\/tgmux' hook claude-code$/);
  assert.match(sessionReadyHookCommand(), /\/tgmux' session-ready$/);
  assert.match(statuslineHookCommand(), /\/tgmux' statusline$/);
});

test('installHook writes tgmux entries into Claude settings and leaves botmux entries alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-hooks-'));
  const file = path.join(dir, 'settings.json');
  const botmuxCmd = "'/usr/bin/node' '/opt/botmux/dist/cli.js' hook claude-code";
  const botmuxReady = "'/usr/bin/node' '/opt/botmux/dist/cli.js' session-ready";
  fs.writeFileSync(
    file,
    JSON.stringify({
      statusLine: { type: 'command', command: 'my-statusline' },
      hooks: {
        PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: botmuxCmd, timeout: 86400 }] }],
        SessionStart: [{ hooks: [{ type: 'command', command: botmuxReady }] }],
      },
    }),
  );
  const a = createCliAdapterSync('claude-code', 'claude');
  const hi = { ...a.hookInstall!, configPath: file };
  installHook('claude-code', hi, hookCommandFor('claude-code'));
  installHook('claude-code', hi, hookCommandFor('claude-code')); // idempotent
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  const cmds = (ev: string) => (s.hooks[ev] ?? []).flatMap((g: any) => g.hooks.map((h: any) => h.command));
  assert.ok(cmds('PreToolUse').includes(botmuxCmd), 'botmux AskUserQuestion hook kept');
  assert.ok(cmds('SessionStart').includes(botmuxReady), 'botmux ready hook kept');
  assert.equal(cmds('PreToolUse').filter((c: string) => /tgmux' hook claude-code$/.test(c)).length, 1);
  assert.equal(cmds('PermissionRequest').filter((c: string) => /tgmux' hook claude-code$/.test(c)).length, 1);
  assert.equal(cmds('SessionStart').filter((c: string) => /tgmux' session-ready$/.test(c)).length, 1);
  assert.equal(s.statusLine.command, 'my-statusline', 'the user statusline is untouched (tgmux sets its own per process)');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('claude-code adapter: process-scoped --settings, session id, plugin dir', () => {
  const a = createCliAdapterSync('claude-code', 'claude');
  const args = a.buildArgs({ sessionId: 'abc', resume: false, disableCliBypass: false, skillPluginDir: '/p' } as any);
  assert.deepEqual(args.slice(0, 2), ['--session-id', 'abc']);
  assert.ok(args.includes('--dangerously-skip-permissions'));
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(settings.skipDangerousModePermissionPrompt, true);
  assert.equal(settings.permissions.defaultMode, 'bypassPermissions');
  assert.match(settings.statusLine.command, /tgmux' statusline$/);
  assert.equal(args[args.indexOf('--plugin-dir') + 1], '/p');
  const resumed = a.buildArgs({ sessionId: 'x', resume: true, resumeSessionId: 'old', forkSession: true, disableCliBypass: true } as any);
  assert.deepEqual(resumed.slice(0, 3), ['--resume', 'old', '--fork-session']);
  assert.ok(!resumed.includes('--dangerously-skip-permissions'));
});

test('driverKind: an adapter agent classifies by its CLI', () => {
  assert.equal(driverKind({ driver: 'adapter', cli: 'claude-code' }), 'claude-tmux');
  assert.equal(driverKind({ driver: 'adapter', cli: 'codex' }), 'codex-tmux');
  assert.equal(driverKind({ driver: 'adapter', cli: 'opencode' }), 'tui');
  assert.equal(driverKind({ driver: 'acp' }), 'acp');
  assert.equal(driverKind(undefined), undefined);
});
