/**
 * `/g` / `/group`, `/t`, `/tw`, `/reply-mode`, `/workspace`, plus the routing that makes
 * "the whole group (topic) is one session" work. See src/group/types.ts for the backends.
 */
import { InputFile } from 'grammy';
import { isAdmin } from '../admin.js';
import { runsSandboxed } from '../access/opts.js';
import { audit } from '../audit.js';
import type { BotSpec } from '../bots.js';
import type { Config } from '../config.js';
import { t } from '../i18n/index.js';
import { withTargetLocale } from '../i18n/resolve.js';
import { log, warn } from '../log.js';
import type { InboundMessage } from '../manager.js';
import { escapeHtml } from '../render.js';
import { botOf, keyOf, type Store, type Target } from '../store.js';
import type { Transport } from '../transport.js';
import { isEmoji, isReplyMode, parseGroupArgs, parseGroupCreationDefaults, tagColor, tagPrefix, topicColor, type GroupArgs } from './args.js';
import { isAvatarPath, readAvatarFile, renderNameAvatar, topicIconId } from './avatar.js';
import { createRealGroup, GroupUserError, inviteLinkFor, pickTopicPlace, topicCreateError, topicLink, type GroupBotApi, type GroupBotRuntime } from './backends.js';
import { addBotLink, isCancelLabel, newRequestId, REMOVE_KEYBOARD, requestChatKeyboard, resolveSharedChat } from './request-chat.js';
import type { UserClient } from './mtproto.js';
import type { GroupStore } from './state.js';
import { generateTitle, placeholderTitle, planTitler, truncateTitle, type TitlerPlan } from './title.js';
import type { CommandMeta, GroupBackendKind, GroupCreationDefaults, GroupRec, PendingShare, PrivateReplyMode, RouteMessage } from './types.js';
import { autoBranchName, createWorktree, resolveDirArg, validBranchName, WorktreeError, type Worktree } from './worktree.js';

/**
 * Hooks into other features, attached after they exist (src/cli.ts → `attach()`); every one is
 * optional and the /g flags that need a missing one say so in the receipt.
 */
export interface GroupExtras {
  /** Does a /role profile exist (src/roles/store.ts)? */
  roleProfileExists?(name: string): boolean;
  /** Apply a profile's entry for `bot` to `chatId`; 'none' = the profile has no entry for that bot. */
  applyRoleProfile?(bot: string, chatId: number, name: string, by: number): 'applied' | 'none';
  /** Create, render and pin a project card in the new space (src/project/store.ts). Throws on failure. */
  projectCard?(dest: Target, o: { title: string; goal: string }): Promise<void>;
  /** People who wrote in a chat (/invite all), most recent first. */
  participants?(chatId: number, threadId?: number): Promise<number[]>;
  /** Close the active sessions of these bots in a chat (one topic when threadId is set); returns how many. */
  closeSessions?(chatId: number, threadId: number | undefined, bots: string[], reason: string): Promise<number>;
  /** Resume the last closed session of a conversation that has no active one. */
  resumeLast?(target: Target, by: string): Promise<boolean>;
}

export interface GroupServiceDeps {
  cfg: Config;
  specs: BotSpec[];
  store: Store;
  groups: GroupStore;
  tx: Transport;
  onMessage: (m: InboundMessage) => Promise<unknown>;
  cwdFor: (t: Target) => string;
  agentFor: (t: Target) => string;
  /** A running bot (id, username, Bot API). */
  bot: (name: string) => GroupBotRuntime | undefined;
  /** Is a bot in the chat? undefined = unknown. */
  canPost?: (bot: string, chatId: number) => Promise<boolean | undefined>;
  /** Logged-in user account for the real-group backend; undefined when not logged in. */
  userClient?: () => UserClient | undefined;
  /** Persist `group.workspaceChatId` (config.json); undefined/0 clears it. */
  saveWorkspace?: (chatId: number | undefined) => void;
  /** Override the title generator (tests). */
  titler?: (text: string, plan: TitlerPlan) => Promise<string | null>;
  extras?: GroupExtras;
  tz?: string;
  now?: () => number;
}

/** Retry spacing after a failed AI title (botmux: at least 30 s, then 2 min; three rounds). */
const TITLE_RETRY_MS = [30_000, 120_000];
const MAX_TITLE_TRIES = 3;

type Handler = (target: Target, arg: string, userId: number, meta?: CommandMeta) => Promise<string>;

export class GroupService {
  private titleBusy = new Set<string>();
  private jobs = new Set<Promise<unknown>>();
  /** Topic close / reopen, in order per conversation. */
  private topicJobs = new Map<string, Promise<unknown>>();

  constructor(private d: GroupServiceDeps) {
    d.store.nameFor = (target) => {
      const rec = d.groups.spaceOf(target.chatId, target.threadId);
      return rec && rec.titleState !== 'placeholder' ? rec.title : undefined;
    };
  }

  /** Daemon start: name the sessions of /g groups that have no name yet (created before names were taken over). */
  nameSessions(): void {
    // Open sessions first: a closed one in another group must not take the plain name.
    for (const openOnly of [true, false]) for (const rec of this.d.groups.all()) this.syncSessionTitle(rec, undefined, openOnly);
  }

  /** Wire the optional hooks into other features (roles, project card, history, sessions). */
  attach(extras: GroupExtras): void {
    this.d.extras = { ...this.d.extras, ...extras };
  }

  /**
   * Overrides for chat-feature commands (src/chatcmd/features.ts): a /g space handles `/dismiss`
   * and `/invite all` itself. undefined = not a /g space (or not `all`), the default runs.
   */
  chatHooks(): Record<'dismiss' | 'invite', (target: Target, arg: string, userId: number) => Promise<string | undefined>> {
    return {
      dismiss: (tg, a, u) => this.dismissSpace(tg, a, u),
      invite: (tg, a, u) => this.inviteAll(tg, a, u),
    };
  }

  // ---------------------------------------------------------------- hooks for tg.ts / cli.ts

  /** Extra slash commands (merge into the daemon's `commands`). */
  commands(): Record<string, Handler> {
    const g: Handler = (tg, a, u, m) => this.cmdGroup(tg, a, u, m);
    return {
      g,
      group: g,
      t: (tg, a, u, m) => this.cmdTopic(tg, a, u, m, false),
      tw: (tg, a, u, m) => this.cmdTopic(tg, a, u, m, true),
      reply_mode: (tg, a) => this.cmdReplyMode(tg, a),
      replymode: (tg, a) => this.cmdReplyMode(tg, a),
      // `/reply-mode` arrives as command "reply" with arg "-mode …" (Telegram commands cannot contain "-").
      reply: async (tg, a) => (/^-mode\b/.test(a) ? this.cmdReplyMode(tg, a.replace(/^-mode\s*/, '')) : t('automation.group.replyMode.usage')),
      workspace: (tg, a, u, m) => this.cmdWorkspace(tg, a, u, m),
      topics: (tg, a, u, m) => this.cmdTopics(tg, a, u, m),
    };
  }

  /** tg.ts `addressed` hook: in a /g topic or real group, every message goes to the creator bot's session. */
  addressed(target: Target, rawText: string, from?: { id: number; is_bot?: boolean }): boolean {
    const rec = this.d.groups.get(keyOf(target));
    if (!rec || rec.bot !== botOf(target)) return false;
    // A topic made by hand is all for the bot only while its creator is alone in it: from the first
    // message of somebody else on, the chat's mention mode decides.
    if (rec.via === 'manual' && from && from.id !== rec.createdBy) {
      if (!from.is_bot && !rec.shared) this.d.groups.update(rec, { shared: true });
      return false;
    }
    if (rec.shared) return false;
    // Someone named another bot of this daemon explicitly: that one answers, not the creator.
    const own = this.ownMentions(rawText);
    return !own.length || own.includes(botOf(target));
  }

