/** Who may reach what through webhooks, API tokens and the host CLI (docs/guide/permissions.md). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-perm-'));
process.env.TGMUX_HOME = home;
process.env.TGMUX_MASTER_KEY = crypto.randomBytes(32).toString('base64');
const { Store } = await import('../src/store.ts');
const { TriggerService } = await import('../src/api/trigger.ts');
const { ConnectorStore, WebhookService, connectorActor, failureKey, signedV2 } = await import('../src/api/webhook.ts');
const { webhookCmd } = await import('../src/api/cli.ts');
const { runsSandboxed } = await import('../src/access/opts.ts');
const { BOT_COMMANDS, hostOnlyCommand } = await import('../src/host-only.ts');
const { setAuditDir } = await import('../src/audit.ts');
setAuditDir(path.join(home, 'audit'));
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const cfg: any = {
  agents: { boxed: { command: ['x'], sandbox: true }, boxed2: { command: ['x'], sandbox: {} }, open: { command: ['x'] } },
  bots: [{ name: 'main' }, { name: 'side' }, { name: 'helper', assistantMode: true }],
};
const defaultAgent: Record<string, string> = { main: 'boxed', side: 'open', helper: 'open' };
const store = new Store(path.join(home, 'state.json'));
let topics = 0;
const triggers = new TriggerService({
  home,
  store,
  agents: cfg.agents,
  bots: ['main', 'side', 'helper'],
  primaryBot: 'main',
  onMessage: async (m: any) => {
    const rec = store.activeFor(`${m.target.bot}/${m.target.chatId}:${m.target.threadId ?? 0}`) ?? store.create(m.target, home, 'boxed');
    return { sessionId: rec.id, done: Promise.resolve('done'), output: Promise.resolve('secret result') } as any;
  },
  busy: () => false,
  interrupt: async () => true,
  close: async () => true,
  defaults: (bot) => ({ agent: defaultAgent[bot], cwd: home }),
  sandboxed: (agent, bot) => runsSandboxed(cfg, agent, bot),
  createTopic: async () => 500 + ++topics,
});
const secrets: Record<string, string> = {};
const setSecret = (n: string, v: string) => void (secrets[n] = v);
const connectors = new ConnectorStore(path.join(home, 'api'));
const logDir = path.join(home, 'api', 'webhook-logs');
let clock = Date.now();
const mk = () => new WebhookService({ store: connectors, triggers, getSecret: (n) => secrets[n], setSecret, logDir, primaryBot: 'main', now: () => clock });
let hooks = mk();
let server: http.Server;
let port = 0;
before(async () => {
  server = http.createServer((req, res) => void hooks.handler(req, res, new URL(req.url!, 'http://x')));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as any).port;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

/** Plain http: fetch would re-encode the query. */
function call(method: string, p: string, body = '', headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      let s = '';
      res.on('data', (c) => (s += c));
      res.on('end', () => resolve({ status: res.statusCode!, json: JSON.parse(s) }));
    });
    r.on('error', reject);
    r.end(body);
  });
}

