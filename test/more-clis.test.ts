/** The botmux CLIs beyond the built-in agents: detection, launch arguments and session ids. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-clis-'));
process.env.HOME = home;
process.env.TGMUX_HOME = path.join(home, '.tgmux');
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

const { knownAgents, KNOWN_AGENT_IDS } = await import('../src/known-agents.ts');
const { BUILTIN_AGENTS } = await import('../src/config.ts');
const { TGMUX_CLI_ADAPTERS } = await import('../src/adapters/glue/available.ts');
const { createCliAdapterSync, bridgeSpecFor, rawCliExecutable } = await import('../src/adapters/cli/registry.ts');
const { withTgmuxSystemPrompt } = await import('../src/adapters/cli/shared-hints.ts');

const bin = path.join(home, 'bin');
fs.mkdirSync(bin);
const install = (name: string) => fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n', { mode: 0o755 });

test('only the known CLIs on PATH are offered, plus the ones the config relies on', () => {
  assert.deepEqual(knownAgents(new Set(), bin), {});
  install('traex');
  install('mcode');
  const found = knownAgents(new Set(['zcode']), bin);
  assert.deepEqual(Object.keys(found).sort(), ['minimax', 'traex', 'zcode']);
  assert.deepEqual({ driver: found.traex.driver, cli: found.traex.cli, command: found.traex.command }, { driver: 'adapter', cli: 'traex', command: ['traex'] });
  assert.deepEqual({ driver: found.minimax.driver, command: found.minimax.command }, { driver: 'acp', command: ['mcode', 'acp'] });
  assert.match(found.traex.description!, /TRAE/);
});

test('known ids never shadow a built-in agent, and every adapter is reachable from one of the two lists', () => {
  assert.deepEqual(KNOWN_AGENT_IDS.filter((id) => id in BUILTIN_AGENTS), []);
  const all = knownAgents(new Set(KNOWN_AGENT_IDS), '');
  const clis = new Set([...Object.values(all), ...Object.values(BUILTIN_AGENTS)].map((a) => a.cli).filter(Boolean));
  assert.deepEqual(TGMUX_CLI_ADAPTERS.filter((c) => !clis.has(c)), []);
  for (const a of Object.values(all)) if (a.cli) assert.equal(a.command[0], a.cli === 'codem' ? 'codem' : rawCliExecutable(a.cli as any));
});

test('every adapter constructs, and its bridge matches the static table', () => {
  for (const id of TGMUX_CLI_ADAPTERS) {
    const a = createCliAdapterSync(id as any, `/opt/${id}`);
    assert.equal(a.id, id);
    if (!a.claudeDataDir) assert.equal(a.bridgeSpec, bridgeSpecFor(id), id);
  }
});

const SID = '01234567-89ab-4cde-8f01-23456789abcd';
const args = (id: string, o: Record<string, unknown> = {}) =>
  withTgmuxSystemPrompt('RULES', () => createCliAdapterSync(id as any, `/opt/${id}`).buildArgs({ sessionId: SID, resume: false, workingDir: home, ...o } as any));

test('CLIs that take tgmux’s session id get it on a fresh start and resume by it', () => {
  for (const id of ['seed', 'relay', 'genius', 'coco', 'codem', 'ebsd']) {
    assert.ok(args(id).includes(SID), `${id} fresh`);
    assert.ok(args(id, { resume: true, resumeSessionId: SID }).includes(SID), `${id} resume`);
  }
  // MTR derives its own id from tgmux's: the same one both times.
  const fresh = args('mtr');
  const again = args('mtr', { resume: true, resumeSessionId: SID });
  assert.equal(fresh[fresh.indexOf('--set-session') + 1], again[again.indexOf('--session') + 1]);
});

test('Claude Code forks get the rules as a system prompt', () => {
  for (const id of ['seed', 'relay', 'genius']) {
    const a = args(id);
    assert.equal(a[a.indexOf('--append-system-prompt') + 1], 'RULES', id);
  }
});

test('ask mode never passes a bypass flag', () => {
  const bypass = /yolo|dangerously|bypassPermissions|agentFull|always_allow/;
  for (const id of ['seed', 'relay', 'genius', 'aiden', 'coco', 'traex', 'codem', 'zcode', 'doubao'])
    assert.ok(!args(id, { disableCliBypass: true }).some((x) => bypass.test(x)), `${id}: ${args(id, { disableCliBypass: true }).join(' ')}`);
});

test('ZCode hooks: tgmux and botmux entries live side by side', async () => {
  const { installHook } = await import('../src/adapters/hook-installer.ts');
  const file = path.join(home, 'zcode.json');
  const theirs = { type: 'process', command: '/usr/bin/node', args: ['/opt/botmux/dist/cli.js', 'zcode-session-hook'] };
  fs.writeFileSync(file, JSON.stringify({ model: 'm', hooks: { events: { Stop: [{ hooks: [theirs] }] } } }));
  const hi = { ...createCliAdapterSync('zcode', '/opt/zcode').hookInstall!, configPath: file };
  installHook('zcode', hi, 'unused');
  installHook('zcode', hi, 'unused'); // idempotent
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  const stop = s.hooks.events.Stop.flatMap((g: any) => g.hooks);
  assert.equal(s.model, 'm');
  assert.deepEqual(stop[0], theirs);
  assert.deepEqual(stop.slice(1).map((h: any) => [path.basename(h.command), h.args]), [['tgmux', ['zcode-lifecycle-hook']]]);
});

test('ZCode in tmux: the lifecycle hook gives the native session id and confirms the submit', { timeout: 60_000 }, async (t) => {
  const { spawnSync } = await import('node:child_process');
  if (spawnSync('tmux', ['-V']).status !== 0) return t.skip('needs tmux');
  const { AdapterRunner } = await import('../src/adapters/glue/adapter-runner.ts');
  const repo = path.resolve(import.meta.dirname, '..');
  const native = 'sess_303c5971-88e9-4204-b396-d6309beb0aac';
  const fake = path.join(bin, 'fake-zcode.mjs');
  // A minimal ZCode: idle placeholder, one hook call per pasted prompt, then idle again.
  fs.writeFileSync(
    fake,
    `#!${process.execPath}
import { spawnSync } from 'node:child_process';
const hook = (o) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'zcode-lifecycle-hook'], { cwd: ${JSON.stringify(repo)}, input: JSON.stringify({ sessionId: '${native}', ...o }) });
process.stdin.setRawMode(true);
hook({ hookEventName: 'SessionStart' });
process.stdout.write('\\n│ Type a prompt\\n');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  if (!/\\r$/.test(buf)) return;
  const prompt = buf.replace(/\\x1b\\[20[01]~/g, '').replace(/\\r$/, '').replace(/\\r/g, '\\n');
  buf = '';
  hook({ hookEventName: 'UserPromptSubmit', prompt, turnId: 't1' });
  process.stdout.write('done\\n│ Type a prompt\\n');
});
`,
    { mode: 0o755 },
  );
  const inits: string[] = [];
  let end: any;
  const sessionName = `tgmux-zc-${process.pid}`;
  const runner = new AdapterRunner(
    { sessionName, cli: 'zcode', command: [fake], cwd: home, env: { ...process.env, TGMUX_HOME: process.env.TGMUX_HOME }, extraArgs: [], systemPrompt: 'RULES', permissionMode: 'default', agentOptions: {}, installHooks: false } as any,
    { init: (id: string) => inits.push(id), tool() {}, exit() {}, turnEnd: (e: any) => (end = e) } as any,
  );
  try {
    await runner.start();
    await runner.send('hello');
    assert.deepEqual(inits, [native]);
    for (let i = 0; i < 200 && !end; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(end?.ok, true);
  } finally {
    await runner.stop();
  }
});
