import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-sb-')));
process.env.TGMUX_HOME = path.join(tmp, 'tgmuxhome');
const { bwrapArgs, sandboxAvailable, sandboxArgv } = await import('../src/runners/sandbox.ts');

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
  assert.ok(binds('--bind').includes(path.join(home, '.claude')));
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
