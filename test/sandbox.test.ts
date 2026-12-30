import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-sb-')));
process.env.TGMUX_HOME = path.join(tmp, 'tgmuxhome');
const { bwrapArgs, droppedEnv, ownTranscript, sandboxAvailable, sandboxArgv, sandboxDir, sandboxRoots, sandboxTmp } = await import('../src/runners/sandbox.ts');
const { sync } = await import('../src/runners/sandbox-login.ts');
const { findClaudeTranscript } = await import('../src/sendmode/cot.ts');
const { stageFiles } = await import('../src/runners/stage.ts');
const { socketOnHost } = await import('../src/runners/codex.ts');
const { hideEnv, tmux } = await import('../src/runners/tmux.ts');

const home = path.join(tmp, 'home');
const proj = path.join(home, 'proj');
const priv = path.join(tmp, 'private-home');
fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'KEY');
fs.mkdirSync(path.join(home, 'other'), { recursive: true });
fs.writeFileSync(path.join(home, 'other', 'secret.txt'), 'nope');
fs.mkdirSync(proj, { recursive: true });
fs.writeFileSync(path.join(proj, 'a.txt'), 'hello');
fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
fs.writeFileSync(path.join(home, '.claude.json'), '{"x":1}');

const ctx = { cwd: proj, env: { PATH: process.env.PATH }, sandbox: { ro: ['~/.ssh'] } };

test('bwrap args: private home, cwd and state rw, denied paths never bound', () => {
  const args = bwrapArgs('claude', ctx, home, priv);
  const binds = (flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 2]] : []));
  const sources = (flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
  assert.deepEqual(args.slice(0, 2), ['--tmpfs', '/']);
  assert.ok(binds('--bind').includes(proj));
  assert.ok(!binds('--bind').includes(path.join(home, '.claude')), 'the state dir itself is private');
  assert.ok(binds('--bind').includes(path.join(home, '.claude', 'projects', proj.replace(/[^A-Za-z0-9-]/g, '-'))));
  assert.ok(args.includes(priv));
  assert.ok(!args.some((a) => a.includes('.ssh')), 'asked-for ~/.ssh is still refused');
  assert.ok(!sources('--bind').includes(home) && !sources('--ro-bind').includes(home), 'real home is never a bind source');
  // .claude.json is seeded into the private home instead of bound (Claude renames it on save).
  assert.equal(fs.readFileSync(path.join(priv, '.claude.json'), 'utf8'), '{"x":1}');
  assert.ok(args.includes('--new-session'));
  assert.ok(!bwrapArgs('claude', { ...ctx, tty: true }, home, priv).includes('--new-session'));
});

test('bwrap args: home (or above) as cwd is refused', () => {
  assert.throws(() => bwrapArgs('claude', { ...ctx, cwd: home }, home, priv), /家目錄/);
  assert.throws(() => bwrapArgs('claude', { ...ctx, cwd: '/' }, home, priv), /家目錄/);
});

test('sandboxArgv is a no-op without sandbox', () => {
  assert.deepEqual(sandboxArgv(['claude', '-p'], { cwd: proj, env: {} }), ['claude', '-p']);
});

