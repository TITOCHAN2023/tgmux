import { audit } from './audit.js';
import type { BotConfig, Config } from './config.js';
import { expandHome, loadToken, secrets, tokenEnv } from './config.js';
import { escapeHtml, mdToHtml } from './render.js';
import { botOf, type SessionRec, type Target } from './store.js';
import type { DraftOpts, FileOpts, PhotoOpts, SendOpts, Transport } from './transport.js';
import { t } from './i18n/index.js';

/**
 * Several Telegram bots in one daemon.
 *
 * Every conversation key carries the bot name (`<bot>/<chat>:<thread>`), so each bot has
 * its own sessions, prefs and history in the same chat. One Manager serves all bots and
 * talks to them through a BotRouter that picks the transport by `target.bot`.
 *
 * Collaboration: `tgmux bots` lists the bots, `tgmux handoff <bot> <msg>` posts a visible
 * hand-off message (from the current bot, mentioning the other one) and delivers the
 * message in-process to the other bot's session in the same chat/topic. Telegram bots do
 * not see each other's messages unless bot-to-bot communication is enabled in BotFather
 * (Bot API 10.0); in-process delivery does not depend on that.
 */

export const DEFAULT_BOT = 'main';
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export interface BotSpec extends BotConfig {
  tokenSecret: string;
  primary: boolean;
}

/** Bots from config; without `bots` a single primary bot named "main" (today's single-bot setup). */
export function resolveBots(cfg: Pick<Config, 'bots'>): BotSpec[] {
  const list = cfg.bots?.length ? cfg.bots : [{ name: DEFAULT_BOT }];
  const seen = new Set<string>();
  return list.map((b, i) => {
    const name = String(b.name ?? '').toLowerCase();
    if (!NAME_RE.test(name)) throw new Error(`bots[${i}].name "${b.name}" must be 1-32 chars of a-z 0-9 _ -`);
    if (seen.has(name)) throw new Error(`duplicate bot name "${name}"`);
    seen.add(name);
    return {
      ...b,
      name,
      tokenSecret: b.tokenSecret || (i === 0 ? 'bot-token' : `bot-token-${name}`),
      defaultCwd: b.defaultCwd ? expandHome(b.defaultCwd) : undefined,
      allowedUsers: b.allowedUsers?.map(Number).filter(Number.isFinite),
      allowedBots: b.allowedBots?.map(Number).filter(Number.isFinite),
      admins: b.admins?.map(Number).filter(Number.isFinite),
      primary: i === 0,
    };
  });
}

/** Environment variable with the token of an additional bot. */
export const tokenEnvKey = (name: string): string => `TGMUX_BOT_TOKEN_${name.toUpperCase().replace(/-/g, '_')}`;

/** Token of a bot: the primary keeps today's lookup (env, legacy file, `bot-token`); others use their secret or TGMUX_BOT_TOKEN_<NAME>. */
export function loadBotToken(spec: BotSpec): string {
  if (spec.primary && spec.tokenSecret === 'bot-token') return loadToken();
  const env = tokenEnv(tokenEnvKey(spec.name));
  if (env) return env;
  const t = secrets().get(spec.tokenSecret);
  if (!t) throw new Error(`no token for bot "${spec.name}": run \`tgmux secret set ${spec.tokenSecret}\``);
  return t;
}

/** Routes transport calls to the bot named in the target. */
export class BotRouter implements Transport {
  private tx = new Map<string, Transport>();

  add(bot: string, tx: Transport): void {
    this.tx.set(bot, tx);
  }

  remove(bot: string): void {
    this.tx.delete(bot);
  }

  has(bot: string): boolean {
    return this.tx.has(bot);
  }

  of(t: Target): Transport {
    const tx = this.tx.get(botOf(t));
    if (!tx) throw new Error(`bot "${botOf(t)}" is not running`);
    return tx;
  }

