/**
 * Chat-side features (package B): access (grants, mention mode, oncall), roles, model / effort
 * pickers, repo picker, card extras, relay / quote, idle compact / auto-close, serial
 * processing, assistant mode, project card, feedback and whiteboard hints.
 *
 * One instance per daemon (shared by every bot). tg.ts reaches it through `tgHooks(bot)`,
 * the Manager through `managerHooks()`; cli.ts wires IPC ops and dashboard routes.
 */
import { driverKind } from '../config.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GrantStore } from '../access/grants.js';
import { AccessGate, implicitlyAddressed, type TalkVerdict } from '../access/gate.js';
import { AccessCommands } from '../access/commands.js';
import { mentionModeCommand, oncallCommand } from '../access/modes.js';
import { opt, runsSandboxed } from '../access/opts.js';
import { accessEvents, adminsFor, allowedFor, isAdmin, mayAdminister } from '../admin.js';
import { audit } from '../audit.js';
import { events, whereOf } from '../events.js';
import type { AgentSpec, Config } from '../config.js';
import { expandHome } from '../config.js';
import { FeedbackStore, feedbackRow } from '../feedback/store.js';
import { feedbackPress } from '../feedback/buttons.js';
import { autoBranchName, createWorktree, validBranchName, WorktreeError } from '../group/worktree.js';
import type { HistoryEvent, HistoryQuery } from '../history/types.js';
import { log, warn } from '../log.js';
import { isClaudeDriver, type Manager } from '../manager.js';
import { updateConfigFile } from '../pairing.js';
import { ProjectStore, projectProtocol, renderProject, TASK_STATUS, workerNote, type Project, type TaskStatus } from '../project/store.js';
import { t as tr } from '../i18n/index.js';
import { withTargetLocale } from '../i18n/resolve.js';
import { escapeHtml } from '../render.js';
import type { ReplyStream } from '../reply.js';
import { roleCommand } from '../roles/commands.js';
import { roleBlock, RoleStore } from '../roles/store.js';
import { botOf, keyOf, NEW_TOPIC, type SessionRec, type Store, type Target } from '../store.js';
import type { Button, Transport } from '../transport.js';
import { whiteboardHint, WhiteboardStore } from '../whiteboard/store.js';
import { REPO_PAGE, scanRepos, type RepoEntry } from './repo.js';
import type { CallbackCtx, ChatCmdCtx, ChatManagerHooks, ChatTgHooks, Verdict } from './types.js';

/** Raw Bot API calls the features need (grammY `bot.api` satisfies it). */
export interface ChatBotApi {
  getChatMemberCount(chatId: number): Promise<number>;
  pinChatMessage(chatId: number, messageId: number, other?: { disable_notification?: boolean }): Promise<unknown>;
  unpinChatMessage(chatId: number, other?: { message_id?: number }): Promise<unknown>;
  leaveChat(chatId: number): Promise<unknown>;
  getChatMember(chatId: number, userId: number): Promise<{ status: string }>;
  createForumTopic(chatId: number, name: string): Promise<{ message_thread_id: number }>;
  closeForumTopic?(chatId: number, threadId: number): Promise<unknown>;
  sendMessage(chatId: number, text: string, other?: Record<string, unknown>): Promise<{ message_id: number }>;
}

export interface ChatFeatureDeps {
  cfg: Config;
  store: Store;
  manager: Manager;
  /** Router transport (target.bot picks the bot). */
  tx: Transport;
  home: string;
  history?: { query(q: HistoryQuery): Promise<HistoryEvent[]> };
  historyBot?(name?: string): string;
  /** /g commands (/th → /t). */
  groupCommands?: Record<string, (t: Target, arg: string, userId: number, meta?: any) => Promise<string>>;
  /** Dashboard lock file (src/dashboard/session-meta.ts). */
  lockFile?: string;
  now?: () => number;
}

const KEYS: Record<string, { label: string; keys: string[] }> = {
  esc: { label: 'Esc', keys: ['Escape'] },
  up: { label: '↑', keys: ['Up'] },
  down: { label: '↓', keys: ['Down'] },
  enter: { label: 'Enter', keys: ['Enter'] },
  tab: { label: 'Tab', keys: ['Tab'] },
  cc: { label: '^C', keys: ['C-c'] },
};

const CLAUDE_MODELS = ['fable', 'opus', 'sonnet', 'haiku'];
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'];

interface Picker<T> {
  target: Target;
  items: T[];
  at: number;
  page?: number;
  wt?: boolean;
  extra?: string;
}

/** /g hooks for /dismiss and /invite (src/group/service.ts chatHooks): undefined = not a /g space. */
type GroupHook = (t: Target, arg: string, userId: number) => Promise<string | undefined>;

/** Command names this module answers (for guards and the menu). */
const COMMANDS = [
  'grant', 'revoke', 'mention_mode', 'oncall', 'role', 'model', 'effort', 'modelpin', 'models', 'repo', 'keys', 'card',
  'relay', 'quote', 'rewind', 'idlecompact', 'btw', 'serial', 'autoclose', 'assistant', 'project', 'dismiss', 'invite', 'th',
];

export class ChatFeatures {
  readonly grants: GrantStore;
  readonly gate: AccessGate;
  readonly access: AccessCommands;
  readonly roles: RoleStore;
  readonly feedback: FeedbackStore;
  readonly whiteboards: WhiteboardStore;
  readonly projects: ProjectStore;
  private apis = new Map<string, { api: ChatBotApi; id: number; username: string; canReadAll?: boolean }>();
  private users = new Map<string, { id: number; username?: string; name?: string }>();
  private counts = new Map<string, { n: number; at: number }>();
  private pickers = new Map<string, Picker<any>>();
  private queues = new Map<string, (() => void)[]>();
  private reminders = new Map<string, NodeJS.Timeout>();
  private sessionsByPrefix = new Map<string, string>();
  private pinWarned = new Set<string>();
  private timer?: NodeJS.Timeout;
  private lockCache?: { mtime: number; locks: Record<string, unknown> };

  constructor(private d: ChatFeatureDeps) {
    this.grants = new GrantStore(path.join(d.home, 'grants.json'));
    this.gate = new AccessGate({ cfg: d.cfg, store: d.store, grants: this.grants });
    this.roles = new RoleStore(path.join(d.home, 'roles'));
    this.feedback = new FeedbackStore(path.join(d.home, 'feedback'));
    this.whiteboards = new WhiteboardStore(path.join(d.home, 'whiteboards'));
    this.projects = new ProjectStore(path.join(d.home, 'projects'));
    this.access = new AccessCommands({
      cfg: d.cfg,
      grants: this.grants,
      tx: d.tx,
      deliver: (m) => this.d.manager.onMessage({ target: m.target, text: m.text, messageId: m.messageId, fromId: m.fromId, from: m.from ? { id: m.from.id, name: m.from.name } : undefined }),
      dropOwner: (bot, chatId, uid) => {
        if (d.store.chatSettings(chatId, bot).assistantOwner === uid) d.store.setChatSettings(chatId, { assistantOwner: undefined }, bot);
      },
      resolveUsername: (u) => this.users.get(u.toLowerCase()),
    });
  }

  /** Somebody was taken off the lists: their grants and the chats they own as an assistant go too. */
  private readonly onRevoke = (userId: number, bot?: string): void => {
    this.grants.revokeUser(userId, bot);
    for (const x of this.d.store.allChatSettings()) {
      if (x.s.assistantOwner === userId && (!bot || x.bot.toLowerCase() === bot.toLowerCase())) this.d.store.setChatSettings(x.chatId, { assistantOwner: undefined }, x.bot);
    }
  };

  /** May this person talk to `bot` in that chat (user, grant, on-call, open private chat)? */
  mayTalk(bot: string, chatId: number, userId: number): boolean {
    return this.gate.talk(bot, chatId, userId, allowedFor(this.cfg, bot).includes(userId)).ok;
  }