describe('webhook connectors stay in their bot, chat and topic', () => {
  const s = {
    own: store.create({ chatId: -100, threadId: 7, bot: 'main' }, home, 'boxed'),
    topic: store.create({ chatId: -100, threadId: 8, bot: 'main' }, home, 'boxed'),
    general: store.create({ chatId: -100, bot: 'main' }, home, 'boxed'),
    chat2: store.create({ chatId: -200, bot: 'main' }, home, 'boxed'),
    chat3: store.create({ chatId: -300, bot: 'main' }, home, 'boxed'),
    side: store.create({ chatId: -100, threadId: 7, bot: 'side' }, home, 'open'),
  };
  /** Statuses of a new turn and of polling, per session. */
  const reach = async (delivery: any, extra: any = {}) => {
    const { connector: c, secret } = connectors.create({ name: 'c', delivery, ...extra }, setSecret);
    const out: string[] = [];
    for (const [name, rec] of Object.entries(s)) {
      const post = await call('POST', `/webhook/${c.id}/${secret}?sessionId=${rec.id}&wait=1`, '{"a":1}');
      const poll = await call('GET', `/webhook/${c.id}/${secret}?sessionId=${rec.id}`);
      assert.equal(post.status === 200, poll.status === 200, `${name}: ${JSON.stringify([post, poll])}`);
      if (post.status === 200) out.push(name);
      else {
        assert.equal(post.status, 403);
        assert.equal(poll.status, 403);
        assert.ok(!JSON.stringify(poll.json).includes('secret result'));
      }
    }
    return out.join();
  };

  test('fixed', async () => {
    // Fill every session with a result first, so that a refused poll had something to leak.
    for (const rec of Object.values(s)) await triggers.trigger({ source: { type: 'api' }, target: { kind: 'turn', sessionId: rec.id }, instruction: 'x', options: { waitForFinalOutput: true } }, { kind: 'host' });
    assert.equal(await reach({ mode: 'fixed', chatId: -100, threadId: 7 }), 'own');
    assert.equal(await reach({ mode: 'fixed', chatId: -100 }), 'own,topic,general');
    assert.equal(await reach({ mode: 'fixed', chatId: -100, threadId: 7 }, { trustPayload: true }), 'own', 'trusting the payload does not widen it');
    assert.equal(await reach({ mode: 'fixed', chatId: -100 }, { bot: 'side' }), 'side');
  });

  test('new_topic: its own chat, more only with allowChats', async () => {
    assert.equal(await reach({ mode: 'new_topic', chatId: -100 }), 'own,topic,general');
    assert.equal(await reach({ mode: 'new_topic', chatId: -100 }, { trustPayload: true }), 'own,topic,general');
    assert.equal(await reach({ mode: 'new_topic', chatId: -100, allowChats: [-200] }), 'own,topic,general,chat2');
  });

  test('new_topic can poll what it started', async () => {
    const { connector: c, secret } = connectors.create({ name: 'nt', delivery: { mode: 'new_topic', chatId: -100, threadId: 7 } }, setSecret);
    const r = await call('POST', `/webhook/${c.id}/${secret}?wait=1`, '{"a":2}');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal((await call('GET', `/webhook/${c.id}/${secret}?sessionId=${r.json.target.sessionId}`)).json.state, 'completed');
  });

  test('request: allowChats, or any chat, of its bot only', async () => {
    assert.equal(await reach({ mode: 'request', allowChats: [-200] }), 'chat2');
    assert.equal(await reach({ mode: 'request' }), 'own,topic,general,chat2,chat3');
    const { connector: c, secret } = connectors.create({ name: 'r', delivery: { mode: 'request', allowChats: [-200] } }, setSecret);
    assert.equal((await call('POST', `/webhook/${c.id}/${secret}?chatId=-300&wait=1`, '{}')).status, 403);
    assert.equal((await call('POST', `/webhook/${c.id}/${secret}?chatId=-200&wait=1`, '{}')).status, 200);
  });

  test('a virtual session belongs to the connector that made it', async () => {
    const a = connectors.create({ name: 'a', delivery: { mode: 'request' } }, setSecret);
    const b = connectors.create({ name: 'b', delivery: { mode: 'request' } }, setSecret);
    const sid = (await call('POST', `/webhook/${a.connector.id}/${a.secret}?wait=1`, '{}')).json.target.sessionId;
    assert.equal((await call('GET', `/webhook/${a.connector.id}/${a.secret}?sessionId=${sid}`)).status, 200);
    assert.equal((await call('GET', `/webhook/${b.connector.id}/${b.secret}?sessionId=${sid}`)).status, 404);
  });

  test('actor carries the connector', () => {
    const c = (o: any) => connectorActor({ id: 'conn_1', name: 'x', ...o } as any, 'main');
    assert.deepEqual(c({ delivery: { mode: 'fixed', chatId: -1, threadId: 2, allowChats: [-9] } }), { kind: 'webhook', connectorId: 'conn_1', bot: 'main', chatId: -1, threadId: 2, trustedPayload: undefined });
    assert.deepEqual(c({ bot: 'side', delivery: { mode: 'request', chatId: -1, allowChats: [-9] } }), { kind: 'webhook', connectorId: 'conn_1', bot: 'side', allowChats: [-9], trustedPayload: undefined });
  });

  test('CLI: warns about a request connector without --allow-chats, refuses a bad list', () => {
    const run = (...args: string[]) => {
      const out: string[] = [];
      const { log, error } = console;
      console.log = console.error = (x: any) => void out.push(String(x));
      try {
        return { code: webhookCmd(['add', ...args]), out: out.join('\n') };
      } finally {
        Object.assign(console, { log, error });
      }
    };
    assert.match(run('w1', '--request').out, /沒有設 --allow-chats/);
    assert.doesNotMatch(run('w2', '--request', '--allow-chats', '-1,-2').out, /沒有設 --allow-chats/);
    assert.doesNotMatch(run('w3', '--chat-id', '-1').out, /沒有設 --allow-chats/);
    for (const bad of ['abc', '-1,x', ',']) assert.equal(run('w4', '--request', '--allow-chats', bad).code, 2, bad);
    assert.equal(run('w4', '--request', '--allow-chats').code, 2, 'no list is not "any chat"');
    assert.ok(!connectors.list().some((c) => c.name === 'w4'));
  });
});

