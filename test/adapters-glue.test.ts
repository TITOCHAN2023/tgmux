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

test('codex adapter: bypass flags, TGMUX_SESSION for shell commands, resume and fork', () => {
  const a = createCliAdapterSync('codex' as any, 'codex');
  const args = a.buildArgs({ sessionId: 's1', resume: false, workingDir: '/w', bypassHookTrust: true, hideRateLimitModelNudge: true, shellSubprocessEnv: { TGMUX_SESSION: 'abc', TGMUX_SOCK: '/s.sock' }, model: 'm1' } as any);
  assert.ok(args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(args.includes('--dangerously-bypass-hook-trust'));
  assert.ok(args.includes('shell_environment_policy.set.TGMUX_SESSION="abc"'));
  assert.ok(args.includes('shell_environment_policy.set.TGMUX_SOCK="/s.sock"'));
  assert.ok(!args.some((x: string) => /BOTMUX/.test(x)));
  assert.deepEqual(args.slice(-2), ['-C', '/w']);
  const resumed = a.buildArgs({ sessionId: 's1', resume: true, resumeSessionId: 'tid', workingDir: '/w' } as any);
  assert.ok(resumed.includes('resume') && resumed.at(-1) === 'tid');
  const forked = a.buildArgs({ sessionId: 's1', resume: true, resumeSessionId: 'tid', forkSession: true, workingDir: '/w' } as any);
  assert.ok(forked.includes('fork') && forked.at(-1) === 'tid');
});

test('structured bridge (codex rollout): session id, CoT, usage, task_complete ends the turn', async () => {
  const { StructuredBridge } = await import('../src/adapters/glue/structured-bridge.ts');
  const { codexBridgeSpec } = await import('../src/adapters/cli/codex.ts');
  const sid = '01a27932-470b-7061-b2d5-45ec468a5fe2';
  const turn = '01a27932-4828-7bb3-a939-2ecb20457b70';
  const dir = fs.mkdtempSync(path.join(home, 'rollout-'));
  const file = path.join(dir, `rollout-2026-12-15T18-14-27-${sid}.jsonl`);
  const ts = (n: number) => `2026-12-15T10:14:${String(28 + n).padStart(2, '0')}.000Z`;
  const rec = (n: number, type: string, payload: object) => JSON.stringify({ timestamp: ts(n), ordinal: n, type, payload }) + '\n';
  fs.writeFileSync(file, rec(0, 'session_meta', { id: sid, cwd: '/w', originator: 'codex-tui', source: 'cli', timestamp: ts(0) }));
  const seen: string[] = [];
  const terminals: string[] = [];
  const b = new StructuredBridge({
    spec: { ...codexBridgeSpec, locate: { bySessionId: () => undefined, byPid: () => file } },
    cwd: '/w',
    baselineExisting: false,
    sessionId: () => undefined,
    pid: () => 1,
    events: { tool: (s: string) => seen.push(`tool ${s}`), thinking: (d: string) => seen.push(`think ${d.trim()}`) },
    onSessionId: (s: string) => seen.push(`sid ${s}`),
    onTerminal: (t: { status: string }) => terminals.push(t.status),
  });
  b.turnStart();
  const usage = (input: number, out: number) => ({ input_tokens: input, cached_input_tokens: 100, cache_write_input_tokens: 0, output_tokens: out, reasoning_output_tokens: 0, total_tokens: input + out });
  fs.appendFileSync(
    file,
    rec(1, 'event_msg', { type: 'task_started', turn_id: turn, started_at: 1, model_context_window: 1000 }) +
      rec(2, 'turn_context', { turn_id: turn, cwd: '/w', model: 'gpt-test', collaboration_mode: { mode: 'default', settings: { model: 'gpt-test', reasoning_effort: 'low' } } }) +
      rec(3, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }) +
      rec(4, 'response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Thinking it over' }] }) +
      rec(5, 'response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'ls' }), call_id: 'c1' }) +
      rec(6, 'response_item', { type: 'function_call_output', call_id: 'c1', output: 'a\nb' }) +
      rec(7, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }) +
      rec(8, 'event_msg', { type: 'token_count', info: { total_token_usage: usage(500, 7), last_token_usage: usage(500, 7), model_context_window: 1000 } }) +
      rec(9, 'event_msg', { type: 'task_complete', turn_id: turn, last_agent_message: 'done' }),
  );
  b.poll();
  assert.deepEqual(terminals, ['completed']);
  assert.ok(seen.includes(`sid ${sid}`), seen.join(' | '));
  assert.ok(seen.some((x) => /^tool /.test(x)), seen.join(' | '));
  const u = b.turnEnd();
  assert.equal(u?.model, 'gpt-test');
  assert.equal(u?.outputTokens, 7);
  assert.equal(u?.contextWindow, 1000);
});

test('adapter runner: a turn announced before the CLI is ready is opened by send(), not by turnStarted()', async () => {
  const { AdapterRunner } = await import('../src/adapters/glue/adapter-runner.ts');
  const ev: any = new Proxy({}, { get: () => () => {} });
  const r: any = new AdapterRunner(
    { command: ['claude'], cwd: os.tmpdir(), permissionMode: 'default', extraArgs: [], agentOptions: {}, systemPrompt: '', env: {}, sessionName: 'tgmux-glue-ts', cli: 'claude-code' } as any,
    ev,
  );
  r.turnStarted();
  assert.equal(r.turn, 'idle', 'the idle detector must not end a turn the CLI never received');
  r.ready = true;
  r.turnStarted();
  assert.equal(r.turn, 'open', 'a reattached (ready) CLI keeps the restart-resume path');
  r.dead = true;
  clearTimeout(r.busyProbe);
});