  /** Bot and chat of the card a button belongs to (chat features' own buttons). */
  buttonOwner(data: string): { bot: string; chatId: number } | undefined {
    const [kind, tok] = data.split(':');
    if (kind === 'gc' || kind === 'gr') return this.access.buttonBot(data);
    const t = kind === 'ky' || kind === 'fb' ? this.d.store.find(this.sessionsByPrefix.get(tok) ?? tok)?.target : ['md', 'ef', 'rp', 'rl', 'qt'].includes(kind) ? this.pickers.get(tok)?.target : undefined;
    return t && { bot: botOf(t), chatId: t.chatId };
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private get cfg(): Config {
    return this.d.cfg;
  }

  registerBot(name: string, api: ChatBotApi, me: { id: number; username: string; canReadAll?: boolean }): void {
    this.apis.set(name, { api, ...me });
  }

  start(): void {
    accessEvents.off('revoke', this.onRevoke).on('revoke', this.onRevoke);
    this.timer ??= setInterval(() => void this.tick().catch((e) => warn('chat tick', e?.message)), 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    accessEvents.off('revoke', this.onRevoke);
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const t of this.reminders.values()) clearTimeout(t);
    this.reminders.clear();
  }

  // ================================================================ Manager hooks

  managerHooks(): ChatManagerHooks {
    return {
      cwd: (t) => this.cwdFor(t),
      sessionDefaults: (t) => {
        const bot = botOf(t);
        const model = opt(this.cfg, bot, 'defaultModel');
        const effort = opt(this.cfg, bot, 'defaultEffort');
        return model || effort ? { ...(model ? { model } : {}), ...(effort ? { effort } : {}) } : undefined;
      },
      turnContext: (rec) => this.turnContext(rec),
      systemExtra: (rec) => {
        const r = this.roles.effective(botOf(rec.target), rec.target.chatId);
        return r.text && r.inject === 'first' ? roleBlock(r.text) : undefined;
      },
      locked: (id) => this.locked(id),
      onTurnStart: (rec, card) => this.onTurnStart(rec, card),
      onTurnEnd: (rec, state, note) => this.onTurnEnd(rec, state, note),
      finalExtras: (rec) => this.finalExtras(rec),
      onFinal: (rec, id) => {
        if (this.feedbackOn(botOf(rec.target))) this.feedback.add({ t: 'shown', at: this.now(), bot: botOf(rec.target), chatId: rec.target.chatId, sessionId: rec.id, messageId: id });
      },
      sandbox: (rec) => !!opt(this.cfg, botOf(rec.target), 'assistantMode'),
    };
  }

  private cwdFor(t: Target): string | undefined {
    const bot = botOf(t);
    const oncall = this.gate.oncallDir(bot, t.chatId);
    if (oncall) return oncall;
    if (opt(this.cfg, bot, 'assistantMode')) return this.assistantDir(bot, t.chatId);
    return undefined;
  }

  /** Hidden blocks for one message (role every-turn, whiteboard, project protocol). */
  turnContext(rec: SessionRec): string | undefined {
    const bot = botOf(rec.target);
    const out: string[] = [];
    const r = this.roles.effective(bot, rec.target.chatId);
    if (r.text && r.inject === 'every') out.push(roleBlock(r.text));
    if (this.whiteboards.enabled() && rec.target.chatId < 0) {
      const b = this.whiteboards.current({ chatId: rec.target.chatId }, false);
      out.push(b ? whiteboardHint(b.id) : tr('chat.f.whiteboardOffer'));
    }
    if (this.d.store.chatSettings(rec.target.chatId, bot).projectMode) out.push(projectProtocol());
    return out.length ? out.join('\n') : undefined;
  }

  /** Dashboard lock flag, read from its state file (cached by mtime). */
  locked(id: string): boolean {
    const f = this.d.lockFile;
    if (!f) return false;
    try {
      const st = fs.statSync(f);
      if (!this.lockCache || this.lockCache.mtime !== st.mtimeMs) {
        const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
        this.lockCache = { mtime: st.mtimeMs, locks: raw?.locks && typeof raw.locks === 'object' ? raw.locks : {} };
      }
      return !!this.lockCache.locks[id];
    } catch {
      return false;
    }
  }

  private feedbackOn(bot: string): boolean {
    return !!opt(this.cfg, bot, 'feedback')?.enabled;
  }

  private finalExtras(rec: SessionRec): { rows: Button[][]; footer?: string } | undefined {
    const bot = botOf(rec.target);
    const rows: Button[][] = [];
    this.sessionsByPrefix.set(rec.id.slice(0, 8), rec.id);
    if (this.feedbackOn(bot)) rows.push(feedbackRow(rec.id));
    const cmds = (opt(this.cfg, bot, 'cardCommandButtons') ?? []).filter((b) => b?.label && b?.command).slice(0, 4);
    if (cmds.length) rows.push(cmds.map((b, i) => ({ text: String(b.label).slice(0, 24), data: `cb:${i}` })));
    const sig = opt(this.cfg, bot, 'footerSignature');
    if (!rows.length && !sig) return undefined;
    return { rows, ...(sig ? { footer: String(sig).slice(0, 80) } : {}) };
  }

  private onTurnStart(rec: SessionRec, card: ReplyStream | undefined): void {
    const bot = botOf(rec.target);
    // Long-task reminder.
    const min = Number(opt(this.cfg, bot, 'longTaskReminderMinutes'));
    if (min > 0) {
      clearTimeout(this.reminders.get(rec.id));
      const fire = (n: number) => {
        const t = setTimeout(() => {
          if (!this.d.manager.isBusy(rec.id)) return void this.reminders.delete(rec.id);
          events.emit('session.requires_attention', { ...whereOf(rec, bot), reason: 'long_task', message: `turn running for ${n * min} min` });
          void this.d.tx.send(rec.target, tr('chat.f.longTask', { min: n * min })).catch(() => {});
          if (n < 6) fire(n + 1);
        }, min * 60_000);
        t.unref?.();
        this.reminders.set(rec.id, t);
      };
      fire(1);
    }
    // Pin the status card (groups).
    if (card && rec.target.chatId < 0 && this.pinOn(bot, rec.target.chatId)) void this.pinCard(rec, card).catch((e) => warn('pin card', e?.message));
  }

  private pinOn(bot: string, chatId: number): boolean {
    return this.d.store.chatSettings(chatId, bot).cardPin ?? !!opt(this.cfg, bot, 'pinStreamingCard');
  }

  private async pinCard(rec: SessionRec, card: ReplyStream): Promise<void> {
    const bot = botOf(rec.target);
    const a = this.apis.get(bot);
    if (!a) return;
    let id = card.snapshot().msgIds[0];
    for (let i = 0; !id && i < 10; i++) {
      await new Promise((r) => setTimeout(r, 300));
      id = card.snapshot().msgIds[0];
    }
    if (!id) return;
    const s = this.d.store.chatSettings(rec.target.chatId, bot);
    try {
      if (s.pinnedCard && s.pinnedCard !== id) await a.api.unpinChatMessage(rec.target.chatId, { message_id: s.pinnedCard }).catch(() => {});
      await a.api.pinChatMessage(rec.target.chatId, id, { disable_notification: true });
      this.d.store.setChatSettings(rec.target.chatId, { pinnedCard: id }, bot);
    } catch (e: any) {
      // Not an admin with "pin messages": say so once, then skip quietly.
      const k = `${bot}/${rec.target.chatId}`;
      if (!this.pinWarned.has(k)) {
        this.pinWarned.add(k);
        await this.d.tx.send(rec.target, tr('chat.f.pinRefused')).catch(() => {});
      }
      log(`pin card refused in ${rec.target.chatId}: ${e?.message || e}`);
    }
  }

  private onTurnEnd(rec: SessionRec, state: 'done' | 'error' | 'interrupted', note?: string): void {
    clearTimeout(this.reminders.get(rec.id));
    this.reminders.delete(rec.id);
    const bot = botOf(rec.target);
    if (state === 'error' && this.feedbackOn(bot)) this.feedback.add({ t: 'failure', at: this.now(), bot, chatId: rec.target.chatId, sessionId: rec.id, error: (note ?? 'error').slice(0, 300) });
    // Serial processing: the next queued message.
    const q = this.queues.get(rec.key);
    const next = q?.shift();
    if (q && !q.length) this.queues.delete(rec.key);
    if (next) setTimeout(next, 200);
  }

  // ================================================================ periodic work

  private async tick(): Promise<void> {
    const now = this.now();
    for (const rec of this.d.store.listActive()) {
      const bot = botOf(rec.target);
      if (this.d.manager.isBusy(rec.id)) continue;
      const idle = now - this.d.manager.lastActivity(rec.id);
      // Idle auto-close per chat (dashboard lock wins).
      const closeMin = this.d.store.chatSettings(rec.target.chatId, bot).idleCloseMinutes;
      if (closeMin && closeMin > 0 && idle > closeMin * 60_000 && !this.locked(rec.id)) {
        log(`idle close: ${rec.id.slice(0, 8)} after ${closeMin} min`);
        await this.d.manager.closeById(rec.id, withTargetLocale(rec.target, () => tr('chat.f.idleCloseReason', { min: closeMin }))).catch(() => {});
        continue;
      }
      // Idle auto-compact (Claude): once per idle stretch, only with a big context.
      const ic = this.idleCompact(rec);
      if (ic && idle > ic * 60_000 && (rec.context?.used ?? 0) >= 100_000 && (rec.idleCompactAt ?? 0) < this.d.manager.lastActivity(rec.id) && this.d.manager.isRunning(rec.id)) {
        log(`idle compact: ${rec.id.slice(0, 8)}`);
        this.d.store.update(rec, { idleCompactAt: now });
        await this.d.manager.sendRaw(rec.id, '/compact').catch((e) => warn('idle compact', e?.message));
        this.d.store.update(rec, { idleCompactAt: this.d.manager.lastActivity(rec.id) + 1 });
      }
    }
    this.grants.prune();
  }

  /** Idle-compact minutes for a session, or 0. */
  private idleCompact(rec: SessionRec): number {
    if (!isClaudeDriver(this.d.manager.driverOf(rec))) return 0;
    const def = opt(this.cfg, botOf(rec.target), 'idleAutoCompact');
    const on = rec.idleCompact ? rec.idleCompact.on : !!def?.enabled;
    if (!on) return 0;
    const m = rec.idleCompact?.minutes ?? def?.minutes ?? 55;
    return Math.max(5, Math.min(24 * 60, m));
  }

  // ================================================================ Telegram hooks

  tgHooks(bot: string): ChatTgHooks {
    return {
      observe: (u) => {
        if (u.username) this.users.set(u.username.toLowerCase(), { id: u.id, username: u.username, name: [u.first_name, u.last_name].filter(Boolean).join(' ') || undefined });
      },
      blocked: (t, uid, operator) => this.gate.blocked(bot, t.chatId, uid, operator),
      implicit: async (t, o) => {
        if (o.chatType === 'private') return true;
        const mode = this.gate.mentionMode(bot, t.chatId).mode;
        const solo = !o.continues && mode !== 'never' && !o.mentionsOthers ? await this.solo(bot, t.chatId) : false;
        return implicitlyAddressed({ mode, continues: o.continues, mentionsOthers: o.mentionsOthers, solo, soloBypass: this.gate.soloBypass(bot) });
      },
      talk: (t, uid, operator) => {
        if (operator) this.gate.autoOncall(bot, t.chatId); // a stranger's word never opens a group
        const v = this.gate.talk(bot, t.chatId, uid, operator);
        if (!v.ok && !v.blocked && opt(this.cfg, bot, 'assistantMode') && this.assistantOwner(bot, t.chatId, uid)) return { ok: true, operator: false, via: 'assistant' };
        return v;
      },
      consume: (t, uid, v) => this.gate.consume(bot, t.chatId, uid, v as TalkVerdict),
      request: (m) => this.access.request({ target: { ...m.target, bot }, userId: m.userId, name: m.name, username: m.username, messageId: m.messageId, text: m.text }),
      guard: (t, cmd, arg, v, known, uid) => {
        const rec = this.d.manager.sessionOf(t);
        return this.gate.command(bot, cmd, arg, v as TalkVerdict, known, !!rec && rec.ownerId === uid && !!t.threadId);
      },
      command: (t, name, arg, c) => (COMMANDS.includes(name) ? this.command({ ...t, bot }, name, arg, c) : Promise.resolve(undefined)),
      has: (name) => COMMANDS.includes(name),
      passthrough: (_t, name, v) => {
        const n = name.toLowerCase();
        const off = (opt(this.cfg, bot, 'disabledPassthroughCommands') ?? []).map((x) => String(x).replace(/^\//, '').toLowerCase());
        if (off.includes(n)) return tr('chat.f.passthroughOff', { name: escapeHtml(n) });
        if (!v.operator) {
          const allow = (opt(this.cfg, bot, 'customPassthroughCommands') ?? []).map((x) => String(x).replace(/^\//, '').toLowerCase());
          if (!allow.includes(n)) return tr('chat.f.passthroughNeedsOperator');
        }
        return undefined;
      },
      queue: (t, deliver) => {
        if (t.chatId > 0 || !this.d.store.chatSettings(t.chatId, bot).serial) return false;
        const rec = this.d.manager.sessionOf({ ...t, bot });
        if (!rec || !this.d.manager.isBusy(rec.id)) return false;
        const q = this.queues.get(rec.key) ?? [];
        if (q.length >= 20) return false;
        q.push(deliver);
        this.queues.set(rec.key, q);
        return true;
      },
      waitIdle: async (t, maxMs = 10 * 60_000) => {
        const t0 = this.now();
        await new Promise((r) => setTimeout(r, 500));
        for (;;) {
          const rec = this.d.manager.sessionOf({ ...t, bot });
          if (!rec || !this.d.manager.isBusy(rec.id) || this.now() - t0 > maxMs) return;
          await new Promise((r) => setTimeout(r, 1000));
        }
      },
      callback: (data, c) => this.callback(data, { ...c, bot }),
      guestCallback: (p) => p === 'fb' || p === 'sb' || p === 'aq',
      memberUpdate: (u) => this.memberUpdate(bot, u),
      topicCreated: (t, name, fromId, operator) => this.topicCreated({ ...t, bot }, name, fromId, operator),
      menu: () => [
        { command: 'model', description: tr('chat.f.menu.model') },
        { command: 'effort', description: tr('chat.f.menu.effort') },
        { command: 'repo', description: tr('chat.f.menu.repo') },
        { command: 'role', description: tr('chat.f.menu.role') },
        { command: 'mention_mode', description: tr('chat.f.menu.mentionMode') },
        { command: 'oncall', description: tr('chat.f.menu.oncall') },
        { command: 'grant', description: tr('chat.f.menu.grant') },
        { command: 'revoke', description: tr('chat.f.menu.revoke') },
        { command: 'keys', description: tr('chat.f.menu.keys') },
        { command: 'relay', description: tr('chat.f.menu.relay') },
        { command: 'quote', description: tr('chat.f.menu.quote') },
      ],
    };
  }

  /** One human and this bot in the group (soloGroupMentionBypass), cached 60 s. */
  private async solo(bot: string, chatId: number): Promise<boolean> {
    const a = this.apis.get(bot);
    if (!a) return false;
    const k = `${bot}/${chatId}`;
    const c = this.counts.get(k);
    if (c && this.now() - c.at < 60_000) return c.n === 2;
    try {
      const n = await a.api.getChatMemberCount(chatId);
      this.counts.set(k, { n, at: this.now() });
      return n === 2;
    } catch {
      return false;
    }
  }

  // ================================================================ commands

  private async command(t: Target & { bot: string }, name: string, arg: string, c: ChatCmdCtx): Promise<string> {
    const bot = t.bot;
    switch (name) {
      case 'grant':
        return this.access.grant(t, arg, c.userId, c.mentions, c.replyUser);
      case 'revoke':
        return this.access.revoke(t, arg, c.userId, c.mentions, c.replyUser);
      case 'mention_mode':
        return mentionModeCommand({ store: this.d.store, gate: this.gate, canReadAll: async () => this.apis.get(bot)?.canReadAll }, t, arg, c.userId, c.chatType);
      case 'oncall':
        return oncallCommand({ store: this.d.store, gate: this.gate }, t, arg, c.userId, mayAdminister(this.cfg, c.userId, bot));
      case 'role':
        return roleCommand(this.roles, t, arg, c.userId, mayAdminister(this.cfg, c.userId, bot));
      case 'model':
      case 'effort':
        return this.modelCommand(t, name, arg);
      case 'modelpin':
        return this.modelPin(t, arg);
      case 'models':
        return this.botModel(t, arg, c.userId);
      case 'repo':
        return this.repoCommand(t, arg);
      case 'keys':
        return this.keysPanel(t);
      case 'card':
        return this.cardCommand(t, arg);
      case 'relay':
        return this.relayCommand(t, arg, c);
      case 'quote':
        return this.quoteCommand(t, arg, c);
      case 'rewind':
        return this.rewind(t);
      case 'idlecompact':
        return this.idleCompactCommand(t, arg);
      case 'btw':
        return this.btw(t, arg);
      case 'serial':
        return this.toggleChat(t, 'serial', arg, tr('chat.f.serial.name'), tr('chat.f.serial.on'), tr('chat.f.serial.off'));
      case 'autoclose':
        return this.autoClose(t, arg);
      case 'assistant':
        return this.assistantCommand(t, arg, c);
      case 'project':
        return this.projectChatCommand(t, arg);
      case 'dismiss': {
        // ---- /g (src/group/): a /g space tears itself down (topic closed, group left / deleted)
        const g = await (this.d.groupCommands?.dismiss as GroupHook | undefined)?.(t, arg, c.userId);
        if (g !== undefined) return g;
        return this.dismiss(t, c);
      }
      case 'invite': {
        // ---- /g (src/group/): `/invite all` in a /g space
        const g = await (this.d.groupCommands?.invite as GroupHook | undefined)?.(t, arg, c.userId);
        return g ?? tr('chat.f.invite');
      }
      case 'th': {
        const g = this.d.groupCommands?.t;
        if (!g) return tr('chat.f.noG');
        return g(t, arg, c.userId, { messageId: c.messageId, chatType: c.chatType, isForum: c.isForum, rawText: `/t ${arg}` });
      }
    }
    return '';
  }

  // ---------------------------------------------------------------- model / effort

  private spec(t: Target): { id: string; spec?: AgentSpec } {
    const id = this.d.manager.agentFor(t);
    return { id, spec: this.cfg.agents[id] };
  }

  modelsFor(spec?: AgentSpec): string[] {
    if (spec?.models?.length) return spec.models;
    return isClaudeDriver(driverKind(spec)) ? CLAUDE_MODELS : [];
  }

  effortsFor(spec?: AgentSpec): string[] {
    if (spec?.efforts?.length) return spec.efforts;
    if (isClaudeDriver(driverKind(spec))) return CLAUDE_EFFORTS;
    if (driverKind(spec)?.startsWith('codex')) return CODEX_EFFORTS;
    return [];
  }

  private async modelCommand(t: Target & { bot: string }, which: 'model' | 'effort', arg: string): Promise<string> {
    const { id, spec } = this.spec(t);
    const rec = this.d.manager.sessionOf(t);
    const list = which === 'model' ? this.modelsFor(spec) : this.effortsFor(spec);
    const cur = which === 'model' ? rec?.model ?? this.d.store.prefs(keyOf(t)).model ?? opt(this.cfg, t.bot, 'defaultModel') : rec?.effort ?? this.d.store.prefs(keyOf(t)).effort ?? opt(this.cfg, t.bot, 'defaultEffort');
    const a = arg.trim();
    if (a) return this.applyModel(t, which, a);
    const label = which === 'model' ? tr('chat.f.model.labelModel') : tr('chat.f.model.labelEffort');
    if (!list.length) return tr('chat.f.model.noList', { label, cur: escapeHtml(cur ?? tr('chat.f.model.cliDefault')), id: escapeHtml(id), field: which === 'model' ? 'models' : 'efforts', which });
    const tok = this.picker({ target: t, items: list, at: this.now() });
    const btns = list.map((m, i) => ({ text: `${m === cur ? '✓ ' : ''}${m}`, data: `${which === 'model' ? 'md' : 'ef'}:${tok}:${i}` }));
    const rows: Button[][] = [];
    for (let i = 0; i < btns.length; i += 3) rows.push(btns.slice(i, i + 3));
    rows.push([{ text: tr('chat.f.model.reset'), data: `${which === 'model' ? 'md' : 'ef'}:${tok}:d` }]);
    await this.d.tx.send(t, tr('chat.f.model.pick', { label, cur: escapeHtml(cur ?? tr('chat.f.model.cliDefault')), id: escapeHtml(id), when: rec ? tr('chat.f.model.whenNow') : tr('chat.f.model.whenNext') }), { buttons: rows });
    return '';
  }

  /** Apply a model / effort to this conversation: current session (native /model in Claude tmux when idle, else restart) and the next ones. */
  private async applyModel(t: Target & { bot: string }, which: 'model' | 'effort', value: string): Promise<string> {
    const reset = ['default', 'reset', '預設'].includes(value.toLowerCase());
    if (!reset && !/^[\w.:\[\]/-]{1,80}$/.test(value)) return tr('chat.f.model.badName');
    const { spec } = this.spec(t);
    if (which === 'effort' && !reset) {
      const allowed = this.effortsFor(spec);
      if (allowed.length && !allowed.includes(value)) return tr('chat.f.model.badEffort', { list: allowed.join(' / ') });
    }
    const v = reset ? undefined : value;
    this.d.store.setPrefs(keyOf(t), { [which]: v });
    const rec = this.d.manager.sessionOf(t);
    audit(`chat.${which}`, { bot: t.bot, chatId: t.chatId, value: v ?? 'default' });
    const label = which === 'model' ? tr('chat.f.model.labelModel') : tr('chat.f.model.labelEffort');
    if (!rec) return tr('chat.f.model.setNext', { label, v: escapeHtml(v ?? tr('chat.f.model.default')) });
    // Claude in tmux: its own /model switches in place, no restart (context kept, no resume needed).
    if (which === 'model' && v && driverKind(spec) === 'claude-tmux' && this.d.manager.isRunning(rec.id) && !this.d.manager.isBusy(rec.id)) {
      await this.d.manager.setModel(rec, { model: v }, false);
      await this.d.manager.sendRaw(rec.id, `/model ${v}`);
      return tr('chat.f.model.switchedNative', { v: escapeHtml(v) });
    }
    if (this.d.manager.isBusy(rec.id)) {
      await this.d.manager.setModel(rec, { [which]: v ?? null }, false);
      return tr('chat.f.model.setBusy', { label, v: escapeHtml(v ?? tr('chat.f.model.default')) });
    }
    const out = await this.d.manager.setModel(rec, { [which]: v ?? null }, true);
    return tr('chat.f.model.set', { label, v: escapeHtml(v ?? tr('chat.f.model.default')), out: out ? `\n${out}` : tr('chat.f.model.setLater') });
  }

  private async modelPin(t: Target & { bot: string }, arg: string): Promise<string> {
    const a = arg.trim().split(/\s+/).filter(Boolean);
    const rec = this.d.manager.sessionOf(t);
    if (!a.length) {
      const p = this.d.store.prefs(keyOf(t));
      return tr('chat.f.pin.status', {
        pinned: rec?.modelPinned ? '📌 ' : '',
        model: escapeHtml(rec?.model ?? p.model ?? opt(this.cfg, t.bot, 'defaultModel') ?? tr('chat.f.model.cliDefaultPlain')),
        effort: escapeHtml(rec?.effort ?? p.effort ?? opt(this.cfg, t.bot, 'defaultEffort') ?? tr('chat.f.model.cliDefaultPlain')),
      });
    }
    if (a[0] === '--follow-bot') {
      this.d.store.setPrefs(keyOf(t), { model: undefined, effort: undefined });
      if (rec) await this.d.manager.setModel(rec, { model: opt(this.cfg, t.bot, 'defaultModel') ?? null, effort: opt(this.cfg, t.bot, 'defaultEffort') ?? null, pinned: false }, !this.d.manager.isBusy(rec.id));
      return tr('chat.f.pin.followBot');
    }
    const [model, effort] = a;
    if (!/^[\w.:\[\]/-]{1,80}$/.test(model) || (effort && !/^[\w-]{1,20}$/.test(effort))) return tr('chat.f.pin.usage');
    this.d.store.setPrefs(keyOf(t), { model, ...(effort ? { effort } : {}) });
    audit('chat.modelpin', { bot: t.bot, chatId: t.chatId, model, effort });
    if (!rec) return tr('chat.f.pin.next', { model: escapeHtml(model), effort: effort ? tr('chat.f.pin.effort', { effort: escapeHtml(effort) }) : '' });
    const out = await this.d.manager.setModel(rec, { model, ...(effort ? { effort } : {}), pinned: true }, !this.d.manager.isBusy(rec.id));
    return tr('chat.f.pin.done', { model: escapeHtml(model), effort: effort ? tr('chat.f.pin.effort', { effort: escapeHtml(effort) }) : '', out: out ? `\n${out}` : '' });
  }

  /** /models [model|default] [effort]: the bot's default (admins; written to config.json). */
  private async botModel(t: Target & { bot: string }, arg: string, uid: number): Promise<string> {
    const [model, effort] = arg.trim().split(/\s+/).filter(Boolean);
    const cur = tr('chat.f.models.cur', { model: escapeHtml(opt(this.cfg, t.bot, 'defaultModel') ?? tr('chat.f.model.cliDefaultPlain')), effort: escapeHtml(opt(this.cfg, t.bot, 'defaultEffort') ?? tr('chat.f.model.cliDefaultPlain')) });
    if (!model) return tr('chat.f.models.usageAdmin', { cur });
    if (!isAdmin(this.cfg, uid, t.bot)) return tr('chat.f.models.adminOnly');
    if (!/^[\w.:\[\]/-]{1,80}$/.test(model) || (effort && !/^[\w-]{1,20}$/.test(effort))) return tr('chat.f.models.usage');
    const m = model === 'default' ? undefined : model;
    const write = (o: Record<string, any>) => {
      if (m) o.defaultModel = m;
      else delete o.defaultModel;
      if (effort) o.defaultEffort = effort;
      else if (!m) delete o.defaultEffort;
    };
    // Bot names are matched case-insensitively everywhere (target bots are lower case; config may say "Work").
    const same = (name: unknown) => String(name ?? '').toLowerCase() === String(t.bot ?? '').toLowerCase();
    const entry = this.cfg.bots?.find((b) => same(b.name));
    updateConfigFile((raw) => {
      const b = Array.isArray(raw.bots) ? raw.bots.find((x: any) => same(x?.name)) : undefined;
      write(b ?? raw);
    });
    write((entry ?? this.cfg) as Record<string, any>);
    audit('chat.models', { bot: t.bot, model: m ?? 'default', effort, by: uid });
    return tr('chat.f.models.done', { model: escapeHtml(m ?? tr('chat.f.model.cliDefaultPlain')) });
  }

  // ---------------------------------------------------------------- repo picker

  private repoRoot(bot: string): string {
    const b = this.cfg.bots?.find((x) => x.name === bot) as any;
    return path.resolve(expandHome(b?.defaultCwd ?? this.cfg.defaultCwd));
  }

  private async repoCommand(t: Target & { bot: string }, arg: string): Promise<string> {
    let a = arg.trim();
    let wt = false;
    let branch: string | undefined;
    if (/^wt(\s|$)/.test(a)) {
      wt = true;
      const parts = a.slice(2).trim().split(/\s+/).filter(Boolean);
      a = parts[0] ?? '';
      branch = parts[1];
    }
    const root = this.repoRoot(t.bot);
    if (!a) {
      const list = scanRepos(root);
      if (!list.length) return tr('chat.f.repo.noDirs', { root: escapeHtml(root) });
      const tok = this.picker<RepoEntry>({ target: t, items: list, at: this.now(), page: 0, wt });
      this.pickers.set(`last:${keyOf(t)}`, this.pickers.get(tok)!);
      await this.d.tx.send(t, this.repoText(root, list, 0, wt), { buttons: this.repoRows(tok, list, 0, wt) });
      return '';
    }
    let dir: string | undefined;
    if (/^\d+$/.test(a)) {
      const last = this.pickers.get(`last:${keyOf(t)}`) as Picker<RepoEntry> | undefined;
      const items = last?.items ?? scanRepos(root);
      dir = items[Number(a) - 1]?.path;
      if (!dir) return tr('chat.f.repo.noIndex', { n: a });
    } else {
      const byName = scanRepos(root).find((r) => r.name === a) ?? scanRepos(root).find((r) => r.name.toLowerCase().includes(a.toLowerCase()));
      const p = path.resolve(root, expandHome(a));
      dir = fs.existsSync(p) && fs.statSync(p).isDirectory() ? p : byName?.path;
      if (!dir) return tr('chat.f.repo.notFound', { name: escapeHtml(a) });
    }
    return this.openRepo(t, dir, wt, branch);
  }

  private repoText(root: string, list: RepoEntry[], page: number, wt: boolean): string {
    const pages = Math.ceil(list.length / REPO_PAGE);
    const slice = list.slice(page * REPO_PAGE, (page + 1) * REPO_PAGE);
    const lines = slice.map((r, i) => `${page * REPO_PAGE + i + 1}. ${r.git ? '📦' : '📁'} <code>${escapeHtml(r.name)}</code>`);
    return tr('chat.f.repo.text', { title: wt ? tr('chat.f.repo.titleWt') : tr('chat.f.repo.title'), root: escapeHtml(root), page: page + 1, pages, lines: lines.join('\n') });
  }

  private repoRows(tok: string, list: RepoEntry[], page: number, wt: boolean): Button[][] {
    const slice = list.slice(page * REPO_PAGE, (page + 1) * REPO_PAGE);
    const rows: Button[][] = [];
    for (let i = 0; i < slice.length; i += 2) rows.push(slice.slice(i, i + 2).map((r, j) => ({ text: `${page * REPO_PAGE + i + j + 1}. ${r.name}`.slice(0, 40), data: `rp:${tok}:${page * REPO_PAGE + i + j}` })));
    const nav: Button[] = [];
    if (page > 0) nav.push({ text: tr('chat.f.repo.prev'), data: `rp:${tok}:p${page - 1}` });
    nav.push({ text: wt ? tr('chat.f.repo.wtOn') : tr('chat.f.repo.wtOff'), data: `rp:${tok}:w` });
    if ((page + 1) * REPO_PAGE < list.length) nav.push({ text: tr('chat.f.repo.next'), data: `rp:${tok}:p${page + 1}` });
    rows.push(nav);
    return rows;
  }

  private async openRepo(t: Target & { bot: string }, dir: string, wt: boolean, branch?: string): Promise<string> {
    let target = dir;
    let note = '';
    if (wt) {
      const b = branch ?? autoBranchName(path.basename(dir), new Date(this.now()));
      if (!validBranchName(b)) return tr('chat.f.repo.badBranch', { b: escapeHtml(b) });
      try {
        const w = createWorktree(dir, b, { sandboxed: runsSandboxed(this.cfg, this.d.manager.agentFor(t), t.bot) });
        target = w.path;
        note = tr('chat.f.repo.wtNote', { path: escapeHtml(w.path), branch: escapeHtml(w.branch), isNew: w.newBranch ? tr('chat.f.repo.wtNew') : '' });
      } catch (e: any) {
        return escapeHtml(e instanceof WorktreeError ? e.message : tr('chat.f.repo.wtFailed', { msg: e?.message || e }));
      }
    }
    const out = await this.d.manager.command(t, 'cd', target);
    return `${out ?? ''}${note}`;
  }

  // ---------------------------------------------------------------- terminal keys, card

  private async keysPanel(t: Target & { bot: string }): Promise<string> {
    const rec = this.d.manager.sessionOf(t);
    if (!rec) return tr('chat.f.noSession');
    if (!this.d.manager.isRunning(rec.id) || !['claude-tmux', 'codex-tmux', 'tui'].includes(this.d.manager.driverOf(rec) ?? '')) return tr('chat.f.keys.tmuxOnly');
    const s8 = rec.id.slice(0, 8);
    this.sessionsByPrefix.set(s8, rec.id);
    const row = (ks: string[]) => ks.map((k) => ({ text: KEYS[k].label, data: `ky:${s8}:${k}` }));
    await this.d.tx.send(t, tr('chat.f.keys.panel', { id: s8 }), { buttons: [row(['esc', 'up', 'down']), row(['enter', 'tab', 'cc'])] });
    return '';
  }

  private cardCommand(t: Target & { bot: string }, arg: string): string {
    const [sub, val] = arg.trim().toLowerCase().split(/\s+/);
    if (sub !== 'pin') return tr('chat.f.card.usage');
    if (t.chatId > 0) return tr('chat.f.card.private');
    const s = this.d.store.chatSettings(t.chatId, t.bot);
    if (!val || val === 'status') return tr('chat.f.card.status', { state: this.pinOn(t.bot, t.chatId) ? tr('chat.f.card.on') : tr('chat.f.card.off'), source: s.cardPin === undefined ? tr('chat.f.card.sourceBot') : tr('chat.f.card.sourceChat') });
    if (val !== 'on' && val !== 'off' && val !== 'inherit') return tr('chat.f.card.usageAll');
    this.d.store.setChatSettings(t.chatId, { cardPin: val === 'inherit' ? undefined : val === 'on' }, t.bot);
    this.pinWarned.delete(`${t.bot}/${t.chatId}`);
    return tr('chat.f.card.set', { state: this.pinOn(t.bot, t.chatId) ? tr('chat.f.card.onNeedsAdmin') : tr('chat.f.card.off') });
  }

  // ---------------------------------------------------------------- relay / quote

  private async relayCommand(t: Target & { bot: string }, arg: string, c: ChatCmdCtx): Promise<string> {
    const here = this.d.manager.sessionOf(t);
    const mine = this.d.store
      .listActive()
      .filter((r) => botOf(r.target) === t.bot && r.id !== here?.id && (c.operator ? r.ownerId === c.userId || r.callerId === c.userId || isAdmin(this.cfg, c.userId, t.bot) : r.ownerId === c.userId))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 12);
    const a = arg.trim();
    if (a) {
      const rec = mine.find((r) => r.id.startsWith(a));
      if (!rec) return tr('chat.f.relay.notFound', { id: escapeHtml(a) });
      return this.doRelay(rec, t);
    }
    if (here) return tr('chat.f.relay.hereBusy');
    if (!mine.length) return tr('chat.f.relay.none');
    const tok = this.picker({ target: t, items: mine.map((r) => r.id), at: this.now() });
    const rows = mine.map((r, i) => [{ text: `${r.title || r.lastPrompt?.slice(0, 24) || r.id.slice(0, 8)} · ${r.target.chatId > 0 ? tr('chat.f.relay.private') : tr('chat.f.relay.group', { topic: r.target.threadId ? `#${r.target.threadId}` : '' })}`.slice(0, 60), data: `rl:${tok}:${i}` }]);
    await this.d.tx.send(t, tr('chat.f.relay.pick'), { buttons: rows });
    return '';
  }

  private async doRelay(rec: SessionRec, to: Target & { bot: string }): Promise<string> {
    const from = { ...rec.target };
    try {
      this.d.manager.relaySession(rec, to);
    } catch (e: any) {
      return escapeHtml(e?.message || String(e));
    }
    await this.d.tx.send(from, withTargetLocale(from, () => tr('chat.f.relay.movedAway', { id: rec.id.slice(0, 8) }))).catch(() => {});
    return tr('chat.f.relay.done', { id: rec.id.slice(0, 8), title: rec.title ? tr('chat.f.relay.title', { title: escapeHtml(rec.title) }) : '' });
  }

  private async quoteCommand(t: Target & { bot: string }, arg: string, c: ChatCmdCtx): Promise<string> {
    if (!this.d.history) return tr('chat.f.quote.noHistory');
    const botId = this.d.historyBot?.(t.bot) ?? t.bot;
    const events = await this.d.history.query({ bot: botId, chatId: t.chatId, limit: 1000 });
    const topics = new Map<number, { n: number; last: number; title: string }>();
    for (const e of events) {
      const th = e.threadId ?? 0;
      if (th === (t.threadId ?? 0)) continue;
      const cur = topics.get(th) ?? { n: 0, last: 0, title: '' };
      cur.n++;
      cur.last = Math.max(cur.last, e.ts);
      if (!cur.title && e.direction === 'in' && e.text) cur.title = e.text.replace(/\s+/g, ' ').slice(0, 30);
      topics.set(th, cur);
    }
    const list = [...topics.entries()].sort((a, b) => b[1].last - a[1].last).slice(0, 10);
    if (!list.length) return tr('chat.f.quote.none');
    const tok = this.picker({ target: t, items: list.map(([th]) => th), at: this.now(), extra: `${c.userId}\n${arg.trim()}` });
    const rows = list.map(([th, v], i) => [{ text: tr('chat.f.quote.item', { topic: th ? `#${th}` : tr('chat.f.quote.main'), title: v.title || tr('chat.f.quote.noText'), n: v.n }).slice(0, 60), data: `qt:${tok}:${i}` }]);
    await this.d.tx.send(t, tr('chat.f.quote.pick', { instr: arg.trim() ? tr('chat.f.quote.instr', { text: escapeHtml(arg.trim().slice(0, 200)) }) : '' }), { buttons: rows });
    return '';
  }

  private async deliverQuote(p: Picker<number>, idx: number, userId: number): Promise<string> {
    const th = p.items[idx];
    if (th === undefined || !this.d.history) return tr('chat.f.expired');
    const t = p.target as Target & { bot: string };
    const botId = this.d.historyBot?.(t.bot) ?? t.bot;
    const events = await this.d.history.query({ bot: botId, chatId: t.chatId, threadId: th, limit: 80 });
    const lines = events.map((e) => `[${new Date(e.ts).toISOString().slice(5, 16).replace('T', ' ')}] ${e.direction === 'out' ? 'bot' : e.sender.name || e.sender.username || e.sender.id}: ${e.text.replace(/\s+/g, ' ').slice(0, 600)}`);
    let body = lines.join('\n');
    if (body.length > 20_000) body = '…\n' + body.slice(-20_000);
    const instr = (p.extra ?? '').split('\n').slice(1).join('\n').trim();
    const text = `<tgmux_quote topic="${th || 'main'}" messages="${events.length}">\n${body}\n</tgmux_quote>\n${instr || tr('chat.f.quote.defaultInstr')}`;
    void this.d.manager.onMessage({ target: t, text, fromId: userId }).catch((e) => warn('quote', e?.message));
    return tr('chat.f.quote.done', { n: events.length });
  }

  // ---------------------------------------------------------------- rewind / idle compact / btw

  private claudeTmux(t: Target): SessionRec | string {
    const rec = this.d.manager.sessionOf(t);
    if (!rec) return tr('chat.f.noSession');
    if (this.d.manager.driverOf(rec) !== 'claude-tmux') return tr('chat.f.tmuxClaudeOnly');
    return rec;
  }

  private async rewind(t: Target & { bot: string }): Promise<string> {
    const rec = this.claudeTmux(t);
    if (typeof rec === 'string') return rec;
    if (this.d.manager.isBusy(rec.id)) return tr('chat.f.rewind.busy');
    await this.d.manager.sendRaw(rec.id, '/rewind');
    await new Promise((r) => setTimeout(r, 1200));
    await this.keysPanel(t);
    const screen = await this.d.manager.capture(rec.id, 25);
    return screen.trim() ? tr('chat.f.rewind.screen', { screen: escapeHtml(screen.trim().slice(-2500)) }) : tr('chat.f.rewind.noScreen');
  }

  private idleCompactCommand(t: Target & { bot: string }, arg: string): string {
    const rec = this.d.manager.sessionOf(t);
    if (!rec) return tr('chat.f.noSession');
    if (!isClaudeDriver(this.d.manager.driverOf(rec))) return tr('chat.f.ic.claudeOnly');
    const a = arg.trim().toLowerCase();
    if (!a || a === 'status') {
      const m = this.idleCompact(rec);
      return tr('chat.f.ic.status', { state: m ? tr('chat.f.ic.onStatus', { m }) : tr('chat.f.off') });
    }
    if (a === 'off') this.d.store.update(rec, { idleCompact: { on: false } });
    else if (a === 'on') this.d.store.update(rec, { idleCompact: { on: true, minutes: rec.idleCompact?.minutes } });
    else if (/^\d+$/.test(a) && Number(a) >= 5 && Number(a) <= 1440) this.d.store.update(rec, { idleCompact: { on: true, minutes: Number(a) } });
    else return tr('chat.f.ic.usage');
    const m = this.idleCompact(rec);
    return tr('chat.f.ic.set', { state: m ? tr('chat.f.ic.onSet', { m }) : tr('chat.f.off') });
  }

  private async btw(t: Target & { bot: string }, arg: string): Promise<string> {
    const rec = this.claudeTmux(t);
    if (typeof rec === 'string') return rec;
    const q = arg.trim();
    if (!q) return tr('chat.f.btw.usage');
    await this.d.manager.sendRaw(rec.id, `/btw ${q.replace(/\s+/g, ' ')}`);
    await this.d.tx.send(t, tr('chat.f.btw.asked')).catch(() => {});
    setTimeout(() => {
      void (async () => {
        const screen = (await this.d.manager.capture(rec.id, 40)).trim();
        await this.d.tx.send(t, screen ? tr('chat.f.btw.screen', { screen: escapeHtml(screen.slice(-3000)) }) : tr('chat.f.btw.noScreen'));
      })().catch((e) => warn('btw', e?.message));
    }, 15_000).unref?.();
    return '';
  }

  private toggleChat(t: Target & { bot: string }, key: 'serial', arg: string, label: string, onText: string, offText: string): string {
    if (t.chatId > 0) return tr('chat.f.toggle.groupOnly');
    const a = arg.trim().toLowerCase();
    const cur = !!this.d.store.chatSettings(t.chatId, t.bot)[key];
    if (!a || a === 'status') return tr('chat.f.toggle.status', { label, state: cur ? tr('chat.f.on') : tr('chat.f.off'), text: cur ? onText : offText, key });
    if (a !== 'on' && a !== 'off') return tr('chat.f.toggle.usage', { key });
    this.d.store.setChatSettings(t.chatId, { [key]: a === 'on' || undefined }, t.bot);
    return tr('chat.f.toggle.set', { label, state: a === 'on' ? tr('chat.f.on') : tr('chat.f.off'), text: a === 'on' ? onText : offText });
  }

  private autoClose(t: Target & { bot: string }, arg: string): string {
    const a = arg.trim().toLowerCase();
    const cur = this.d.store.chatSettings(t.chatId, t.bot).idleCloseMinutes;
    if (!a || a === 'status') return tr('chat.f.ac.status', { state: cur ? tr('chat.f.ac.idle', { n: cur }) : tr('chat.f.off') });
    if (a === 'off') {
      this.d.store.setChatSettings(t.chatId, { idleCloseMinutes: undefined }, t.bot);
      return tr('chat.f.ac.off');
    }
    const n = Number(a);
    if (!Number.isInteger(n) || n < 10 || n > 30 * 24 * 60) return tr('chat.f.ac.usage');
    this.d.store.setChatSettings(t.chatId, { idleCloseMinutes: n }, t.bot);
    return tr('chat.f.ac.set', { n });
  }

  // ---------------------------------------------------------------- assistant mode

  private assistantOwner(bot: string, chatId: number, uid: number): boolean {
    if (chatId > 0) return chatId === uid;
    return this.d.store.chatSettings(chatId, bot).assistantOwner === uid;
  }

  /** Per-owner workdir, created from assistantTemplateDir on first use. */
  assistantDir(bot: string, chatId: number): string | undefined {
    const owner = chatId > 0 ? chatId : this.d.store.chatSettings(chatId, bot).assistantOwner;
    if (!owner) return undefined;
    const dir = path.join(this.d.home, 'assistants', bot, String(owner));
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tpl = opt(this.cfg, bot, 'assistantTemplateDir');
      if (tpl) {
        try {
          fs.cpSync(path.resolve(expandHome(tpl)), dir, { recursive: true, errorOnExist: false, force: false });
        } catch (e: any) {
          warn('assistant template', e?.message);
        }
      }
      audit('assistant.workdir', { bot, owner });
    }
    return dir;
  }

  private assistantCommand(t: Target & { bot: string }, arg: string, c: ChatCmdCtx): string {
    if (!opt(this.cfg, t.bot, 'assistantMode')) return tr('chat.f.as.off');
    const [sub, who] = arg.trim().split(/\s+/);
    const owner = t.chatId > 0 ? t.chatId : this.d.store.chatSettings(t.chatId, t.bot).assistantOwner;
    if (!sub || sub === 'status') {
      return tr('chat.f.as.status', { owner: owner ? `<code>${owner}</code>` : tr('chat.f.as.noOwner'), dir: owner ? tr('chat.f.as.dir', { dir: escapeHtml(this.assistantDir(t.bot, t.chatId) ?? '') }) : '' });
    }
    if (sub === 'claim') {
      if (t.chatId > 0) return tr('chat.f.as.privateOwner');
      if (owner && owner !== c.userId && !c.operator) return tr('chat.f.as.taken');
      if (owner && owner !== c.userId && c.operator) return tr('chat.f.as.takenAdmin', { owner });
      this.d.store.setChatSettings(t.chatId, { assistantOwner: c.userId }, t.bot);
      audit('assistant.claim', { bot: t.bot, chatId: t.chatId, userId: c.userId });
      return tr('chat.f.as.claimed', { dir: escapeHtml(this.assistantDir(t.bot, t.chatId) ?? '') });
    }
    if (sub === 'owner') {
      if (!c.operator || !mayAdminister(this.cfg, c.userId, t.bot)) return tr('chat.f.as.adminOnly');
      const uid = Number(who) || c.replyUser?.id;
      if (!uid || t.chatId > 0) return tr('chat.f.as.ownerUsage');
      this.d.store.setChatSettings(t.chatId, { assistantOwner: uid }, t.bot);
      this.d.store.clearChatCwd(t.chatId, t.bot);
      audit('assistant.owner', { bot: t.bot, chatId: t.chatId, userId: uid, by: c.userId });
      return tr('chat.f.as.ownerSet', { uid });
    }
    return tr('chat.f.as.usage');
  }

  // ---------------------------------------------------------------- project (chat side)

  private projectChatCommand(t: Target & { bot: string }, arg: string): string {
    const a = arg.trim().toLowerCase();
    const s = this.d.store.chatSettings(t.chatId, t.bot);
    const p = this.projects.get(t.chatId);
    if (!a || a === 'status') {
      return tr('chat.f.pj.status', {
        state: s.projectMode ? tr('chat.f.pj.on') : tr('chat.f.off'),
        project: p ? tr('chat.f.pj.project', { title: escapeHtml(p.title), state: p.status === 'closed' ? tr('chat.f.pj.closed') : tr('chat.f.pj.active'), n: p.tasks.length }) : '',
      });
    }
    if (a === 'enable') {
      if (t.chatId > 0) return tr('chat.f.pj.groupOnly');
      this.d.store.setChatSettings(t.chatId, { projectMode: true }, t.bot);
      return tr('chat.f.pj.enabled');
    }
    if (a === 'disable') {
      this.d.store.setChatSettings(t.chatId, { projectMode: undefined }, t.bot);
      return tr('chat.f.pj.disabled');
    }
    if (a === 'card') {
      if (!p) return tr('chat.f.pj.none');
      void this.renderCard(p).catch((e) => warn('project card', e?.message));
      return '';
    }
    return tr('chat.f.pj.usage');
  }

  /** Send or edit the project card (pinned once). */
  async renderCard(p: Project): Promise<void> {
    const bot = p.card?.bot ?? p.controller.bot;
    const target: Target = { chatId: p.chatId, bot };
    const html = withTargetLocale(target, () => renderProject(p));
    if (p.card) {
      try {
        await this.d.tx.edit(target, p.card.messageId, html);
        return;
      } catch (e: any) {
        if (/not modified/i.test(e?.message ?? '')) return;
        warn('project card edit', e?.message);
      }
    }
    const id = await this.d.tx.send(target, html);
    p.card = { messageId: id, bot };
    this.projects.save(p);
    await this.apis.get(bot)?.api.pinChatMessage(p.chatId, id, { disable_notification: true }).catch(() => {});
  }

  /** IPC: tgmux project / dispatch / report from inside a session. */
  async projectIpc(rec: SessionRec, req: { op: string; action?: string; [k: string]: any }): Promise<unknown> {
    const chatId = rec.target.chatId;
    const bot = botOf(rec.target);
    if (req.op === 'project') {
      const act = String(req.action ?? 'status');
      let p = this.projects.get(chatId);
      const upd = {
        goal: req.goal,
        phase: req.phase,
        focus: req.focus,
        progress: req.progress !== undefined ? Number(req.progress) : undefined,
        remaining: req.remaining,
        blocker: req.blocker,
        clearBlockers: !!req.clearBlockers,
        milestone: req.milestone,
        nextMilestone: req.nextMilestone,
      };
      if (act === 'init') {
        p = this.projects.init(chatId, { title: String(req.title ?? ''), goal: String(req.goal ?? ''), phase: req.phase, focus: req.focus, controller: { bot, ...(rec.target.threadId ? { threadId: rec.target.threadId } : {}) } });
        this.d.store.setChatSettings(chatId, { projectMode: true }, bot);
      } else {
        if (!p) throw new Error(tr('chat.f.pj.noProject'));
        if (act === 'status') return { project: p };
        if (act === 'update') this.projects.update(p, upd);
        else if (act === 'close') this.projects.close(p, req.milestone);
        else if (act === 'resume') this.projects.resume(p, upd);
        else throw new Error(tr('chat.f.pj.unknownAction', { act }));
      }
      await this.renderCard(p!);
      audit(`project.${act}`, { bot, chatId, session: rec.id });
      return { project: p };
    }
    if (req.op === 'dispatch') {
      const p = this.projects.get(chatId);
      const to = String(req.bot ?? '');
      if (!this.apis.has(to) && !(this.cfg.bots ?? []).some((b) => b.name === to)) throw new Error(tr('chat.f.dispatch.noBot', { bot: to }));
      const user = this.d.manager.callerOf(rec.id);
      if (this.d.manager.peopleOf(rec.id).some((u) => !this.mayTalk(to, chatId, u))) throw new Error(tr('core.bots.handoff.notAllowed', { name: to }));
      // In this chat, or in the topic made for it, which has the bot's default agent.
      if ([{ chatId, bot: to }, { chatId, threadId: NEW_TOPIC, bot: to }].some((x) => this.d.manager.escapes(rec, x))) throw new Error(tr('core.bots.handoff.sandbox', { name: to }));
      const title = String(req.title ?? '').trim().slice(0, 24);
      const task = String(req.task ?? '').trim();
      if (!title || !task) throw new Error(tr('chat.f.dispatch.usage'));
      let threadId: number | undefined;
      const a = this.apis.get(to);
      if (chatId < 0 && a) {
        try {
          threadId = (await a.api.createForumTopic(chatId, title)).message_thread_id;
        } catch (e: any) {
          log(`dispatch: no topic (${e?.message}); same chat`);
        }
      }
      const target: Target = { chatId, ...(threadId ? { threadId } : {}), bot: to };
      const t = p ? this.projects.addTask(p, { title, desc: task.slice(0, 500), bot: to, ...(threadId ? { threadId } : {}), status: 'in_progress' }) : undefined;
      if (p) await this.renderCard(p);
      const text = `${task}\n\n${p ? workerNote(title) : ''}`.trim();
      void this.d.manager.onMessage({ target, text, ...(user ? { fromId: user } : {}), auto: { notice: withTargetLocale(target, () => tr('chat.f.dispatch.notice', { title: escapeHtml(title), bot: escapeHtml(bot) })) } }).catch((e) => warn('dispatch', e?.message));
      audit('project.dispatch', { from: bot, to, chatId, threadId });
      return { dispatched: true, bot: to, threadId, task: t?.id };
    }
    if (req.op === 'report') {
      const p = this.projects.get(chatId);
      const status = (req.status ?? 'completed') as TaskStatus;
      if (!TASK_STATUS[status]) throw new Error(tr('chat.f.report.badStatus'));
      const text = String(req.text ?? '').trim();
      if (!text) throw new Error(tr('chat.f.report.usage'));
      const task = p?.tasks.find((x) => x.bot === bot && (x.threadId ?? 0) === (rec.target.threadId ?? 0) && x.status !== 'completed') ?? p?.tasks.find((x) => x.bot === bot && (x.threadId ?? 0) === (rec.target.threadId ?? 0));
      if (p && task) {
        task.status = status;
        task.note = text.slice(0, 300);
        task.updatedAt = this.now();
        if (status === 'blocked') p.blockers = [...p.blockers, tr('chat.f.report.blocker', { title: task.title, text: text.slice(0, 150) })].slice(-10);
        if (status === 'blocked' || status === 'failed') events.emit('session.requires_attention', { ...whereOf(rec, bot), reason: `task_${status}`, kind: 'project', message: `${task.title}: ${text.slice(0, 200)}` });
        this.projects.save(p);
        await this.renderCard(p);
      }
      const ctl: Target | undefined = p ? { chatId, ...(p.controller.threadId ? { threadId: p.controller.threadId } : {}), bot: p.controller.bot } : undefined;
      // Out of a sandbox only as the answer to a task it was given.
      if (ctl && keyOf(ctl) !== keyOf(rec.target) && (task || !this.d.manager.escapes(rec, ctl))) {
        const msg = withTargetLocale(ctl, () => ({
          text: tr('chat.f.report.msg', { bot, task: task ? tr('chat.f.report.msgTask', { title: task.title }) : '', status: TASK_STATUS[status], text }),
          notice: tr('chat.f.report.notice', { bot: escapeHtml(bot), task: task ? tr('chat.f.report.noticeTask', { title: escapeHtml(task.title) }) : '', status: TASK_STATUS[status] }),
        }));
        const user = this.d.manager.callerOf(rec.id);
        void this.d.manager.onMessage({ target: ctl, text: msg.text, ...(user ? { fromId: user } : {}), auto: { notice: msg.notice } }).catch((e) => warn('report', e?.message));
      }
      audit('project.report', { bot, chatId, status });
      return { reported: true, task: task?.id, delivered: !!ctl };
    }
    throw new Error('unknown op');
  }

  // ---------------------------------------------------------------- dismiss, membership, topics

  private async dismiss(t: Target & { bot: string }, c: ChatCmdCtx): Promise<string> {
    // Inside a topic only that topic ends; the group and its other topics stay.
    if (t.threadId) return this.dismissTopic(t, t.threadId, c);
    if (t.chatId > 0) return tr('chat.f.dismiss.private');
    const a = this.apis.get(t.bot);
    let n = 0;
    for (const rec of this.d.store.listForChat(t.chatId, t.bot)) {
      if (rec.status === 'active' && (await this.d.manager.closeById(rec.id, '/dismiss').catch(() => false))) n++;
    }
    audit('chat.dismiss', { bot: t.bot, chatId: t.chatId, by: c.userId, closed: n });
    await this.d.tx.send(t, tr('chat.f.dismiss.done', { n })).catch(() => {});
    if (a) await a.api.leaveChat(t.chatId).catch((e) => warn('leaveChat', e?.message));
    return '';
  }

  private async dismissTopic(t: Target & { bot: string }, threadId: number, c: ChatCmdCtx): Promise<string> {
    let n = 0;
    let kept = 0;
    for (const bot of new Set([t.bot, ...this.apis.keys()])) {
      // The caller was checked for t.bot only: other bots' sessions need their own permission.
      const may = bot === t.bot || adminsFor(this.cfg, bot).includes(c.userId) || allowedFor(this.cfg, bot).includes(c.userId);
      for (const rec of this.d.store.listForChat(t.chatId, bot)) {
        if (rec.status !== 'active' || rec.target.threadId !== threadId) continue;
        if (!may) kept++;
        else if ((await this.d.manager.closeById(rec.id, '/dismiss').catch(() => false))) n++;
      }
    }
    audit('chat.dismiss', { bot: t.bot, chatId: t.chatId, threadId, by: c.userId, closed: n });
    if (kept) {
      await this.d.tx.send(t, tr('automation.group.dismiss.topicKept', { n, kept })).catch(() => {});
      return '';
    }
    // Said before closing: a closed topic may refuse the message.
    await this.d.tx.send(t, tr('automation.group.dismiss.topicDone', { n })).catch(() => {});
    await this.apis.get(t.bot)?.api.closeForumTopic?.(t.chatId, threadId).catch((e) => warn('closeForumTopic', e?.message));
    return '';
  }

  private async memberUpdate(bot: string, u: { chatId: number; chatType: string; title?: string; fromId: number; fromName?: string; status: string; oldStatus: string; operator: boolean }): Promise<void> {
    const joined = ['member', 'administrator'].includes(u.status) && ['left', 'kicked'].includes(u.oldStatus);
    if (!joined || u.chatType === 'private' || u.chatType === 'channel') return;
    audit('chat.joined', { bot, chatId: u.chatId, by: u.fromId });
    if (opt(this.cfg, bot, 'assistantMode') && !this.d.store.chatSettings(u.chatId, bot).assistantOwner) {
      this.d.store.setChatSettings(u.chatId, { assistantOwner: u.fromId }, bot);
    }
    if (u.operator) this.gate.autoOncall(bot, u.chatId);
    const target: Target = { chatId: u.chatId, bot };
    if (opt(this.cfg, bot, 'autoStartOnGroupJoin') && u.operator) {
      await this.d.manager.command(target, 'new', '').catch((e) => warn('auto start', e?.message));
      await this.d.tx.send(target, withTargetLocale(target, () => tr('chat.f.join.autoStart', { dir: escapeHtml(this.d.manager.cwdFor(target)) }))).catch(() => {});
    }
    if (opt(this.cfg, bot, 'welcomeDm') !== false && u.operator) {
      const a = this.apis.get(bot);
      const mode = this.gate.mentionMode(bot, u.chatId).mode;
      // i18n: the tips go to the inviter's private chat with this bot.
      const tips = withTargetLocale({ chatId: u.fromId, bot }, () =>
        [
          tr('chat.f.join.joined', { title: escapeHtml(u.title ?? String(u.chatId)) }),
          tr('chat.f.join.call', { how: mode === 'always' ? tr('chat.f.join.callMention') : tr('chat.f.join.callDirect') }),
          a?.canReadAll === false ? tr('chat.f.join.privacy') : '',
          tr('chat.f.join.grant'),
          tr('chat.f.join.oncall'),
        ].filter(Boolean),
      );
      await a?.api.sendMessage(u.fromId, tips.join('\n'), { parse_mode: 'HTML' }).catch(() => {});
    }
  }

  private async topicCreated(t: Target & { bot: string }, name: string, fromId: number, operator: boolean): Promise<void> {
    if (!opt(this.cfg, t.bot, 'autoStartOnNewTopic') || !t.threadId) return;
    if (!operator && !this.gate.talk(t.bot, t.chatId, fromId, false).ok) return;
    if (this.d.manager.sessionOf(t)) return;
    await this.d.manager.command(t, 'new', '').catch((e) => warn('topic auto start', e?.message));
    await this.d.tx.send(t, tr('chat.f.topic.started', { name: escapeHtml(name) })).catch(() => {});
  }

  // ---------------------------------------------------------------- callbacks

  private picker<T>(p: Picker<T>): string {
    const tok = crypto.randomBytes(4).toString('hex');
    this.pickers.set(tok, p);
    // Keep the map small: drop pickers older than a day.
    if (this.pickers.size > 500) for (const [k, v] of this.pickers) if (this.now() - v.at > 86400_000) this.pickers.delete(k);
    return tok;
  }

  private async callback(data: string, c: CallbackCtx): Promise<{ toast: string; keyboard?: { text: string; callback_data?: string }[][] } | undefined> {
    const [kind, tok, key = ''] = data.split(':');
    switch (kind) {
      case 'gc':
      case 'gr':
        return { toast: await this.access.onButton(data, c.userId) };
      case 'fb': {
        if (!c.chatId) return { toast: '' };
        const r = feedbackPress(this.feedback, {
          data,
          userId: c.userId,
          bot: c.bot,
          chatId: c.chatId,
          messageId: c.messageId,
          keyboard: c.keyboard,
          sessionOf: (p) => this.sessionsByPrefix.get(p) ?? this.d.store.find(p)?.id,
          reasons: opt(this.cfg, c.bot, 'feedback')?.reasons,
        });
        return r;
      }
      case 'ky': {
        const k = KEYS[key];
        const id = this.sessionsByPrefix.get(tok) ?? this.d.store.find(tok)?.id;
        if (!k || !id) return { toast: tr('chat.f.expired') };
        return { toast: (await this.d.manager.sendKeys(id, k.keys)) ? tr('chat.f.keys.sent', { key: k.label }) : tr('chat.f.keys.notRunning') };
      }
      case 'cb': {
        const b = (opt(this.cfg, c.bot, 'cardCommandButtons') ?? [])[Number(tok)];
        if (!b || !c.chatId) return { toast: tr('chat.f.expired') };
        const target: Target = { chatId: c.chatId, ...(c.threadId ? { threadId: c.threadId } : {}), bot: c.bot };
        const line = String(b.command).trim();
        const m = line.match(/^\/([a-z_]+)\s*([\s\S]*)$/i);
        if (m && COMMANDS.includes(m[1].toLowerCase())) {
          const out = await this.command({ ...target, bot: c.bot }, m[1].toLowerCase(), m[2], { userId: c.userId, operator: c.operator, chatType: c.chatId > 0 ? 'private' : 'supergroup', messageId: 0, mentions: [] });
          if (out) await this.d.tx.send(target, out);
        } else if (m) {
          const out = await this.d.manager.command(target, m[1].toLowerCase(), m[2], c.userId ? { id: c.userId } : undefined).catch((e) => escapeHtml(e?.message || String(e)));
          if (out) await this.d.tx.send(target, out);
          else if (out === undefined) void this.d.manager.onMessage({ target, text: line, fromId: c.userId }).catch(() => {});
        } else void this.d.manager.onMessage({ target, text: line, fromId: c.userId }).catch(() => {});
        return { toast: b.label };
      }
    }
    const p = this.pickers.get(tok);
    if (!p) return kind === 'md' || kind === 'ef' || kind === 'rp' || kind === 'rl' || kind === 'qt' ? { toast: tr('chat.f.menuExpired') } : undefined;
    const t = p.target as Target & { bot: string };
    switch (kind) {
      case 'md':
      case 'ef': {
        const which = kind === 'md' ? 'model' : 'effort';
        const v = key === 'd' ? 'default' : (p.items as string[])[Number(key)];
        if (!v) return { toast: '' };
        this.pickers.delete(tok);
        const out = await this.applyModel(t, which, v);
        await this.d.tx.send(t, out).catch(() => {});
        return { toast: v === 'default' ? tr('chat.f.model.resetToast') : v };
      }
      case 'rp': {
        const list = p.items as RepoEntry[];
        if (key === 'w' || key.startsWith('p')) {
          if (key === 'w') p.wt = !p.wt;
          else p.page = Math.max(0, Number(key.slice(1)) || 0);
          if (c.messageId) await this.d.tx.edit(t, c.messageId, this.repoText(this.repoRoot(t.bot), list, p.page ?? 0, !!p.wt), { buttons: this.repoRows(tok, list, p.page ?? 0, !!p.wt) }).catch(() => {});
          return { toast: '' };
        }
        const r = list[Number(key)];
        if (!r) return { toast: '' };
        this.pickers.delete(tok);
        const out = await this.openRepo(t, r.path, !!p.wt);
        if (c.messageId) await this.d.tx.edit(t, c.messageId, tr('chat.f.repo.picked', { name: escapeHtml(r.name), wt: p.wt ? tr('chat.f.repo.pickedWt') : '' })).catch(() => {});
        await this.d.tx.send(t, out).catch(() => {});
        return { toast: r.name };
      }
      case 'rl': {
        const id = (p.items as string[])[Number(key)];
        const rec = id ? this.d.store.get(id) : undefined;
        if (!rec || rec.status !== 'active') return { toast: tr('chat.f.relay.closed') };
        if (rec.ownerId !== c.userId && rec.callerId !== c.userId && !isAdmin(this.cfg, c.userId, t.bot)) return { toast: tr('chat.f.relay.ownOnly') };
        this.pickers.delete(tok);
        await this.d.tx.send(t, await this.doRelay(rec, t)).catch(() => {});
        return { toast: tr('chat.f.relay.moved') };
      }
      case 'qt': {
        const by = Number((p.extra ?? '').split('\n')[0]);
        if (by && by !== c.userId && !c.operator) return { toast: tr('chat.f.quote.pickerOnly') };
        this.pickers.delete(tok);
        return { toast: await this.deliverQuote(p as Picker<number>, Number(key), c.userId) };
      }
    }
    return undefined;
  }

  // ---------------------------------------------------------------- misc

  /** Admins of a bot (welcome DM etc.). */
  admins(bot: string): number[] {
    return adminsFor(this.cfg, bot);
  }

  /** Verdict helper for callers outside tg.ts. */
  verdict(bot: string, chatId: number, uid: number, operator: boolean): Verdict {
    return this.gate.talk(bot, chatId, uid, operator);
  }
}