  /**
   * tg.ts `route` hook, before a message reaches the session. Returns true when it was consumed
   * (private reply modes, rename notices). Never blocks: work runs in the background.
   */
  route(m: RouteMessage): boolean {
    const me = botOf(m.target);
    // request_chat: the user picked / created the group in Telegram's chat picker.
    if (m.chatShared) {
      if (m.chatType === 'private') this.bg(this.onShared(m));
      return true;
    }
    if (m.chatType === 'private' && !m.target.threadId && isCancelLabel(m.text)) {
      const p = this.d.groups.pendingFor(me, m.fromId, this.now());
      if (p) {
        this.d.groups.dropPending(p.requestId);
        this.bg(this.dmNoKeyboard(me, m.target.chatId, t('automation.group.rc.cancelled')));
        return true;
      }
    }
    const rec = this.d.groups.get(keyOf(m.target));
    if (m.serviceTitle !== undefined) {
      // A person renamed the topic / chat: never auto-rename it again.
      if (rec && rec.bot === me && m.serviceTitle && m.serviceTitle !== rec.title) {
        const old = rec.title;
        this.d.groups.update(rec, { title: m.serviceTitle, titleState: 'fixed' });
        this.syncSessionTitle(rec, old);
      }
      return true;
    }
    const text = m.text.trim();
    if (rec && rec.bot === me && text && !text.startsWith('/')) {
      if (rec.titleState === 'placeholder' && !rec.titleSource) this.d.groups.update(rec, { titleSource: text.slice(0, 500) });
      if (rec.titleState === 'placeholder' || rec.titleState === 'auto') this.bg(this.titleJob(rec));
    }
    if (m.chatType !== 'private' || m.target.threadId || (!text && !m.attachments?.length)) return false;
    const mode = this.replyMode(me, m.target.chatId);
    if (mode === 'topic') {
      this.bg(this.dmTopic(m));
      return true;
    }
    if (mode === 'group') {
      this.bg(this.dmGroup(m));
      return true;
    }
    return false;
  }

  /**
   * tg.ts: an operator created a topic by hand. It behaves like /t: the chat's current directory and
   * agent carry over, and when nobody else is in the group no @ is needed. (With other people around
   * the chat's mention mode keeps deciding, so their chatter does not reach the bot.)
   */
  async topicCreated(target: Target, name: string, userId: number): Promise<void> {
    const me = botOf(target);
    const key = keyOf(target);
    if (!target.threadId || this.d.groups.get(key)) return;
    const main: Target = { chatId: target.chatId, bot: me };
    const cwd = this.d.cwdFor(main);
    // Before any await: the first message may already be on its way.
    this.d.store.setPrefs(key, { cwd, agent: this.d.agentFor(main) });
    if (!(await this.elected(me, target, { messageId: 0, chatType: 'supergroup', rawText: '' })) || !(await this.onlyHuman(target.chatId))) return;
    const link = topicLink(target.chatId, target.threadId, { botUsername: this.d.bot(me)?.username });
    this.d.groups.put({
      key,
      bot: me,
      chatId: target.chatId,
      threadId: target.threadId,
      kind: 'topic',
      via: 'manual',
      title: name,
      titleState: 'fixed',
      titleTries: 0,
      createdBy: userId,
      createdAt: this.now(),
      cwd,
      agents: [],
      origin: { chatId: target.chatId },
      ...(link ? { link } : {}),
    });
    audit('group.topic', { bot: me, chatId: target.chatId, threadId: target.threadId, userId, manual: true });
    const spec = this.d.specs.find((s) => s.name === me) as { autoStartOnNewTopic?: boolean } | undefined;
    if (spec?.autoStartOnNewTopic ?? this.d.cfg.autoStartOnNewTopic) return; // the chat features post their own notice
    await this.d.tx.send(target, [t('automation.group.t.intro', { title: escapeHtml(name) }), t('automation.group.welcome.dir', { cwd: escapeHtml(cwd) }), t('automation.group.t.start')].join('\n')).catch(() => {});
  }

  /** tg.ts: an operator closed / reopened a topic in Telegram; this bot's session follows. */
  topicState(target: Target, state: 'closed' | 'reopened'): void {
    if (!target.threadId) return;
    const key = keyOf(target);
    const run = async () => {
      if (state === 'closed') await this.d.extras?.closeSessions?.(target.chatId, target.threadId, [botOf(target)], t('automation.group.topicClosedBy'));
      else await this.d.extras?.resumeLast?.(target, t('automation.group.topicReopenedBy'));
    };
    const p: Promise<unknown> = (this.topicJobs.get(key) ?? Promise.resolve())
      .then(run)
      .catch((e) => warn('topic state', e?.message || e))
      .finally(() => {
        if (this.topicJobs.get(key) === p) this.topicJobs.delete(key);
      });
    this.topicJobs.set(key, p);
    this.bg(p);
  }

  /** One person plus only this daemon's bots in the chat. */
  private async onlyHuman(chatId: number): Promise<boolean> {
    if (chatId > 0) return true;
    let bots = 0;
    let api: GroupBotApi | undefined;
    for (const s of this.d.specs) {
      const a = this.api(s.name);
      if (!a || (await this.d.canPost?.(s.name, chatId)) !== true) continue;
      bots++;
      api ??= a;
    }
    const n = await api?.getChatMemberCount?.(chatId).catch(() => undefined);
    return n !== undefined && n - bots <= 1;
  }