describe('API tokens cannot leave the sandbox through options.agent', () => {
  const token = (admin = false): any => ({ kind: 'token', rec: { id: 't', scope: { bots: ['*'], chats: ['*'], trigger: true, ...(admin ? { admin } : {}) } } });
  const go = (target: any, agent: string, actor = token()) =>
    triggers.trigger({ source: { type: 'api' }, target: { kind: 'turn', ...target }, instruction: 'x', options: { agent, waitForFinalOutput: true } }, actor).then((r) => r.status, (e) => e.code);
  test('by the default agent of the bot, the session, and assistant mode', async () => {
    const n = topics;
    assert.equal(await go({}, 'open'), 'agent_not_allowed');
    assert.equal(await go({ chatId: -400 }, 'open'), 'agent_not_allowed');
    assert.equal(await go({ chatId: -400, newTopic: true }, 'open'), 'agent_not_allowed');
    assert.equal(topics, n, 'refused before a topic is made');
    assert.equal(await go({}, 'boxed2'), 200, 'sandbox to sandbox');
    assert.equal(await go({ botId: 'side' }, 'open'), 200, 'that bot has no sandbox to leave');
    assert.equal(await go({ botId: 'helper' }, 'open'), 200, 'assistant mode sandboxes every agent');
    const boxedOnSide = store.create({ chatId: -401, bot: 'side' }, home, 'boxed');
    assert.equal(await go({ sessionId: boxedOnSide.id }, 'open'), 'agent_not_allowed');
    assert.equal(await go({ botId: 'side', chatId: -401 }, 'open'), 'agent_not_allowed');
    const open = store.create({ chatId: -402 }, home, 'open');
    assert.equal(await go({ sessionId: open.id }, 'open'), 200, 'the agent it already has');
    assert.equal(await go({}, 'nope'), 'bad_request');
  });
  test('admin tokens and the host are not limited', async () => {
    assert.equal(await go({}, 'open', token(true)), 200);
    assert.equal(await go({}, 'open', { kind: 'host' } as any), 200);
  });
});

