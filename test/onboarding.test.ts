import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-onb-'));
process.env.TGMUX_HOME = home;
delete process.env.TGMUX_BOT_TOKEN;
const S = await import('../src/service.ts');
const D = await import('../src/doctor.ts');
const U = await import('../src/setup.ts');
const { paths, loadConfig, loadToken } = await import('../src/config.ts');

const FAKE = '123456789:AAFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00';

test('cron entry is added/replaced/removed without touching other lines', () => {
  const marker = S.cronMarker('/h/.tgmux');
  const line = S.cronLine({ home: '/h/.tgmux', node: '/usr/bin/node', runSh: "/opt/it's/run.sh" });
  assert.ok(line.endsWith(marker));
  assert.match(line, /'\/opt\/it'\\''s\/run\.sh'/);
  const other = '*/5 * * * * /other/run.sh\n';
  const once = S.cronWith(other, line, marker);
  assert.equal(once, other + line + '\n');
  assert.equal(S.cronWith(once, line, marker), once); // idempotent
  assert.equal(S.cronWithout(once, marker), other);
  assert.equal(S.cronWithout(line + '\n', marker), '');
});

test('systemd unit has env file, PATH, log and restart policy', () => {
  const u = S.renderUnit({ node: '/n/node', cli: '/r/dist/cli.js', home: '/h/x y', pathEnv: '/bin', log: '/h/l.log', sock: '/tmp/a.sock' });
  assert.match(u, /^Environment="TGMUX_HOME=\/h\/x y"$/m);
  assert.match(u, /^Environment=TGMUX_SOCK=\/tmp\/a\.sock$/m);
  assert.match(u, /^EnvironmentFile=-\/h\/x y\/env$/m);
  assert.match(u, /^ExecStart=\/n\/node \/r\/dist\/cli\.js start$/m);
  assert.match(u, /^Restart=on-failure$/m);
  assert.match(u, /^StandardOutput=append:\/h\/l\.log$/m);
});

test('unit name is per TGMUX_HOME unless default', () => {
  assert.equal(S.unitName(path.join(os.homedir(), '.tgmux')), 'tgmux.service');
  assert.match(S.unitName('/somewhere/else'), /^tgmux-[0-9a-f]{8}\.service$/);
});

test('doctor helpers', () => {
  assert.equal(D.checkNode('18.19.0').status, 'fail');
  assert.equal(D.checkNode('20.1.0').status, 'ok');
  assert.equal(D.parseTmuxVersion('tmux 3.5a'), 3.5);
  assert.equal(D.parseTmuxVersion('tmux next-3.6'), 3.6);
  assert.equal(D.checkSocketPath('/tmp/' + 'x'.repeat(120)).status, 'fail');
  assert.equal(D.checkSocketPath('/tmp/a.sock').status, 'ok');
  const f = path.join(home, 'perm');
  fs.writeFileSync(f, 'x', { mode: 0o644 });
  fs.chmodSync(f, 0o644);
  const c = D.checkPrivate(f, 'file')!;
  assert.equal(c.status, 'fail');
  assert.match(c.hint!, /chmod 600/);
  fs.chmodSync(f, 0o600);
  assert.equal(D.checkPrivate(f, 'file')!.status, 'ok');
  assert.equal(D.checkPrivate(path.join(home, 'nope'), 'file'), undefined);
  assert.match(D.formatCheck({ status: 'fail', title: 't', detail: 'd', hint: 'h' }), /^✗ t：d\n    → h$/);
});

test('setup arg parsing', () => {
  const f = U.parseSetupArgs(['-y', '--agent', 'codex', '--allowed-users', '1, 2', '--no-pair']);
  assert.equal(f.nonInteractive, true);
  assert.equal(f.agent, 'codex');
  assert.deepEqual(f.allowedUsers, [1, 2]);
  assert.equal(f.pair, false);
  assert.throws(() => U.parseSetupArgs(['--bogus']));
  assert.throws(() => U.parseSetupArgs(['--allowed-users', 'abc']));
  assert.throws(() => U.parseSetupArgs(['--agent']));
});

test('non-interactive setup stores token via storeBotToken, writes config 0600, keeps unknown fields', async () => {
  fs.writeFileSync(paths.config, JSON.stringify({ custom: true, defaultCwd: '~' }), { mode: 0o644 });
  let checked = '';
  const deps = { checkToken: async (t: string) => ((checked = t), { ok: true as const, id: 1, username: 'fake_bot' }), startDaemon: async () => 0 };
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-cwd-'));
  const code = await U.runSetup(['-y', '--token', FAKE, '--agent', 'codex', '--cwd', cwd, '--permission-mode', 'plan', '--allowed-users', '42'], deps);
  assert.equal(code, 0);
  assert.equal(checked, FAKE);
  assert.equal(loadToken(), FAKE);
  const raw = JSON.parse(fs.readFileSync(paths.config, 'utf8'));
  assert.equal(raw.custom, true);
  assert.equal(raw.defaultAgent, 'codex');
  assert.equal(raw.permissionMode, 'plan');
  assert.deepEqual(raw.allowedUsers, [42]);
  assert.deepEqual(raw.admins, [42]);
  assert.equal(fs.statSync(paths.config).mode & 0o777, 0o600);
  assert.equal(loadConfig().defaultCwd, cwd);
});

test('non-interactive setup rejects bad input before writing', async () => {
  const deps = { checkToken: async () => ({ ok: false as const, kind: 'unauthorized' as const, error: '401 Unauthorized' }), startDaemon: async () => 0 };
  assert.equal(await U.runSetup(['-y', '--token', 'nope'], deps), 1);
  assert.equal(await U.runSetup(['-y', '--token', FAKE.replace('AAF', 'BBF')], deps), 1);
  assert.equal(loadToken(), FAKE); // unchanged
  const ok = { checkToken: async () => ({ ok: true as const, id: 1, username: 'b' }), startDaemon: async () => 0 };
  assert.equal(await U.runSetup(['-y', '--keep-token', '--agent', 'nonexistent'], ok), 1);
  assert.equal(await U.runSetup(['-y', '--keep-token', '--cwd', '/definitely/not/here'], ok), 1);
  assert.equal(await U.runSetup(['-y', '--keep-token', '--permission-mode', 'yolo'], ok), 1);
});

test('pickDefaultAgent prefers an installed agent', () => {
  const cfg = loadConfig();
  const rows = [
    { id: 'claude', cmd: 'claude', installed: false },
    { id: 'codex', cmd: 'codex', installed: true },
  ];
  assert.equal(U.pickDefaultAgent({ ...cfg, defaultAgent: 'claude' }, rows), 'codex');
  assert.equal(U.pickDefaultAgent({ ...cfg, defaultAgent: 'codex' }, rows), 'codex');
});

test('i18n: doctor, setup and config validation speak English under en', async () => {
  const { withLocale } = await import('../src/i18n/index.ts');
  const CW = await import('../src/config-writer.ts');
  const cjk = /[一-鿿]/;
  withLocale('en', () => {
    const old = D.formatCheck(D.checkNode('18.0.0'));
    assert.equal(old, '✗ Node.js: v18.0.0 (20 or later required)\n    → Upgrade Node.js, e.g. nvm install 20');
    const sock = D.formatCheck(D.checkSocketPath('/tmp/' + 'x'.repeat(120)));
    assert.match(sock, /^✗ IPC socket path: 125 bytes, over the unix socket limit/);
    assert.doesNotMatch(D.formatCheck(D.privacyCheck('bot', false)), cjk);
    assert.doesNotMatch(U.setupHelp(), cjk);
    assert.match(U.setupHelp(), /--locale <en\|zh-TW\|auto>/);
    assert.doesNotMatch(U.PERMISSION_MODES.map((m) => m.desc).join('\n'), cjk);
    assert.throws(() => U.parseSetupArgs(['--bogus']), /^Error: Unknown option: --bogus/);
    const field = CW.fieldOf('idleMinutes')!.field;
    assert.equal(field.label, 'Stop an idle CLI after (minutes)');
    assert.throws(() => CW.normalizeValue(field, 0, {}), /Stop an idle CLI after \(minutes\): minimum 1/);
    const schema = CW.configSchema({});
    for (const f of schema.fields.filter((x) => !x.path.startsWith('d2test'))) assert.doesNotMatch(`${f.group} ${f.label} ${f.help ?? ''}`, cjk, f.path);
    assert.ok(schema.fields.some((f) => f.path === 'locale') && schema.fields.some((f) => f.path === 'bots.*.locale'));
  });
  // zh-TW stays as it was.
  assert.equal(D.formatCheck(D.checkNode('18.0.0')), '✗ Node.js：v18.0.0（需要 20 以上）\n    → 升級 Node.js，例如用 nvm install 20');
  assert.equal(CW.fieldOf('idleMinutes')!.field.label, '閒置多久停止 CLI（分鐘）');
  assert.deepEqual(U.parseSetupArgs(['-y', '--locale', 'auto']).locale, 'auto');
  assert.throws(() => U.parseSetupArgs(['--locale', 'fr']));
});

test('env file: adds PATH and proxy once, keeps existing lines, mode 600, sh/systemd-safe quoting', () => {
  const file = path.join(home, 'env-test');
  fs.writeFileSync(file, 'HTTPS_PROXY=http://kept:1\n', { mode: 0o644 });
  const added = S.ensureEnvFile({ PATH: `/usr/bin:/definitely/missing:${home}`, HTTPS_PROXY: 'http://new:2', TGMUX_PROXY: 'socks5://a b' }, file);
  assert.deepEqual(added, ['PATH', 'TGMUX_PROXY']);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^HTTPS_PROXY=http:\/\/kept:1$/m);
  assert.match(text, new RegExp(`^PATH=/usr/bin:${home}$`, 'm'));
  assert.match(text, /^TGMUX_PROXY='socks5:\/\/a b'$/m);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(S.ensureEnvFile({ PATH: '/bin', HTTPS_PROXY: 'x' }, file), []); // idempotent
  assert.equal(S.envLine('X', "it's"), undefined);
});