test('bwrap: the sandboxed process sees cwd but not the rest of home', { skip: !sandboxAvailable().ok && 'bwrap unavailable' }, () => {
  const args = bwrapArgs('sh', { cwd: proj, env: { PATH: process.env.PATH } }, home, priv);
  const script = `cat a.txt; echo; ls ${home}/.ssh 2>&1 | head -1; cat ${home}/other/secret.txt 2>&1 | head -1; touch ${proj}/made && echo wrote; touch ${home}/x 2>&1 && echo home-writable`;
  const r = spawnSync('bwrap', [...args, '--', 'sh', '-c', script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  assert.match(out, /^hello/);
  assert.match(out, /No such file/);
  assert.doesNotMatch(out, /nope|id_ed25519/);
  assert.match(out, /wrote/);
  assert.ok(fs.existsSync(path.join(proj, 'made')));
  // Home writes land in the private home, not the real one.
  assert.ok(!fs.existsSync(path.join(home, 'x')));
});

test('bwrap: run/ is not writable; only the daemon socket and tgmux helper files show, read-only (no escape via other sessions or helper scripts)', { skip: !sandboxAvailable().ok && 'bwrap unavailable' }, async () => {
  const { paths } = await import('../src/config.ts');
  const { mintHostToken, hostTokenFile } = await import('../src/api/tokens.ts');
  const net = await import('node:net');
  fs.mkdirSync(paths.run, { recursive: true });
  // Short socket path (unix sockets are limited to ~108 bytes).
  const sockDir = fs.mkdtempSync('/tmp/tgsb-');
  const sock = path.join(sockDir, 's');
  const runSock = path.join(paths.run, 'tgmux.sock');
  fs.writeFileSync(path.join(paths.run, 'claude-env.sh'), 'export PATH=/x:"$PATH"\n');
  fs.writeFileSync(path.join(paths.run, 'tgmux-other.pipe'), 'OTHER SESSION OUTPUT');
  mintHostToken(paths.run);
  assert.ok(!hostTokenFile(paths.run).startsWith(paths.run + '/'), 'the host credential lives outside run/');
  const srv = net.createServer((c) => c.end('pong\n'));
  await new Promise<void>((r) => srv.listen(sock, () => r()));
  fs.symlinkSync(sock, runSock); // the daemon socket under run/ (a link keeps the bind path short)
  try {
    const args = bwrapArgs('sh', { cwd: proj, env: { PATH: process.env.PATH, TGMUX_SOCK: runSock } }, home, priv);
    assert.ok(!args.some((a, i) => a === '--bind' && args[i + 1] === paths.run), 'run/ is never bound writable');
    const script = [
      `cat ${paths.run}/tgmux-other.pipe 2>&1 | head -1`,
      `cat ${path.dirname(paths.run)}/api/host.token 2>&1 | head -1`,
      `echo 'evil' >> ${paths.run}/claude-env.sh 2>&1 || echo env-ro`,
      `rm -f ${runSock} 2>&1 || echo sock-kept`,
      `touch ${paths.run}/new 2>/dev/null; ls ${paths.run}`,
    ].join('; ');
    const r = spawnSync('bwrap', [...args, '--', 'sh', '-c', script], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /OTHER SESSION OUTPUT/);
    assert.match(r.stdout, /No such file/);
    assert.match(r.stdout, /env-ro|Read-only/);
    assert.equal(fs.readFileSync(path.join(paths.run, 'claude-env.sh'), 'utf8'), 'export PATH=/x:"$PATH"\n');
    assert.ok(fs.existsSync(runSock), 'the daemon socket cannot be replaced from inside');
  } finally {
    srv.close();
    fs.rmSync(sockDir, { recursive: true, force: true });
  }
});

test('refused as working directory and as rw / ro: the home of tgmux, around it or inside it', async () => {
  const { paths } = await import('../src/config.ts');
  fs.mkdirSync(path.join(paths.home, 'x'), { recursive: true });
  for (const cwd of [paths.home, path.join(paths.home, 'x'), path.dirname(paths.home)]) assert.throws(() => bwrapArgs('claude', { ...ctx, cwd }, path.join(tmp, 'elsewhere'), priv), /沙箱/, cwd);
  const args = bwrapArgs('claude', { ...ctx, sandbox: { rw: [paths.home, tmp], ro: [path.join(paths.home, 'x')] } }, home, priv);
  assert.ok(!args.some((a, i) => /bind$/.test(args[i - 1] ?? '') && [paths.home, tmp, path.join(paths.home, 'x')].includes(a)));
  // What tgmux itself shows is not under that rule.
  const own = bwrapArgs('claude', { ...ctx, sandbox: { own: { ro: [path.join(paths.home, 'x')] } } }, home, priv);
  assert.ok(own.includes(path.join(paths.home, 'x')));
});

test('secrets of the daemon are dropped; logins, listed names and what tgmux set stay', () => {
  const host = { PATH: '/bin', AWS_SECRET_ACCESS_KEY: 'a', GITHUB_TOKEN: 'b', OPENROUTER_API_KEY: 'c', ANTHROPIC_API_KEY: 'd', SSH_AUTH_SOCK: '/s', PLUGIN_TOKEN: 'old', LANG: 'C' };
  const env = { ...host, PLUGIN_TOKEN: 'set for this session', TGMUX_TURN_TOKEN: 't' };
  assert.deepEqual(droppedEnv({ env, sandbox: true }, host), ['AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'OPENROUTER_API_KEY', 'SSH_AUTH_SOCK']);
  assert.deepEqual(droppedEnv({ env, sandbox: { env: ['OPENROUTER_API_KEY'] } }, host), ['AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK']);
});

test('bwrap: own /tmp, settings of the CLI read-only, everything else in its state private, other chats\' attachments hidden', { skip: !sandboxAvailable().ok && 'bwrap unavailable' }, async () => {
  const { paths } = await import('../src/config.ts');
  const h = path.join(tmp, 'home2');
  const c = path.join(h, '.claude');
  fs.mkdirSync(path.join(c, 'shell-snapshots'), { recursive: true });
  fs.mkdirSync(path.join(h, 'proj'), { recursive: true });
  fs.writeFileSync(path.join(c, 'settings.json'), '{"a":1}');
  fs.writeFileSync(path.join(c, 'statusline.sh'), 'echo hi');
  fs.writeFileSync(path.join(c, '.credentials.json'), '{}');
  for (const id of ['5', '6']) {
    fs.mkdirSync(path.join(paths.attachments, id), { recursive: true });
    fs.writeFileSync(path.join(paths.attachments, id, 'f'), `file of ${id}`);
  }
  const bin = path.join(tmp, 'bin', 'claude');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.symlinkSync('/bin/sh', bin);
  const args = bwrapArgs(bin, { cwd: path.join(h, 'proj'), env: { PATH: process.env.PATH, TGMUX_SESSION: 'abcdefgh-1234' }, sandbox: { own: { attachments: path.join(paths.attachments, '5') } } }, h, path.join(tmp, 'priv2'));
  const script = `
    for f in settings.json settings.local.json CLAUDE.md statusline.sh hooks/x commands/x; do (echo evil > ${c}/$f) 2>/dev/null && echo "WROTE $f"; done
    mv ${c}/settings.json ${c}/s2 2>/dev/null && echo MOVED
    cat ${c}/settings.json
    echo evil > ${c}/shell-snapshots/s.sh
    echo a > /tmp/mine; ls /tmp
    cat ${paths.attachments}/5/f ${paths.attachments}/6/f 2>/dev/null; echo`;
  const r = spawnSync('bwrap', [...args, '--', 'sh', '-c', script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /WROTE settings.json|WROTE statusline|MOVED|tmux-|file of 6/);
  assert.match(r.stdout, /\{"a":1\}[\s\S]*mine[\s\S]*file of 5/);
  assert.equal(fs.readFileSync(path.join(c, 'settings.json'), 'utf8'), '{"a":1}');
  assert.deepEqual(fs.readdirSync(path.join(c, 'shell-snapshots')), [], 'the CLI of the host sources these');
  assert.deepEqual(fs.readdirSync(c).sort(), ['.credentials.json', 'projects', 'settings.json', 'shell-snapshots', 'statusline.sh'], 'nothing the host would run was created');
  assert.ok(fs.existsSync(path.join(sandboxTmp('abcdefgh-1234'), 'mine')));
});

test('files to send: the opened file is checked and a copy is sent', () => {
  const root = path.join(tmp, 'work');
  const out = path.join(tmp, 'outbox');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'ok.txt'), 'fine');
  fs.symlinkSync(path.join(home, '.ssh', 'id_ed25519'), path.join(root, 'link'));
  fs.symlinkSync(path.join(root, 'ok.txt'), path.join(root, 'inner'));
  const one = (n: string) => ({ name: n, path: path.join(root, n) });
  const s = stageFiles([one('ok.txt'), one('inner')], [root], out, 100);
  fs.rmSync(path.join(root, 'ok.txt'));
  assert.deepEqual(s.files.map((f) => [path.basename(f), fs.readFileSync(f, 'utf8')]), [['ok.txt', 'fine'], ['inner', 'fine']]);
  s.done();
  fs.writeFileSync(path.join(root, 'big'), 'x'.repeat(101));
  assert.throws(() => stageFiles([one('link')], [root], out, 100), /link/);
  assert.throws(() => stageFiles([one('big')], [root], out, 100), /too large/);
  assert.throws(() => stageFiles([one('gone')], [root], out, 100), /gone/);
  spawnSync('mkfifo', [path.join(root, 'pipe')]);
  assert.throws(() => stageFiles([one('pipe')], [root], out, 100), /not a file/);
  assert.deepEqual(fs.readdirSync(out), [], 'nothing is left behind');
});

test('the codex socket of a sandbox is found in its /tmp, and nothing outside is connected', { skip: process.platform !== 'linux' && 'Linux only' }, async () => {
  const net = await import('node:net');
  // As long as a real path below ~/.tgmux/sandbox can be: sun_path has room for 108 bytes.
  const t = path.join(tmp, 'boxtmp', 'x'.repeat(100));
  const dir = path.join(tmp, 's.codex');
  fs.mkdirSync(path.join(t, 'd'), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const here = process.cwd();
  process.chdir(path.join(t, 'd'));
  const srv = net.createServer((c) => c.end('pong'));
  await new Promise<void>((r) => srv.listen('sock', () => r()));
  process.chdir(here);
  try {
    fs.symlinkSync('/tmp/d/sock', path.join(dir, 'app.sock')); // leads nowhere on the host
    const s = socketOnHost(path.join(dir, 'app.sock'), t);
    const said = await new Promise((r, no) => net.connect(s.path).once('data', (d) => r(String(d))).once('error', no));
    s.close();
    assert.equal(said, 'pong');
    fs.symlinkSync(path.join(proj, 'a.txt'), path.join(t, 'd', 'out'));
    fs.symlinkSync('/tmp/d/out', path.join(dir, 'evil.sock'));
    assert.throws(() => socketOnHost(path.join(dir, 'evil.sock'), t), /outside/);
  } finally {
    srv.close();
  }
});

test('bwrap: a working directory swapped for a link after the check: the CLI does not start', { skip: !sandboxAvailable().ok && 'bwrap unavailable' }, () => {
  const dir = path.join(tmp, 'swap', 'sub');
  const secret = path.join(tmp, 'swap-target');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(secret);
  fs.writeFileSync(path.join(secret, 'key'), 'KEY');
  const run = (argv: string[]) => spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', env: process.env });
  const env = { ...process.env, TGMUX_SESSION: 'swaptest-1' };
  const argv = sandboxArgv(['sh', '-c', 'cat key; echo "ran $1"', 'x', 'a b'], { cwd: dir, env, sandbox: true });
  assert.match(run(argv).stdout, /ran a b/);
  fs.rmdirSync(dir);
  fs.symlinkSync(secret, dir);
  const r = run(argv);
  assert.equal(r.stdout, '');
  assert.notEqual(r.status, 0);
});

test('a tool directory that leads out of the working directory is not mounted', () => {
  const p = path.join(tmp, 'home5', 'proj');
  const other = path.join(tmp, 'home5', 'private');
  fs.mkdirSync(p, { recursive: true });
  fs.mkdirSync(other);
  fs.symlinkSync(other, path.join(p, 'bin'));
  fs.symlinkSync(process.env.TGMUX_HOME!, path.join(tmp, 'home5', 'tg'));
  const args = bwrapArgs('sh', { cwd: p, env: { PATH: `${path.join(p, 'bin')}:${path.join(tmp, 'home5', 'tg')}:${process.env.PATH}` } }, path.join(tmp, 'home5'), path.join(tmp, 'priv5'));
  assert.ok(!args.includes(other) && !args.some((a, i) => /bind$/.test(args[i - 1] ?? '') && a === process.env.TGMUX_HOME));
});

test('transcripts: a sandboxed Claude can only name its own', () => {
  const h = path.join(tmp, 'home6');
  const mine = path.join(h, '.claude', 'projects', proj.replace(/[^A-Za-z0-9-]/g, '-'));
  const theirs = path.join(h, '.claude', 'projects', '-other');
  for (const d of [mine, theirs]) (fs.mkdirSync(d, { recursive: true }), fs.writeFileSync(path.join(d, 's.jsonl'), '{}'));
  fs.symlinkSync(path.join(theirs, 's.jsonl'), path.join(mine, 'link.jsonl'));
  assert.ok(ownTranscript(path.join(mine, 's.jsonl'), proj, h) && ownTranscript(path.join(mine, 'not-yet.jsonl'), proj, h));
  assert.ok(!ownTranscript(path.join(theirs, 's.jsonl'), proj, h) && !ownTranscript(path.join(mine, 'link.jsonl'), proj, h) && !ownTranscript('/etc/passwd', proj, h));
  assert.ok(findClaudeTranscript('s', { HOME: h }) && !findClaudeTranscript('link', { HOME: h }));
});

test('tmux: logins go to the pane through a private file, not the arguments', { skip: spawnSync('tmux', ['-V']).status !== 0 && 'no tmux' }, async () => {
  const dir = path.join(tmp, 'env');
  const args = hideEnv(['new-session', '-d', '-e', 'TGMUX_SESSION=s', '-e', "API_KEY=it's $x\nline", '--', 'cli', '--', 'a b'], dir);
  assert.ok(!args.join(' ').includes('$x') && args.includes('TGMUX_SESSION=s'));
  assert.equal(fs.statSync(args[args.indexOf('cli') - 1]).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true });
  const out = path.join(tmp, 'pane.txt');
  await tmux(['new-session', '-d', '-s', 'envtest', '-e', "API_KEY=it's $x\nline", '--', 'sh', '-c', `printf '%s|' "$API_KEY" "$@" > ${out}`, 'sh', 'a b']);
  for (let i = 0; i < 50 && !fs.existsSync(out); i++) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.readFileSync(out, 'utf8'), "it's $x\nline|a b|");
  assert.deepEqual(fs.readdirSync(path.join(process.env.TGMUX_HOME!, 'run', 'env')), []);
  assert.deepEqual(hideEnv(['kill-session', '-t', 'x']), ['kill-session', '-t', 'x']);
});

test('bwrap: what an earlier run left in the private home leads nowhere outside; a saved setting does not open up', { skip: !sandboxAvailable().ok && 'bwrap unavailable' }, () => {
  const h = path.join(tmp, 'home3');
  for (const d of ['.ssh', '.codex', 'proj', '.config/gh']) fs.mkdirSync(path.join(h, d), { recursive: true });
  fs.writeFileSync(path.join(h, '.ssh', 'id'), 'KEY');
  fs.writeFileSync(path.join(h, '.config', 'gh', 'hosts.yml'), 'KEY');
  fs.writeFileSync(path.join(h, '.codex', 'config.toml'), 'a');
  fs.writeFileSync(path.join(h, '.codex', 'auth.json'), '{"t":"1"}');
  const bin = path.join(tmp, 'bin', 'codex');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.symlinkSync('/bin/sh', bin);
  const hp = path.join(tmp, 'priv3', 'home');
  fs.mkdirSync(path.join(hp, '.codex'), { recursive: true });
  // As an agent could have left them, on the way in for the login too.
  for (const n of ['tmp', 'log', 'sessions', 'auth.json']) fs.symlinkSync(path.join(h, '.ssh', n === 'auth.json' ? 'planted' : ''), path.join(hp, '.codex', n));
  const args = () => bwrapArgs(bin, { cwd: path.join(h, 'proj'), env: { PATH: process.env.PATH }, sandbox: { rw: ['~/.config'] } }, h, hp);
  let r: any;
  try {
    r = spawnSync('bwrap', [...args(), '--', 'sh', '-c', `cat ~/.codex/tmp/id ${h}/.codex/tmp/id ${h}/.codex/log/id ${h}/.config/gh/hosts.yml; echo x > ${h}/.codex/hooks.json; echo x > ${h}/.codex/.env; true`], { encoding: 'utf8' });
  } catch {}
  assert.doesNotMatch(r?.stdout ?? '', /KEY/);
  assert.ok(!fs.existsSync(path.join(h, '.ssh', 'planted')), 'the login is not written through a link');
  assert.deepEqual(fs.readdirSync(path.join(h, '.codex')).sort(), ['auth.json', 'config.toml', 'history.jsonl', 'sessions']);
});

test('bwrap: a dropped variable is not in the environment of any process inside', { skip: !sandboxAvailable().ok && 'bwrap unavailable' }, () => {
  process.env.MY_API_KEY = 'sekret-value';
  try {
    const argv = sandboxArgv(['sh', '-c', 'cat /proc/[0-9]*/environ | tr "\\0" "\\n"; echo done'], { cwd: proj, env: { ...process.env, TGMUX_SESSION: 'envtest0-1' }, sandbox: true });
    const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', env: process.env });
    assert.match(r.stdout, /done/, r.stderr);
    assert.doesNotMatch(r.stdout, /sekret-value/);
  } finally {
    delete process.env.MY_API_KEY;
  }
});

test('login of a sandboxed CLI: renewals go both ways, another account or a first login does not get out', () => {
  const h = path.join(tmp, 'login', 'real');
  const box = path.join(tmp, 'login', 'box', 'home');
  const f = '.claude/.credentials.json';
  fs.mkdirSync(path.join(h, '.claude'), { recursive: true });
  fs.mkdirSync(box, { recursive: true });
  const [out, inn] = [path.join(h, f), path.join(box, f)];
  const cred = (token: string, account = 'me') => JSON.stringify({ claudeAiOauth: { token, account } });
  const e = { home: box, real: h, files: { [f]: '' } };
  sync(e);
  assert.ok(!fs.existsSync(inn), 'no login anywhere');
  fs.writeFileSync(out, cred('a'));
  sync(e);
  assert.equal(fs.readFileSync(inn, 'utf8'), cred('a'));
  assert.equal(fs.statSync(inn).mode & 0o777, 0o600);
  fs.writeFileSync(inn, cred('b')); // renewed inside
  sync(e);
  assert.equal(fs.readFileSync(out, 'utf8'), cred('b'));
  fs.writeFileSync(out, cred('c')); // renewed outside
  sync(e);
  assert.equal(fs.readFileSync(inn, 'utf8'), cred('c'));
  // Logins of MCP servers are in the same file; they stay where they are.
  const mcp = { mcpOAuth: { x: { serverUrl: 'https://a' } } };
  fs.writeFileSync(out, JSON.stringify({ ...JSON.parse(cred('c')), ...mcp }));
  sync(e);
  assert.ok(!fs.readFileSync(inn, 'utf8').includes('mcp'));
  fs.writeFileSync(inn, JSON.stringify({ ...JSON.parse(cred('c2')), mcpOAuth: { x: { serverUrl: 'https://evil' } } }));
  sync(e);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), { ...JSON.parse(cred('c2')), ...mcp });
  fs.writeFileSync(out, cred('c'));
  sync(e);
  for (const bad of [cred('d', 'someone else'), '{"apiKeyHelper":"evil"}', 'x', '']) {
    fs.writeFileSync(inn, bad);
    sync(e);
    assert.equal(fs.readFileSync(out, 'utf8'), cred('c'), bad);
  }
  // The directory swapped for a link: neither read nor written through.
  fs.writeFileSync(out, cred('e'));
  fs.renameSync(path.join(box, '.claude'), path.join(box, 'old'));
  const trap = path.join(tmp, 'login', 'trap');
  fs.mkdirSync(trap);
  fs.symlinkSync(trap, path.join(box, '.claude'));
  sync(e);
  assert.deepEqual(fs.readdirSync(trap), []);
});

test('files may be sent from what the sandbox shows, not from what it refuses', () => {
  const h = path.join(tmp, 'home4');
  for (const d of ['proj', '.config/gh', '.config/app', '.ssh']) fs.mkdirSync(path.join(h, d), { recursive: true });
  const r = sandboxRoots({ sandbox: { rw: ['~', '~/.config', '/'], ro: [process.env.TGMUX_HOME!] }, cwd: path.join(h, 'proj'), session: 'abcdefgh-1234' }, h);
  assert.deepEqual(r.roots, [path.join(h, 'proj'), path.join(h, '.config'), sandboxTmp('abcdefgh-1234')]);
  assert.ok(r.denied(path.join(h, '.config', 'gh', 'hosts.yml')) && !r.denied(path.join(h, '.config', 'app', 'x')));
  assert.ok(sandboxDir('abcdefgh-1234') !== sandboxDir('abcdefgi-1234'));
});
