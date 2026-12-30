/** Setup, `secret set` and doctor: another bot's token never silently replaces a bot that is set up. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-keep-'));
process.env.TGMUX_HOME = home;
for (const k of Object.keys(process.env)) if (k.startsWith('TGMUX_BOT_TOKEN')) delete process.env[k];
const U = await import('../src/setup.ts');
const T = await import('../src/bot-token.ts');
const S = await import('../src/service.ts');
const { loadConfig, loadToken, paths, secrets, storeBotToken } = await import('../src/config.ts');
const { loadBotToken, resolveBots } = await import('../src/bots.ts');

const tok = (id: number, c = 'A') => `${id}:AAF${c.repeat(32)}`;
const A = tok(111111111);
const A2 = tok(111111111, 'B'); // same bot, renewed
const B = tok(222222222);
const envFile = path.join(home, 'env');
const deps = { checkToken: async (t: string) => ({ ok: true as const, id: Number(T.botIdOf(t)), username: `bot${T.botIdOf(t)}` }), startDaemon: async () => 0 };
const root = path.resolve(import.meta.dirname, '..');

beforeEach(() => {
  for (const f of ['env', 'state.json', 'groups.json']) fs.rmSync(path.join(home, f), { force: true });
  fs.writeFileSync(paths.config, JSON.stringify({ locale: 'en', defaultAgent: 'claude', defaultCwd: home, allowedUsers: [1], admins: [1] }));
  secrets().delete('bot-token-codex');
  storeBotToken(A);
});

const quiet = async <R>(fn: () => Promise<R>): Promise<{ r: R; out: string }> => {
  const { log, error } = console;
  let out = '';
  console.log = console.error = (...a: unknown[]) => void (out += a.join(' ') + '\n');
  try {
    return { r: await fn(), out };
  } finally {
    console.log = log;
    console.error = error;
  }
};
const config = () => JSON.parse(fs.readFileSync(paths.config, 'utf8'));

test('scripted setup refuses a different bot and changes nothing; --replace-bot allows it', async () => {
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ sessions: { a: { target: { chatId: -1 } }, b: { target: { bot: 'main', chatId: -2 } }, c: { target: { bot: 'codex', chatId: -3 } }, d: { target: { bot: 'main', chatId: 5 } } } }));
  fs.writeFileSync(path.join(home, 'groups.json'), JSON.stringify({ groups: { x: { bot: 'main', chatId: -2 }, y: { bot: 'main', chatId: -4 } } }));
  const before = fs.readFileSync(paths.config, 'utf8');
  const { r, out } = await quiet(() => U.runSetup(['-y', '--token', B, '--agent', 'codex'], deps));
  assert.equal(r, 1);
  assert.equal(loadToken(), A);
  assert.equal(fs.readFileSync(paths.config, 'utf8'), before);
  assert.match(out, /222222222.*111111111.* 3 /s);
  assert.match(out, /--add-bot/);
  assert.ok(!out.includes(B) && !out.includes(A), 'no token in the output');
  assert.equal((await quiet(() => U.runSetup(['-y', '--token', B, '--replace-bot'], deps))).r, 0);
  assert.equal(loadToken(), B);
});

test('a renewed token of the same bot is stored without questions', async () => {
  assert.equal((await quiet(() => U.runSetup(['-y', '--token', A2], deps))).r, 0);
  assert.equal(loadToken(), A2);
});

test('TGMUX_BOT_TOKEN of the shell is the new token, not the current one', async () => {
  process.env.TGMUX_BOT_TOKEN = B;
  try {
    assert.equal((await quiet(() => U.runSetup(['-y'], deps))).r, 1);
  } finally {
    delete process.env.TGMUX_BOT_TOKEN;
  }
  assert.equal(loadToken(), A);
});

test('one bot is never added twice, not even with a renewed token', async () => {
  assert.equal((await quiet(() => U.runSetup(['-y', '--add-bot', 'codex', '--token', A2], deps))).r, 1);
  assert.equal(config().bots, undefined);
  assert.equal((await quiet(() => U.runSetup(['-y', '--add-bot', 'codex', '--token', B, '--agent', 'codex'], deps))).r, 0);
  assert.deepEqual(config().bots, [{ name: 'main' }, { name: 'codex', defaultAgent: 'codex' }]);
  assert.equal((await quiet(() => U.runSetup(['-y', '--token', B, '--replace-bot'], deps))).r, 1, 'the codex token cannot become the main one too');
  assert.equal(loadToken(), A);
});

/** The wizard in a child process, answers piped in. */
function wizard(answers: string[], args: string[] = []): { code: number | null; out: string } {
  const script = `
    const U = await import(${JSON.stringify(path.join(root, 'src/setup.ts'))});
    process.exitCode = await U.runSetup(${JSON.stringify(['--locale', 'en', ...args])}, {
      checkToken: async (t) => ({ ok: true, id: Number(t.split(':')[0]), username: 'bot' + t.split(':')[0] }),
      startDaemon: async () => 0,
    });`;
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: root, input: answers.join('\n') + '\n', encoding: 'utf8', env: { ...process.env, TGMUX_HOME: home }, timeout: 60_000 });
  return { code: r.status, out: r.stdout + r.stderr };
}