test('setup: --service installs the service, the pairing code comes last and names the bot', async () => {
  fs.rmSync(paths.config, { force: true });
  const calls: string[] = [];
  const out: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void out.push(a.join(' '));
  try {
    const deps = { checkToken: async () => ({ ok: true as const, id: 1, username: 'fake_bot' }), startDaemon: async () => (calls.push('start'), 0), serviceInstall: () => (calls.push('service'), 0) };
    assert.equal(await U.runSetup(['-y', '--token', FAKE, '--service', '--start'], deps), 0);
  } finally {
    console.log = log;
  }
  assert.deepEqual(calls, ['service', 'start']);
  assert.match(out.at(-1)!, /@fake_bot \(https:\/\/t\.me\/fake_bot\).*\/pair [A-Z0-9]{4}-[A-Z0-9]{4}$/);
});

test('update plan: git checkout pulls, reinstalls and builds; keeps optional deps that are present', async () => {
  const { updatePlan } = await import('../src/update.ts');
  const plan = updatePlan('/r', (p) => p === '/r/.git');
  assert.deepEqual(plan.map((c) => c.slice(0, 4).join(' ')), ['git -C /r pull', 'npm --prefix /r ci', 'npm --prefix /r run']);
  assert.ok(plan[1].includes('--omit=optional'));
  assert.ok(!updatePlan('/r', (p) => p === '/r/.git' || p === '/r/node_modules/@napi-rs/canvas')[1].includes('--omit=optional'));
  assert.deepEqual(updatePlan('/g', () => false), [['npm', 'install', '-g', 'github:TITOCHAN2023/tgmux']]);
});