  /** Wait for background jobs (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.jobs.size) await Promise.allSettled([...this.jobs]);
  }

  private bg(p: Promise<unknown>): void {
    const q = p.catch((e) => warn('group', e?.message || e)).finally(() => this.jobs.delete(q));
    this.jobs.add(q);
  }

  // ---------------------------------------------------------------- /g

  private defaults(bot: string): GroupCreationDefaults {
    const spec = this.d.specs.find((s) => s.name === bot) as (BotSpec & { groupCreation?: unknown }) | undefined;
    try {
      return parseGroupCreationDefaults(spec?.groupCreation);
    } catch (e: any) {
      warn(`bots[${bot}].groupCreation`, e?.message);
      return {};
    }
  }

  private async cmdGroup(target: Target, arg: string, userId: number, meta?: CommandMeta): Promise<string> {
    const me = botOf(target);
    if (!(await this.elected(me, target, meta))) return '';
    let args: GroupArgs;
    try {
      args = parseGroupArgs(arg, this.defaults(me));
    } catch (e: any) {
      return escapeHtml(t('automation.group.g.badArgs', { error: e?.message || e, usage: groupUsage() }));
    }
    // Other bots of this daemon @-mentioned in the command join as agents.
    const mentioned = this.ownMentions(meta?.rawText ?? '').filter((n) => n !== me);
    args.agents = [...new Set([...args.agents, ...mentioned])];
    this.bg(this.createAndReport({ bot: me, origin: target, userId, meta, args, via: 'g' }));
    return '';
  }

  private async createAndReport(req: CreateReq): Promise<void> {
    try {
      const receipt = await this.create(req);
      if (receipt) await this.d.tx.send(req.origin, receipt, req.meta?.messageId ? { replyTo: req.meta.messageId } : undefined);
    } catch (e: any) {
      const msg = e instanceof GroupUserError || e instanceof WorktreeError ? e.message : t('automation.group.g.createFailed', { error: e?.message || e });
      await this.d.tx.send(req.origin, escapeHtml(msg)).catch(() => {});
    }
  }

  /** Create the dedicated conversation; returns the receipt HTML for the origin chat. */
  async create(req: CreateReq): Promise<string> {
    const { bot: me, origin, args, meta } = req;
    const quoted = meta?.replyTo;
    const task = args.autoStart ? args.body || quoted?.text?.trim() || '' : '';
    if (args.autoStart && !task && !quoted) throw new GroupUserError(t('automation.group.g.startNeedsTask'));

    // Agents: other bots of this daemon (unknown names fail before anything is created).
    const agents: string[] = [];
    for (const ref of args.agents) {
      const name = this.findBot(ref);
      if (!name) throw new GroupUserError(t('automation.group.g.unknownBot', { ref }));
      if (name !== me && !agents.includes(name)) agents.push(name);
    }

    if (args.roleProfile && this.d.extras?.roleProfileExists && !this.d.extras.roleProfileExists(args.roleProfile)) {
      throw new GroupUserError(t('automation.group.g.noProfile', { name: args.roleProfile }));
    }

    // Working directory / worktree, validated before the group exists.
    const base = this.d.cwdFor(origin);
    let cwd = args.dir ? resolveDirArg(args.dir, base) : undefined;
    // The second pass of a request_chat /g stays request_chat even if the config changed meanwhile.
    const backend = req.shared ? 'request_chat' : this.backendFor(me, args.backend);
    if (args.avatar && isAvatarPath(args.avatar)) {
      try {
        readAvatarFile(args.avatar, cwd ?? base);
      } catch (e: any) {
        throw new GroupUserError(e.message);
      }
    }
    // request_chat: nothing exists until the user picks the group (the worktree neither).
    if (backend === 'request_chat' && !req.shared) {
      if (args.branch && !validBranchName(args.branch)) throw new WorktreeError(t('automation.group.wt.badBranch', { branch: args.branch }));
      return this.requestChat(req);
    }
    // request_chat: check the picked chat before a worktree is made for it.
    let shared: Awaited<ReturnType<typeof resolveSharedChat>> | undefined;
    if (req.shared) {
      const sapi = this.api(me);
      if (!sapi) throw new GroupUserError(t('automation.group.consoleMode'));
      try {
        shared = await resolveSharedChat(sapi, req.shared.chatId, this.d.bot(me)?.id);
      } catch (e: any) {
        throw new GroupUserError(e?.message || String(e));
      }
      if (this.d.groups.spaceOf(shared.chatId)) throw new GroupUserError(t('automation.group.rc.alreadyBound', { title: shared.title ?? shared.chatId }));
    }
    // Nowhere to open a topic: offer to make the topics group now, then carry on with this /g.
    if (backend === 'topic' && this.maySetWorkspace(req.userId) && (await this.noTopicPlace(me, meta))) return this.offerForum(req, { resume: true });
    let wt: Worktree | undefined;
    if (args.branch) {
      wt = createWorktree(cwd ?? base, args.branch, { root: this.d.cfg.group?.worktreeDir, sandboxed: this.sandboxed(origin) });
      cwd = wt.path;
    }

    const notes: string[] = [];
    /** Receipt lines that are already HTML (links). */
    const htmlNotes: string[] = [];
    const api = this.api(me);
    // --tag: a topic color / icon, else a title prefix; --avatar <emoji>: a topic icon.
    let prefix = tagPrefix(args.tag, backend === 'topic');
    let iconId: string | undefined;
    if (backend === 'topic' && api) {
      for (const want of [args.avatar, args.tag]) {
        if (!isEmoji(want) || iconId) continue;
        iconId = await topicIconId(api, want!);
        if (iconId && want === args.tag) prefix = '';
        if (!iconId && want === args.avatar) notes.push(t('automation.group.avatar.noIcon', { emoji: want! }));
      }
    }
    const fixed = !args.autoStart && args.name ? args.name : undefined;
    let baseTitle = fixed ?? (task ? truncateTitle(task, this.maxLen()) : placeholderTitle(new Date(this.now()), this.d.tz));
    let titleState: GroupRec['titleState'] = fixed ? 'fixed' : task ? 'auto' : 'placeholder';
    // A group the user named in Telegram's picker keeps that name unless /g gave one.
    if (backend === 'request_chat' && !fixed && req.shared?.title) {
      baseTitle = req.shared.title;
      titleState = 'fixed';
    }
    const title = withPrefix(prefix, baseTitle);
    let dest: Target;
    let link: string | undefined;
    let kind: GroupRec['kind'];
    let channel: GroupRec['channel'];

    if (backend === 'mtproto') {
      const client = this.d.userClient?.();
      if (!client) throw new GroupUserError(t('automation.group.g.needLogin'));
      const usernames: string[] = [];
      for (const n of [me, ...agents]) {
        const u = this.d.bot(n)?.username;
        if (u) usernames.push(u);
        else notes.push(t('automation.group.g.botOffline', { bot: n }));
      }
      const r = await createRealGroup(client, title, this.d.cfg.group?.mtproto?.about ?? t('automation.group.g.about'), usernames);
      for (const f of r.failures) notes.push(t('automation.group.g.botFailure', { bot: f.bot, error: f.error }));
      dest = { chatId: r.chatId, bot: me };
      link = r.inviteLink;
      kind = 'chat';
      channel = r.channel;
    } else if (backend === 'request_chat') {
      if (!api || !shared) throw new GroupUserError(t('automation.group.consoleMode'));
      const chat = shared;
      dest = { chatId: chat.chatId, bot: me };
      kind = 'chat';
      if (title !== (req.shared!.title ?? chat.title)) await api.setChatTitle(chat.chatId, title).catch((e: any) => notes.push(t('automation.group.rc.renameFailed', { error: e?.description || e?.message || e })));
      link = await inviteLinkFor(api, chat.chatId, chat.username).catch((e: any) => void notes.push(t('automation.group.rc.linkFailed', { error: e?.description || e?.message || e })));
      // Bots cannot add bots: one-tap `startgroup` links for the other bots of this daemon.
      const adds: string[] = [];
      for (const a of agents) {
        if ((await this.d.canPost?.(a, chat.chatId)) === true) continue;
        const u = this.d.bot(a)?.username;
        adds.push(u ? `<a href="${escapeHtml(addBotLink(u))}">@${escapeHtml(u)}</a>` : escapeHtml(a));
      }
      if (adds.length) htmlNotes.push(t('automation.group.rc.addBots', { links: adds.join(t('automation.group.listSep')) }));
    } else {
      if (!api) throw new GroupUserError(t('automation.group.consoleMode'));
      const place = await pickTopicPlace(api, { chatId: origin.chatId, chatType: meta?.chatType ?? (origin.chatId > 0 ? 'private' : 'group'), isForum: meta?.isForum }, this.d.cfg.group);
      const color = topicColor(args.color ?? (args.tag ? tagColor(args.tag) : undefined) ?? this.d.cfg.group?.iconColor, this.now() / 60_000);
      let threadId: number;
      try {
        threadId = (await api.createForumTopic(place.chatId, title, { icon_color: color as any, ...(iconId ? { icon_custom_emoji_id: iconId } : {}) })).message_thread_id;
      } catch (e) {
        throw topicCreateError(e, place);
      }
      dest = { chatId: place.chatId, threadId, bot: me };
      link = topicLink(place.chatId, threadId, { chatUsername: place.chatUsername, botUsername: this.d.bot(me)?.username });
      kind = 'topic';
      if (place.where === 'workspace') {
        for (const a of agents) if ((await this.d.canPost?.(a, place.chatId)) === false) notes.push(t('automation.group.g.agentNotInWorkspace', { bot: a }));
      }
      if (place.where === 'private' && agents.length) notes.push(t('automation.group.g.privateNoAgents'));
    }

    const rec: GroupRec = {
      key: keyOf(dest),
      bot: me,
      chatId: dest.chatId,
      ...(dest.threadId ? { threadId: dest.threadId } : {}),
      kind,
      backend,
      via: req.via,
      title,
      titleState,
      titleTries: 0,
      ...(prefix ? { prefix } : {}),
      ...(channel ? { channel } : {}),
      ...(task ? { titleSource: task.slice(0, 500) } : {}),
      createdBy: req.userId,
      createdAt: this.now(),
      ...(cwd ? { cwd } : {}),
      ...(wt ? { worktree: { path: wt.path, branch: wt.branch, repo: wt.repo } } : {}),
      agents,
      origin: { chatId: origin.chatId, ...(origin.threadId ? { threadId: origin.threadId } : {}), ...(meta?.messageId ? { messageId: meta.messageId } : {}) },
      ...(link ? { link } : {}),
    };
    this.d.groups.put(rec);
    // Every bot of the group opens its sessions there in the bound directory.
    for (const b of [me, ...agents]) if (cwd) this.d.store.setPrefs(keyOf({ ...dest, bot: b }), { cwd });
    if (kind === 'chat' && args.avatar) await this.chatAvatar(api, dest.chatId, args.avatar, title, cwd ?? base, notes);
    else if (kind === 'topic' && args.avatar && !isEmoji(args.avatar)) notes.push(t('automation.group.avatar.topicEmojiOnly'));
    // --role-profile: every bot of the new group takes its entry (before the first turn).
    if (args.roleProfile) {
      if (kind !== 'chat') notes.push(t('automation.group.g.profileTopic'));
      else if (!this.d.extras?.applyRoleProfile) notes.push(t('automation.group.g.profileUnavailable'));
      else {
        for (const b of [me, ...agents]) {
          if (this.d.extras.applyRoleProfile(b, dest.chatId, args.roleProfile, req.userId) === 'none') notes.push(t('automation.group.g.profileNoEntry', { bot: b, name: args.roleProfile }));
        }
      }
    }
    log(`group: ${rec.via} ${kind} ${rec.key} by ${req.userId} (${agents.length} agents${cwd ? `, ${cwd}` : ''})`);
    audit('group.create', { bot: me, backend, chatId: dest.chatId, threadId: dest.threadId ?? 0, userId: req.userId, agents, worktree: wt?.branch });

    // Welcome message in the new place.
    const botLabel = (n: string) => (this.d.bot(n)?.username ? `@${this.d.bot(n)!.username}` : n);
    const where = kind === 'chat' ? t('automation.group.where.chat') : t('automation.group.where.topic');
    const botList = [me, ...agents].map(botLabel).map(escapeHtml).join(t('automation.group.listSep'));
    const lines = [
      `🧵 <b>${escapeHtml(title)}</b>`,
      meta?.fromName ? t('automation.group.welcome.oneSessionBy', { where, name: escapeHtml(meta.fromName) }) : t('automation.group.welcome.oneSession', { where }),
    ];
    if (cwd) lines.push(t('automation.group.welcome.dir', { cwd: escapeHtml(cwd) }));
    if (wt) lines.push(t('automation.group.welcome.worktree', { branch: escapeHtml(wt.branch), isNew: wt.newBranch ? t('automation.group.welcome.newBranch') : '' }));
    if (agents.length) lines.push(t('automation.group.welcome.bots', { bots: botList, me: escapeHtml(botLabel(me)) }));
    if (!task && !quoted) lines.push(t('automation.group.welcome.start'));
    await this.d.tx.send(dest, lines.join('\n')).catch((e) => notes.push(t('automation.group.welcome.failed', { error: e?.message || e })));
    if (args.card) {
      if (!this.d.extras?.projectCard) notes.push(t('automation.group.card.unavailable'));
      else await this.d.extras.projectCard(dest, { title, goal: task || baseTitle }).catch((e: any) => notes.push(t('automation.group.card.failed', { error: e?.message || e })));
    }

    // The quoted message, and the command itself when it carried files, follow into the new place.
    if (api) {
      for (const id of [quoted?.messageId, meta?.hasMedia ? meta.messageId : undefined]) {
        if (!id) continue;
        await api.forwardMessage(dest.chatId, origin.chatId, id, dest.threadId ? { message_thread_id: dest.threadId } : {}).catch((e: any) => notes.push(t('automation.group.g.forwardFailed', { error: e?.description || e?.message || e })));
      }
    }

    const receipt = [t('automation.group.receipt.created', { where, title: escapeHtml(title) })];
    if (link) receipt.push(`👉 <a href="${escapeHtml(link)}">${escapeHtml(link)}</a>`);
    receipt.push(task || (quoted && args.autoStart) ? t('automation.group.receipt.started', { where }) : t('automation.group.receipt.chatThere', { where }));
    if (agents.length) receipt.push(t('automation.group.receipt.bots', { bots: botList }));
    if (cwd) receipt.push(`📁 <code>${escapeHtml(cwd)}</code>`);
    for (const n of htmlNotes) receipt.push(n);
    for (const n of notes) receipt.push(`⚠️ ${escapeHtml(n)}`);

    if (args.autoStart) {
      const prompt = startPrompt(task, quoted, origin, meta);
      this.bg(
        (async () => {
          await this.d.onMessage({ target: dest, text: prompt, fromId: req.userId, ...(req.attachments?.length ? { attachments: req.attachments } : {}) });
          this.syncSessionTitle(rec);
        })(),
      );
      this.bg(this.titleJob(rec));
    }
    return receipt.join('\n');
  }