  send(t: Target, html: string, opts?: SendOpts) {
    return this.of(t).send(t, html, opts);
  }
  edit(t: Target, id: number, html: string, opts?: SendOpts) {
    return this.of(t).edit(t, id, html, opts);
  }
  sendFile(t: Target, file: string, caption?: string, opts?: FileOpts) {
    return this.of(t).sendFile(t, file, caption, opts);
  }
  sendMediaGroup(t: Target, files: string[], opts?: FileOpts & { caption?: string }): Promise<void> {
    const tx = this.of(t);
    return tx.sendMediaGroup ? tx.sendMediaGroup(t, files, opts) : Promise.reject(new Error('albums are not supported here'));
  }
  typing(t: Target) {
    return this.of(t).typing(t);
  }
  react(t: Target, id: number, emoji: string) {
    return this.of(t).react(t, id, emoji);
  }
  createTopic(chatId: number, name: string, bot?: string): Promise<number> {
    const tx = this.of({ chatId, bot });
    if (!tx.createTopic) return Promise.reject(new Error('topics are not supported here'));
    return tx.createTopic(chatId, name);
  }
  // ---- display (src/display.ts)
  sendPhoto(t: Target, png: Buffer, opts?: PhotoOpts): Promise<number> {
    const tx = this.of(t);
    return tx.sendPhoto ? tx.sendPhoto(t, png, opts) : Promise.reject(new Error('photos are not supported here'));
  }
  editPhoto(t: Target, id: number, png: Buffer, opts?: PhotoOpts): Promise<void> {
    const tx = this.of(t);
    return tx.editPhoto ? tx.editPhoto(t, id, png, opts) : Promise.reject(new Error('photos are not supported here'));
  }
  draft(t: Target, draftId: number, html: string, opts?: DraftOpts): Promise<void> {
    const tx = this.of(t);
    return tx.draft ? tx.draft(t, draftId, html, opts) : Promise.reject(new Error('drafts are not supported here'));
  }
  richDraft(t: Target, draftId: number, markdown: string, opts?: DraftOpts): Promise<void> {
    const tx = this.of(t);
    return tx.richDraft ? tx.richDraft(t, draftId, markdown, opts) : Promise.reject(new Error('rich drafts are not supported here'));
  }
  deleteMessage(t: Target, id: number): Promise<void> {
    const tx = this.of(t);
    return tx.deleteMessage ? tx.deleteMessage(t, id) : Promise.reject(new Error('deleting messages is not supported here'));
  }

}

/** Runtime facts about a running bot. */
export interface BotRuntime {
  spec: BotSpec;
  /** Telegram user id of the bot (undefined in console mode). */
  id?: number;
  username?: string;
  /** Can this bot post in the chat? undefined = unknown. */
  canPost?: (chatId: number) => Promise<boolean | undefined>;
  /** getMe can_read_all_group_messages (false = Telegram privacy mode on). */
  canReadAll?: boolean;
  /** Admin of the chat (sees all messages even with privacy mode on)? */
  isAdmin?: (chatId: number) => Promise<boolean | undefined>;
}

export interface BotRow {
  name: string;
  username?: string;
  id?: number;
  primary: boolean;
  self: boolean;
  defaultAgent?: string;
  /** Present in this chat (true / false / unknown). */
  inChat?: boolean;
  // ---- data: cross-machine roster (hub)
  capabilities?: string[];
  description?: string;
  /** Registered by another daemon through the hub. */
  remote?: boolean;
  machine?: string;
  online?: boolean;
}

/** A bot another daemon registered at the hub (src/hub/roster.ts). */
export interface RemoteBot {
  id: string;
  name: string;
  username?: string;
  agent?: string;
  capabilities?: string[];
  description?: string;
  machine: string;
  online: boolean;
  acceptsHandoff?: boolean;
}

export interface HandoffDeps {
  /** Deliver a message into a bot's session for the target (creates it if needed). */
  deliver: (target: Target, text: string, fromId?: number) => Promise<void>;
  /** Person the session's turn acts for, everybody who wrote into it, and what they may do with a bot. */
  callerOf?: (sessionId: string) => number | undefined;
  peopleOf?: (sessionId: string) => number[];
  /** Would work handed to `to` leave the sandbox of this session? Without `to` (another machine): is there one to leave? */
  escapes?: (rec: SessionRec, to?: Target) => boolean;
  mayTalk?: (bot: string, chatId: number, userId: number) => boolean;
  isUser?: (bot: string, userId: number) => boolean;
  tx: Transport;
  now?: () => number;
  /** Bots of other daemons from the hub roster (cached by the caller). */
  remote?: () => Promise<RemoteBot[]>;
  /** Leave a hand-off at the hub for a bot of another machine. */
  sendRemote?: (h: { from: string; fromLabel: string; to: string; chatId: number; threadId?: number; text: string }) => Promise<void>;
}

/** Bot registry plus `tgmux bots` / `tgmux handoff`. */
export class BotHub {
  private bots = new Map<string, BotRuntime>();
  private memberCache = new Map<string, { v: boolean | undefined; at: number }>();
  private recent = new Map<string, number[]>();

  constructor(
    readonly specs: BotSpec[],
    private deps: HandoffDeps,
  ) {}

  register(rt: BotRuntime): void {
    this.bots.set(rt.spec.name, rt);
  }

  get primary(): string {
    return this.specs[0].name;
  }

