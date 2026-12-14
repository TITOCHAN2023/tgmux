/**
 * `/g` / `/group`, `/t`, `/tw`, `/reply-mode`, `/workspace`, plus the routing that makes
 * "the whole group (topic) is one session" work. See src/group/types.ts for the backends.
 */
import { audit } from '../audit.js';
import type { BotSpec } from '../bots.js';
import type { Config } from '../config.js';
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
    const g: Handler = (t, a, u, m) => this.cmdGroup(t, a, u, m);
    return {
      g,
      group: g,
      t: (t, a, u, m) => this.cmdTopic(t, a, u, m, false),
      tw: (t, a, u, m) => this.cmdTopic(t, a, u, m, true),
      reply_mode: (t, a) => this.cmdReplyMode(t, a),
      replymode: (t, a) => this.cmdReplyMode(t, a),
      // `/reply-mode` arrives as command "reply" with arg "-mode …" (Telegram commands cannot contain "-").
      reply: async (t, a) => (/^-mode\b/.test(a) ? this.cmdReplyMode(t, a.replace(/^-mode\s*/, '')) : '用法：/reply-mode [chat|topic|group|inherit]'),
      workspace: (t, a, u, m) => this.cmdWorkspace(t, a, u, m),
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
      return escapeHtml(`/g 參數錯誤：${e?.message || e}\n\n${GROUP_USAGE}`);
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
      const msg = e instanceof GroupUserError || e instanceof WorktreeError ? e.message : `建立失敗：${e?.message || e}`;
      await this.d.tx.send(req.origin, escapeHtml(msg)).catch(() => {});
    }
  }

  /** Create the dedicated conversation; returns the receipt HTML for the origin chat. */
  async create(req: CreateReq): Promise<string> {
    const { bot: me, origin, args, meta } = req;
    const quoted = meta?.replyTo;
    const task = args.autoStart ? args.body || quoted?.text?.trim() || '' : '';
    if (args.autoStart && !task && !quoted) throw new GroupUserError('--start 需要任務內容：寫在 /g 後面，或引用一則訊息再傳 /g --start。');

    // Agents: other bots of this daemon (unknown names fail before anything is created).
    const agents: string[] = [];
    for (const ref of args.agents) {
      const name = this.findBot(ref);
      if (!name) throw new GroupUserError(`找不到 bot「${ref}」：--agents 要用這個 daemon 的 bot 名稱、@username 或 id（tgmux bots 可查）。`);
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
      if (!client) throw new GroupUserError('真群組模式需要先在主機上執行 tgmux group login（用你自己的 Telegram 帳號建群）。或用 --topic 改開話題。');
      const usernames: string[] = [];
      for (const n of [me, ...agents]) {
        const u = this.d.bot(n)?.username;
        if (u) usernames.push(u);
        else notes.push(`bot「${n}」沒有連上 Telegram，沒有加進群組`);
      }
      const r = await createRealGroup(client, title, this.d.cfg.group?.mtproto?.about ?? '由 tgmux /g 建立：整個群組是一個 AI CLI 會話', usernames);
      for (const f of r.failures) notes.push(`${f.bot}：${f.error}`);
      dest = { chatId: r.chatId, bot: me };
      link = r.inviteLink;
      kind = 'chat';
    } else {
      if (!api) throw new GroupUserError('這個 bot 沒有連上 Telegram（console 模式不能開話題）。');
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
        for (const a of agents) if ((await this.d.canPost?.(a, place.chatId)) === false) notes.push(`bot「${a}」不在工作區群組裡：先把它加進去，才能在話題裡 @ 它`);
      }
      if (place.where === 'private' && agents.length) notes.push('私聊話題裡只有這個 bot，--agents 的其他 bot 無法加入（設定 /g 工作區或用真群組模式）');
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
    const where = kind === 'chat' ? '群組' : '話題';
    const lines = [`🧵 <b>${escapeHtml(title)}</b>`, `整個${where}是一個獨立的 CLI 會話${meta?.fromName ? `（由 ${escapeHtml(meta.fromName)} 建立）` : ''}。`];
    if (cwd) lines.push(`📁 目錄：<code>${escapeHtml(cwd)}</code>`);
    if (wt) lines.push(`🌿 worktree：<code>${escapeHtml(wt.branch)}</code>${wt.newBranch ? '（新分支）' : ''}`);
    if (agents.length) lines.push(`🤖 機器人：${[me, ...agents].map(botLabel).map(escapeHtml).join('、')}（沒 @ 誰時由 ${escapeHtml(botLabel(me))} 回答）`);
    if (!task && !quoted) lines.push('直接在這裡說需求就開始。');
    await this.d.tx.send(dest, lines.join('\n')).catch((e) => notes.push(`歡迎訊息發送失敗：${e?.message || e}`));

    // The quoted message, and the command itself when it carried files, follow into the new place.
    if (api) {
      for (const id of [quoted?.messageId, meta?.hasMedia ? meta.messageId : undefined]) {
        if (!id) continue;
        await api.forwardMessage(dest.chatId, origin.chatId, id, dest.threadId ? { message_thread_id: dest.threadId } : {}).catch((e: any) => notes.push(`轉發訊息失敗：${e?.description || e?.message || e}`));
      }
    }

    const receipt = [`✅ 已建立${kind === 'chat' ? '群組' : '話題'}「${escapeHtml(title)}」`];
    if (link) receipt.push(`👉 <a href="${escapeHtml(link)}">${escapeHtml(link)}</a>`);
    receipt.push(task || (quoted && args.autoStart) ? `已開工：任務交給新${where}的會話。` : `直接在新${where}裡開聊就行，整個${where}是一個獨立的 CLI 會話。`);
    if (agents.length) receipt.push(`🤖 機器人：${[me, ...agents].map(botLabel).map(escapeHtml).join('、')}`);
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
      return escapeHtml(`${cmd} 參數錯誤：${e?.message || e}\n\n${TOPIC_USAGE}`);
    }
    const chatType = meta?.chatType ?? (target.chatId > 0 ? 'private' : 'group');
    if (!(chatType === 'private' || (chatType === 'supergroup' && meta?.isForum))) {
      return escapeHtml(`${cmd} 只能在開啟話題的群組（Forum）或私聊裡用。想開獨立空間用 /g。`);
    }
    const api = this.api(me);
    if (!api) return escapeHtml('這個 bot 沒有連上 Telegram（console 模式不能開話題）。');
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
          const intro = [`🧵 <b>${escapeHtml(title)}</b>（新會話）`, `📁 目錄：<code>${escapeHtml(cwd)}</code>`];
          if (wt) intro.push(`🌿 worktree：<code>${escapeHtml(wt.branch)}</code>${wt.newBranch ? '（新分支）' : ''}`);
          if (!task) intro.push('在這個話題裡說需求就開始。');
          await this.d.tx.send(dest, intro.join('\n')).catch(() => {});
          await this.d.tx.send(target, `✅ 已開話題「${escapeHtml(title)}」${link ? `\n👉 <a href="${escapeHtml(link)}">${escapeHtml(link)}</a>` : ''}`).catch(() => {});
          if (task) {
            await this.d.onMessage({ target: dest, text: task, fromId: userId });
            this.syncSessionTitle(rec);
            if (rec.titleState === 'auto') await this.titleJob(rec);
          }
        } catch (e: any) {
          await this.d.tx.send(target, escapeHtml(e instanceof GroupUserError || e instanceof WorktreeError ? e.message : `${cmd} 失敗：${e?.message || e}`)).catch(() => {});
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
    if (target.chatId <= 0) return '/reply-mode 只用在私聊：設定私聊裡每則新訊息怎麼開會話。群組裡想開獨立空間用 /g 或 /t。';
    const want = arg.trim().toLowerCase();
    if (!want) {
      const cur = this.replyMode(me, target.chatId);
      return `目前私聊模式：<b>${cur}</b>\n\n${REPLY_MODE_HELP}`;
    }
    if (want === 'inherit' || want === 'default') {
      this.d.groups.setReplyMode(me, target.chatId, undefined);
      return `已恢復預設：<b>${this.replyMode(me, target.chatId)}</b>`;
    }
    if (!isReplyMode(want)) return `看不懂的模式：${escapeHtml(want)}\n\n${REPLY_MODE_HELP}`;
    this.d.groups.setReplyMode(me, target.chatId, want);
    const note =
      want === 'topic' ? '之後每則頂層私聊訊息都會開一個私聊話題（需要在 @BotFather 開啟 Threaded Mode）；在話題裡回覆就接著那個會話。'
      : want === 'group' ? '之後每則頂層私聊訊息都會像 /g --start 一樣開一個專屬空間並直接開工。'
      : '整個私聊是一個連續會話。';
    return `已切換為 <b>${want}</b>：${note}`;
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
      await this.d.tx.send(m.target, escapeHtml(`${topicCreateError(e, { chatId: m.target.chatId, where: 'private' }).message}\n\n這則訊息改用一般私聊會話處理。`)).catch(() => {});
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
    if (!this.d.cfg.admins.includes(userId)) return '只有 tgmux 管理者可以設定 /g 工作區。';
    if (a === 'off' || a === 'clear') {
      this.d.saveWorkspace?.(undefined);
      this.d.cfg.group = { ...this.d.cfg.group, workspaceChatId: undefined };
      return '已取消 /g 工作區。之後 /g 只能在 Forum 群組或私聊話題裡用（或用真群組模式）。';
    }
    if (!(meta?.chatType === 'supergroup' && meta.isForum)) {
      return `目前 /g 工作區：${cur ? `<code>${cur}</code>` : '未設定'}\n在一個開啟話題的群組裡傳 /workspace，就把那個群組設為 /g 工作區。`;
    }
    const api = this.api(me);
    const id = this.d.bot(me)?.id;
    if (!api || id === undefined) return '這個 bot 沒有連上 Telegram。';
    const member = await api.getChatMember(target.chatId, id).catch(() => undefined);
    if (!member || !(member.status === 'creator' || (member.status === 'administrator' && member.can_manage_topics))) {
      return '我在這個群組還不是有「管理話題」權限的管理員：到群組設定把 bot 設為管理員並勾選「管理話題」後再傳一次 /workspace。';
    }
    this.d.saveWorkspace?.(target.chatId);
    this.d.cfg.group = { ...this.d.cfg.group, workspaceChatId: target.chatId };
    audit('group.workspace', { bot: me, chatId: target.chatId, userId });
    return `✅ 已把這個群組設為 /g 工作區（<code>${target.chatId}</code>）。之後在任何地方傳 /g 都會在這裡開新話題。`;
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
  const lines = [task || '（任務見下方引用的訊息）'];
  if (quoted?.text && quoted.text.trim() !== task) lines.push('', '[引用的訊息]', quoted.text.trim().slice(0, 4000));
  const src = meta?.chatType === 'private' ? '私聊' : meta?.chatTitle ? `群組「${meta.chatTitle.replace(/\s+/g, ' ').slice(0, 120)}」` : '群組';
  lines.push('', '[來源] 這是用 /g 開出的新會話，不帶原會話的上下文；需要更多背景請問使用者。');
  lines.push(`來源：${src}（chat ${origin.chatId}）`);
  if (meta?.messageId) lines.push(`訊息：${meta.messageId}`);
  if (origin.threadId) lines.push(`話題：${origin.threadId}`);
  if (quoted?.messageId) lines.push(`引用：${quoted.messageId}（已轉發到這裡）`);
  return lines.join('\n');
}

