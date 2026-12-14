import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-group-'));
process.env.TGMUX_HOME = home;
const { parseGroupArgs, parseGroupCreationDefaults, topicColor, TOPIC_COLORS } = await import('../src/group/args.ts');
const { placeholderTitle, truncateTitle, sanitizeTitleOutput, planTitler, generateTitle, buildTitlePrompt } = await import('../src/group/title.ts');
const { createWorktree, validBranchName, autoBranchName } = await import('../src/group/worktree.ts');
const { GroupService, startPrompt } = await import('../src/group/service.ts');
const { GroupStore } = await import('../src/group/state.ts');
const { noWorkspaceHelp, topicLink } = await import('../src/group/backends.ts');
const { Store } = await import('../src/store.ts');
const { BUILTIN_AGENTS } = await import('../src/config.ts');

// ---------------------------------------------------------------- args

test('/g args: options on the first line only, defaults, opt-outs, --, unknown flags kept, errors', () => {
  const a = parseGroupArgs('卡片 bug --agents codex,review --dir ~/repo --branch fix/x --start\n第二行 --tag keep\n  縮排保留');
  assert.equal(a.name, '卡片 bug');
  assert.deepEqual(a.agents, ['codex', 'review']);
  assert.equal(a.dir, '~/repo');
  assert.equal(a.branch, 'fix/x');
  assert.equal(a.autoStart, true);
  assert.equal(a.body, '卡片 bug\n第二行 --tag keep\n  縮排保留');

  const d = parseGroupArgs('x --no-agents --no-start', { agents: ['a'], autoStart: true, dir: '/d' });
  assert.deepEqual(d.agents, []);
  assert.equal(d.autoStart, false);
  assert.equal(d.dir, '/d');
  assert.equal(parseGroupArgs('--agents=a,b "q"').agents.join(), 'a,b');
  assert.equal(parseGroupArgs('--dir "/a b" n').dir, '/a b');
  assert.equal(parseGroupArgs('--start -- npm publish --tag canary').body, 'npm publish --tag canary');
  assert.equal(parseGroupArgs('名稱 --foo bar').name, '名稱 --foo bar');
  assert.equal(parseGroupArgs('x --real').backend, 'mtproto');
  assert.equal(parseGroupArgs('').name, '');
  assert.throws(() => parseGroupArgs('--start --no-start'), /重複/);
  assert.throws(() => parseGroupArgs('--dir'), /缺少值/);
  assert.throws(() => parseGroupArgs('--dir --start'), /缺少值/);
  assert.throws(() => parseGroupArgs('--start=1'), /不需要值/);
  assert.throws(() => parseGroupArgs('--agents a,,b'), /逗號/);
  assert.throws(() => parseGroupArgs('--dir "/a'), /格式|引號/);
  assert.deepEqual(parseGroupCreationDefaults({ agents: [' a ', 'a'], autoStart: true, backend: 'auto', privateReplyMode: 'group' }), { agents: ['a'], autoStart: true, backend: 'auto', privateReplyMode: 'group' });
  assert.throws(() => parseGroupCreationDefaults({ tag: 'x' }), /不認得/);
  assert.throws(() => parseGroupCreationDefaults({ autoStart: 'yes' }), /true 或 false/);
  assert.equal(topicColor('green', 0), TOPIC_COLORS.green);
  assert.equal(topicColor(0x6fb9f0, 0), 0x6fb9f0);
  assert.ok(Object.values(TOPIC_COLORS).includes(topicColor(undefined, 12345)));
  assert.throws(() => topicColor('black', 0), /顏色/);
});

// ---------------------------------------------------------------- titles

