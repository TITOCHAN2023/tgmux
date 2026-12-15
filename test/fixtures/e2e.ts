/**
 * End-to-end harness: the real daemon (`src/cli.ts start`, the very wiring users run) in a child
 * process, against
 *   - a fake Telegram Bot API (TGMUX_TELEGRAM_API) that keeps every chat's visible messages
 *     (sends, edits, deletes, buttons, photos, documents) the way a Telegram client shows them;
 *   - a fake Claude Code TUI (test/fixtures/fake-claude.sh) that answers with `tgmux send`;
 *   - an isolated tmux server (TGMUX_TMUX_SOCKET=tgmux-qa-…), killed at the end.
 * Assertions look at what the user would see: `bot.visible(chat)`, `waitFor(...)`, `press(...)`.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TSX = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
export const OWNER = 100; // allowed admin
export const FRIEND = 101; // allowed, not admin
export const STRANGER = 900;

export interface Msg {
  chatId: number;
  id: number;
  threadId?: number;
  text: string;
  kind: 'text' | 'photo' | 'document' | 'voice' | 'rich';
  buttons: { text: string; data?: string; url?: string; web_app?: unknown }[][];
  deleted: boolean;
  edits: number;
  replyTo?: number;
  pinned?: boolean;
  caption?: string;
  fileName?: string;
}

export interface Call {
  bot: string;
  method: string;
  body: any;
  at: number;
}

export interface FakeBot {
  token: string;
  id: number;
  username: string;
  queue: any[];
  waiters: (() => void)[];
}

/** Parse the text fields of a multipart/form-data body (files are skipped, their names kept). */
function parseMultipart(buf: Buffer, ctype: string): Record<string, any> {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(ctype);
  if (!m) return {};
  const boundary = `--${m[1] ?? m[2]}`;
  const out: Record<string, any> = {};
  const s = buf.toString('latin1');
  for (const part of s.split(boundary)) {
    const hEnd = part.indexOf('\r\n\r\n');
    if (hEnd < 0) continue;
    const head = part.slice(0, hEnd);
    const name = /name="([^"]+)"/.exec(head)?.[1];
    if (!name) continue;
    const file = /filename="?([^";\r\n]*)"?/.exec(head)?.[1];
    let body = part.slice(hEnd + 4);
    if (body.endsWith('\r\n')) body = body.slice(0, -2);
    if (file !== undefined) {
      out[`__file_${name}`] = file;
      continue;
    }
    const v = Buffer.from(body, 'latin1').toString('utf8');
    try {
      out[name] = /^[[{]/.test(v) ? JSON.parse(v) : v;
    } catch {
      out[name] = v;
    }
  }
  // grammY sends files as `attach://<id>` fields plus a part named <id>.
  for (const [k, v] of Object.entries(out)) {
    const a = typeof v === 'string' ? /^attach:\/\/(.+)$/.exec(v) : null;
    if (a && out[`__file_${a[1]}`] !== undefined) out[`__file_${k}`] = out[`__file_${a[1]}`];
  }
  return out;
}

export class FakeTelegram {
  server!: http.Server;
  url = '';
  calls: Call[] = [];
  bots = new Map<string, FakeBot>(); // by token
  /** Messages by bot username → chat id → message id. */
  msgs = new Map<string, Map<number, Map<number, Msg>>>();
  private nextId = new Map<string, number>();
  private updateId = 1;
  private topicId = 500;
  /** Per method overrides: return a result, or throw {code, description}. */
  overrides: Record<string, (bot: FakeBot, body: any) => any> = {};
  forumChats = new Set<number>();
  chatAdmins = new Set<string>(); // `${botId}:${chatId}`