  runtime(name: string): BotRuntime | undefined {
    return this.bots.get(name);
  }

  /** Telegram ids of all bots of this daemon (their messages are handled in-process, not via updates). */
  ownIds(): Set<number> {
    return new Set([...this.bots.values()].map((b) => b.id).filter((x): x is number => x !== undefined));
  }

  /** Telegram bot id as used in history records (`console` without a token). */
  historyId(name: string | undefined): string | undefined {
    const rt = this.bots.get(name || this.primary);
    return rt?.id !== undefined ? String(rt.id) : rt ? 'console' : undefined;
  }

  /** Find a bot by name, @username or numeric id. */
  find(ref: string): BotRuntime | undefined {
    const r = ref.trim().replace(/^@/, '').toLowerCase();
    for (const b of this.bots.values()) {
      if (b.spec.name === r || b.username?.toLowerCase() === r || (b.id !== undefined && String(b.id) === r)) return b;
    }
    return undefined;
  }

  private async inChat(b: BotRuntime, chatId: number): Promise<boolean | undefined> {
    if (!b.canPost) return undefined;
    const k = `${b.spec.name}:${chatId}`;
    const c = this.memberCache.get(k);
    const now = (this.deps.now ?? Date.now)();
    if (c && now - c.at < 5 * 60e3) return c.v;
    const v = await b.canPost(chatId).catch(() => undefined);
    this.memberCache.set(k, { v, at: now });
    return v;
  }

  /** Bots of this daemon; with a target, also whether each one is in that chat. */
  async list(where?: Target): Promise<BotRow[]> {
    const self = where ? botOf(where) : undefined;
    const rows: BotRow[] = [];
    for (const s of this.specs) {
      const b = this.bots.get(s.name);
      rows.push({
        name: s.name,
        username: b?.username,
        id: b?.id,
        primary: s.primary,
        self: s.name === self,
        defaultAgent: s.defaultAgent,
        inChat: where && b ? (s.name === self ? true : await this.inChat(b, where.chatId)) : undefined,
        ...(s.capabilities?.length ? { capabilities: s.capabilities } : {}),
        ...(s.description ? { description: s.description } : {}),
      });
    }
    return rows;
  }

  /** Local bots plus the hub roster's bots of other machines (never duplicates of our own ids). */
  async listAll(where?: Target): Promise<BotRow[]> {
    const rows = await this.list(where);
    if (!this.deps.remote) return rows;
    const own = new Set([...this.bots.values()].map((b) => (b.id !== undefined ? String(b.id) : undefined)).filter(Boolean));
    let remote: RemoteBot[] = [];
    try {
      remote = await this.deps.remote();
    } catch {
      return rows;
    }
    for (const r of remote) {
      if (own.has(r.id)) continue;
      rows.push({
        name: r.name,
        username: r.username,
        id: /^\d+$/.test(r.id) ? Number(r.id) : undefined,
        primary: false,
        self: false,
        defaultAgent: r.agent,
        ...(r.capabilities?.length ? { capabilities: r.capabilities } : {}),
        ...(r.description ? { description: r.description } : {}),
        remote: true,
        machine: r.machine,
        online: r.online,
      });
    }
    return rows;
  }

  /** `tgmux handoff <bot> <message>` from inside a session. */
  async handoff(rec: SessionRec, ref: string, message: string): Promise<{ bot: string; username?: string }> {
    const text = message.trim();
    if (!text) throw new Error(t('core.bots.handoff.empty'));
    if (text.length > 8000) throw new Error(t('core.bots.handoff.tooLong'));
    if (rec.status !== 'active') throw new Error('session is closed');
    const fromName = botOf(rec.target);
    const to = this.find(ref);
    if (!to && this.deps.sendRemote) {
      const far = await this.findRemote(ref);
      // The other machine cannot tell who asked, so a guest's word does not go there.
      if (far && this.deps.peopleOf?.(rec.id).some((u) => this.deps.isUser?.(fromName, u) === false)) throw new Error(t('core.bots.handoff.notAllowed', { name: far.name }));
      // Nor whether the agent there has a sandbox.
      if (far && this.deps.escapes?.(rec)) throw new Error(t('core.bots.handoff.sandbox', { name: far.name }));
      if (far) return this.handoffRemote(rec, far, text);
    }
    if (!to) throw new Error(t('core.bots.handoff.notFound', { ref }));
    if (to.spec.name === fromName) throw new Error(t('core.bots.handoff.self'));
    if ((await this.inChat(to, rec.target.chatId)) === false) {
      throw new Error(t('core.bots.handoff.notInChat', { name: to.spec.name }));
    }
    const user = this.deps.callerOf?.(rec.id);
    if (this.deps.peopleOf?.(rec.id).some((u) => this.deps.mayTalk?.(to.spec.name, rec.target.chatId, u) === false)) throw new Error(t('core.bots.handoff.notAllowed', { name: to.spec.name }));
    if (this.deps.escapes?.(rec, { ...rec.target, bot: to.spec.name })) throw new Error(t('core.bots.handoff.sandbox', { name: to.spec.name }));
    this.rateLimit(rec.target);
    const from = this.bots.get(fromName);
    const fromLabel = from?.username ? `@${from.username}` : fromName;
    const toLabel = to.username ? `@${to.username}` : to.spec.name;
    // Visible message from the current bot, addressed to the other one.
    await this.deps.tx.send(rec.target, t('core.bots.handoff.notice', { to: escapeHtml(toLabel), text: mdToHtml(text) }), { plain: t('core.bots.handoff.notice', { to: toLabel, text }) });
    const target: Target = { ...rec.target, bot: to.spec.name };
    await this.deps.deliver(target, t('core.bots.handoff.prompt', { from: fromLabel, text }), user);
    audit('bot.handoff', { from: fromName, to: to.spec.name, chatId: rec.target.chatId, threadId: rec.target.threadId ?? 0, session: rec.id });
    return { bot: to.spec.name, username: to.username };
  }

