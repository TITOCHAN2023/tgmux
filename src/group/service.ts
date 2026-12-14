/**
 * `/g` / `/group`, `/t`, `/tw`, `/reply-mode`, `/workspace`, plus the routing that makes
 * "the whole group (topic) is one session" work. See src/group/types.ts for the backends.
 */
import { audit } from '../audit.js';
import type { BotSpec } from '../bots.js';
import type { Config } from '../config.js';
import { t } from '../i18n/index.js';
import { log, warn } from '../log.js';
import type { InboundMessage } from '../manager.js';
import { escapeHtml } from '../render.js';
import { botOf, keyOf, type Store, type Target } from '../store.js';
import type { Transport } from '../transport.js';
import { isReplyMode, parseGroupArgs, parseGroupCreationDefaults, topicColor, type GroupArgs } from './args.js';
import { createRealGroup, GroupUserError, pickTopicPlace, topicCreateError, topicLink, type GroupBotApi, type GroupBotRuntime } from './backends.js';
import type { UserClient } from './mtproto.js';
import type { GroupStore } from './state.js';
import { generateTitle, placeholderTitle, planTitler, truncateTitle, type TitlerPlan } from './title.js';
import type { CommandMeta, GroupBackendKind, GroupCreationDefaults, GroupRec, PrivateReplyMode, RouteMessage } from './types.js';
import { autoBranchName, createWorktree, resolveDirArg, WorktreeError, type Worktree } from './worktree.js';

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

  constructor(private d: GroupServiceDeps) {}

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
    };
  }

  /** tg.ts `addressed` hook: in a /g topic or real group, every message goes to the creator bot's session. */
  addressed(target: Target, rawText: string): boolean {
    const rec = this.d.groups.get(keyOf(target));
    if (!rec || rec.bot !== botOf(target)) return false;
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
    const rec = this.d.groups.get(keyOf(m.target));
    if (m.serviceTitle !== undefined) {
      // A person renamed the topic / chat: never auto-rename it again.
      if (rec && rec.bot === me && m.serviceTitle && m.serviceTitle !== rec.title) this.d.groups.update(rec, { title: m.serviceTitle, titleState: 'fixed' });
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
      await this.d.tx.send(req.origin, receipt, req.meta?.messageId ? { replyTo: req.meta.messageId } : undefined);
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

    // Working directory / worktree, validated before the group exists.
    const base = this.d.cwdFor(origin);
    let cwd = args.dir ? resolveDirArg(args.dir, base) : undefined;
    let wt: Worktree | undefined;
    if (args.branch) {
      wt = createWorktree(cwd ?? base, args.branch, { root: this.d.cfg.group?.worktreeDir });
      cwd = wt.path;
    }

    const backend = this.backendFor(me, args.backend);
    const fixed = !args.autoStart && args.name ? args.name.slice(0, 128) : undefined;
    const title = fixed ?? (task ? truncateTitle(task, this.maxLen()) : placeholderTitle(new Date(this.now()), this.d.tz));
    const titleState: GroupRec['titleState'] = fixed ? 'fixed' : task ? 'auto' : 'placeholder';
    const notes: string[] = [];
    let dest: Target;
    let link: string | undefined;
    let kind: GroupRec['kind'];
    const api = this.api(me);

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
    } else {
      if (!api) throw new GroupUserError(t('automation.group.consoleMode'));
      const place = await pickTopicPlace(api, { chatId: origin.chatId, chatType: meta?.chatType ?? (origin.chatId > 0 ? 'private' : 'group'), isForum: meta?.isForum }, this.d.cfg.group);
      const color = topicColor(args.color ?? this.d.cfg.group?.iconColor, this.now() / 60_000);
      let threadId: number;
      try {
        threadId = (await api.createForumTopic(place.chatId, title, { icon_color: color as any })).message_thread_id;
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
      via: req.via,
      title,
      titleState,
      titleTries: 0,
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
    const want = explicit ?? this.defaults(bot).backend ?? this.d.cfg.group?.backend ?? 'topic';
    if (want === 'auto') return this.d.userClient?.() ? 'mtproto' : 'topic';
    return want;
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
            wt = createWorktree(cwd, args.branch ?? autoBranchName(name, new Date(this.now())), { root: this.d.cfg.group?.worktreeDir });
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
    const args: GroupArgs = { name: '', body: m.text.trim(), agents: def.agents ?? [], autoStart: true, ...(def.dir ? { dir: def.dir } : {}) };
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
    if (!this.d.cfg.admins.includes(userId)) return t('automation.group.ws.adminOnly');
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
    const member = await api.getChatMember(target.chatId, id).catch(() => undefined);
    if (!member || !(member.status === 'creator' || (member.status === 'administrator' && member.can_manage_topics))) {
      return t('automation.group.ws.noRights');
    }
    this.d.saveWorkspace?.(target.chatId);
    this.d.cfg.group = { ...this.d.cfg.group, workspaceChatId: target.chatId };
    audit('group.workspace', { bot: me, chatId: target.chatId, userId });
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
      const plan = planTitler(this.d.cfg.group, this.d.cfg.agents[this.d.agentFor(target)]);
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
      const final = (title ?? truncateTitle(text, plan.maxLen)).slice(0, 128);
      if ((rec.titleState as string) === 'fixed') return; // renamed by a person meanwhile
      if (final && final !== rec.title) await this.rename(rec, final);
      this.d.groups.update(rec, { title: final || rec.title, titleState: 'done', titleNextAt: undefined });
      this.syncSessionTitle(rec);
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

  /** The tgmux session title follows the group / topic title. */
  private syncSessionTitle(rec: GroupRec): void {
    const s = this.d.store.activeFor(rec.key);
    if (s && rec.titleState !== 'placeholder' && s.title !== rec.title) this.d.store.update(s, { title: rec.title.slice(0, 64) });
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