test('titles: placeholder, truncation, output sanitizer, plan (sandbox/disabled/claude haiku), scrubbed env', async () => {
  assert.equal(placeholderTitle(new Date('2026-03-04T05:06:00Z'), 'UTC'), '新會話 03/04 05:06');
  assert.equal(truncateTitle('  修 登入\n頁面的按鈕沒有反應，幫我查一下為什麼  '), '修 登入 頁面的按鈕沒有反應，幫我查一下');
  assert.equal(Array.from(truncateTitle('x'.repeat(50))).length, 20);
  assert.equal(sanitizeTitleOutput('[2026-01-01] tokens used: 5\n「登入按鈕失效排查」。\n', 20), '登入按鈕失效排查');
  assert.equal(sanitizeTitleOutput('標題：修復購物車\n', 20), '修復購物車');
  assert.equal(sanitizeTitleOutput('----\n', 20), null);
  assert.match(buildTitlePrompt('a\nb', 20), /不超過 20 個字[\s\S]*a b$/);

  const claude = planTitler(undefined, BUILTIN_AGENTS.claude);
  assert.ok(claude.argv && claude.argv.includes('haiku') && claude.argv.includes('-p'));
  assert.equal(planTitler({ autoTitle: { enabled: false } }, BUILTIN_AGENTS.claude).reason, 'disabled');
  assert.equal(planTitler(undefined, { ...BUILTIN_AGENTS.claude, sandbox: true }).reason, 'sandboxed');
  assert.equal(planTitler(undefined, BUILTIN_AGENTS.cursor).reason, 'unsupported');
  assert.deepEqual(planTitler({ autoTitle: { command: ['my-llm', '--fast'], timeoutMs: 5, maxLen: 12 } }, undefined), { argv: ['my-llm', '--fast'], timeoutMs: 5, maxLen: 12 });

  process.env.BOTMUX_SECRET = 'x';
  process.env.CLAUDECODE = '1';
  process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
  process.env.TGMUX_SECRET = 'y';
  let seen: any;
  const t = await generateTitle('需求內容', claude, async (argv, opts) => {
    seen = { argv, opts };
    return '查登入問題\n';
  });
  assert.equal(t, '查登入問題');
  assert.match(seen.argv.at(-1), /需求內容/);
  assert.equal(seen.argv.at(-2), '--');
  for (const k of ['BOTMUX_SECRET', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'TGMUX_SECRET', 'TGMUX_HOME']) assert.equal(seen.opts.env[k], undefined, k);
  assert.equal(seen.opts.cwd, os.tmpdir());
  assert.equal(await generateTitle('x', { reason: 'disabled', timeoutMs: 1, maxLen: 20 }), null);
  for (const k of ['BOTMUX_SECRET', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'TGMUX_SECRET']) delete process.env[k];
});

// ---------------------------------------------------------------- worktrees

function gitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-repo-'));
  const g = (...a: string[]) => {
    const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });
    assert.equal(r.status, 0, r.stderr);
  };
  g('init', '-q');
  g('symbolic-ref', 'HEAD', 'refs/heads/main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  g('add', '.');
  g('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'init');
  g('branch', 'existing');
  return fs.realpathSync(dir);
}

test('worktree: new and existing branches, no clobbering, invalid names, checked-out branches, non-repos', () => {
  const repo = gitRepo();
  const wt = createWorktree(path.join(repo), 'feat/x');
  assert.equal(wt.path, path.join(path.dirname(repo), `${path.basename(repo)}-worktrees`, 'feat-x'));
  assert.ok(wt.newBranch);
  assert.ok(fs.existsSync(path.join(wt.path, 'a.txt')));
  const ex = createWorktree(repo, 'existing');
  assert.equal(ex.newBranch, false);
  assert.throws(() => createWorktree(repo, 'feat/x'), /已經在 worktree/);
  assert.throws(() => createWorktree(repo, 'main'), /已經在 worktree/);
  fs.mkdirSync(path.join(path.dirname(repo), `${path.basename(repo)}-worktrees`, 'taken'), { recursive: true });
  assert.throws(() => createWorktree(repo, 'taken'), /已存在，不會覆蓋/);
  for (const bad of ['-x', 'a..b', 'a b', 'x.lock', '', 'a;rm']) assert.equal(validBranchName(bad), false, bad);
  assert.throws(() => createWorktree(repo, '--force'), /不合法/);
  assert.throws(() => createWorktree(os.tmpdir(), 'x'), /不是 git 倉庫/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-wtroot-'));
  assert.equal(createWorktree(repo, 'r1', { root }).path, path.join(root, `${path.basename(repo)}-r1`));
  assert.match(autoBranchName('Fix Login!', new Date(2026, 0, 2, 3, 4)), /^tgmux\/0102-0304-fix-login$/);
  assert.ok(validBranchName(autoBranchName('中文標題')));
});

// ---------------------------------------------------------------- service (fake Bot API, transport, sessions)

interface Harness {
  svc: InstanceType<typeof GroupService>;
  calls: { m: string; args: any[] }[];
  sent: { t: any; html: string }[];
  inbound: any[];
  store: InstanceType<typeof Store>;
  groups: InstanceType<typeof GroupStore>;
  cfg: any;
  titles: string[];
  setTitler(fn: (t: string) => Promise<string | null>): void;
  clock: { now: number };
}

function harness(opts: { cfg?: any; specs?: any[]; userClient?: any; canPost?: (b: string, c: number) => Promise<boolean | undefined>; chats?: Record<number, any>; member?: any } = {}): Harness {
  const dir = fs.mkdtempSync(path.join(home, 'h-'));
  const calls: Harness['calls'] = [];
  const sent: Harness['sent'] = [];
  const inbound: any[] = [];
  const titles: string[] = [];
  let nextThread = 100;
  const mkApi = (bot: string) => ({
    createForumTopic: async (chatId: number, name: string, other: any) => {
      calls.push({ m: 'createForumTopic', args: [bot, chatId, name, other] });
      if (opts.chats?.[chatId]?.noTopics) throw Object.assign(new Error('x'), { description: 'Bad Request: the chat is not a forum' });
      return { message_thread_id: nextThread++, name };
    },
    editForumTopic: async (...a: any[]) => void calls.push({ m: 'editForumTopic', args: a }),
    setChatTitle: async (...a: any[]) => void calls.push({ m: 'setChatTitle', args: a }),
    getChat: async (chatId: number) => {
      const c = opts.chats?.[chatId];
      if (!c) throw new Error('chat not found');
      return { id: chatId, type: 'supergroup', ...c };
    },
    getChatMember: async () => opts.member ?? { status: 'administrator', can_manage_topics: true },
    forwardMessage: async (...a: any[]) => (calls.push({ m: 'forwardMessage', args: a }), { message_id: 1 }),
  });
  const specs = opts.specs ?? [{ name: 'main', tokenSecret: 'bot-token', primary: true }];
  const store = new Store(path.join(dir, 'state.json'));
  const groups = new GroupStore(path.join(dir, 'groups.json'));
  const cfg = { allowedUsers: [7], admins: [7], defaultCwd: dir, defaultAgent: 'claude', agents: { ...BUILTIN_AGENTS }, ...(opts.cfg ?? {}) };
  let titler = async (t: string) => (titles.push(t), `AI:${t.slice(0, 4)}`);
  const clock = { now: Date.UTC(2026, 0, 1) };
  const svc = new GroupService({
    cfg,
    specs,
    store,
    groups,
    tx: {
      send: async (t: any, html: string) => (sent.push({ t, html }), sent.length),
      edit: async () => {},
      sendFile: async () => {},
      typing: async () => {},
      react: async () => {},
    },
    onMessage: async (m: any) => {
      inbound.push(m);
      if (!store.activeFor(`${m.target.bot}/${m.target.chatId}:${m.target.threadId ?? 0}`)) store.create(m.target, dir, 'claude');
    },
    cwdFor: () => dir,
    agentFor: () => 'claude',
    bot: (name: string) => (specs.some((s: any) => s.name === name) ? { name, id: name === 'main' ? 111 : 222, username: `${name}_bot`, api: mkApi(name) } : undefined),
    canPost: opts.canPost ?? (async () => true),
    userClient: opts.userClient,
    saveWorkspace: (id: number | undefined) => void calls.push({ m: 'saveWorkspace', args: [id] }),
    titler: (t) => titler(t),
    tz: 'UTC',
    now: () => clock.now,
  });
  return { svc, calls, sent, inbound, store, groups, cfg, titles, setTitler: (fn) => (titler = fn as any), clock };
}

const FORUM = { messageId: 5, chatType: 'supergroup', isForum: true, chatTitle: '專案', rawText: '/g', fromName: 'Ann' };
const GROUP = { messageId: 5, chatType: 'supergroup', isForum: false, chatTitle: '普通群', rawText: '/g' };

test('/g: no forum and no workspace gives the actionable setup help; forum creates a named topic with a receipt link', async () => {
  const h = harness();
  const cmds = h.svc.commands();
  assert.equal(await cmds.g({ chatId: -1001, bot: 'main' }, '需求', 7, GROUP as any), '');
  await h.svc.idle();
  assert.equal(h.sent.at(-1)!.html.includes('/workspace'), true);
  assert.ok(h.sent.at(-1)!.html.includes(noWorkspaceHelp().split('\n')[0].slice(0, 10)));

  await cmds.g({ chatId: -1002, threadId: 9, bot: 'main' }, '卡片競態 bug', 7, { ...FORUM, rawText: '/g 卡片競態 bug' } as any);
  await h.svc.idle();
  const c = h.calls.find((x) => x.m === 'createForumTopic')!;
  assert.deepEqual(c.args.slice(0, 3), ['main', -1002, '卡片競態 bug']);
  assert.ok(Object.values(TOPIC_COLORS).includes(c.args[3].icon_color));
  const rec = h.groups.get('main/-1002:100')!;
  assert.equal(rec.titleState, 'fixed');
  assert.equal(rec.origin.threadId, 9);
  const welcome = h.sent.find((s) => s.t.threadId === 100)!;
  assert.match(welcome.html, /整個話題是一個獨立的 CLI 會話/);
  const receipt = h.sent.at(-1)!;
  assert.deepEqual(receipt.t, { chatId: -1002, threadId: 9, bot: 'main' });
  assert.match(receipt.html, /https:\/\/t\.me\/c\/2\/100/);
  assert.equal(h.inbound.length, 0, 'no session until the first message');
  // Every message in the new topic is for the creator bot (even without @mention).
  assert.equal(h.svc.addressed({ chatId: -1002, threadId: 100, bot: 'main' }, 'hello'), true);
  assert.equal(h.svc.addressed({ chatId: -1002, threadId: 101, bot: 'main' }, 'hello'), false);
});

test('/g --start: task + quoted message forwarded, attributed first turn, AI title renames the topic and the session', async () => {
  const h = harness({ cfg: { group: { workspaceChatId: -1009 } }, chats: { [-1009]: { is_forum: true, title: 'WS' } } });
  const meta = { ...GROUP, rawText: '/g --start 修登入', replyTo: { messageId: 4, text: '登入按鈕沒反應的截圖' } };
  await h.svc.commands().g({ chatId: -1001, bot: 'main' }, '--start 修登入按鈕，先看最近一次發布', 7, meta as any);
  await h.svc.idle();
  const create = h.calls.find((x) => x.m === 'createForumTopic')!;
  assert.equal(create.args[1], -1009, 'goes to the workspace');
  assert.equal(create.args[2], '修登入按鈕，先看最近一次發布');
  const fwd = h.calls.find((x) => x.m === 'forwardMessage')!;
  assert.deepEqual(fwd.args, [-1009, -1001, 4, { message_thread_id: 100 }]);
  assert.equal(h.inbound.length, 1);
  const first = h.inbound[0];
  assert.deepEqual(first.target, { chatId: -1009, threadId: 100, bot: 'main' });
  assert.match(first.text, /^修登入按鈕，先看最近一次發布/);
  assert.match(first.text, /\[引用的訊息\]\n登入按鈕沒反應的截圖/);
  assert.match(first.text, /來源：群組「普通群」（chat -1001）/);
  assert.match(first.text, /引用：4/);
  assert.equal(first.fromId, 7);
  const edit = h.calls.find((x) => x.m === 'editForumTopic')!;
  assert.deepEqual(edit.args, [-1009, 100, { name: 'AI:修登入按' }]);
  const rec = h.groups.get('main/-1009:100')!;
  assert.equal(rec.titleState, 'done');
  assert.equal(h.store.activeFor('main/-1009:100')!.title, 'AI:修登入按');
  assert.match(h.sent.at(-1)!.html, /已開工/);
  // --start without any task is refused before anything is created.
  const n = h.calls.length;
  await h.svc.commands().g({ chatId: -1001, bot: 'main' }, '--start', 7, GROUP as any);
  await h.svc.idle();
  assert.match(h.sent.at(-1)!.html, /--start 需要任務內容/);
  assert.equal(h.calls.length, n);
});

test('/g placeholder: first message triggers the AI title; failures retry (30 s, 2 min) then fall back to the first 20 chars; a manual rename wins', async () => {
  const h = harness();
  await h.svc.commands().g({ chatId: -1002, bot: 'main' }, '', 7, FORUM as any);
  await h.svc.idle();
  const rec = h.groups.get('main/-1002:100')!;
  assert.equal(rec.title, '新會話 01/01 00:00');
  assert.equal(rec.titleState, 'placeholder');
  h.setTitler(async () => {
    throw new Error('rate limited');
  });
  const msg = (text: string) => ({ target: { chatId: -1002, threadId: 100, bot: 'main' }, text, rawText: text, messageId: 1, fromId: 7, chatType: 'supergroup' });
  assert.equal(h.svc.route(msg('/status') as any), false);
  await h.svc.idle();
  assert.equal(rec.titleTries, 0, 'commands are not used for titles');
  assert.equal(h.svc.route(msg('請幫我把結帳頁面的價格顯示錯誤修好，順便加測試') as any), false, 'the message still goes to the session');
  await h.svc.idle();
  assert.equal(rec.titleTries, 1);
  assert.equal(rec.titleNextAt, h.clock.now + 30_000);
  h.svc.route(msg('again') as any);
  await h.svc.idle();
  assert.equal(rec.titleTries, 1, 'waits for the retry time');
  h.clock.now += 31_000;
  h.svc.route(msg('again') as any);
  await h.svc.idle();
  assert.equal(rec.titleTries, 2);
  h.clock.now += 121_000;
  h.svc.route(msg('again') as any);
  await h.svc.idle();
  assert.equal(rec.titleState, 'done');
  assert.equal(rec.title, '請幫我把結帳頁面的價格顯示錯誤修好，順便');
  assert.ok(h.calls.some((c) => c.m === 'editForumTopic' && c.args[2].name === rec.title));

  // A person renamed another topic: it is never auto-renamed.
  await h.svc.commands().g({ chatId: -1002, bot: 'main' }, '', 7, FORUM as any);
  await h.svc.idle();
  const r2 = h.groups.get('main/-1002:101')!;
  assert.equal(h.svc.route({ ...msg(''), target: { chatId: -1002, threadId: 101, bot: 'main' }, serviceTitle: '我的名字' } as any), true);
  assert.equal(r2.titleState, 'fixed');
  h.svc.route({ ...msg('some text'), target: { chatId: -1002, threadId: 101, bot: 'main' } } as any);
  await h.svc.idle();
  assert.equal(r2.title, '我的名字');
});

test('/g --agents, mentions, --dir/--branch bind every bot; unknown agents fail first; bot election in a shared chat', async () => {
  const specs = [
    { name: 'main', tokenSecret: 'bot-token', primary: true, groupCreation: { agents: ['codex'] } },
    { name: 'codex', tokenSecret: 'bot-token-codex', primary: false },
  ];
  const h = harness({ specs, canPost: async () => true });
  const cmds = h.svc.commands();
  // No mention in a chat both bots share: only the first configured bot answers.
  assert.equal(await cmds.g({ chatId: -1002, bot: 'codex' }, 'x', 7, FORUM as any), '');
  await h.svc.idle();
  assert.equal(h.calls.filter((c) => c.m === 'createForumTopic').length, 0);
  // `/g@codex_bot`: codex is the creator; main is not.
  await cmds.g({ chatId: -1002, bot: 'main' }, 'x', 7, { ...FORUM, rawText: '/g@codex_bot x' } as any);
  await h.svc.idle();
  assert.equal(h.calls.filter((c) => c.m === 'createForumTopic').length, 0);

  await cmds.g({ chatId: -1002, bot: 'main' }, '--agents nope 任務', 7, FORUM as any);
  await h.svc.idle();
  assert.match(h.sent.at(-1)!.html, /找不到 bot「nope」/);
  assert.equal(h.calls.filter((c) => c.m === 'createForumTopic').length, 0, 'nothing created');

  const repo = gitRepo();
  await cmds.g({ chatId: -1002, bot: 'main' }, `專案 --dir ${repo} --branch feat/g`, 7, { ...FORUM, rawText: `/g 專案` } as any);
  await h.svc.idle();
  const rec = h.groups.all().find((r) => r.title === '專案')!;
  assert.deepEqual(rec.agents, ['codex'], 'groupCreation default');
  assert.equal(rec.worktree!.branch, 'feat/g');
  assert.equal(h.store.prefs(`main/-1002:${rec.threadId}`).cwd, rec.worktree!.path);
  assert.equal(h.store.prefs(`codex/-1002:${rec.threadId}`).cwd, rec.worktree!.path);
  assert.match(h.sent.at(-1)!.html, /@main_bot、@codex_bot/);
  // Mentioning another own bot hands that message to it, not to the creator.
  const t = { chatId: -1002, threadId: rec.threadId, bot: 'main' };
  assert.equal(h.svc.addressed(t, '@codex_bot review this'), false);
  assert.equal(h.svc.addressed(t, '@main_bot and @codex_bot'), true);
  assert.equal(h.svc.addressed({ ...t, bot: 'codex' }, 'plain'), false, 'agents answer only when addressed');
  // A bad --branch never creates a group.
  const before = h.calls.filter((c) => c.m === 'createForumTopic').length;
  await cmds.g({ chatId: -1002, bot: 'main' }, `--dir ${repo} --branch feat/g`, 7, FORUM as any);
  await h.svc.idle();
  assert.match(h.sent.at(-1)!.html, /已經在 worktree/);
  assert.equal(h.calls.filter((c) => c.m === 'createForumTopic').length, before);
});

test('/g real-group backend (mocked user client): megagroup bound as one session, bots added, invite link in the receipt', async () => {
  const created: any[] = [];
  const client = {
    createGroup: async (title: string, about: string, bots: string[]) => (created.push({ title, about, bots }), { chatId: -1005550001, inviteLink: 'https://t.me/+abc', failures: [{ bot: 'codex_bot', error: 'x' }] }),
  };
  const specs = [
    { name: 'main', tokenSecret: 'bot-token', primary: true },
    { name: 'codex', tokenSecret: 'bot-token-codex', primary: false },
  ];
  const h = harness({ cfg: { group: { backend: 'auto' } }, specs, userClient: () => client });
  await h.svc.commands().g({ chatId: 7, bot: 'main' }, '--agents codex 支付重構', 7, { messageId: 3, chatType: 'private', rawText: '/g' } as any);
  await h.svc.idle();
  assert.deepEqual(created[0].bots, ['main_bot', 'codex_bot']);
  assert.equal(created[0].title, '支付重構');
  const rec = h.groups.get('main/-1005550001:0')!;
  assert.equal(rec.kind, 'chat');
  assert.equal(h.groups.isWholeChat('main', -1005550001)?.title, '支付重構');
  assert.equal(h.svc.addressed({ chatId: -1005550001, bot: 'main' }, 'no mention'), true);
  const receipt = h.sent.at(-1)!;
  assert.equal(receipt.t.chatId, 7, 'invite link goes to the requester (asked in DM)');
  assert.match(receipt.html, /https:\/\/t\.me\/\+abc/);
  assert.match(receipt.html, /⚠️ codex_bot：x/);
  // Without a login, --real explains how to enable it.
  const h2 = harness();
  await h2.svc.commands().g({ chatId: 7, bot: 'main' }, '--real x', 7, { messageId: 3, chatType: 'private', rawText: '/g' } as any);
  await h2.svc.idle();
  assert.match(h2.sent.at(-1)!.html, /tgmux group login/);
});

test('/reply-mode in private chats: topic and group modes consume top-level messages; /t and /tw; /workspace', async () => {
  const h = harness({ cfg: { group: { workspaceChatId: -1009 } }, chats: { [-1009]: { is_forum: true } } });
  const cmds = h.svc.commands();
  const dm = { chatId: 7, bot: 'main' };
  assert.match(await cmds.reply(dm, '-mode'), /目前私聊模式：<b>chat<\/b>/);
  assert.match(await cmds.reply({ chatId: -1001, bot: 'main' }, '-mode topic'), /只用在私聊/);
  assert.match(await cmds.reply_mode(dm, 'bogus'), /看不懂/);
  const msg = (text: string, extra: any = {}) => ({ target: dm, text, rawText: text, messageId: 9, fromId: 7, chatType: 'private', ...extra });
  assert.equal(h.svc.route(msg('hi') as any), false, 'chat mode: untouched');

  assert.match(await cmds.reply(dm, '-mode topic'), /已切換為 <b>topic<\/b>/);
  assert.equal(h.svc.route(msg('查一下 CI 為什麼紅了') as any), true);
  await h.svc.idle();
  assert.deepEqual(h.calls.at(-2)!.args.slice(0, 3), ['main', 7, '查一下 CI 為什麼紅了']);
  assert.deepEqual(h.inbound.at(-1).target, { chatId: 7, threadId: 100, bot: 'main' });
  assert.equal(h.groups.get('main/7:100')!.via, 'dm-topic');
  assert.equal(h.svc.route(msg('reply in topic', { target: { chatId: 7, threadId: 100, bot: 'main' } }) as any), false, 'topic replies continue that session');

  await cmds.replymode(dm, 'group');
  assert.equal(h.svc.route(msg('做一個新功能') as any), true);
  await h.svc.idle();
  const rec = h.groups.all().find((r) => r.via === 'dm-group')!;
  assert.equal(rec.chatId, -1009);
  assert.match(h.inbound.at(-1).text, /^做一個新功能[\s\S]*來源：私聊/);
  assert.match(await cmds.reply(dm, '-mode inherit'), /已恢復預設：<b>chat<\/b>/);

  // /t in a non-forum group is refused; in a forum it opens a topic with a fresh session in the current cwd.
  assert.match(await cmds.t({ chatId: -1001, bot: 'main' }, 'x', 7, GROUP as any), /只能在開啟話題的群組/);
  await cmds.t({ chatId: -1002, threadId: 3, bot: 'main' }, '修 bug\n登入按鈕沒反應', 7, FORUM as any);
  await h.svc.idle();
  const t = h.groups.all().find((r) => r.via === 't')!;
  assert.equal(t.title, '修 bug');
  assert.equal(h.inbound.at(-1).text, '登入按鈕沒反應');
  assert.match(h.sent.at(-1)!.html, /已開話題「修 bug」/);
  // /tw: a worktree from the current directory's repo.
  const repo = gitRepo();
  const h2 = harness();
  const cmds2 = h2.svc.commands();
  (h2.svc as any).d.cwdFor = () => repo;
  await cmds2.tw({ chatId: -1002, bot: 'main' }, 'Login fix', 7, FORUM as any);
  await h2.svc.idle();
  const tw = h2.groups.all().find((r) => r.via === 'tw')!;
  assert.match(tw.worktree!.branch, /^tgmux\/\d{4}-\d{4}-login-fix$/);
  assert.equal(h2.store.prefs(tw.key).cwd, tw.worktree!.path);

  // /workspace: admins only, forum only, bot must manage topics.
  assert.match(await cmds.workspace({ chatId: -1002, bot: 'main' }, '', 8, FORUM as any), /只有 tgmux 管理者/);
  assert.match(await cmds.workspace({ chatId: -1001, bot: 'main' }, '', 7, GROUP as any), /目前 \/g 工作區/);
  assert.match(await cmds.workspace({ chatId: -1002, bot: 'main' }, '', 7, FORUM as any), /已把這個群組設為/);
  assert.equal(h.cfg.group.workspaceChatId, -1002);
  assert.deepEqual(h.calls.find((c) => c.m === 'saveWorkspace')!.args, [-1002]);
  const h3 = harness({ member: { status: 'administrator', can_manage_topics: false } });
  assert.match(await h3.svc.commands().workspace({ chatId: -1002, bot: 'main' }, '', 7, FORUM as any), /管理話題/);
});

test('private topic mode without Threaded Mode falls back to the plain chat with a hint; helpers', async () => {
  const h = harness({ chats: { 7: { noTopics: true } } });
  await h.svc.commands().reply({ chatId: 7, bot: 'main' }, '-mode topic');
  h.svc.route({ target: { chatId: 7, bot: 'main' }, text: 'x', rawText: 'x', messageId: 2, fromId: 7, chatType: 'private' } as any);
  await h.svc.idle();
  assert.match(h.sent.at(-1)!.html, /Threaded Mode/);
  assert.deepEqual(h.inbound.at(-1).target, { chatId: 7, bot: 'main' });
  assert.equal(topicLink(-1001234, 5), 'https://t.me/c/1234/5');
  assert.equal(topicLink(-1001234, 5, { chatUsername: 'pub' }), 'https://t.me/pub/5');
  assert.equal(topicLink(42, 5, { botUsername: 'b_bot' }), 'https://t.me/b_bot/5');
  assert.match(startPrompt('', { messageId: 3 }, { chatId: 1 }, { messageId: 2, chatType: 'private', rawText: '' }), /^（任務見下方引用的訊息）[\s\S]*來源：私聊/);
});

test('English: /g usage and errors, /reply-mode, start prompt, placeholder title', async () => {
  const { withLocale } = await import('../src/i18n/index.ts');
  const { groupUsage, replyModeHelp } = await import('../src/group/service.ts');
  const cjk = /[㐀-鿿＀-￯　-〿]/;
  await withLocale('en', async () => {
    assert.throws(() => parseGroupArgs('x --dir'), /^Error: --dir is missing a value$/);
    assert.ok(!cjk.test(groupUsage() + replyModeHelp() + noWorkspaceHelp()));
    assert.match(placeholderTitle(new Date(Date.UTC(2026, 11, 14, 1, 2)), 'UTC'), /^New session 12\/14 01:02$/);
    const p = startPrompt('', { messageId: 3 }, { chatId: 1 }, { messageId: 2, chatType: 'private', rawText: '' });
    assert.match(p, /^\(The task is in the quoted message below\)[\s\S]*Source: private chat \(chat 1\)/);
    assert.ok(!cjk.test(p), p);
    const h = harness({});
    const out = await h.svc.commands().reply({ chatId: 7, bot: 'main' }, '-mode group');
    assert.match(out, /^Switched to <b>group<\/b>: /);
    assert.ok(!cjk.test(out), out);
  });
});