  private backendFor(bot: string, explicit?: GroupBackendKind): GroupBackendKind {
    const want = explicit ?? this.defaults(bot).backend ?? this.d.cfg.group?.backend ?? 'request_chat';
    if (want === 'auto') return this.d.userClient?.() ? 'mtproto' : 'request_chat';
    return want;
  }

  /** --avatar on a real group: setChatPhoto with the title's initials or an image file. */
  private async chatAvatar(api: GroupBotApi | undefined, chatId: number, avatar: string, title: string, base: string, notes: string[]): Promise<void> {
    if (!api?.setChatPhoto) return void notes.push(t('automation.group.avatar.failed', { error: 'setChatPhoto' }));
    try {
      let photo: InputFile | undefined;
      if (avatar.toLowerCase() === 'name') {
        const png = await renderNameAvatar(title, hashOf(`${chatId}`));
        if (!png) return void notes.push(t('automation.group.avatar.noCanvas'));
        photo = new InputFile(png, 'avatar.png');
      } else if (isAvatarPath(avatar)) {
        const f = readAvatarFile(avatar, base);
        photo = new InputFile(f.data, f.name);
      } else {
        return void notes.push(t('automation.group.avatar.chatNeedsImage'));
      }
      await api.setChatPhoto(chatId, photo);
    } catch (e: any) {
      notes.push(t('automation.group.avatar.failed', { error: e?.description || e?.message || e }));
    }
  }

  // ---------------------------------------------------------------- request_chat backend

  /** Show the chat-picker keyboard in the user's private chat and remember the /g. */
  private async requestChat(req: CreateReq): Promise<string> {
    const name = req.args.autoStart ? '' : req.args.name;
    return this.sendPicker(req, t('automation.group.rc.prompt', { name: name ? escapeHtml(name) : t('automation.group.rc.unnamed') }));
  }

  private async sendPicker(req: CreateReq, html: string, forum?: PendingShare['forum']): Promise<string> {
    const me = req.bot;
    const api = this.api(me);
    if (!api?.sendMessage) throw new GroupUserError(t('automation.group.consoleMode'));
    const requestId = newRequestId();
    const dm = req.userId;
    try {
      await api.sendMessage(dm, html, { parse_mode: 'HTML', reply_markup: requestChatKeyboard(requestId, { forum: !!forum }) });
    } catch (e: any) {
      const u = this.d.bot(me)?.username;
      throw new GroupUserError(t('automation.group.rc.dmFailed', { bot: u ? `@${u}` : me, error: e?.description || e?.message || e }));
    }
    this.d.groups.addPending(
      {
        requestId,
        bot: me,
        userId: req.userId,
        dmChatId: dm,
        createdAt: this.now(),
        ...(forum ? { forum } : {}),
        req: { origin: req.origin, ...(req.meta ? { meta: req.meta } : {}), args: req.args, via: req.via, ...(req.attachments?.length ? { attachments: req.attachments } : {}) },
      },
      this.now(),
    );
    audit('group.request_chat', { bot: me, userId: req.userId, chatId: req.origin.chatId });
    const u = this.d.bot(me)?.username;
    return req.origin.chatId === dm && !req.origin.threadId ? '' : t('automation.group.rc.checkDm', { bot: escapeHtml(u ? `@${u}` : me) });
  }

