/**
 * Plugins: manifest validation, install (dir / link / tarball), scopes and dependencies, per-session
 * materialisation (Claude --plugin-dir / --mcp-config, prompt for other CLIs, sandbox paths, tmux
 * pane env), host-service supervision (scrubbed env, restart with backoff, stop), slash commands
 * through the fake Bot API (menu + reply), dashboard routes.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-plg-'));
process.env.TGMUX_HOME = home;
const { paths } = await import('../src/config.ts');
const { readManifest, ManifestError } = await import('../src/plugins/manifest.ts');
const { PluginRegistry } = await import('../src/plugins/registry.ts');
const { sessionExtension, pluginSkillText } = await import('../src/plugins/session.ts');
const { ServiceSupervisor } = await import('../src/plugins/supervisor.ts');
const { makePluginWiring } = await import('../src/plugins/wiring.ts');
const { routes } = await import('../src/dashboard/routes.ts');
const { tmuxEnvFlags } = await import('../src/env.ts');
const { sessionSandbox } = await import('../src/extension.ts');

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const p = (s.address() as any).port;
  await new Promise((r) => s.close(r));
  return p;
}

async function until(cond: () => boolean | Promise<boolean>, ms = 8000) {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const SERVICE_JS = `
const http = require('node:http');
const fs = require('node:fs');
fs.writeFileSync(process.env.TGMUX_PLUGIN_HOME + '/env.json', JSON.stringify(process.env));
if (process.env.CRASH === '1') process.exit(3);
http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', () => {
    if (req.headers.authorization !== 'Bearer ' + process.env.TGMUX_PLUGIN_TOKEN) return res.writeHead(401).end();
    const j = JSON.parse(b);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ schemaVersion: 1, reply: { text: 'hello ' + j.args + ' op=' + j.privileges.canOperate + ' <b>' } }));
  });
}).listen(Number(process.env.PORT), '127.0.0.1');
`;

/** Write a plugin package. */
function mkPlugin(dir: string, o: { id: string; version?: string; port?: number; deps?: string[]; mode?: 'auto' | 'manual'; dist?: boolean; commands?: unknown; crash?: boolean } ) {
  const root = o.dist ? path.join(dir, 'dist') : dir;
  fs.mkdirSync(path.join(root, 'skills', `${o.id}-skill`), { recursive: true });
  fs.writeFileSync(path.join(root, 'skills', `${o.id}-skill`, 'SKILL.md'), `---\nname: ${o.id}-skill\ndescription: "Does ${o.id} things"\n---\n\n# ${o.id} skill body\n`);
  fs.mkdirSync(path.join(root, 'mcp'), { recursive: true });
  fs.writeFileSync(path.join(root, 'mcp', 'index.json'), JSON.stringify({ transport: 'stdio', command: ['node', './mcp/server.js'], env: { LEVEL: '1' } }));
  fs.writeFileSync(path.join(root, 'mcp', 'server.js'), '// mcp');
  if (o.port) {
    fs.mkdirSync(path.join(root, 'service'), { recursive: true });
    fs.writeFileSync(path.join(root, 'service', 'server.cjs'), SERVICE_JS);
    fs.mkdirSync(path.join(root, 'commands'), { recursive: true });
    fs.writeFileSync(path.join(root, 'commands', 'index.json'), JSON.stringify(o.commands ?? { commands: [{ name: `/${o.id.replace(/-/g, '_')}_hi`, description: `${o.id} says hi` }] }));
  }
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: `@example/plugin-${o.id}`,
      version: o.version ?? '1.0.0',
      description: `Plugin ${o.id}`,
      keywords: ['tgmux-plugin'],
      tgmux: {
        id: o.id,
        ...(o.deps ? { dependencies: { plugins: o.deps } } : {}),
        ...(o.port ? { service: { mode: o.mode ?? 'manual', command: ['node', './service/server.cjs'], port: o.port, env: { GREETING: 'hi', ...(o.crash ? { CRASH: '1' } : {}) } } } : {}),
      },
    }),
  );
  return dir;
}

const src = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `tgmux-plgsrc-${name}-`));