  /** A bot of another machine by @username, id, name or name@machine. */
  private async findRemote(ref: string): Promise<RemoteBot | undefined> {
    const r = ref.trim().replace(/^@/, '').toLowerCase();
    const own = this.ownIds();
    const all = ((await this.deps.remote?.().catch(() => [])) ?? []).filter((b) => !own.has(Number(b.id)));
    const hits = all.filter((b) => b.username?.toLowerCase() === r || b.id === r || b.name === r || `${b.name}@${b.machine}`.toLowerCase() === r);
    const ids = new Set(hits.map((b) => b.id));
    if (ids.size > 1) throw new Error(t('core.bots.handoff.ambiguous', { ref, list: hits.map((b) => (b.username ? `@${b.username}` : `${b.name}@${b.machine}`)).join(', ') }));
    return hits.find((b) => b.online) ?? hits[0];
  }

  private async handoffRemote(rec: SessionRec, to: RemoteBot, text: string): Promise<{ bot: string; username?: string }> {
    const label = to.username ? `@${to.username}` : `${to.name}@${to.machine}`;
    if (rec.target.chatId >= 0) throw new Error(t('core.bots.handoff.remotePrivate', { name: label }));
    if (!to.online) throw new Error(t('core.bots.handoff.remoteOffline', { name: label, machine: to.machine }));
    if (!to.acceptsHandoff) throw new Error(t('core.bots.handoff.remoteOff', { name: label, machine: to.machine }));
    this.rateLimit(rec.target);
    const fromName = botOf(rec.target);
    const from = this.bots.get(fromName);
    // Queued first: the visible notice must not announce a hand-off that never left this machine.
    await this.deps.sendRemote!({ from: this.historyId(fromName) ?? fromName, fromLabel: from?.username ? `@${from.username}` : fromName, to: to.id, chatId: rec.target.chatId, ...(rec.target.threadId ? { threadId: rec.target.threadId } : {}), text });
    await this.deps.tx.send(rec.target, t('core.bots.handoff.notice', { to: escapeHtml(label), text: mdToHtml(text) }), { plain: t('core.bots.handoff.notice', { to: label, text }) }).catch(() => {});
    audit('bot.handoff', { from: fromName, to: to.id, machine: to.machine, chatId: rec.target.chatId, threadId: rec.target.threadId ?? 0, session: rec.id });
    return { bot: to.name, username: to.username };
  }

  /** A hand-off that arrived through the hub: give it to our bot's session in that chat. */
  async receive(h: { id: string; from: string; fromLabel: string; to: string; chatId: number; threadId?: number; text: string }): Promise<boolean> {
    const to = [...this.bots.values()].find((b) => b.id !== undefined && String(b.id) === h.to);
    // Groups only, and only where Telegram confirms that our bot is a member.
    if (!to || h.chatId >= 0 || (await this.inChat(to, h.chatId)) !== true) {
      audit('bot.handoff_refused', { from: h.from, to: h.to, chatId: h.chatId });
      return false;
    }
    const target: Target = { chatId: h.chatId, ...(h.threadId ? { threadId: h.threadId } : {}), bot: to.spec.name };
    this.rateLimit(target);
    audit('bot.handoff', { from: h.from, to: to.spec.name, chatId: h.chatId, threadId: h.threadId ?? 0, via: 'hub' });
    await this.deps.deliver(target, t('core.bots.handoff.prompt', { from: h.fromLabel, text: h.text }));
    return true;
  }