describe('HMAC signatures', () => {
  const hmac = (key: string, data: Buffer | string) => crypto.createHmac('sha256', key).update(data).digest();
  let nonce = 0;
  const v1 = (key: string, body: string) => {
    const ts = String(Math.floor(clock / 1000));
    return { 'x-tgmux-timestamp': ts, 'x-tgmux-signature': `sha256=${hmac(key, `${ts}.${body}`).toString('hex')}` };
  };
  const v2 = (key: string, method: string, query: string, body: string) => {
    const ts = String(Math.floor(clock / 1000));
    const n = `n${++nonce}`;
    return { 'x-tgmux-timestamp': ts, 'x-tgmux-nonce': n, 'x-tgmux-signature': `v2=${hmac(key, signedV2({ ts, nonce: n, method, query, body })).toString('hex')}` };
  };
  const conn = (delivery: any) => connectors.create({ name: 'h', verify: { mode: 'hmac' }, delivery }, setSecret);

  test('v1: good once, whatever the nonce or spelling; free again only when it has expired', async () => {
    const { connector: c, secret } = conn({ mode: 'fixed', chatId: -100 });
    const h = v1(secret, '{"e":1}');
    assert.equal((await call('POST', `/webhook/${c.id}`, '{"e":1}', h)).status, 200);
    assert.equal((await call('POST', `/webhook/${c.id}`, '{"e":1}', h)).status, 409, 'no nonce');
    assert.equal((await call('POST', `/webhook/${c.id}`, '{"e":1}', { ...h, 'x-tgmux-nonce': 'fresh' })).status, 409, 'new nonce, same signature');
    const b64 = Buffer.from(h['x-tgmux-signature'].slice(7), 'hex').toString('base64url');
    assert.equal((await call('POST', `/webhook/${c.id}`, '{"e":1}', { ...h, 'x-tgmux-signature': b64 })).status, 409, 'other encoding');
    clock += 301_000;
    assert.equal((await call('POST', `/webhook/${c.id}`, '{"e":1}', h)).status, 401, 'the timestamp takes over');
    assert.equal((await call('POST', `/webhook/${c.id}`, '{"e":1}', v1(secret, '{"e":1}'))).status, 200, 'signed anew');
  });

  test('v1 cannot pick a session or chat outside the signed body', async () => {
    const { connector: c, secret } = conn({ mode: 'request' });
    const sid = store.create({ chatId: -500, bot: 'main' }, home, 'boxed').id;
    let i = 0;
    const post = (q: string, body: any = {}, h: any = {}) => {
      const b = JSON.stringify({ i: ++i, ...body });
      return call('POST', `/webhook/${c.id}?${q}`, b, { ...v1(secret, b), ...h });
    };
    for (const q of [`sessionId=${sid}`, 'chatId=-500', 'chatId=-500&threadId=3', 'rootMessageId=3']) assert.equal((await post(`${q}&wait=1`)).json.errorCode, 'unsigned_target', q);
    assert.equal((await post('wait=1', {}, { 'x-tgmux-chat-id': '-500' })).json.errorCode, 'unsigned_target');
    assert.equal((await post('wait=1', { chatId: -500 })).json.target.chatId, -500, 'in the body it is signed');
    assert.equal((await post('wait=1')).status, 200, 'the rest of the old scheme still works');
    assert.equal((await call('GET', `/webhook/${c.id}?sessionId=${sid}`, '', v1(secret, ''))).json.errorCode, 'unsigned_target');
    // A fixed connector ignores ?chatId=, so it does no harm there.
    const f = conn({ mode: 'fixed', chatId: -100 });
    assert.equal((await call('POST', `/webhook/${f.connector.id}?chatId=-500`, '{"z":1}', v1(f.secret, '{"z":1}'))).json.target.chatId, -100);
  });

  test('v2 signs nonce, method and the raw query', async () => {
    const { connector: c, secret } = conn({ mode: 'request' });
    const q = "chatId=-500&wait=1&note=a'b%2f c".replace(' ', '%20');
    const h = v2(secret, 'POST', q, '{"n":1}');
    assert.equal((await call('POST', `/webhook/${c.id}?${q.replace('-500', '-501')}`, '{"n":1}', h)).status, 401, 'other query');
    assert.equal((await call('POST', `/webhook/${c.id}?${q}`, '{"n":1}', { ...h, 'x-tgmux-nonce': 'other' })).status, 401, 'other nonce');
    assert.equal((await call('POST', `/webhook/${c.id}?${q}`, '{"n":2}', h)).status, 401, 'other body');
    assert.equal((await call('POST', `/webhook/${c.id}?${q}`, '{"n":1}', { ...h, 'x-tgmux-signature': h['x-tgmux-signature'].replace('v2=', 'sha256=') })).status, 401, 'no downgrade');
    const ok = await call('POST', `/webhook/${c.id}?${q}`, '{"n":1}', h);
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.target.chatId, -500);
    assert.equal((await call('POST', `/webhook/${c.id}?${q}`, '{"n":1}', h)).status, 409, 'replay');
    const pq = `sessionId=${ok.json.target.sessionId}`;
    assert.equal((await call('GET', `/webhook/${c.id}?${pq}`, '', v2(secret, 'POST', pq, ''))).status, 401, 'other method');
    assert.equal((await call('GET', `/webhook/${c.id}?${pq}`, '', v2(secret, 'GET', pq, ''))).json.state, 'completed');
    const { 'x-tgmux-nonce': _, ...bare } = v2(secret, 'POST', 'wait=1', '{}');
    assert.equal((await call('POST', `/webhook/${c.id}?wait=1`, '{}', bare)).status, 401, 'the nonce is required');
    assert.equal((await call('POST', `/webhook/${c.id}?wait=1`, '{}', { ...v2(secret, 'POST', 'wait=1', '{}'), 'x-tgmux-chat-id': '-500' })).json.errorCode, 'unsigned_target', 'headers are never signed');
  });
});