test('manifest: capabilities by path, validation errors', () => {
  const d = mkPlugin(src('a'), { id: 'alpha', port: 39001, dist: true });
  const m = readManifest(d);
  assert.equal(m.id, 'alpha');
  assert.equal(m.root, path.join(fs.realpathSync(d), 'dist'));
  assert.deepEqual(m.skills.map((s) => [s.name, s.description]), [['alpha-skill', 'Does alpha things']]);
  assert.equal(m.mcp?.transport, 'stdio');
  assert.equal((m.mcp as any).command[1], path.join(m.root, 'mcp', 'server.js'));
  assert.equal(m.service?.port, 39001);
  assert.equal(m.service?.command[1], path.join(m.root, 'service', 'server.cjs'));
  assert.deepEqual(m.commands?.commands, [{ name: '/alpha_hi', description: 'alpha says hi' }]);

  const bad = (mut: (pkg: any, dir: string) => void, re: RegExp) => {
    const dir = mkPlugin(src('bad'), { id: 'beta', port: 39002 });
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    mut(pkg, dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
    assert.throws(() => readManifest(dir), (e: any) => e instanceof ManifestError && re.test(e.message));
  };
  bad((p) => (p.tgmux.id = 'Bad Id'), /id/);
  bad((p) => (p.version = 'x'), /SemVer/);
  bad((p) => (p.keywords = []), /keywords/);
  bad((_p, dir) => fs.writeFileSync(path.join(dir, 'commands', 'index.json'), JSON.stringify({ commands: [{ name: '/new' }] })), /保留/);
  bad((_p, dir) => fs.writeFileSync(path.join(dir, 'commands', 'index.json'), JSON.stringify({ commands: [{ name: '/Bad-Name' }] })), /不合法/);
  bad((p) => delete p.tgmux.service.port, /port/);
  bad((p) => (p.tgmux.service.command = ['node', '../../etc/x.js']), /跑出插件目錄/);
  bad((p) => (p.tgmux.service.env = { TGMUX_SECRET: 'x' }), /保留/);
  bad((_p, dir) => fs.writeFileSync(path.join(dir, 'mcp', 'index.json'), JSON.stringify({ transport: 'sse', url: 'x' })), /transport/);
});

test('registry: install dir / tarball / link, scopes, dependencies, remove', () => {
  const reg = new PluginRegistry(home);
  const base = mkPlugin(src('base'), { id: 'base' });
  const user = mkPlugin(src('user'), { id: 'user', deps: ['base'], dist: true });
  fs.symlinkSync('/etc/passwd', path.join(user, 'dist', 'skills', 'leak')); // never copied
  reg.install(base);
  // tarball with npm's package/ layout
  const tmp = src('tgz');
  fs.cpSync(user, path.join(tmp, 'package'), { recursive: true, verbatimSymlinks: true });
  const tgz = path.join(tmp, 'user-1.0.0.tgz');
  execFileSync('tar', ['-czf', tgz, '-C', tmp, 'package']);
  const r = reg.install(`file:${tgz}`);
  assert.equal(r.id, 'user');
  assert.ok(fs.existsSync(path.join(reg.installedDir('user'), 'dist', 'skills', 'user-skill', 'SKILL.md')));
  assert.ok(!fs.existsSync(path.join(reg.installedDir('user'), 'dist', 'skills', 'leak')), 'symlinks are dropped');
  assert.equal(r.enabled, false);

  assert.throws(() => reg.setEnabled('user', true, undefined, ['main', 'b2']), /要先在同一個範圍啟用/);
  reg.setEnabled('base', true, 'b2', ['main', 'b2']);
  reg.setEnabled('user', true, 'b2', ['main', 'b2']);
  assert.deepEqual(reg.effective('b2').map((m) => m.id).sort(), ['base', 'user']);
  assert.deepEqual(reg.effective('main').map((m) => m.id), []);
  assert.throws(() => reg.setEnabled('base', false, 'b2', ['main', 'b2']), /依賴/);
  assert.throws(() => reg.remove('base'), /依賴/);
  assert.throws(() => reg.remove('user', { running: () => true }), /service stop/);
  reg.setEnabled('user', false, 'b2', ['main', 'b2']);
  reg.setEnabled('base', true, undefined, ['main', 'b2']);
  assert.throws(() => reg.setEnabled('base', true, 'main', ['main', 'b2']), /已對所有 bot 啟用/);
  assert.deepEqual(reg.effective('main').map((m) => m.id), ['base']);
  reg.remove('user');
  assert.ok(!fs.existsSync(reg.installedDir('user')));
  assert.equal(reg.get('user'), undefined);

  // --link: edits in the source show up without reinstalling
  const dev = mkPlugin(src('dev'), { id: 'dev' });
  reg.install(dev, { link: true });
  assert.ok(fs.lstatSync(reg.installedDir('dev')).isSymbolicLink());
  fs.writeFileSync(path.join(dev, 'skills', 'dev-skill', 'SKILL.md'), '---\nname: dev-skill\n---\nv2\n');
  assert.match(pluginSkillText(reg, 'dev/dev-skill')!, /v2/);
  assert.throws(() => reg.install('/nonexistent/x', { link: true }), /--link/);
  reg.remove('dev');
  assert.ok(fs.existsSync(path.join(dev, 'package.json')), 'removing a link keeps the source');
  reg.remove('base');
});

test('session extension: Claude flags + MCP file, prompt for other CLIs, sandbox paths, pane env', async () => {
  const reg = new PluginRegistry(home);
  reg.install(mkPlugin(src('s'), { id: 'sess', dist: true }));
  reg.setEnabled('sess', true, undefined, ['main']);
  const ext = sessionExtension(reg, { runDir: paths.run, sessionId: 'sid1', bot: 'main', claude: true })!;
  const i = ext.claudeArgs!.indexOf('--plugin-dir');
  const ccDir = ext.claudeArgs![i + 1];
  assert.equal(JSON.parse(fs.readFileSync(path.join(ccDir, '.claude-plugin', 'plugin.json'), 'utf8')).name, 'tgmux-sess');
  assert.ok(fs.existsSync(path.join(ccDir, 'skills', 'sess-skill', 'SKILL.md')));
  const mcpFile = ext.claudeArgs![ext.claudeArgs!.indexOf('--mcp-config') + 1];
  assert.equal(path.dirname(mcpFile), path.join(paths.run, 'plugins'));
  const mcp = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
  assert.equal(mcp.mcpServers.sess.command, 'node');
  assert.equal(mcp.mcpServers.sess.env.LEVEL, '1');
  assert.equal(mcp.mcpServers.sess.env.TGMUX_PLUGIN_ID, 'sess');
  assert.equal((fs.statSync(mcpFile).mode & 0o777).toString(8), '600');
  assert.ok(ext.sandboxRo!.includes(reg.manifest('sess')!.root));
  assert.ok(!fs.existsSync(path.join(os.homedir(), '.claude', 'plugins', 'tgmux-sess')), 'nothing global');

  const other = sessionExtension(reg, { runDir: paths.run, sessionId: 'sid2', bot: 'main', claude: false })!;
  assert.equal(other.claudeArgs, undefined);
  assert.match(other.systemExtra!, /sess\/sess-skill：Does sess things/);
  assert.match(other.systemExtra!, /tgmux plugin skill/);
  assert.equal(sessionExtension(reg, { runDir: paths.run, sessionId: 's3', bot: 'other', claude: true }) !== undefined, true, 'machine default = every bot');

  // Manager: extenders reach Claude's argv, the prompt, the sandbox and tmux panes.
  const { Manager } = await import('../src/manager.ts');
  const { Store } = await import('../src/store.ts');
  const cfg: any = { allowedUsers: [1], admins: [], defaultCwd: home, defaultAgent: 'ct', agents: { ct: { driver: 'claude-tmux', command: ['claude'], sandbox: true }, gen: { driver: 'tui', command: ['bash'], options: { profile: 'generic' } } }, permissionMode: 'default', extraArgs: [], idleMinutes: 30, editIntervalMs: 0, screenshot: { defaultMode: 'hidden' } };
  const store = new Store(path.join(home, 'st.json'));
  const tx: any = { send: async () => 1, edit: async () => {}, sendFile: async () => {}, typing: async () => {}, react: async () => {} };
  const m = new Manager(cfg, store, tx, path.join(home, 'bin'));
  m.runnerFactory = (() => ({ start: async () => {}, send: async () => {}, interrupt: async () => false, stop: async () => {}, alive: () => true, turnStarted() {} })) as any;
  (m as any).tmuxAlive = () => true;
  m.addSessionExtender(({ rec, bot, claude }) => sessionExtension(reg, { runDir: paths.run, sessionId: rec.id, bot, claude }));
  m.addSessionExtender(() => ({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/x' } }));
  m.addSessionExtender(() => {
    throw new Error('a broken extender is skipped');
  });
  await m.onMessage({ target: { chatId: 5 }, text: 'hi', fromId: 1 });
  const rec = store.activeFor('main/5:0')!;
  const o = m.runnerOptsPublic(rec);
  assert.ok(o.extraArgs.includes('--plugin-dir') && o.extraArgs.includes('--mcp-config'));
  assert.deepEqual((o.sandbox as any).own.ro.includes(reg.manifest('sess')!.root), true);
  assert.equal(o.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9/x');
  assert.match(o.env.TGMUX_PANE_ENV!, /ANTHROPIC_BASE_URL/);
  const flags = tmuxEnvFlags(o.env);
  assert.ok(flags.includes('ANTHROPIC_BASE_URL=http://127.0.0.1:9/x'));
  assert.ok(!flags.some((f) => f.startsWith('TGMUX_PANE_ENV')));
  await m.shutdown();
  assert.deepEqual(sessionSandbox(undefined, { ro: ['/x'] }), undefined);
  assert.deepEqual(sessionSandbox({ rw: ['/a'] }, { ro: ['/x'] }), { rw: ['/a'], own: { ro: ['/x'] } });
  reg.remove('sess');
});

test('supervisor: scrubbed env, restart with backoff, stop', async () => {
  const reg = new PluginRegistry(home);
  const port = await freePort();
  reg.install(mkPlugin(src('svc'), { id: 'svc', port }));
  const m = reg.manifest('svc')!;
  const sup = new ServiceSupervisor({ homeDir: (id) => reg.homeDir(id), hostEnv: { TGMUX_BIN: '/x/tgmux' }, baseEnv: { PATH: process.env.PATH, HOME: os.homedir(), TGMUX_BOT_TOKEN: 'leak', ANTHROPIC_API_KEY: 'leak', LANG: 'C.UTF-8' }, backoffMs: 50 });
  sup.start(m);
  const envFile = path.join(reg.homeDir('svc'), 'env.json');
  await until(() => fs.existsSync(envFile));
  const env = JSON.parse(fs.readFileSync(envFile, 'utf8'));
  assert.equal(env.TGMUX_BOT_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.LANG, 'C.UTF-8');
  assert.equal(env.GREETING, 'hi');
  assert.equal(env.PORT, String(port));
  assert.equal(env.TGMUX_PLUGIN_ID, 'svc');
  assert.equal(env.TGMUX_BIN, '/x/tgmux');
  assert.equal(env.TGMUX_PLUGIN_TOKEN, sup.token('svc'));
  assert.equal(sup.statusOf('svc').state, 'running');
  // kill it from outside: restarted
  const pid = sup.statusOf('svc').pid!;
  process.kill(pid, 'SIGKILL');
  await until(() => sup.statusOf('svc').restarts >= 1 && sup.statusOf('svc').state === 'running' && sup.statusOf('svc').pid !== pid);
  const st = await sup.stop('svc');
  assert.equal(st.state, 'stopped');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(sup.statusOf('svc').state, 'stopped', 'no restart after stop');

  // crash loop: backoff, then gives up
  reg.install(mkPlugin(src('crash'), { id: 'crash', port: await freePort(), crash: true }));
  const sup2 = new ServiceSupervisor({ homeDir: (id) => reg.homeDir(id), backoffMs: 1, maxBackoffMs: 20 });
  sup2.start(reg.manifest('crash')!);
  await until(() => sup2.statusOf('crash').state === 'failed', 15000);
  assert.ok(sup2.statusOf('crash').restarts >= 10);
  assert.equal(sup2.statusOf('crash').lastExit?.code, 3);
  assert.ok(sup2.tail('crash').out.length === 0);
  reg.remove('svc');
  reg.remove('crash');
});

// ---------------------------------------------------------------- Telegram + dashboard

let server: http.Server;
const calls: { method: string; body: any }[] = [];
let queue: any[] = [];
let updateId = 1;
before(async () => {
  for (const k of ['TGMUX_PROXY', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'HTTP_PROXY', 'http_proxy']) delete process.env[k];
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const m = /^\/bot([^/]+)\/(\w+)/.exec(req.url || '');
      if (!m) return res.writeHead(404).end();
      const json = body ? JSON.parse(body) : {};
      calls.push({ method: m[2], body: json });
      const reply = (result: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
      if (m[2] === 'getMe') return reply({ id: 555, is_bot: true, first_name: 'b', username: 'bot555', can_read_all_group_messages: true });
      if (m[2] === 'getUpdates') {
        const q = queue;
        queue = [];
        return q.length ? reply(q) : setTimeout(() => reply([]), 50);
      }
      if (m[2] === 'sendMessage') return reply({ message_id: 1000 + calls.length, date: 0, chat: { id: json.chat_id, type: 'private' }, text: json.text });
      return reply(true);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  process.env.TGMUX_TELEGRAM_API = `http://127.0.0.1:${(server.address() as any).port}`;
});
after(() => {
  delete process.env.TGMUX_TELEGRAM_API;
  server.closeAllConnections();
  server.close();
});

test('slash commands: menu, reply from the host service, reload on disable; dashboard routes', async () => {
  const port = await freePort();
  const w = makePluginWiring({ home, runDir: paths.run, bots: ['main'], isAdmin: (_b, u) => u === 7, canTalk: () => true });
  w.registry.install(mkPlugin(src('cmd'), { id: 'cmd', port, mode: 'auto' }));
  w.registry.setEnabled('cmd', true, undefined, ['main']);
  const commands: Record<string, any> = { dash: async () => 'dash' };
  w.attachCommands(commands);
  await w.start(); // auto service starts
  await until(() => w.supervisor.statusOf('cmd').state === 'running');
  assert.ok(commands.cmd_hi);
  // wait until the service listens
  await until(async () => (await commands.cmd_hi({ chatId: 7, bot: 'main' }, 'x', 7)).startsWith('hello'));

  const { runTelegram } = await import('../src/tg.ts');
  const fakeManager: any = { hasSession: () => false, sessionOf: () => undefined, isBusy: () => false, onMessage: async () => {}, command: async () => undefined, onButton: async () => '', restore: async () => {}, shutdown: async () => {}, localeFor: () => 'zh-TW' };
  const cfg: any = { allowedUsers: [7], admins: [7], agents: {}, defaultAgent: 'x' };
  const stop = await runTelegram(cfg, '555:XYZ', () => fakeManager, { lifecycle: false, bot: { name: 'main', allowedUsers: [7] }, commands, menuExtra: () => w.menu('main'), watchMenu: (cb) => w.watchMenu(cb) });
  try {
    await until(() => calls.some((c) => c.method === 'setMyCommands'));
    const menu = calls.filter((c) => c.method === 'setMyCommands').at(-1)!.body.commands;
    assert.ok(menu.some((c: any) => c.command === 'cmd_hi' && /🧩 cmd says hi/.test(c.description)));
    queue.push({ update_id: updateId++, message: { message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: 7, type: 'private' }, from: { id: 7, is_bot: false, first_name: 'a' }, text: '/cmd_hi there', entities: [{ type: 'bot_command', offset: 0, length: 7 }] } });
    await until(() => calls.some((c) => c.method === 'sendMessage' && /hello there op=true &lt;b&gt;/.test(c.body.text)));

    // disable → the command leaves the table and the menu is re-sent without it
    const n = calls.filter((c) => c.method === 'setMyCommands').length;
    w.registry.setEnabled('cmd', false, undefined, ['main']);
    await w.reload();
    assert.equal(commands.cmd_hi, undefined);
    assert.ok(commands.dash, 'built-in commands untouched');
    await until(() => calls.filter((c) => c.method === 'setMyCommands').length > n);
    assert.ok(!calls.filter((c) => c.method === 'setMyCommands').at(-1)!.body.commands.some((c: any) => c.command === 'cmd_hi'));
    assert.equal(w.supervisor.statusOf('cmd').state, 'stopped', 'disabled everywhere → service stopped');
  } finally {
    await stop();
  }

  // dashboard API
  w.registerApi();
  const call = async (method: 'GET' | 'POST', p: string, body?: any, role = 'owner') => {
    const hit = routes.match(method, p);
    assert.ok(hit && hit !== 'method', `${method} ${p}`);
    return (hit as any).def.handler({ params: (hit as any).params, body, url: new URL(`http://x${p}`), who: { role }, req: {} as any, remote: '' });
  };
  let list = await call('GET', '/api/plugins');
  assert.equal(list.plugins[0].id, 'cmd');
  assert.equal(list.plugins[0].service.state, 'stopped');
  await call('POST', '/api/plugins/cmd/enable', { enabled: true });
  await until(() => w.supervisor.statusOf('cmd').state === 'running');
  await assert.rejects(call('POST', '/api/plugins/cmd/remove'), /service stop/);
  await call('POST', '/api/plugins/cmd/service', { action: 'stop' });
  list = await call('GET', '/api/plugins');
  assert.equal(list.plugins[0].service.state, 'stopped');
  const logs = await call('GET', '/api/plugins/cmd/logs');
  assert.ok(Array.isArray(logs.out));
  await assert.rejects(call('POST', '/api/plugins/install', { source: '/nope' }), /找不到/);
  await call('POST', '/api/plugins/cmd/enable', { enabled: false });
  await call('POST', '/api/plugins/cmd/remove');
  assert.equal((await call('GET', '/api/plugins')).plugins.length, 0);
  await w.stop();
});

test('plugin IPC: reload is a host op (host credential required, like status / service control)', async () => {
  const { mintHostToken } = await import('../src/api/tokens.ts');
  fs.mkdirSync(paths.run, { recursive: true });
  const host = mintHostToken(paths.run);
  const w = makePluginWiring({ home, runDir: paths.run, bots: ['main'], isAdmin: () => false, canTalk: () => true });
  let reloads = 0;
  const orig = w.registry.enabledAnywhere.bind(w.registry);
  w.registry.enabledAnywhere = () => (reloads++, orig());
  await assert.rejects(w.ipc({ op: 'plugin', action: 'reload' } as any), /host credential/);
  await assert.rejects(w.ipc({ op: 'plugin', action: 'reload', session: 'abc', host: 'wrong' } as any), /host credential/);
  assert.equal(reloads, 0, 'nothing reloaded without the credential');
  assert.deepEqual(await w.ipc({ op: 'plugin', action: 'reload', host } as any), { ok: true });
  assert.ok(reloads > 0);
  await w.stop();
});

test('plugin IPC: a skill needs an authenticated session, and the plugin enabled for its bot', async () => {
  const w = makePluginWiring({ home, runDir: paths.run, bots: ['main', 'side'], isAdmin: () => false, canTalk: () => true });
  const root = path.join(home, 'skill-ipc');
  fs.mkdirSync(path.join(root, 'skills', 'hello'), { recursive: true });
  fs.writeFileSync(path.join(root, 'skills', 'hello', 'SKILL.md'), '---\nname: hello\ndescription: x\n---\nskill body\n');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'tgmux-plugin-skipc', version: '1.0.0', keywords: ['tgmux-plugin'], tgmux: { id: 'skipc' } }));
  const id = w.registry.install(root, { running: () => false }).id;
  w.registry.setEnabled(id, true, 'main', ['main', 'side']);
  const bots: Record<string, string> = { s1: 'main', s2: 'side' };
  const auth = (sid: string) => bots[sid] ?? (() => { throw new Error('unknown session or bad secret'); })();
  const req = (session?: string) => ({ op: 'plugin', action: 'skill', ref: `${id}/hello`, ...(session ? { session } : {}) }) as any;
  assert.match(((await w.ipc(req('s1'), auth)) as any).text, /skill body/);
  await assert.rejects(w.ipc(req(), auth), /credential/, 'no session');
  await assert.rejects(w.ipc(req('s1')), /credential/, 'nobody checked the session');
  await assert.rejects(w.ipc(req('zz'), auth), /bad secret/);
  await assert.rejects(w.ipc(req('s2'), auth), /hello/, 'not enabled for that bot');
  w.registry.setEnabled(id, false, 'main', ['main', 'side']);
  await assert.rejects(w.ipc(req('s1'), auth), /hello/, 'disabled');
  await w.stop();
});