  /** chat_shared: bind the picked group and finish the /g that asked for it. */
  private async onShared(m: RouteMessage): Promise<void> {
    const me = botOf(m.target);
    const s = m.chatShared!;
    const p = this.d.groups.pending(s.requestId, this.now());
    if (!p || p.bot !== me || p.userId !== m.fromId) {
      await this.dmNoKeyboard(me, m.target.chatId, t('automation.group.rc.expired'));
      return;
    }
    this.d.groups.dropPending(s.requestId);
    if (p.forum) return this.onForumShared(m, p);
    const req: CreateReq = { bot: me, userId: p.userId, origin: p.req.origin, meta: p.req.meta, args: p.req.args, via: p.req.via, attachments: p.req.attachments, shared: { chatId: s.chatId, title: s.title, username: s.username } };
    const here = p.req.origin.chatId === m.target.chatId && !p.req.origin.threadId;
    try {
      const receipt = await this.create(req);
      await this.dmNoKeyboard(me, m.target.chatId, here ? receipt : t('automation.group.rc.done'));
      if (!here) await this.d.tx.send(p.req.origin, receipt, p.req.meta?.messageId ? { replyTo: p.req.meta.messageId } : undefined).catch(() => {});
    } catch (e: any) {
      const msg = e instanceof GroupUserError || e instanceof WorktreeError ? e.message : t('automation.group.g.createFailed', { error: e?.message || e });
      await this.dmNoKeyboard(me, m.target.chatId, escapeHtml(msg));
    }
  }

  // ---------------------------------------------------------------- /topics: one-tap topics group

  /** Topic backend, but no forum here, no workspace, and (private chats) Threaded Mode is off. */
  private async noTopicPlace(bot: string, meta?: CommandMeta): Promise<boolean> {
    if (meta?.isForum || this.d.cfg.group?.workspaceChatId) return false;
    if (meta?.chatType !== 'private') return true;
    const me = await this.api(bot)?.getMe?.().catch(() => undefined);
    return me?.has_topics_enabled === false;
  }

  /** `/topics [name]`: in a forum group, use it as the workspace; elsewhere, a button that creates one. */
  private async cmdTopics(target: Target, arg: string, userId: number, meta?: CommandMeta): Promise<string> {
    const me = botOf(target);
    if (!(await this.elected(me, target, meta))) return '';
    if (meta?.isForum) return this.cmdWorkspace(target, '', userId, meta);
    if (!this.maySetWorkspace(userId)) return t('automation.group.ws.adminOnly');
    try {
      const args: GroupArgs = { name: '', body: '', agents: [], autoStart: false };
      return await this.offerForum({ bot: me, origin: target, userId, meta, args, via: 'g' }, { name: arg.trim().split(/\r?\n/)[0].slice(0, 128) });
    } catch (e: any) {
      return escapeHtml(e?.message || String(e));
    }
  }

  private async offerForum(req: CreateReq, forum: { name?: string; resume?: boolean }): Promise<string> {
    const text = t(forum.resume ? 'automation.group.topics.promptResume' : 'automation.group.topics.prompt');
    return this.sendPicker(req, text, forum);
  }

  /** chat_shared for /topics: bind the forum as the workspace, explain it there, resume a waiting /g. */
  private async onForumShared(m: RouteMessage, p: PendingShare): Promise<void> {
    const me = p.bot;
    const dm = (html: string) => this.dmNoKeyboard(me, m.target.chatId, html);
    const api = this.api(me);
    const id = this.d.bot(me)?.id;
    if (!api) return dm(escapeHtml(t('automation.group.consoleMode')));
    if (!this.maySetWorkspace(p.userId)) return dm(t('automation.group.ws.adminOnly'));
    let chat: Awaited<ReturnType<typeof resolveSharedChat>>;
    try {
      chat = await resolveSharedChat(api, m.chatShared!.chatId, id);
    } catch (e: any) {
      return dm(escapeHtml(e?.message || String(e)));
    }
    const title = p.forum?.name || m.chatShared!.title || chat.title || String(chat.chatId);
    if (this.d.groups.spaceOf(chat.chatId)) return dm(escapeHtml(t('automation.group.rc.alreadyBound', { title })));
    if (!chat.isForum) return dm(t('automation.group.topics.notForum', { title: escapeHtml(title) }));
    if (!(await this.managesTopics(api, chat.chatId, id))) return dm(t('automation.group.topics.noRights', { title: escapeHtml(title) }));
    if (p.forum?.name && p.forum.name !== chat.title) await api.setChatTitle(chat.chatId, p.forum.name).catch((e: any) => warn('topics title', e?.description || e?.message));
    this.setWorkspace(me, chat.chatId, p.userId);
    const general: Target = { chatId: chat.chatId, bot: me };
    await this.d.tx.send(general, withTargetLocale(general, () => t('automation.group.topics.welcome'))).catch((e) => warn('topics welcome', e?.message));
    const link = chat.username ? `https://t.me/${chat.username}` : topicLink(chat.chatId, 1);
    await dm(t('automation.group.topics.done', { title: escapeHtml(title) }) + (link ? `\n👉 <a href="${escapeHtml(link)}">${escapeHtml(link)}</a>` : ''));
    if (p.forum?.resume) await this.createAndReport({ bot: me, userId: p.userId, origin: p.req.origin, meta: p.req.meta, args: p.req.args, via: p.req.via, attachments: p.req.attachments });
  }

  private async managesTopics(api: GroupBotApi, chatId: number, id: number | undefined): Promise<boolean> {
    if (id === undefined) return false;
    const member = await api.getChatMember(chatId, id).catch(() => undefined);
    return !!member && (member.status === 'creator' || (member.status === 'administrator' && !!member.can_manage_topics));
  }

  /** The workspace is shared by every bot of the daemon: an admin of one bot only may not move it. */
  private sandboxed(t: Target): boolean {
    return runsSandboxed(this.d.cfg, this.d.agentFor(t), t.bot);
  }

  private maySetWorkspace(userId: number): boolean {
    return this.d.cfg.admins.includes(userId);
  }

  private setWorkspace(bot: string, chatId: number, userId: number): void {
    this.d.saveWorkspace?.(chatId);
    this.d.cfg.group = { ...this.d.cfg.group, workspaceChatId: chatId };
    audit('group.workspace', { bot, chatId, userId });
  }

  /** A private-chat message that also takes the request_chat keyboard away. */
  private async dmNoKeyboard(bot: string, chatId: number, html: string): Promise<void> {
    const api = this.api(bot);
    if (api?.sendMessage) {
      try {
        await api.sendMessage(chatId, html, { parse_mode: 'HTML', reply_markup: REMOVE_KEYBOARD, link_preview_options: { is_disabled: true } });
        return;
      } catch (e: any) {
        warn('group dm', e?.description || e?.message);
      }
    }
    await this.d.tx.send({ chatId, bot }, html).catch(() => {});
  }

  // ---------------------------------------------------------------- /dismiss, /invite all

  private canManage(rec: GroupRec, userId: number): boolean {
    return userId === rec.createdBy || isAdmin(this.d.cfg, userId, rec.bot);
  }