test('wizard: pasting another bot adds it by default and leaves the main bot and its defaults alone', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-work-'));
  // 3 = change the token, B, Enter = add as another bot, its name, agent and directory
  const { code, out } = wizard(['3', B, '', 'codex', 'codex', work]);
  assert.equal(code, 0, out);
  assert.equal(loadToken(), A);
  assert.equal(loadBotToken(resolveBots(loadConfig())[1]), B);
  const c = config();
  assert.equal(c.defaultAgent, 'claude');
  assert.equal(c.defaultCwd, home);
  assert.deepEqual(c.bots, [{ name: 'main' }, { name: 'codex', defaultAgent: 'codex', defaultCwd: work }]);
  assert.ok(!out.includes(B));
});

test('wizard: adding a bot is offered up front; cancel changes nothing; replacing has to be chosen', () => {
  let r = wizard(['2', 'codex', B, 'codex', '']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(config().bots, [{ name: 'main' }, { name: 'codex', defaultAgent: 'codex' }]);
  assert.equal(loadToken(), A);
  const C = tok(333333333);
  r = wizard(['3', C, '3']);
  assert.equal(r.code, 1, r.out);
  assert.equal(loadToken(), A);
  wizard(['3', C, '2']); // input ends after the choice; the token is stored by then
  assert.equal(loadToken(), C);
});

test('commands typed in a shell see the tokens of the service env file', () => {
  fs.writeFileSync(envFile, `# x\nTGMUX_BOT_TOKEN=${tok(9, 'Z')}\nexport TGMUX_BOT_TOKEN='${B}'\nTGMUX_BOT_TOKEN_MY_BOT="${A2}"\n`);
  assert.equal(loadToken(), B);
  assert.equal(loadBotToken(resolveBots({ bots: [{ name: 'main' }, { name: 'my-bot' }] })[1]), A2);
  process.env.TGMUX_BOT_TOKEN = A;
  try {
    assert.equal(loadToken(), A, 'the process environment wins');
  } finally {
    delete process.env.TGMUX_BOT_TOKEN;
  }
});

const cli = (args: string[], input = '') => {
  const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(root, 'src/cli.ts'), ...args], { cwd: root, input, encoding: 'utf8', env: { ...process.env, TGMUX_HOME: home, TGMUX_LOCALE: 'en' }, timeout: 60_000 });
  return { code: r.status, out: r.stdout + r.stderr };
};

test('secret set bot-token refuses a different bot unless --replace, and says when the env file wins', () => {
  let r = cli(['secret', 'set', 'bot-token'], B);
  assert.equal(r.code, 1, r.out);
  assert.equal(loadToken(), A);
  assert.match(r.out, /--replace/);
  r = cli(['secret', 'set', 'bot-token', '--replace'], B);
  assert.equal(r.code, 0, r.out);
  assert.equal(loadToken(), B);
  // The store holds another bot than the one running from the env file: storing the running one is no replacement.
  fs.writeFileSync(envFile, `TGMUX_BOT_TOKEN=${A}\n`);
  r = cli(['secret', 'set', 'bot-token'], A);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /precedence/);
  r = cli(['secret', 'set', 'bot-token'], A2);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /TGMUX_BOT_TOKEN in .*env.*precedence/);
});