export const GROUP_USAGE = `用法：/g [名稱] [選項]
  --start           把正文當任務，建好後直接開工（可引用一則訊息當任務）
  --no-start        只建不開工（覆蓋 autoStart）
  --agents a,b      一起帶上這個 daemon 的其他 bot（也可以直接 @ 它們）
  --no-agents       不帶預設的 bot
  --dir <路徑>      綁定工作目錄
  --branch <分支>   從 --dir（或目前目錄）的倉庫建 git worktree 並綁定
  --topic / --real  這次用話題／真群組（需 tgmux group login）
  --color <顏色>    話題圖示顏色：blue yellow purple green pink red
  --                之後的內容都算名稱／任務`;

export const TOPIC_USAGE = `用法：/t [標題]（換行後寫任務就直接開工）
  /tw [標題] 同上，但先從目前目錄的倉庫建一個 git worktree（--branch 指定分支）
  選項：--dir <路徑>、--branch <分支>、--color <顏色>`;

export const REPLY_MODE_HELP = `/reply-mode chat  整個私聊一個連續會話（預設）
/reply-mode topic 每則頂層私聊訊息開一個私聊話題
/reply-mode group 每則頂層私聊訊息開一個 /g 專屬空間並直接開工
/reply-mode inherit 回到 bot 的預設`;