  /**
   * /dismiss in a /g space. Topic: close its sessions and the topic (messages stay). Real group:
   * close every session of this daemon's bots there and leave; `/dismiss delete` deletes a group the
   * MTProto backend made, with the user account (bots cannot delete groups).
   */
  private async dismissSpace(target: Target, arg: string, userId: number): Promise<string | undefined> {
    const rec = this.d.groups.spaceOf(target.chatId, target.threadId);
    // A topic of its own inside a whole-group space is not that space: never tear the group down for it.
    if (!rec || (rec.kind === 'chat' && target.threadId)) return undefined;
    if (!this.canManage(rec, userId)) return t('automation.group.dismiss.notCreator');
    const del = /^(delete|--delete)$/i.test(arg.trim());
    const backend = rec.backend ?? (rec.kind === 'chat' ? 'mtproto' : 'topic');
    let client: UserClient | undefined;
    if (del) {
      if (backend !== 'mtproto' || !rec.channel) return t('automation.group.dismiss.cannotDelete');
      client = this.d.userClient?.();
      if (!client?.deleteGroup) return t('automation.group.dismiss.needLogin');
    }
    const bots = [rec.bot, ...rec.agents];
    const n = (await this.d.extras?.closeSessions?.(rec.chatId, rec.kind === 'topic' ? rec.threadId : undefined, bots, '/dismiss').catch(() => 0)) ?? 0;
    this.d.groups.remove(rec.key);
    audit('group.dismiss', { bot: rec.bot, backend, chatId: rec.chatId, threadId: rec.threadId ?? 0, userId, closed: n, deleted: del });
    const api = this.api(rec.bot) ?? this.api(botOf(target));
    if (rec.kind === 'topic') {
      await this.d.tx.send(target, t('automation.group.dismiss.topicDone', { n })).catch(() => {});
      await api?.closeForumTopic?.(rec.chatId, rec.threadId!).catch((e: any) => warn('closeForumTopic', e?.description || e?.message));
      return '';
    }
    if (del && client?.deleteGroup) {
      await this.d.tx.send(target, t('automation.group.dismiss.deleting', { n })).catch(() => {});
      try {
        await client.deleteGroup(rec.channel!);
        return '';
      } catch (e: any) {
        await this.d.tx.send(target, escapeHtml(t('automation.group.dismiss.deleteFailed', { error: e?.message || e }))).catch(() => {});
      }
    } else {
      await this.d.tx.send(target, t('automation.group.dismiss.chatDone', { n, hint: backend === 'mtproto' && rec.channel ? t('automation.group.dismiss.hintDelete') : t('automation.group.dismiss.hintManual') })).catch(() => {});
    }
    for (const b of bots) await this.api(b)?.leaveChat?.(rec.chatId).catch((e: any) => warn('leaveChat', e?.description || e?.message));
    return '';
  }