test('failed webhook authentications: 429 per address, one last log entry, good requests still pass', async () => {
  hooks = mk();
  const { connector: c, secret } = connectors.create({ name: 'g', delivery: { mode: 'fixed', chatId: -100 } }, setSecret);
  const lines = () => hooks.logs({ id: c.id, limit: 1000 }).logs;
  const bad = (from: string) => call('POST', `/webhook/${c.id}/wrong`, '{}', { 'x-forwarded-for': from });
  for (let i = 0; i < 20; i++) assert.equal((await bad('198.51.100.1')).status, 401);
  for (let i = 0; i < 10; i++) assert.equal((await bad(`203.0.113.${i}, 198.51.100.1`)).status, 429, 'only the last, proxy-made entry counts');
  assert.deepEqual([lines().length, lines()[0].errorCode], [21, 'rate_limited']);
  assert.equal((await bad('198.51.100.2')).status, 401, 'another address');
  assert.equal((await call('POST', `/webhook/${c.id}/${secret}`, '{}', { 'x-forwarded-for': '198.51.100.1' })).status, 200);
  assert.equal(lines().length, 23, 'authenticated requests are logged as ever');
  // Unknown connectors and methods count as well.
  for (let i = 0; i < 20; i++) await call('POST', '/webhook/conn_000000000000/x', '{}', { 'x-forwarded-for': '198.51.100.3' });
  assert.equal((await bad('198.51.100.3')).status, 429);
  clock += 61_000;
  assert.equal((await bad('198.51.100.1')).status, 401, 'a new window');

  assert.equal(failureKey('198.51.100.9', '1.2.3.4'), '198.51.100.9', 'a direct client cannot name another address');
  assert.equal(failureKey('::ffff:127.0.0.1', '<b>'), '127.0.0.1');
  assert.equal(failureKey('2001:db8:0:1::5', undefined), failureKey('2001:db8:0:1:ffff:1:2:3', undefined));
  assert.notEqual(failureKey('2001:db8:0:1::5', undefined), failureKey('2001:db8:0:2::5', undefined));
});