test('doctor finds a token that only the env file has, and does not suggest adding the bot again', () => {
  fs.writeFileSync(paths.config, JSON.stringify({ locale: 'en', defaultCwd: home, bots: [{ name: 'main' }, { name: 'codex' }] }));
  assert.match(cli(['doctor', '--offline']).out, /bot codex.*\n.*tgmux secret set bot-token-codex/);
  fs.writeFileSync(envFile, `TGMUX_BOT_TOKEN_CODEX=${B}\n`, { mode: 0o600 });
  const { out } = cli(['doctor', '--offline']);
  assert.match(out, /✓ bot codex/);
  assert.doesNotMatch(out, /no token for bot/);
});

test('the systemd unit leaves the sessions alone on restart; older units are recognised', () => {
  assert.match(S.renderUnit({ node: '/n', cli: '/c', home: '/h', pathEnv: '/bin', log: '/l' }), /^\[Service\][^[]*^KillMode=process$/m);
  assert.equal(S.unitKillsSessions('control-group'), true);
  assert.equal(S.unitKillsSessions('process'), false);
  assert.equal(S.unitKillsSessions(''), false);
});

test('adding a bot: a running daemon takes it at once, else the message says what to do', async () => {
  const add = (x: object) => quiet(() => U.runSetup(['-y', '--add-bot', 'codex', '--token', B], { ...deps, ...x }));
  const reset = () => fs.writeFileSync(paths.config, JSON.stringify({ locale: 'en', defaultAgent: 'claude', defaultCwd: home, allowedUsers: [1], admins: [1] }));
  const asked: string[] = [];
  const on = await add({ daemonPid: () => 1, bringOnline: async (n: string) => void asked.push(n) });
  assert.deepEqual(asked, ['codex']);
  assert.match(on.out, /online/);
  assert.doesNotMatch(on.out, /tgmux restart/);
  reset();
  const failed = await add({ daemonPid: () => 1, bringOnline: async () => { throw new Error('no answer'); } });
  assert.equal(failed.r, 0, 'it is saved');
  assert.match(failed.out, /no answer[\s\S]*tgmux restart/);
  reset();
  const off = await add({ daemonPid: () => undefined, bringOnline: async () => assert.fail('no daemon to ask') });
  assert.match(off.out, /tgmux start -d/);
});

test('bot-add: the daemon keeps its bots when a start fails, refuses one that is there, and takes a retry', async () => {
  const { botAdder } = await import('../src/bot-add.ts');
  fs.writeFileSync(paths.config, JSON.stringify({ locale: 'en', defaultAgent: 'claude', bots: [{ name: 'main' }, { name: 'codex', admins: ['7'] }, { name: 'twin' }, { name: 'odd', defaultAgent: 'nope' }] }));
  secrets().set('bot-token-codex', B);
  secrets().set('bot-token-twin', A2);
  secrets().set('bot-token-odd', tok(333333333));
  const cfg: any = { agents: { claude: {} } };
  const specs = resolveBots(cfg);
  const tokens = new Map([['main', A]]);
  const gone: string[] = [];
  let fail = true;
  const add = botAdder({ cfg, specs, tokens, forget: (n) => void gone.push(n), check: deps.checkToken, start: async (_s, token) => { if (fail) throw new Error(`boom ${token}`); } });
  await assert.rejects(add('codex'), (e: Error) => /boom/.test(e.message) && !e.message.includes(B));
  assert.deepEqual([specs.map((s) => s.name), [...tokens.keys()], cfg.bots, gone], [['main'], ['main'], undefined, ['codex']]);
  await assert.rejects(add('twin'), /main/, 'the main bot under another name');
  await assert.rejects(add('odd'), /nope/);
  await assert.rejects(add('main'));
  fail = false;
  const both = await Promise.allSettled([add('Codex'), add('codex')]);
  assert.deepEqual(both.map((x) => x.status), ['fulfilled', 'rejected'], 'started once');
  assert.deepEqual(specs.map((s) => s.name), ['main', 'codex']);
  assert.deepEqual(cfg.bots, [{ name: 'main' }, { name: 'codex', admins: [7] }]);
  for (const n of ['twin', 'odd']) secrets().delete(`bot-token-${n}`);
});