  addBot(token: string, username: string): FakeBot {
    const b: FakeBot = { token, id: Number(token.split(':')[0]), username, queue: [], waiters: [] };
    this.bots.set(token, b);
    return b;
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => void this.handle(req, Buffer.concat(chunks), res));
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', () => r()));
    this.url = `http://127.0.0.1:${(this.server.address() as any).port}`;
  }

  stop(): void {
    for (const b of this.bots.values()) for (const w of b.waiters.splice(0)) w();
    this.server.closeAllConnections();
    this.server.close();
  }

  private chatMap(bot: string, chatId: number): Map<number, Msg> {
    let byChat = this.msgs.get(bot);
    if (!byChat) this.msgs.set(bot, (byChat = new Map()));
    let m = byChat.get(chatId);
    if (!m) byChat.set(chatId, (m = new Map()));
    return m;
  }

  private newId(bot: string, chatId: number): number {
    const k = `${bot}:${chatId}`;
    const n = (this.nextId.get(k) ?? 1000) + 1;
    this.nextId.set(k, n);
    return n;
  }

  private chatObj(chatId: number) {
    if (chatId > 0) return { id: chatId, type: 'private', first_name: `u${chatId}` };
    return { id: chatId, type: 'supergroup', title: `g${chatId}`, ...(this.forumChats.has(chatId) ? { is_forum: true } : {}) };
  }

  private async handle(req: http.IncomingMessage, raw: Buffer, res: http.ServerResponse): Promise<void> {
    const file = /^\/file\/bot([^/]+)\/(.+)$/.exec(req.url || '');
    if (file) {
      res.writeHead(200).end(Buffer.from(`file ${file[2]}`));
      return;
    }
    const m = /^\/bot([^/]+)\/(\w+)/.exec(req.url || '');
    const bot = m && this.bots.get(m[1]);
    if (!m || !bot) return void res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error_code: 404, description: 'Not Found' }));
    const ctype = String(req.headers['content-type'] || '');
    let body: any = {};
    try {
      body = ctype.startsWith('multipart/') ? parseMultipart(raw, ctype) : raw.length ? JSON.parse(raw.toString('utf8')) : {};
    } catch {
      body = {};
    }
    const method = m[2];
    if (method !== 'getUpdates') this.calls.push({ bot: bot.username, method, body, at: Date.now() });
    const reply = (result: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
    const fail = (code: number, description: string) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error_code: code, description }));
    try {
      const o = this.overrides[method];
      if (o) {
        const r = o(bot, body);
        if (r !== undefined) return reply(r);
      }
      reply(await this.dispatch(bot, method, body));
    } catch (e: any) {
      fail(e?.code ?? 400, e?.description ?? String(e?.message ?? e));
    }
  }

  private keyboard(body: any): Msg['buttons'] {
    const rm = typeof body.reply_markup === 'string' ? JSON.parse(body.reply_markup) : body.reply_markup;
    return (rm?.inline_keyboard ?? []).map((row: any[]) => row.map((b) => ({ text: b.text, data: b.callback_data, url: b.url, web_app: b.web_app })));
  }

  private store(bot: FakeBot, body: any, kind: Msg['kind'], text: string, extra: Partial<Msg> = {}): any {
    const chatId = Number(body.chat_id);
    const id = this.newId(bot.username, chatId);
    const threadId = body.message_thread_id ? Number(body.message_thread_id) : undefined;
    const rp = typeof body.reply_parameters === 'string' ? JSON.parse(body.reply_parameters) : body.reply_parameters;
    const msg: Msg = { chatId, id, threadId, text, kind, buttons: this.keyboard(body), deleted: false, edits: 0, replyTo: rp?.message_id, ...extra };
    this.chatMap(bot.username, chatId).set(id, msg);
    return {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      chat: this.chatObj(chatId),
      from: { id: bot.id, is_bot: true, first_name: bot.username, username: bot.username },
      ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}),
      ...(kind === 'text' ? { text } : {}),
      ...(kind === 'photo' ? { photo: [{ file_id: 'p', file_unique_id: 'p', width: 1, height: 1 }] } : {}),
      ...(kind === 'document' ? { document: { file_id: 'd', file_unique_id: 'd', file_name: extra.fileName } } : {}),
    };
  }

  private find(bot: FakeBot, body: any): Msg {
    const m = this.chatMap(bot.username, Number(body.chat_id)).get(Number(body.message_id));
    if (!m || m.deleted) throw { code: 400, description: 'Bad Request: message to edit not found' };
    return m;
  }

  private async dispatch(bot: FakeBot, method: string, body: any): Promise<unknown> {
    switch (method) {
      case 'getMe':
        return { id: bot.id, is_bot: true, first_name: bot.username, username: bot.username, can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false };
      case 'getUpdates': {
        const offset = Number(body.offset ?? 0);
        if (offset) bot.queue = bot.queue.filter((u) => u.update_id >= offset);
        if (!bot.queue.length && Number(body.timeout ?? 0) > 0) {
          await new Promise<void>((r) => {
            const t = setTimeout(r, 400);
            bot.waiters.push(() => (clearTimeout(t), r()));
          });
        }
        const allowed: string[] | undefined = body.allowed_updates;
        return bot.queue.filter((u) => !allowed || Object.keys(u).some((k) => k !== 'update_id' && allowed.includes(k)));
      }
      case 'sendMessage':
        return this.store(bot, body, 'text', String(body.text ?? ''));
      case 'sendRichMessage':
        return this.store(bot, body, 'rich', String(body.rich_message?.markdown ?? ''));
      case 'sendPhoto':
        return this.store(bot, body, 'photo', String(body.caption ?? ''), { caption: body.caption });
      case 'sendDocument':
        return this.store(bot, body, 'document', String(body.caption ?? ''), { caption: body.caption, fileName: body.__file_document });
      case 'sendMediaGroup': {
        // One stored photo per item (caption on the first), each replying where the album replies.
        const media = typeof body.media === 'string' ? JSON.parse(body.media) : body.media;
        return (media as any[]).map((it) => this.store(bot, body, 'photo', String(it.caption ?? ''), { caption: it.caption }));
      }
      case 'sendVoice':
      case 'sendAudio':
        return this.store(bot, body, 'voice', String(body.caption ?? ''));
      case 'editMessageText': {
        const m = this.find(bot, body);
        const text = body.rich_message ? String(body.rich_message.markdown ?? '') : String(body.text ?? '');
        const buttons = this.keyboard(body);
        if (text === m.text && JSON.stringify(buttons) === JSON.stringify(m.buttons)) throw { code: 400, description: 'Bad Request: message is not modified' };
        m.text = text;
        m.buttons = buttons;
        m.edits++;
        return true;
      }
      case 'editMessageMedia': {
        const m = this.find(bot, body);
        const media = typeof body.media === 'string' ? JSON.parse(body.media) : body.media;
        m.caption = media?.caption;
        m.text = String(media?.caption ?? '');
        m.buttons = this.keyboard(body);
        m.edits++;
        return true;
      }
      case 'editMessageCaption': {
        const m = this.find(bot, body);
        m.caption = body.caption;
        m.text = String(body.caption ?? '');
        m.edits++;
        return true;
      }
      case 'editMessageReplyMarkup': {
        const m = this.find(bot, body);
        m.buttons = this.keyboard(body);
        m.edits++;
        return true;
      }
      case 'deleteMessage': {
        const m = this.find(bot, body);
        m.deleted = true;
        return true;
      }
      case 'pinChatMessage': {
        const m = this.find(bot, body);
        m.pinned = true;
        return true;
      }
      case 'unpinChatMessage':
      case 'unpinAllChatMessages':
        return true;
      case 'createForumTopic': {
        const id = ++this.topicId;
        return { message_thread_id: id, name: body.name, icon_color: 0 };
      }
      case 'getChat':
        return { ...this.chatObj(Number(body.chat_id)) };
      case 'getChatMember':
        return { status: this.chatAdmins.has(`${body.user_id}:${body.chat_id}`) ? 'administrator' : 'member', user: { id: Number(body.user_id), is_bot: false, first_name: 'x' } };
      case 'getChatAdministrators':
        return [];
      case 'getChatMemberCount':
        return 3;
      case 'getFile':
        return { file_id: body.file_id, file_unique_id: body.file_id, file_size: 10, file_path: `files/${body.file_id}.bin` };
      case 'sendMessageDraft':
      case 'sendRichMessageDraft':
      case 'sendChatAction':
      case 'setMessageReaction':
      case 'setMyCommands':
      case 'deleteMyCommands':
      case 'answerCallbackQuery':
      case 'setChatMenuButton':
      case 'editForumTopic':
      case 'leaveChat':
      case 'setChatTitle':
      case 'deleteWebhook':
      case 'close':
      case 'logOut':
        return true;
      default:
        return true;
    }
  }

  // ------------------------------------------------------------------ user side

  push(bot: FakeBot, update: any): number {
    const u = { update_id: this.updateId++, ...update };
    bot.queue.push(u);
    for (const w of bot.waiters.splice(0)) w();
    return u.update_id;
  }

  private userMsgId = 1;
  /** A user posts a message. Returns its message id. */
  say(bot: FakeBot, text: string, o: { chat?: number; from?: number; thread?: number; replyTo?: { id: number; fromBot?: boolean; text?: string }; extra?: any; username?: string } = {}): number {
    const from = o.from ?? OWNER;
    const chatId = o.chat ?? from;
    const id = this.userMsgId++ + 10;
    const ents: any[] = [];
    const cm = /^\/[a-z_]+(?:@\w+)?/i.exec(text);
    if (cm) ents.push({ type: 'bot_command', offset: 0, length: cm[0].length });
    for (const mm of text.matchAll(/@\w+/g)) if (!cm || mm.index! >= cm[0].length) ents.push({ type: 'mention', offset: mm.index!, length: mm[0].length });
    this.push(bot, {
      message: {
        message_id: id,
        date: Math.floor(Date.now() / 1000),
        chat: this.chatObj(chatId),
        from: { id: from, is_bot: false, first_name: `u${from}`, ...(o.username ? { username: o.username } : {}) },
        text,
        ...(ents.length ? { entities: ents } : {}),
        ...(o.thread ? { message_thread_id: o.thread, is_topic_message: true } : {}),
        ...(o.replyTo
          ? { reply_to_message: { message_id: o.replyTo.id, date: 0, chat: this.chatObj(chatId), ...(o.replyTo.text ? { text: o.replyTo.text } : {}), from: o.replyTo.fromBot ? { id: bot.id, is_bot: true, first_name: bot.username, username: bot.username } : { id: from, is_bot: false, first_name: 'x' } } }
          : {}),
        ...(o.extra ?? {}),
      },
    });
    return id;
  }

  /** A user presses an inline button. Resolves with the toast text. */
  async press(bot: FakeBot, msg: Msg, label: RegExp | string, from = OWNER, timeout = 15000): Promise<string> {
    const b = msg.buttons.flat().find((x) => (typeof label === 'string' ? x.text === label : label.test(x.text)));
    if (!b?.data) throw new Error(`no button ${label} on message ${msg.id}: ${JSON.stringify(msg.buttons)}`);
    const id = `cb${this.updateId}`;
    this.push(bot, {
      callback_query: {
        id,
        from: { id: from, is_bot: false, first_name: `u${from}` },
        chat_instance: 'ci',
        data: b.data,
        message: { message_id: msg.id, date: 0, chat: this.chatObj(msg.chatId), ...(msg.threadId ? { message_thread_id: msg.threadId, is_topic_message: true } : {}), text: msg.text, reply_markup: { inline_keyboard: msg.buttons.map((r) => r.map((x) => ({ text: x.text, callback_data: x.data }))) } },
      },
    });
    const c = await waitFor(() => this.calls.find((x) => x.method === 'answerCallbackQuery' && x.body.callback_query_id === id), timeout, `toast for ${label}`);
    return String(c.body.text ?? '');
  }

  /** Messages a user sees in a chat (optionally one topic), oldest first. */
  visible(bot: FakeBot, chatId: number, thread?: number): Msg[] {
    return [...this.chatMap(bot.username, chatId).values()].filter((m) => !m.deleted && (thread === undefined || m.threadId === thread)).sort((a, b) => a.id - b.id);
  }

  all(bot: FakeBot, chatId: number): Msg[] {
    return [...this.chatMap(bot.username, chatId).values()].sort((a, b) => a.id - b.id);
  }

  /** Wait until a visible message matches; returns it. Messages up to `after` (an id) are ignored. */
  waitMsg(bot: FakeBot, re: RegExp, o: { chat?: number; thread?: number; after?: number; timeout?: number; kind?: Msg['kind']; where?: (m: Msg) => boolean } = {}): Promise<Msg> {
    const chat = o.chat ?? OWNER;
    return waitFor(
      () => this.visible(bot, chat, o.thread).find((m) => m.id > (o.after ?? 0) && (!o.kind || m.kind === o.kind) && re.test(m.text) && (!o.where || o.where(m))),
      o.timeout ?? 20000,
      `message ${re} in chat ${chat}${o.thread ? ` topic ${o.thread}` : ''}; visible:\n${this.visible(bot, chat, o.thread)
        .map((m) => `  #${m.id} [${m.kind}${m.threadId ? ` t${m.threadId}` : ''}] ${m.text.slice(0, 160).replace(/\n/g, ' ⏎ ')}`)
        .join('\n')}`,
    );
  }

  lastId(bot: FakeBot, chatId: number): number {
    const a = this.all(bot, chatId);
    return a.length ? a[a.length - 1].id : 0;
  }
}

export async function waitFor<T>(fn: () => T | undefined | false | null, ms = 20000, what = 'condition'): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    let v: T | undefined | false | null;
    try {
      v = fn();
    } catch {
      v = undefined;
    }
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${typeof what === 'string' ? what : ''}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A TCP port nothing listens on right now (the kernel picks it; a fixed random range collides). */
export async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

/** Environment without the variables that would leak a parent bridge or a real daemon into the test. */
export function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(TGMUX_|BOTMUX_)/.test(k) || k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) continue;
    if (/^(https?|all|no)_proxy$/i.test(k) || k === 'BASH_ENV' || k === 'ENV') continue;
    env[k] = v;
  }
  return { ...env, NODE_OPTIONS: '', TGMUX_NO_SYSTEMD: '1', ...extra };
}

export interface DaemonOpts {
  /** config.json overrides (merged over the defaults below). */
  config?: Record<string, unknown>;
  /** Extra bots: name → [token, username]; tokens go in TGMUX_BOT_TOKEN_<NAME>. */
  extraBots?: Record<string, [string, string]>;
  env?: Record<string, string>;
}

/** One isolated tgmux home + fake Telegram + daemon process. */
export class E2E {
  tg = new FakeTelegram();
  home: string;
  work: string;
  sock: string;
  tmuxSocket: string;
  bot!: FakeBot;
  extra: Record<string, FakeBot> = {};
  proc?: ChildProcess;
  out = '';
  dashPort = 0;
  fakeLog: string;
  private opts: DaemonOpts = {};
  private exitCode?: Promise<number | null>;

  constructor(public name: string) {
    this.home = fs.mkdtempSync(path.join(os.tmpdir(), `tgmux-e2e-${name}-`));
    this.work = path.join(this.home, 'work');
    fs.mkdirSync(this.work, { recursive: true });
    fs.mkdirSync(path.join(this.home, 'userhome'), { recursive: true });
    this.sock = path.join(this.home, 'd.sock');
    this.tmuxSocket = `tgmux-qa-${name}-${process.pid}`;
    this.fakeLog = path.join(this.home, 'fake.log');
    this.writeLauncher();
  }

  /** The tgmux command hooks and the fake agent run (the TypeScript sources; no build needed).
   *  Written up front: a daemon started with spawn() alone (a hub standby) installs hooks too. */
  private writeLauncher(): string {
    const dir = path.join(this.home, 'agent');
    fs.mkdirSync(dir, { recursive: true });
    const tg = path.join(dir, 'tgmux');
    fs.writeFileSync(tg, `#!/bin/sh\nexec "${process.execPath}" --import "${TSX}" "${path.join(ROOT, 'src', 'cli.ts')}" "$@"\n`, { mode: 0o755 });
    return tg;
  }

  /** The fake claude, wired to this daemon's tgmux launcher and log. */
  private writeFake(): string {
    const dir = path.join(this.home, 'agent');
    const tg = this.writeLauncher();
    const script = path.join(dir, 'claude');
    fs.copyFileSync(path.join(ROOT, 'test', 'fixtures', 'fake-claude.sh'), script);
    fs.chmodSync(script, 0o755);
    fs.writeFileSync(path.join(dir, 'fake-claude.env'), `FAKE_TGMUX='${tg}'\nFAKE_LOG='${this.fakeLog}'\n`);
    return script;
  }

  async start(o: DaemonOpts = {}): Promise<void> {
    this.opts = o;
    await this.tg.start();
    this.bot = this.tg.addBot('111111:AAAA', 'mainbot');
    for (const [name, [token, username]] of Object.entries(o.extraBots ?? {})) this.extra[name] = this.tg.addBot(token, username);
    const fake = this.writeFake();
    this.dashPort = await freePort();
    const cfg = {
      allowedUsers: [OWNER, FRIEND],
      admins: [OWNER],
      defaultCwd: this.work,
      defaultAgent: 'fake',
      agents: { fake: { driver: 'adapter', cli: 'claude-code', command: [fake], description: 'fake claude' } },
      dashboard: { host: '127.0.0.1', port: this.dashPort },
      timezone: 'UTC',
      welcomeDm: false,
      screenshot: { defaultMode: 'hidden' },
      ...(o.extraBots ? { bots: [{ name: 'main' }, ...Object.keys(o.extraBots).map((name) => ({ name }))] } : {}),
      ...o.config,
      // Most suites exercise the forum-topic /g backend; the shipped default is request_chat.
      group: { backend: 'topic', ...((o.config as any)?.group ?? {}) },
    };
    this.cfg = cfg;
    this.writeConfig();
    await this.spawn();
  }

  private cfg: Record<string, any> = {};

  /** Replace config.json (for a daemon set up by hand instead of start()). */
  useConfig(cfg: Record<string, any>): void {
    this.cfg = cfg;
    if (cfg.dashboard?.port) this.dashPort = cfg.dashboard.port;
    this.writeConfig();
  }

  private writeConfig(): void {
    fs.writeFileSync(path.join(this.home, 'config.json'), JSON.stringify(this.cfg, null, 2), { mode: 0o600 });
  }

  /** The dashboard is on (the default) unless the test's config turned it off. */
  private get dashboardOn(): boolean {
    return this.cfg.dashboard?.enabled !== false;
  }

  env(): NodeJS.ProcessEnv {
    const bots: Record<string, string> = {};
    for (const [name, b] of Object.entries(this.extra)) bots[`TGMUX_BOT_TOKEN_${name.toUpperCase()}`] = b.token;
    return cleanEnv({
      // A private HOME: nothing reads the developer's ~/.claude, ~/.codex or real tgmux state.
      HOME: path.join(this.home, 'userhome'),
      TGMUX_HOME: this.home,
      TGMUX_SOCK: this.sock,
      TGMUX_TMUX_SOCKET: this.tmuxSocket,
      TGMUX_TELEGRAM_API: this.tg.url,
      TGMUX_BOT_TOKEN: this.bot.token,
      TGMUX_MASTER_KEY: 'e2e-test-master-key-0123456789abcdef',
      TGMUX_TIMEZONE: 'UTC',
      // Hook commands the adapters install run the test's tgmux (the sources), not a build.
      TGMUX_LAUNCHER: path.join(this.home, 'agent', 'tgmux'),
      ...bots,
      ...(this.opts.env ?? {}),
    });
  }

  /**
   * Start the daemon and wait until it polls, serves IPC and (when enabled) the dashboard listens.
   * The dashboard port is picked free, but something else can take it before the daemon binds it:
   * then the daemon runs on without a dashboard, so restart it on another free port (bounded).
   */
  async spawn(args: string[] = ['start']): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      await this.spawnOnce(args);
      if (!(args[0] === 'start' && this.dashboardOn)) return;
      const r = await waitFor(() => (/dashboard listening on/.test(this.out) ? 'ok' : /dashboard failed to start/.test(this.out) ? 'failed' : undefined), 30000, `dashboard start; log:\n${this.out}`);
      if (r === 'ok') return;
      if (attempt >= 3 || !/EADDRINUSE/.test(this.out)) throw new Error(`dashboard did not start:\n${this.out}`);
      await this.stop();
      this.dashPort = await freePort();
      this.cfg.dashboard = { ...this.cfg.dashboard, port: this.dashPort };
      this.writeConfig();
    }
  }

  private async spawnOnce(args: string[]): Promise<void> {
    this.out = '';
    const p = spawn(process.execPath, ['--import', TSX, path.join(ROOT, 'src', 'cli.ts'), ...args], { cwd: this.work, env: this.env(), stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = p;
    p.stdout!.on('data', (d) => (this.out += d));
    p.stderr!.on('data', (d) => (this.out += d));
    this.exitCode = new Promise((r) => p.on('exit', (c) => r(c)));
    await waitFor(() => /telegram: polling/.test(this.out) && /ipc listening/.test(this.out), 30000, `daemon start; log:\n${this.out}`).catch((e) => {
      throw new Error(`${e.message}\n${this.out}`);
    });
  }

  /** SIGTERM; resolves with [exit code, ms taken]. */
  async stop(): Promise<[number | null, number]> {
    if (!this.proc || this.proc.exitCode !== null) return [this.proc?.exitCode ?? null, 0];
    const t0 = Date.now();
    this.proc.kill('SIGTERM');
    const timer = setTimeout(() => this.proc?.kill('SIGKILL'), 15000);
    const code = await this.exitCode!;
    clearTimeout(timer);
    return [code, Date.now() - t0];
  }

  /** Daemon log lines that mean a bug no matter which scenario ran. */
  problems(): string[] {
    return this.out.split('\n').filter((l) => /unhandled rejection|telegram handler error|TypeError|ReferenceError/.test(l));
  }

  async close(): Promise<void> {
    await this.stop().catch(() => {});
    const bad = this.problems();
    spawnSync('tmux', ['-L', this.tmuxSocket, 'kill-server'], { stdio: 'ignore' });
    // tmux leaves the socket file behind after kill-server
    const dir = process.env.TMUX_TMPDIR || '/tmp';
    if (typeof process.getuid === 'function') fs.rmSync(path.join(dir, `tmux-${process.getuid()}`, this.tmuxSocket), { force: true });
    this.tg.stop();
    if (!process.env.E2E_KEEP) fs.rmSync(this.home, { recursive: true, force: true });
    if (bad.length) throw new Error(`daemon log of ${this.name} shows errors:\n${bad.join('\n')}`);
  }

  /** Run a `tgmux` CLI command against this home (no session credentials). */
  cli(args: string[], env: Record<string, string> = {}): { code: number | null; out: string; err: string } {
    const r = spawnSync(process.execPath, ['--import', TSX, path.join(ROOT, 'src', 'cli.ts'), ...args], { cwd: this.work, env: { ...this.env(), ...env }, encoding: 'utf8', timeout: 30000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  }

  say(text: string, o: Parameters<FakeTelegram['say']>[2] = {}): number {
    return this.tg.say(this.bot, text, o);
  }

  waitMsg(re: RegExp, o: Parameters<FakeTelegram['waitMsg']>[2] = {}): Promise<Msg> {
    return this.tg.waitMsg(this.bot, re, o);
  }

  visible(chat = OWNER, thread?: number): Msg[] {
    return this.tg.visible(this.bot, chat, thread);
  }

  lastId(chat = OWNER): number {
    return this.tg.lastId(this.bot, chat);
  }

  press(msg: Msg, label: RegExp | string, from = OWNER): Promise<string> {
    return this.tg.press(this.bot, msg, label, from);
  }

  /** Send a slash command and wait for the next bot message in that chat matching `re`. */
  async cmd(text: string, re: RegExp, o: { chat?: number; from?: number; thread?: number; timeout?: number } = {}): Promise<Msg> {
    const after = this.lastId(o.chat ?? o.from ?? OWNER);
    this.say(text, o);
    return this.waitMsg(re, { chat: o.chat ?? o.from ?? OWNER, thread: o.thread, after, timeout: o.timeout ?? 15000 });
  }

  /** Lines the fake agent logged ("argv …", "msg …"). */
  fakeLines(): string[] {
    return fs.existsSync(this.fakeLog) ? fs.readFileSync(this.fakeLog, 'utf8').split('\n').filter(Boolean) : [];
  }

  state(): any {
    return JSON.parse(fs.readFileSync(path.join(this.home, 'state.json'), 'utf8'));
  }

  /** Wait until no session has a turn running (a message sent right after a final can still join that turn). */
  async idle(timeout = 30000): Promise<void> {
    const host = fs.readFileSync(path.join(this.home, 'api', 'host.token'), 'utf8').trim();
    const status = () =>
      new Promise<any[]>((resolve, reject) => {
        const c = net.createConnection(this.sock);
        let buf = '';
        c.setEncoding('utf8');
        c.on('connect', () => c.write(JSON.stringify({ op: 'status', host }) + '\n'));
        c.on('data', (d) => (buf += d));
        c.on('end', () => {
          try {
            const r = JSON.parse(buf);
            r.ok ? resolve(r.data) : reject(new Error(r.error));
          } catch (e) {
            reject(e);
          }
        });
        c.on('error', reject);
      });
    await sleep(500);
    for (const t0 = Date.now(); ; await sleep(250)) {
      if (!(await status()).some((r) => r.busy)) return;
      if (Date.now() - t0 > timeout) throw new Error('timeout waiting for all sessions to be idle');
    }
  }

  tmux(args: string[]): string {
    return spawnSync('tmux', ['-L', this.tmuxSocket, ...args], { encoding: 'utf8' }).stdout ?? '';
  }

  async http(method: string, p: string, o: { body?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> {
    const data = o.body === undefined ? undefined : typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: this.dashPort, method, path: p, headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...(o.headers ?? {}) } }, (res) => {
        let s = '';
        res.on('data', (c) => (s += c));
        res.on('end', () => {
          let body: any = s;
          try {
            body = JSON.parse(s);
          } catch {}
          resolve({ status: res.statusCode ?? 0, body, headers: res.headers });
        });
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }
}