describe('commands for the host only', () => {
  const src = fs.readFileSync(path.join(root, 'src', 'cli.ts'), 'utf8');
  const cmds = [...src.slice(src.indexOf('async function main('), src.indexOf('function pairCmd(')).matchAll(/^    case '([^']+)':/gm)].map((m) => m[1]);

  test('every command of the CLI is in the table, and nothing else', () => {
    assert.ok(cmds.length > 50, String(cmds.length));
    const known = new Set([...cmds, '', 'help', '--help', '-h']);
    assert.deepEqual(cmds.filter((c) => !Object.hasOwn(BOT_COMMANDS, c)), []);
    assert.deepEqual(Object.keys(BOT_COMMANDS).filter((c) => !known.has(c)), []);
  });

  test('refused inside a bot session', () => {
    for (const c of [
      'setup', 'setup --non-interactive', 'pair', 'pair --help', 'init', 'attach abc', 'serve --api-only',
      'secret set bot-token', 'secrets set x', 'secret rm x', 'secret rekey', 'secret backend file',
      'hub serve', 'hub token create --name x', 'hub token revoke x', 'hub cert init', 'hub cert issue n', 'hub cert revoke n', 'hub cert renew-server', 'hub --data d token create',
      'group login', 'group logout', 'model-proxy key set a', 'model-proxy key rm a',
      'plugin install x', 'plugin add x', 'plugins enable x', 'plugin disable x', 'plugin remove x', 'plugin rm x', 'plugin uninstall x', 'plugin service start x', 'plugin service stop x', 'plugin service restart x', 'plugin service --bot status start x',
      'voice tts --engine command', 'voice asr --engine command', 'voice asr disable', 'voice disable', 'agy-hook install', 'agy-hook uninstall',
      'api token add x', 'api token create x', 'api token revoke x', 'api token rm x',
      'webhook add x', 'webhook rotate x', 'webhook enable x', 'webhook disable x', 'webhook rm x', 'webhooks remove x',
      'prompt set f', 'prompt reset', 'prompt rollback x', 'prompt import f', 'skills add x', 'skills install x', 'skill add x', 'skills update x', 'skills rm x', 'skill remove x', 'hooks test turn.finished', 'hooks add',
      'service install', 'service install --dry-run', 'service uninstall', 'dashboard', 'dashboard current', 'dashboard rotate', 'dashboard shell on 1', 'dashboard otp', 'dashboard otp setup', 'dashboard otp add x', 'dashboard otp status', 'dashboard otp devices', 'dashboard otp remove x', 'dashboard otp off', 'decide answer 1 A', 'decisions answer 1',
      'session start', 'session send x', 'session close x', 'session bind x', 'sessions publish x',
      'brand-new-command', 'secret brand-new', 'constructor', 'secret constructor', '__proto__',
    ]) assert.ok(hostOnlyCommand(c.split(' ')), c);
  });

  test('allowed: the own work of a session, update / restart / stop, read-only forms', () => {
    for (const c of [
      '', '--help', 'version', 'update', 'update --auto on', 'upgrade', 'restart --force', 'stop', 'start', 'start -d',
      'send hi', 'history', 'schedule add x', 'workflow run x', 'peers read x', 'ask a b', 'assign a b', 'handoff b x', 'rename x', 'bots', 'whiteboard update x', 'project init', 'dispatch b', 'report x', 'hook Stop', 'statusline', 'session-ready',
      'list', 'status --json', 'logs -f', 'doctor', 'usage --by day', 'setup --help',
      'secret list', 'secret backend', 'hub status', 'hub token list', 'hub cert list', 'group status', 'model-proxy status', 'model-proxy', 'agy-hook status',
      'plugin', 'plugin list --json', 'plugin info x', 'plugin skill a/b', 'plugin service', 'plugin service status', 'plugin service logs x', 'decide ask q', 'decide list', 'decide cancel 1',
      'session list', 'session result x', 'session wait x', 'api token list', 'api token', 'webhook list', 'webhook logs', 'hooks', 'hooks list', 'voice', 'voice status', 'skill show x', 'skills list', 'prompt show', 'prompt history', 'prompt export',
    ]) assert.equal(hostOnlyCommand(c ? c.split(' ') : []), undefined, c);
  });

  test('the message names the command, not its flags', () => {
    assert.equal(hostOnlyCommand(['api', 'token', 'add', 'ci']), 'tgmux api token add');
    assert.equal(hostOnlyCommand(['pair', '--ttl', '5']), 'tgmux pair');
    assert.equal(hostOnlyCommand(['dashboard']), 'tgmux dashboard');
  });

  test('real CLI: refused with a session in the environment, works on the host', () => {
    const own = fs.mkdtempSync(path.join(home, 'cli-'));
    const cli = (args: string[], env: Record<string, string> = {}, input = '') => {
      const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(root, 'src/cli.ts'), ...args], { cwd: root, input, encoding: 'utf8', timeout: 60_000, env: { ...process.env, TGMUX_HOME: own, TGMUX_LOCALE: 'en', ...env } });
      return { code: r.status, out: r.stdout + r.stderr };
    };
    const inBot = { TGMUX_SESSION: 'x' };
    const refused = cli(['secret', 'set', 'some-key'], inBot, 'value');
    assert.equal(refused.code, 1);
    assert.match(refused.out, /tgmux secret set .*cannot run inside a bot session/);
    assert.equal(cli(['secret', 'list'], inBot).code, 0);
    assert.equal(cli(['secret', 'set', 'some-key'], {}, 'value').code, 0);
    // The host's whiteboard opens the files itself: no daemon, no credential.
    assert.match(cli(['whiteboard', 'enable']).out, /true/);
    assert.equal(cli(['whiteboard', 'status']).code, 0);
    assert.equal(cli(['whiteboard', 'create', '--chat-id', '-5']).code, 0);
    assert.match(cli(['whiteboard', 'list']).out, /chat -5/);
  });
});