  /** /invite all: an invite link, DMed to the people of the chat /g came from (those who started the bot). */
  private async inviteAll(target: Target, arg: string, userId: number): Promise<string | undefined> {
    if (arg.trim().toLowerCase() !== 'all') return undefined;
    const rec = this.d.groups.spaceOf(target.chatId, target.threadId);
    if (!rec) return t('automation.group.invite.notSpace');
    if (!this.canManage(rec, userId)) return t('automation.group.dismiss.notCreator');
    const api = this.api(rec.bot) ?? this.api(botOf(target));
    if (!api?.sendMessage) return t('automation.group.consoleMode');
    // Topic: people must join the workspace first; its own link points at the topic.
    const join = rec.chatId < 0 ? await inviteLinkFor(api, rec.chatId).catch(() => undefined) : undefined;
    const link = rec.kind === 'chat' ? join ?? rec.link : rec.link;
    if (!link) return t('automation.group.invite.noLink');
    const o = rec.origin;
    if (o.chatId > 0 || (o.chatId === rec.chatId && (o.threadId ?? 0) === (rec.threadId ?? 0))) return t('automation.group.invite.noOrigin', { link: escapeHtml(link) });
    const own = new Set([...this.d.specs.map((sp) => this.d.bot(sp.name)?.id)].filter((x): x is number => x !== undefined));
    const ids = [...new Set((await this.d.extras?.participants?.(o.chatId, o.threadId).catch(() => [])) ?? [])].filter((id) => id > 0 && id !== userId && !own.has(id)).slice(0, 50);
    let sent = 0;
    let failed = 0;
    for (const id of ids) {
      const html = withTargetLocale({ chatId: id, bot: rec.bot }, () =>
        [t('automation.group.invite.dm', { title: escapeHtml(rec.title), link: escapeHtml(link) }), rec.kind === 'topic' && join ? t('automation.group.invite.dmJoin', { link: escapeHtml(join) }) : ''].filter(Boolean).join('\n'),
      );
      await api.sendMessage(id, html, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } }).then(
        () => sent++,
        () => failed++,
      );
    }
    audit('group.invite_all', { bot: rec.bot, chatId: rec.chatId, threadId: rec.threadId ?? 0, userId, sent, failed });
    return t('automation.group.invite.done', { sent, failed, link: escapeHtml(link) });
  }

  // ---------------------------------------------------------------- dashboard

  /** Dashboard "create group" form (src/group/dashboard.ts): same path as /g in the user's private chat. */
  async createFromForm(f: GroupForm, userId: number): Promise<{ receipt: string; pending: boolean }> {
    const me = f.bot && this.d.specs.some((s) => s.name === f.bot) ? f.bot : this.d.specs[0]?.name;
    if (!me) throw new GroupUserError(t('automation.group.form.noBot'));
    const def = this.defaults(me);
    const task = (f.task ?? '').trim();
    const name = (f.name ?? '').trim().slice(0, 128);
    const autoStart = !!f.start && !!task;
    const args: GroupArgs = {
      name: autoStart ? task.split(/\r?\n/)[0] : name,
      body: autoStart ? task : name,
      agents: f.agents?.length ? f.agents : def.agents ?? [],
      autoStart,
      ...(f.dir?.trim() || def.dir ? { dir: f.dir?.trim() || def.dir } : {}),
      ...(f.branch?.trim() ? { branch: f.branch.trim() } : {}),
      ...(f.backend ? { backend: f.backend } : {}),
      ...(f.tag?.trim() || def.tag ? { tag: f.tag?.trim() || def.tag } : {}),
      ...(f.avatar?.trim() && f.avatar.trim() !== 'off' ? { avatar: f.avatar.trim() } : def.avatar && f.avatar !== 'off' ? { avatar: def.avatar } : {}),
      ...(f.card ?? def.card ? { card: true } : {}),
      ...(f.roleProfile?.trim() || def.roleProfile ? { roleProfile: f.roleProfile?.trim() || def.roleProfile } : {}),
    };
    if (autoStart && name) args.name = name;
    const origin: Target = { chatId: userId, bot: me };
    const backend = this.backendFor(me, args.backend);
    const receipt = await this.create({ bot: me, origin, userId, meta: { messageId: 0, chatType: 'private', rawText: '' }, args, via: 'g' });
    return { receipt, pending: backend === 'request_chat' };
  }

  /** What the dashboard form offers. */
  formInfo(): { bots: { name: string; username?: string; online: boolean }[]; backend: GroupBackendKind; loggedIn: boolean; workspaceChatId?: number } {
    const first = this.d.specs[0]?.name;
    return {
      bots: this.d.specs.map((sp) => ({ name: sp.name, username: this.d.bot(sp.name)?.username, online: !!this.d.bot(sp.name)?.api })),
      backend: first ? this.backendFor(first) : 'request_chat',
      loggedIn: !!this.d.userClient?.(),
      ...(this.d.cfg.group?.workspaceChatId ? { workspaceChatId: this.d.cfg.group.workspaceChatId } : {}),
    };
  }

  // ---------------------------------------------------------------- /t, /tw

  private async cmdTopic(target: Target, arg: string, userId: number, meta: CommandMeta | undefined, worktree: boolean): Promise<string> {
    const me = botOf(target);
    if (!(await this.elected(me, target, meta))) return '';
    const cmd = worktree ? '/tw' : '/t';
    let args: GroupArgs;
    try {
      args = parseGroupArgs(arg, {});
    } catch (e: any) {
      return escapeHtml(t('automation.group.t.badArgs', { cmd, error: e?.message || e, usage: topicUsage() }));
    }
    const chatType = meta?.chatType ?? (target.chatId > 0 ? 'private' : 'group');
    if (!(chatType === 'private' || (chatType === 'supergroup' && meta?.isForum))) {
      return escapeHtml(t('automation.group.t.wrongChat', { cmd }));
    }
    const api = this.api(me);
    if (!api) return escapeHtml(t('automation.group.consoleMode'));
    const [first, ...rest] = args.body.split(/\r?\n/);
    const name = (first ?? '').trim();
    const task = rest.join('\n').trim();
    this.bg(
      (async () => {
        try {
          const base = this.d.cwdFor(target);
          let cwd = args.dir ? resolveDirArg(args.dir, base) : base;
          let wt: Worktree | undefined;
          if (worktree || args.branch) {
            wt = createWorktree(cwd, args.branch ?? autoBranchName(name, new Date(this.now())), { root: this.d.cfg.group?.worktreeDir, sandboxed: this.sandboxed(target) });
            cwd = wt.path;
          }
          const title = name ? name.slice(0, 128) : task ? truncateTitle(task, this.maxLen()) : placeholderTitle(new Date(this.now()), this.d.tz);
          const place = { chatId: target.chatId, where: chatType === 'private' ? 'private' : 'here' } as const;
          let threadId: number;
          try {
            threadId = (await api.createForumTopic(target.chatId, title, { icon_color: topicColor(args.color ?? this.d.cfg.group?.iconColor, this.now() / 60_000) as any })).message_thread_id;
          } catch (e) {
            throw topicCreateError(e, place);
          }
          const dest: Target = { chatId: target.chatId, threadId, bot: me };
          const rec: GroupRec = {
            key: keyOf(dest),
            bot: me,
            chatId: dest.chatId,
            threadId,
            kind: 'topic',
            via: worktree ? 'tw' : 't',
            title,
            titleState: name ? 'fixed' : task ? 'auto' : 'placeholder',
            titleTries: 0,
            ...(task ? { titleSource: task.slice(0, 500) } : {}),
            createdBy: userId,
            createdAt: this.now(),
            cwd,
            ...(wt ? { worktree: { path: wt.path, branch: wt.branch, repo: wt.repo } } : {}),
            agents: [],
            origin: { chatId: target.chatId, ...(target.threadId ? { threadId: target.threadId } : {}), ...(meta?.messageId ? { messageId: meta.messageId } : {}) },
          };
          const link = topicLink(target.chatId, threadId, { botUsername: this.d.bot(me)?.username });
          if (link) rec.link = link;
          this.d.groups.put(rec);
          this.d.store.setPrefs(rec.key, { cwd, agent: this.d.agentFor(target) });
          audit('group.topic', { bot: me, chatId: target.chatId, threadId, userId, worktree: wt?.branch });
          const intro = [t('automation.group.t.intro', { title: escapeHtml(title) }), t('automation.group.welcome.dir', { cwd: escapeHtml(cwd) })];
          if (wt) intro.push(t('automation.group.welcome.worktree', { branch: escapeHtml(wt.branch), isNew: wt.newBranch ? t('automation.group.welcome.newBranch') : '' }));
          if (!task) intro.push(t('automation.group.t.start'));
          await this.d.tx.send(dest, intro.join('\n')).catch(() => {});
          await this.d.tx.send(target, t('automation.group.t.opened', { title: escapeHtml(title) }) + (link ? `\n👉 <a href="${escapeHtml(link)}">${escapeHtml(link)}</a>` : '')).catch(() => {});
          if (task) {
            await this.d.onMessage({ target: dest, text: task, fromId: userId });
            this.syncSessionTitle(rec);
            if (rec.titleState === 'auto') await this.titleJob(rec);
          }
        } catch (e: any) {
          await this.d.tx.send(target, escapeHtml(e instanceof GroupUserError || e instanceof WorktreeError ? e.message : t('automation.group.t.failed', { cmd, error: e?.message || e }))).catch(() => {});
        }
      })(),
    );
    return '';
  }

  // ---------------------------------------------------------------- private reply modes

  replyMode(bot: string, chatId: number): PrivateReplyMode {
    return this.d.groups.replyMode(bot, chatId) ?? this.defaults(bot).privateReplyMode ?? 'chat';
  }

  private async cmdReplyMode(target: Target, arg: string): Promise<string> {
    const me = botOf(target);
    if (target.chatId <= 0) return t('automation.group.replyMode.privateOnly');
    const want = arg.trim().toLowerCase();
    if (!want) {
      const cur = this.replyMode(me, target.chatId);
      return t('automation.group.replyMode.current', { mode: cur, help: replyModeHelp() });
    }
    if (want === 'inherit' || want === 'default') {
      this.d.groups.setReplyMode(me, target.chatId, undefined);
      return t('automation.group.replyMode.reset', { mode: this.replyMode(me, target.chatId) });
    }
    if (!isReplyMode(want)) return t('automation.group.replyMode.unknown', { mode: escapeHtml(want), help: replyModeHelp() });
    this.d.groups.setReplyMode(me, target.chatId, want);
    const note =
      want === 'topic' ? t('automation.group.replyMode.noteTopic')
      : want === 'group' ? t('automation.group.replyMode.noteGroup')
      : t('automation.group.replyMode.noteChat');
    return t('automation.group.replyMode.switched', { mode: want, note });
  }

  private async dmTopic(m: RouteMessage): Promise<void> {
    const me = botOf(m.target);
    const api = this.api(me);
    const text = m.text.trim();
    const title = text ? truncateTitle(text, this.maxLen()) : placeholderTitle(new Date(this.now()), this.d.tz);
    let threadId: number | undefined;
    try {
      if (!api) throw new Error('no Bot API');
      threadId = (await api.createForumTopic(m.target.chatId, title, { icon_color: topicColor(this.d.cfg.group?.iconColor, this.now() / 60_000) as any })).message_thread_id;
    } catch (e: any) {
      await this.d.tx.send(m.target, escapeHtml(t('automation.group.dm.fallback', { error: topicCreateError(e, { chatId: m.target.chatId, where: 'private' }).message }))).catch(() => {});
      await this.d.onMessage({ target: m.target, text: m.text, messageId: m.messageId, fromId: m.fromId, ...(m.attachments?.length ? { attachments: m.attachments } : {}) });
      return;
    }
    const dest: Target = { chatId: m.target.chatId, threadId, bot: me };
    const rec: GroupRec = {
      key: keyOf(dest),
      bot: me,
      chatId: dest.chatId,
      threadId,
      kind: 'topic',
      via: 'dm-topic',
      title,
      titleState: text ? 'auto' : 'placeholder',
      titleTries: 0,
      ...(text ? { titleSource: text.slice(0, 500) } : {}),
      createdBy: m.fromId,
      createdAt: this.now(),
      agents: [],
      origin: { chatId: m.target.chatId, messageId: m.messageId },
    };
    const link = topicLink(dest.chatId, threadId, { botUsername: this.d.bot(me)?.username });
    if (link) rec.link = link;
    this.d.groups.put(rec);
    if (m.hasMedia) await api.forwardMessage(dest.chatId, m.target.chatId, m.messageId, { message_thread_id: threadId }).catch(() => {});
    await this.d.onMessage({ target: dest, text: m.text, fromId: m.fromId, ...(m.attachments?.length ? { attachments: m.attachments } : {}) });
    this.syncSessionTitle(rec);
    if (rec.titleState === 'auto') await this.titleJob(rec);
  }

  private async dmGroup(m: RouteMessage): Promise<void> {
    const me = botOf(m.target);
    const def = this.defaults(me);
    const args: GroupArgs = {
      name: '',
      body: m.text.trim(),
      agents: def.agents ?? [],
      autoStart: true,
      ...(def.dir ? { dir: def.dir } : {}),
      ...(def.tag ? { tag: def.tag } : {}),
      ...(def.avatar && def.avatar !== 'off' ? { avatar: def.avatar } : {}),
      ...(def.card ? { card: true } : {}),
      ...(def.roleProfile ? { roleProfile: def.roleProfile } : {}),
    };
    const meta: CommandMeta = { messageId: m.messageId, chatType: 'private', rawText: m.rawText, hasMedia: m.hasMedia };
    if (!args.body) {
      // Files only: the forwarded message is the task.
      meta.replyTo = { messageId: m.messageId, hasMedia: true };
      meta.hasMedia = false;
    }
    await this.createAndReport({ bot: me, origin: m.target, userId: m.fromId, meta, args, via: 'dm-group', attachments: m.attachments });
  }

  // ---------------------------------------------------------------- /workspace

  private async cmdWorkspace(target: Target, arg: string, userId: number, meta?: CommandMeta): Promise<string> {
    const me = botOf(target);
    const cur = this.d.cfg.group?.workspaceChatId;
    const a = arg.trim().toLowerCase();
    if (!this.maySetWorkspace(userId)) return t('automation.group.ws.adminOnly');
    if (a === 'off' || a === 'clear') {
      this.d.saveWorkspace?.(undefined);
      this.d.cfg.group = { ...this.d.cfg.group, workspaceChatId: undefined };
      return t('automation.group.ws.cleared');
    }
    if (!(meta?.chatType === 'supergroup' && meta.isForum)) {
      return t('automation.group.ws.current', { cur: cur ? `<code>${cur}</code>` : t('automation.group.ws.unset') });
    }
    const api = this.api(me);
    const id = this.d.bot(me)?.id;
    if (!api || id === undefined) return t('automation.group.ws.botOffline');
    if (!(await this.managesTopics(api, target.chatId, id))) {
      return t('automation.group.ws.noRights');
    }
    this.setWorkspace(me, target.chatId, userId);
    return t('automation.group.ws.set', { id: target.chatId });
  }

  // ---------------------------------------------------------------- titles

  private maxLen(): number {
    return planTitler(this.d.cfg.group, undefined).maxLen;
  }

  private async titleJob(rec: GroupRec): Promise<void> {
    if (rec.titleState !== 'placeholder' && rec.titleState !== 'auto') return;
    const text = rec.titleSource;
    if (!text) return;
    if (rec.titleNextAt && this.now() < rec.titleNextAt) return;
    if (this.titleBusy.has(rec.key)) return;
    this.titleBusy.add(rec.key);
    try {
      const target: Target = { chatId: rec.chatId, threadId: rec.threadId, bot: rec.bot };
      const agent = this.d.agentFor(target);
      const plan = planTitler(this.d.cfg.group, this.d.cfg.agents[agent], runsSandboxed(this.d.cfg, agent, rec.bot));
      let title: string | null = null;
      try {
        title = await (this.d.titler ?? ((t, p) => generateTitle(t, p)))(text, plan);
      } catch (e: any) {
        const tries = rec.titleTries + 1;
        warn(`group title attempt ${tries} failed for ${rec.key}`, e?.message);
        if (tries < MAX_TITLE_TRIES) {
          this.d.groups.update(rec, { titleTries: tries, titleNextAt: this.now() + TITLE_RETRY_MS[tries - 1] });
          return;
        }
        this.d.groups.update(rec, { titleTries: tries });
      }
      // No AI title (disabled, sandboxed, unsupported CLI, or out of retries): first N characters.
      const final = withPrefix(rec.prefix ?? '', title ?? truncateTitle(text, plan.maxLen));
      if ((rec.titleState as string) === 'fixed') return; // renamed by a person meanwhile
      if (final && final !== rec.title) await this.rename(rec, final);
      const old = rec.title;
      this.d.groups.update(rec, { title: final || rec.title, titleState: 'done', titleNextAt: undefined });
      this.syncSessionTitle(rec, old);
    } finally {
      this.titleBusy.delete(rec.key);
    }
  }

  private async rename(rec: GroupRec, title: string): Promise<void> {
    const api = this.api(rec.bot);
    if (!api) return;
    try {
      if (rec.kind === 'topic' && rec.threadId) await api.editForumTopic(rec.chatId, rec.threadId, { name: title });
      else await api.setChatTitle(rec.chatId, title);
    } catch (e: any) {
      warn(`group rename ${rec.key}`, e?.description || e?.message);
    }
  }

  /** Sessions are named after their group / topic, and follow when it is renamed from `old`. */
  private syncSessionTitle(rec: GroupRec, old?: string, openOnly = false): void {
    if (rec.titleState === 'placeholder') return;
    this.d.store.nameSessions((r) => (!openOnly || r.status === 'active') && this.d.groups.spaceOf(r.target.chatId, r.target.threadId) === rec, rec.title, old);
  }

  // ---------------------------------------------------------------- bots

  private api(name: string): GroupBotApi | undefined {
    return this.d.bot(name)?.api;
  }

  private findBot(ref: string): string | undefined {
    const r = ref.trim().replace(/^@/, '').toLowerCase();
    for (const s of this.d.specs) {
      const rt = this.d.bot(s.name);
      if (s.name === r || rt?.username?.toLowerCase() === r || (rt?.id !== undefined && String(rt.id) === r)) return s.name;
    }
    return undefined;
  }

  /** Bots of this daemon @-mentioned in a text (including `/cmd@bot`), in order. */
  ownMentions(text: string): string[] {
    const out: string[] = [];
    for (const m of text.matchAll(/@([A-Za-z0-9_]{3,32})/g)) {
      const name = this.findBot(m[1]);
      if (name && !out.includes(name)) out.push(name);
    }
    return out;
  }

  /**
   * Several bots of this daemon may see one command. The first @-mentioned own bot handles it;
   * with no mention, the first configured bot that is in the chat. `/g@other_bot` is left alone.
   */
  private async elected(me: string, target: Target, meta?: CommandMeta): Promise<boolean> {
    if (!meta) return true;
    const own = this.ownMentions(meta.rawText);
    if (own.length) return own[0] === me;
    const suffix = /^\/[A-Za-z_]+@(\w+)/.exec(meta.rawText.trim());
    if (suffix) return false; // addressed to a bot that is not ours
    if (meta.chatType === 'private' || this.d.specs.length < 2) return true;
    for (const s of this.d.specs) {
      if (!this.d.bot(s.name)?.api) continue;
      if (s.name === me) return true;
      if ((await this.d.canPost?.(s.name, target.chatId)) === true) return false;
    }
    return true;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }
}