  /** At most 12 hand-offs per chat/topic per 10 minutes: stops two bots from ping-ponging forever. */
  private rateLimit(tg: Target): void {
    const now = (this.deps.now ?? Date.now)();
    const k = `${tg.chatId}:${tg.threadId ?? 0}`;
    const hits = (this.recent.get(k) ?? []).filter((x) => now - x < 10 * 60e3);
    if (hits.length >= 12) throw new Error(t('core.bots.handoff.rateLimited'));
    hits.push(now);
    this.recent.set(k, hits);
  }
}

/** Prefixes console output with the bot name (console mode with several bots). */
export class LabeledTransport implements Transport {
  constructor(
    private label: string,
    private inner: Transport,
  ) {}
  private tag() {
    process.stdout.write(`\n[${this.label}]`);
  }
  send(t: Target, html: string, opts?: SendOpts) {
    this.tag();
    return this.inner.send(t, html, opts);
  }
  edit(t: Target, id: number, html: string, opts?: SendOpts) {
    return this.inner.edit(t, id, html, opts);
  }
  sendFile(t: Target, file: string, caption?: string, opts?: FileOpts) {
    this.tag();
    return this.inner.sendFile(t, file, caption, opts);
  }
  sendMediaGroup(t: Target, files: string[], opts?: FileOpts & { caption?: string }): Promise<void> {
    this.tag();
    return this.inner.sendMediaGroup ? this.inner.sendMediaGroup(t, files, opts) : Promise.reject(new Error('albums are not supported here'));
  }
  typing(t: Target) {
    return this.inner.typing(t);
  }
  react(t: Target, id: number, emoji: string) {
    this.tag();
    return this.inner.react(t, id, emoji);
  }
  createTopic(chatId: number, name: string, bot?: string): Promise<number> {
    return this.inner.createTopic ? this.inner.createTopic(chatId, name, bot) : Promise.reject(new Error('topics are not supported here'));
  }
  // ---- display (src/display.ts)
  sendPhoto(t: Target, png: Buffer, opts?: PhotoOpts): Promise<number> {
    this.tag();
    return this.inner.sendPhoto ? this.inner.sendPhoto(t, png, opts) : Promise.reject(new Error('photos are not supported here'));
  }
  editPhoto(t: Target, id: number, png: Buffer, opts?: PhotoOpts): Promise<void> {
    return this.inner.editPhoto ? this.inner.editPhoto(t, id, png, opts) : Promise.reject(new Error('photos are not supported here'));
  }
  draft(t: Target, draftId: number, html: string, opts?: DraftOpts): Promise<void> {
    return this.inner.draft ? this.inner.draft(t, draftId, html, opts) : Promise.reject(new Error('drafts are not supported here'));
  }
  richDraft(t: Target, draftId: number, markdown: string, opts?: DraftOpts): Promise<void> {
    return this.inner.richDraft ? this.inner.richDraft(t, draftId, markdown, opts) : Promise.reject(new Error('rich drafts are not supported here'));
  }
  deleteMessage(t: Target, messageId: number): Promise<void> {
    return this.inner.deleteMessage ? this.inner.deleteMessage(t, messageId) : Promise.reject(new Error('deleting messages is not supported here'));
  }

}

export function formatBots(rows: BotRow[]): string {
  if (!rows.length) return t('core.bots.list.none');
  const line = (r: BotRow) => {
    const tags = [r.self ? t('core.bots.list.self') : '', r.primary ? t('core.bots.list.primary') : '', r.inChat === true ? t('core.bots.list.inChat') : r.inChat === false ? t('core.bots.list.notInChat') : '', r.remote ? (r.online ? t('core.bots.list.online') : t('core.bots.list.offline')) : '']
      .filter(Boolean)
      .join(t('core.bots.list.sep'));
    const caps = r.capabilities?.length ? t('core.bots.list.caps', { caps: r.capabilities.join(', ') }) : '';
    return `${r.name}${r.username ? `  @${r.username}` : ''}${r.defaultAgent ? `  agent=${r.defaultAgent}` : ''}${caps}${tags ? t('core.bots.list.tags', { tags }) : ''}`;
  };
  const local = rows.filter((r) => !r.remote);
  const remote = rows.filter((r) => r.remote);
  const out = local.map(line);
  if (remote.length) {
    out.push('', t('core.bots.list.remoteHeader'));
    for (const r of remote) out.push(`  [${r.machine}] ${line(r)}`);
  }
  return out.join('\n');
}