interface CreateReq {
  bot: string;
  origin: Target;
  userId: number;
  meta?: CommandMeta;
  args: GroupArgs;
  via: GroupRec['via'];
  attachments?: string[];
  /** request_chat: the chat the user shared (second pass of create()). */
  shared?: { chatId: number; title?: string; username?: string };
}

/** The dashboard "create group" form. */
export interface GroupForm {
  bot?: string;
  name?: string;
  task?: string;
  start?: boolean;
  agents?: string[];
  dir?: string;
  branch?: string;
  backend?: GroupBackendKind;
  tag?: string;
  avatar?: string;
  card?: boolean;
  roleProfile?: string;
}

function withPrefix(prefix: string, title: string): string {
  return (prefix && !title.startsWith(prefix) ? prefix + title : title).slice(0, 128);
}

function hashOf(s: string): number {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
  return h;
}

/** First turn of `/g --start`: the user's words plus where they came from (botmux's source attribution). */
export function startPrompt(task: string, quoted: CommandMeta['replyTo'], origin: Target, meta?: CommandMeta): string {
  const lines = [task || t('automation.group.start.seeQuoted')];
  if (quoted?.text && quoted.text.trim() !== task) lines.push('', t('automation.group.start.quotedHeader'), quoted.text.trim().slice(0, 4000));
  const src =
    meta?.chatType === 'private' ? t('automation.group.start.srcPrivate')
    : meta?.chatTitle ? t('automation.group.start.srcNamedGroup', { title: meta.chatTitle.replace(/\s+/g, ' ').slice(0, 120) })
    : t('automation.group.start.srcGroup');
  lines.push('', t('automation.group.start.sourceNote'));
  lines.push(t('automation.group.start.source', { src, chatId: origin.chatId }));
  if (meta?.messageId) lines.push(t('automation.group.start.message', { id: meta.messageId }));
  if (origin.threadId) lines.push(t('automation.group.start.topic', { id: origin.threadId }));
  if (quoted?.messageId) lines.push(t('automation.group.start.quoted', { id: quoted.messageId }));
  return lines.join('\n');
}

export function groupUsage(): string {
  return t('automation.group.usage.g');
}

export function topicUsage(): string {
  return t('automation.group.usage.t');
}

export function replyModeHelp(): string {
  return t('automation.group.usage.replyMode');
}
