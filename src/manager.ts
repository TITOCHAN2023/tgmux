import { AdapterRunner } from './adapters/glue/adapter-runner.js';
import { loopbackHint } from './dashboard/public-url.js';
import { hasCliAdapter } from './adapters/glue/available.js';
import { adapterCliFor, driverKind } from './config.js';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { audit } from './audit.js';
// ---- events (src/events.ts)
import { events, promptSubmit, toolFinished, toolStarted, turnEnded, whereOf } from './events.js';
import { allowedFor, isAdmin, mayAdminister } from './admin.js';
import { runsSandboxed } from './access/opts.js';
import { sandboxDir, sandboxRoots, sandboxTmp } from './runners/sandbox.js';
import { endLogin, resumeLogins } from './runners/sandbox-login.js';
import { stageFiles } from './runners/stage.js';
import { botEntry, opt } from './access/opts.js';
import { contextPct, gitBranch, runtimeText, type Runtime } from './runtime-info.js';
import { contextWindowFor } from './runtime-info.js';
import type { ChatManagerHooks } from './chatcmd/types.js';
import { authIpc, type IpcAuthReq, type IpcLevel } from './ipc-auth.js';
import { DEFAULT_RESTART_WINDOW_MS, DEFAULT_TURN_GRACE_MS, TurnCredentials } from './turn-cred.js';
import type { AgentSpec, Config } from './config.js';
import { expandHome, paths } from './config.js';
import type { IpcRequest } from './ipc.js';
import { log, warn } from './log.js';
import { escapeHtml, mdToHtml } from './render.js';
import { ReplyStream, type ReplySnapshot } from './reply.js';
import { classifyFailure } from './error-classify.js'; // ---- chatcore
import { capturePane, DisplayHub, type DisplayMode } from './display.js';
import { AcpRunner } from './runners/acp.js';
import { CodexAppRunner, CodexTmuxRunner } from './runners/codex.js';
import { StreamRunner } from './runners/stream.js';
import { tmux, TmuxRunner, tmuxHasSession, TMUX_SOCKET } from './runners/tmux.js';
import { tuiProfile, TuiRunner } from './runners/tui.js';
import type { AskRequest, Runner, RunnerEvents, UsageDelta } from './runners/types.js';
import { describeAnswers, describeToolInput, type PermDecision } from './runners/ask.js';
import { ASK_WAIT_MS, PERM_WAIT_MS } from './ask-hook.js';
// ---- runners extras: OpenCode ask plugin, pricing, budgets
import { installOpencodeAskPlugin, opencodeConfigContent } from './runners/opencode-ask.js';
import { estimateCost, loadPricing, priceFor, type PricingTable } from './usage/pricing.js';
import { BudgetTracker, fmtBudget } from './usage/budget.js';
import { readUsageScreen, usageCommandOf } from './usage/screen.js';
import { botOf, botOfKey, keyOf, targetOfKey, type SessionRec, type Store, type Target, type TurnState } from './store.js';
import type { Button, Transport } from './transport.js';
import type { HistoryEvent, HistoryQuery } from './history/types.js';
import { addTotals, deltaOf, fmtTokens, footerText, summarize, tokensOf, UsageLedger, type UsageContext, type UsageGroupBy, type UsageSummary, type UsageTotals } from './usage/ledger.js';
// ---- sendmode: replies via `tgmux send` (src/sendmode/)
import { replyModeOf, SendModeController, StatusCard, type ReplyMode } from './sendmode/controller.js';
import { ensureClaudePlugin } from './sendmode/skills.js';
import { sendModeRunner } from './sendmode/runners.js';
import { agentsWithoutUsage } from './proxy/config.js';
import { splitSentinel, SENTINEL, type ChatInfo, type SenderInfo } from './sendmode/prompts.js';

interface Live {
  rec: SessionRec;
  runner?: Runner;
  starting?: Promise<Runner>;
  reply?: ReplyStream;
  busy: boolean;
  interrupting: boolean;
  stopping: boolean;
  lastActive: number;
  /** Background subtasks the agent still has running (a silent update waits for them). */
  background?: number;
  /** Bumped per runner launch; events from an older runner are ignored (/restart). */
  gen: number;
  /** Telegram user who sent the message that started the current turn. */
  callerId?: number;
  /** Who started the turn (answers its questions), and everybody who wrote into it. */
  starterId?: number;
  people?: number[];
  /** Usage reported during the open reply, and for the reply that just ended. */
  turnUsage?: UsageTotals;
  turnCtx?: { used: number; window?: number };
  lastReply?: ReplyStream;
  lastReplyAt?: number;
  lastRetryAt?: number;
  /** Bare /rename sent to the CLI: accept its custom-title until this time. */
  titleWaitUntil?: number;
  /** /rename while busy: synced to the CLI's native session name when the turn ends. */
  pendingName?: string;
  /** restore(): transcript offset to resume a turn from (Claude tmux). */
  resumeOffset?: number;
  /** ---- runners: restore(): start of a TUI / Codex tmux turn that was in flight (picked up again). */
  resumeTurnAt?: number;
  /** Message the current turn replies to (persisted with the turn). */
  replyTo?: number;
  /** Automation: resolved when the current turn ends (schedule run history). */
  turnWaiters?: ((state: 'done' | 'error' | 'interrupted', output?: string) => void)[];
  /** sendmode: messages that arrived after the turn's final; each becomes a new turn once the CLI is idle. */
  afterFinal?: { m: InboundMessage; resolve: (r: AutoResult | void) => void; reject: (e: unknown) => void }[];
  /** Forces the delivered turn closed when the CLI never reports idle (see AFTER_FINAL_GRACE_MS). */
  afterFinalTimer?: NodeJS.Timeout;
  draining?: boolean;
  /** Resolved when the current turn ends (commands that must not type into a CLI still winding down). */
  settleWaiters?: (() => void)[];
  /** The CLI's usage screen is open (/usage): new input waits until it is closed. */
  usageScreen?: Promise<unknown>;
  /** A /usage picture is waiting for the running turn to end. */
  usageQueued?: boolean;
  // ---- chatcore
  /** Messages that joined the running turn (👀): marked ✅ when the turn that absorbed them ends. */
  joined?: { target: Target; id: number }[];
  /** Who stopped the running turn (shown on the interrupted card). */
  stoppedBy?: string;
  /** Model the CLI reported (transcript / protocol usage), shown on the card over the configured one. */
  observedModel?: string;
}

/** A delivered turn whose CLI never goes idle is closed after this long, so queued messages still run. */
const AFTER_FINAL_GRACE_MS = 30_000;

interface PendingAsk {
  sessionId: string;
  target: Target;
  messageId?: number;
  title: string;
  /** Structured permission request id; undefined for TUI prompts answered with keys. */
  requestId?: string;
  /** Option ids and labels, indexed by the button number. */
  options?: string[];
  labels?: string[];
  /** IPC-backed request (Claude PermissionRequest hook): resolved with the chosen option id, or undefined when withdrawn; `said` = denied by a text reply. */
  resolve?: (optionId: string | undefined, said?: string) => void;
  /** Time it was opened (the Notification fallback skips prompts a PermissionRequest already covers). */
  openedAt?: number;
}

import { localeInfo, parseLocaleSetting, SUPPORTED_LOCALES, t, withLocale, type Locale } from './i18n/index.js';
import { lastLanguageCode, localeForTarget, resolveLocale, setTargetLocaleResolver, withTargetLocale } from './i18n/resolve.js';

export interface InboundMessage {
  target: Target;
  text: string;
  messageId?: number;
  attachments?: string[];
  /** Telegram user id of the sender (usage attribution). */
  fromId?: number;
  /** sendmode: sender and chat for the <sender> / <chat> envelope. */
  from?: SenderInfo;
  chat?: ChatInfo;
  /** ---- chatcore: spoken to directly (private chat, @bot, reply to the bot): a no-reply turn keeps its card. */
  direct?: boolean;
  /**
   * Automation (schedules / hand-offs): post this notice first; suppress the streamed reply when silent; throw on failure.
   * `agent` / `model` apply only when this message creates the session.
   */
  auto?: { notice?: string; silent?: boolean; agent?: string; model?: string; /** Reasoning effort (new sessions only). */ effort?: string; /** ---- workflow: working directory (new sessions only). */ cwd?: string };
}

/** What onMessage reports for automated messages (schedule run history). */
export interface AutoResult {
  sessionId: string;
  /** Turn id (events bus / turn results) this message belongs to: correlates its final answer. */
  turnId?: string;
  noticeId?: number;
  /** Resolves when the CLI turn ends. */
  done: Promise<'done' | 'error' | 'interrupted'>;
  /** E.g. an existing session kept its own agent. */
  note?: string;
  /** Workflows: the turn's final reply text (plain), resolved when the turn ends. */
  output?: Promise<string>;
}

const SYSTEM_PROMPT = `You are talking to the user through Telegram via Tgmux.
Your normal text reply is streamed to the Telegram chat automatically; do not call anything to deliver it.
To push an extra message or a file to the same chat, run:
  tgmux send 'text'            (markdown ok; use a quoted heredoc for multi-line text)
  tgmux send --file /abs/path  (repeatable; optional caption as text)
  tgmux send --dm caller 'text' (private message to the user who started this turn, only when it should not go to the group)
Files the user uploads are saved locally and their absolute paths are given in the message.
To read earlier messages of this chat (Telegram bots cannot fetch history themselves), run:
  tgmux history [--scope session|topic|chat] [--limit N] [--since 2h] [--query "words"] [--reply-to MSG_ID] [--msg MSG_ID] [--json]   (--query is full-text: every word must occur)
Scheduled / recurring prompts for this chat: tgmux schedule add "<cron | every 2h | 30m | 每天9:00>" "<prompt>" [--until-done] [--workdays] [--if '<cmd>'] [--new-topic] [--on-message '<regex>'] (see tgmux schedule --help).
Name of this session: tgmux rename '<short name>' (starts as the group's name; change it when it is clear what the session is about, or when that changes). tgmux list shows all sessions.
Other bots of this daemon: tgmux bots lists them; tgmux handoff <bot> 'message' hands the next step to one in this chat/topic.
Predefined multi-step workflows: tgmux workflow list / tgmux workflow run <name> [--param k=v] (runs after your turn ends).
Keep replies concise; long outputs are split into several Telegram messages.
Only your last message of a turn is delivered as the reply. If there is nothing to say, make that last message exactly ${SENTINEL} on its own line; if you already sent the final answer with tgmux send --response-kind final, nothing else is forwarded.`;

const MAX_UPLOAD = 50 * 1024 * 1024;

/** Sink for silent automated turns: the reply is computed but never posted. */
const NULL_TX: Transport = {
  send: async () => 0,
  edit: async () => {},
  sendFile: async () => {},
  typing: async () => {},
  react: async () => {},
};

export { scrubEnv } from './env.js';
import { scrubEnv } from './env.js';
import { sessionSandbox, type SessionExtender } from './extension.js'; // ---- extensions

export class Manager {
  private live = new Map<string, Live>();
  /** Does the session's tmux session exist (restore); tests swap in a fake. */
  tmuxAlive: (rec: SessionRec) => boolean = (rec) => tmuxHasSession(tmuxName(rec));
  /** How runners are built; tests swap in a fake. */
  runnerFactory: (spec: AgentSpec, opts: RunnerLaunchOptions, ev: RunnerEvents) => Runner = makeRunner;
  private asks = new Map<string, PendingAsk>();
  private reaper: NodeJS.Timeout;
  /** Per-turn IPC credentials (src/turn-cred.ts). */
  readonly creds: TurnCredentials;

  constructor(
    private cfg: Config,
    private store: Store,
    private tx: Transport,
    private binDir: string,
  ) {
    this.reaper = setInterval(() => this.reapIdle(), 60_000);
    // i18n: chats resolve their locale here (store + config); src/i18n/resolve.ts has the order.
    setTargetLocaleResolver((tg) => this.localeFor(tg));
    this.display = this.makeDisplay();
    const grace = Number(cfg.ipc?.turnGraceSeconds);
    const rw = Number(cfg.ipc?.restartWindowMinutes);
    this.creds = new TurnCredentials(
      path.join(paths.run, 'turn'),
      Number.isFinite(grace) && grace >= 0 ? grace * 1000 : DEFAULT_TURN_GRACE_MS,
      Date.now,
      Number.isFinite(rw) && rw >= 0 ? rw * 60_000 : DEFAULT_RESTART_WINDOW_MS,
    );
    try {
      this.pricing = loadPricing(cfg.pricing);
    } catch (e: any) {
      warn('pricing: ignored', e?.message);
    }
    // ---- sendmode
    this.sendMode = new SendModeController(replyModeOf(cfg), {
      tx: this.tx,
      live: (id) => this.live.get(id),
      isTmux: (rec) => isTmuxAgent(this.cfg.agents[rec.agent]) && !(this.live.get(rec.id)?.runner as { adoptedFrom?: string } | undefined)?.adoptedFrom, // ---- integrations: not for /adopt bridges
      // ---- integrations: an /adopt bridge cannot run tgmux send; its screen delta is the reply (protocol fallback)
      isHeadless: (rec) => !isScreenAgent(this.cfg.agents[rec.agent]) || !!(this.live.get(rec.id)?.runner as { adoptedFrom?: string } | undefined)?.adoptedFrom,
      paneName: (rec) => tmuxName(rec),
      endTurn: (live, state, note) => this.endTurn(live as Live, state, note),
      finishCard: async (live, card) => {
        const shotShown = this.display.isLive(live.rec);
        await this.display.turnEnd(live.rec).catch((e) => warn('final screenshot', e?.message));
        await card.finish('done', undefined, { repost: shotShown && !card.native() });
      },
      saveSendState: (live, snap) => {
        const turn = live.rec.turn;
        if (turn) this.store.update(live.rec, { turn: { ...turn, send: snap } });
      },
      screenshot: (rec) => this.display.oneShot(rec),
      deliver: (m) => this.onMessage(m),
      dmTarget: (rec, dm) => this.dmTarget(rec, dm),
      showUsage: () => this.cfg.showUsageInFooter !== false,
      maxUpload: MAX_UPLOAD,
      finalExtras: (rec) => this.chat?.finalExtras?.(rec), // chat features
      runtime: (rec) => runtimeText(this.runtimeOf(rec), { ctx: false }),
      leanPrompts: (rec) => opt(this.cfg, botOf(rec.target), 'turnReminder') !== true,
      onFinal: (rec, id) => this.chat?.onFinal?.(rec, id),
    });
  }

  /** sendmode: replies via `tgmux send` (replyMode "send", default) or the observed transcript/stream ("observe"). */
  readonly sendMode: SendModeController;

  get replyMode(): ReplyMode {
    return this.sendMode.mode;
  }

  /** Authenticate an IPC call from inside a session (see src/ipc-auth.ts for the levels). */
  authIpc(req: IpcAuthReq, level: IpcLevel): SessionRec {
    return authIpc(this.store, this.creds, this.cfg.ipc?.sessionSecret ?? 'grace', req, level);
  }

  // ---------------------------------------------------------------- inbound

  /** i18n: the UI language of a chat (/lang, bot config, global config, language_code when "auto"). */
  localeFor(target: { chatId: number; bot?: string }, languageCode?: string): Locale {
    const bot = botOf(target as Target);
    return resolveLocale({
      chat: this.store.chatSettings(target.chatId, bot).locale,
      bot: this.cfg.bots?.find((b) => b.name === bot)?.locale,
      global: this.cfg.locale,
      languageCode: languageCode ?? lastLanguageCode(target.chatId, (target as Target).bot),
    });
  }

  async onMessage(m: InboundMessage): Promise<AutoResult | void> {
    return withTargetLocale(m.target, () => this.onMessageIn(m));
  }

  private async onMessageIn(m: InboundMessage): Promise<AutoResult | void> {
    if (await this.answerByText(m)) return;
    // ---- sendmode: the turn's final is out and the CLI is winding down (botmux: a final ends the
    // turn). A message now is not merged into the finished turn: it waits and runs as the next one.
    const cur = this.store.activeFor(keyOf(m.target));
    const cl = cur ? this.live.get(cur.id) : undefined;
    if (cl && (this.afterFinalPending(cl) || cl.afterFinal?.length)) return this.queueAfterFinal(cl, m);
    return this.handleMessage(m);
  }

  /** The session's turn delivered its final and only waits for the CLI to go idle. */
  private afterFinalPending(live: Live): boolean {
    return this.sendMode.send && live.busy && !live.interrupting && this.sendMode.delivered(live.rec.id);
  }

  /** Is a turn still producing its answer? (A delivered send-mode turn is not: commands may proceed.) */
  private turnRunning(live: Live | undefined): boolean {
    return !!live?.busy && !this.afterFinalPending(live);
  }

  private queueAfterFinal(live: Live, m: InboundMessage): Promise<AutoResult | void> {
    log(`sendmode: ${live.rec.id.slice(0, 8)} message after the final; queued for the next turn`);
    if (m.messageId && !m.auto) void this.tx.react(m.target, m.messageId, '👀').catch(() => {});
    const p = new Promise<AutoResult | void>((resolve, reject) => (live.afterFinal ??= []).push({ m, resolve, reject }));
    // A chat message resolves at once (its update handler must not wait for the CLI); automation
    // waits for its AutoResult (session, turn id, done promise).
    const out = m.auto ? p : (p.catch((e) => warn('queued message', e?.message || e)), Promise.resolve());
    if (!live.busy) void this.drainAfterFinal(live);
    else if (!live.afterFinalTimer) {
      live.afterFinalTimer = setTimeout(() => {
        live.afterFinalTimer = undefined;
        if (!this.afterFinalPending(live)) return void this.drainAfterFinal(live);
        warn(`sendmode: ${live.rec.id.slice(0, 8)} did not go idle after its final; closing the turn for the queued message`);
        void this.endTurn(live, 'done');
      }, AFTER_FINAL_GRACE_MS);
      live.afterFinalTimer.unref?.();
    }
    return out;
  }

  /** The turn ended: queued messages run in order (the first starts a turn, later ones join it). */
  private async drainAfterFinal(live: Live): Promise<void> {
    if (live.draining || this.shuttingDown) return;
    live.draining = true;
    try {
      while (live.afterFinal?.length && !this.afterFinalPending(live)) {
        const it = live.afterFinal.shift()!;
        if (it.m.messageId && !it.m.auto) void this.reactDone(it.m.target, it.m.messageId); // ---- chatcore: 👀 → ✅
        await this.handleMessage(it.m).then(it.resolve, it.reject);
      }
    } finally {
      live.draining = false;
    }
  }

  /** Wait (bounded) until a delivered turn has ended, so input typed now is not mixed into its tail. */
  private async settle(live: Live, maxMs = 15_000): Promise<void> {
    if (!this.afterFinalPending(live)) return;
    await new Promise<void>((res) => {
      const t = setTimeout(res, maxMs);
      t.unref?.();
      (live.settleWaiters ??= []).push(() => (clearTimeout(t), res()));
    });
  }

  private async handleMessage(m: InboundMessage): Promise<AutoResult | void> {
    const key = keyOf(m.target);
    const existing = this.store.activeFor(key);
    // ---- events (src/events.ts): topic.new / thread.reply / prompt.submit, then the sync gate (user messages)
    const sub = await promptSubmit(m, existing, !!(existing && this.live.get(existing.id)?.busy), botOf(m.target), existing?.agent ?? this.prefAgent(key));
    if (sub.denied !== undefined) {
      await this.tx.send(m.target, sub.denied ? t('core.manager.denied.reason', { reason: escapeHtml(sub.denied) }) : t('core.manager.denied')).catch(() => {});
      return;
    }
    const rec = existing ?? this.createSession(m.target, m.auto?.cwd, m.auto); // ---- workflow: per-node cwd
    if (!existing && m.fromId && !m.auto) this.store.update(rec, { ownerId: m.fromId }); // chat features: topic starter
    const live = this.liveOf(rec);
    live.lastActive = Date.now();
    // ---- automation: per-task agent/model only for a new session; turn-end promise for the run history
    let autoNote: string | undefined;
    if (existing && m.auto && ((m.auto.agent && m.auto.agent !== rec.agent) || (m.auto.model && m.auto.model !== rec.model) || (m.auto.effort && m.auto.effort !== rec.effort) || (m.auto.cwd && m.auto.cwd !== rec.cwd))) {
      autoNote = t('core.manager.autoNote', { agent: rec.model ? `${rec.agent} / ${rec.model}` : rec.agent });
    }
    let output: Promise<string> | undefined;
    const done = m.auto
      ? new Promise<'done' | 'error' | 'interrupted'>((r) => {
          output = new Promise<string>((ro) => (live.turnWaiters ??= []).push((st, text) => (r(st), ro(text ?? ''))));
        })
      : undefined;
    let noticeId: number | undefined;
    // Group context (src/group-context.ts): what this bot missed since its last turn.
    const missed = m.auto ? undefined : await this.promptPrefix?.(m).catch((e) => void warn('group context', e?.message));
    this.turnSeen?.(m.target);

    let prompt = m.text.trim();
    if (prompt && missed) prompt = `${missed}\n\n${prompt}`;
    if (m.attachments?.length) {
      prompt += `\n\n[User attached files]\n${m.attachments.map((p) => `- ${p}`).join('\n')}`;
    }
    if (!prompt) return;
    if (rec.lastPrompt !== prompt || (m.fromId && rec.callerId !== m.fromId)) this.store.update(rec, { lastPrompt: prompt, ...(m.fromId ? { callerId: m.fromId } : {}) });

    // Budgets (src/usage/budget.ts): at 100% new turns wait for the next day or an admin's /budget override.
    const blocked = this.budgetBlock(m.target);
    if (blocked) {
      for (const w of live.turnWaiters?.splice(0) ?? []) w('error');
      if (m.auto) throw new Error(`budget exceeded: ${blocked}`);
      await this.tx.send(m.target, t('core.manager.budget.blocked', { budget: escapeHtml(blocked) })).catch(() => {});
      return;
    }
    // ---- events (src/events.ts)
    events.bindTurn(rec.id, sub.turnId);
    const turnId = events.currentTurn(rec.id) ?? sub.turnId; // the turn this message is part of (turn results)
    if (!live.busy) events.emit('session.idle', { ...whereOf(rec, botOf(rec.target)), transition: 'exit', prevState: 'idle', newState: 'busy', source: 'prompt' });
    if (m.auto?.notice) noticeId = await this.tx.send(m.target, m.auto.notice).catch((e) => void warn('auto notice', e?.message));
    // ---- sendmode: the turn's sender / reply target; a finished card while busy gets a new one
    // chat features: role / whiteboard / project blocks (not for the CLI's own slash commands)
    const extra = /^\/[\w:-]+(\s|$)/.test(m.text.trim()) ? undefined : this.chat?.turnContext?.(rec);
    const context = [missed, extra].filter(Boolean).join('\n') || undefined;
    if (extra && !this.sendMode.send) prompt = `${extra}\n\n${prompt}`;
    const sendInfo = { text: m.text, sender: m.from ?? (m.fromId ? { id: m.fromId } : undefined), chat: m.chat, attachments: m.attachments, context, messageId: m.messageId, automated: !!m.auto, silent: !!m.auto?.silent, direct: !!m.direct };
    const joining = live.busy && !(this.sendMode.send && live.reply && !live.reply.running && !m.auto?.silent);
    // Whose turn it is: a new turn takes its own sender (or nobody), one that joins never raises it.
    live.callerId = live.busy ? this.lesserCaller(live.callerId, m.fromId, botOf(m.target)) : m.fromId;
    if (!live.busy) {
      live.starterId = m.fromId;
      live.people = [];
    }
    if (m.fromId && !live.people?.includes(m.fromId)) live.people = [...(live.people ?? []), m.fromId];
    this.sendMode.beginTurn(live, sendInfo, joining);
    if (m.auto?.silent && !live.busy) {
      live.reply = new ReplyStream(NULL_TX, live.rec.target, { intervalMs: this.cfg.editIntervalMs, tickMs: 0, silent: true });
      live.busy = true;
      this.creds.beginTurn(rec.id);
    } else if (joining) {
      // Claude queues it; the answer lands in the running reply or a new one.
      if (m.messageId) {
        await this.tx.react(m.target, m.messageId, '👀').catch(() => {});
        if (!m.auto) (live.joined ??= []).push({ target: m.target, id: m.messageId }); // ---- chatcore: ✅ at turn end
      }
    } else {
      // ---- chatcore: a cold start opens the card as 「啟動中」 until the CLI is up
      live.reply = this.newReply(live, m.messageId, undefined, { starting: !live.runner?.alive() });
      live.busy = true;
      this.creds.beginTurn(rec.id);
      await live.reply.begin();
      this.chat?.onTurnStart?.(rec, live.reply);
    }
    const opened = live.reply;
    this.display.poke(rec); // display: refresh the live screenshot +1 s after input

    try {
      const runner = await this.ensureRunner(live);
      live.reply?.started(); // ---- chatcore
      // A new turn: remember where it starts, so a daemon restart can pick the reply up again.
      if (opened && live.reply === opened && !rec.turn) {
        runner.turnStarted?.();
        this.saveTurn(live, runner.position?.());
        this.sendMode.persist(live); // sendmode: which sends happened this turn survive a restart
      }
      await runner.send(this.sendMode.send ? this.sendMode.prepare(live, runner, sendInfo) : prompt);
    } catch (e: any) {
      warn('send to cli failed', e?.message);
      await this.endTurn(live, 'error', e?.message || String(e));
      if (m.auto) throw e;
    }
    if (m.auto && done) return { sessionId: rec.id, turnId, noticeId, done, ...(output ? { output } : {}), ...(autoNote ? { note: autoNote } : {}) };
  }

  // ---- group context + automation hooks (src/group-context.ts, src/schedule/)
  private promptPrefix?: (m: InboundMessage) => Promise<string | undefined>;
  private turnSeen?: (t: Target) => void;

  /** `prefix` returns text to put before a user's prompt (missed group messages); `seen` marks that the bot took a turn there. */
  setGroupContext(prefix: (m: InboundMessage) => Promise<string | undefined>, seen: (t: Target) => void): void {
    this.promptPrefix = prefix;
    this.turnSeen = seen;
  }

  /** Telegram user who started the session's current turn (schedule creator for `tgmux schedule add`). */
  callerOf(sessionId: string): number | undefined {
    return this.live.get(sessionId)?.callerId;
  }

  /** Everybody who wrote into the session's current turn: work for another bot needs all of them to be allowed there. */
  peopleOf(sessionId: string): number[] {
    return this.live.get(sessionId)?.people ?? [];
  }

  /** Of two people in one turn, the one with fewer rights; nobody (automation) has the fewest. */
  private lesserCaller(cur: number | undefined, next: number | undefined, bot: string): number | undefined {
    const rank = (u?: number) => (!u ? 0 : isAdmin(this.cfg, u, bot) ? 3 : this.operates(u, bot) ? 2 : 1);
    return rank(next) <= rank(cur) ? next : cur;
  }

  private operates(userId: number, bot: string): boolean {
    return (allowedFor(this.cfg, bot) ?? []).includes(userId) || isAdmin(this.cfg, userId, bot) || !!botEntry(this.cfg, bot)?.allowedBots?.includes(userId);
  }

  /** May this person answer what the session asks: users of the bot, or the guest whose turn it is. */
  private mayAnswer(target: Target, starterId: number | undefined, userId: number | undefined): boolean {
    return userId === undefined || this.operates(userId, botOf(target)) || starterId === userId;
  }

  /** Chat of the session, prompt or question a button belongs to. */
  buttonOwner(data: string): Target | undefined {
    const [kind, id] = data.split(':');
    if (kind === 'sb') return this.sendMode.buttonOwner(id)?.target;
    if (kind === 'aq') return this.questions.get(id)?.target;
    return (this.asks.get(id) ?? this.store.get(id))?.target;
  }

  /** Working directory a new message in `target` would use (schedule preconditions). */
  cwdFor(target: Target): string {
    return this.store.activeFor(keyOf(target))?.cwd ?? this.prefCwd(keyOf(target));
  }

  /** Agent id a message in `target` would use. */
  agentFor(target: Target): string {
    return this.store.activeFor(keyOf(target))?.agent ?? this.prefAgent(keyOf(target));
  }

  async command(target: Target, cmd: string, arg: string, from?: { id: number; name?: string }): Promise<string | undefined> {
    return withTargetLocale(target, () => this.commandIn(target, cmd, arg, from));
  }

  private async commandIn(target: Target, cmd: string, arg: string, from?: { id: number; name?: string }): Promise<string | undefined> {
    const key = keyOf(target);
    const rec = this.store.activeFor(key);
    const live = rec ? this.live.get(rec.id) : undefined;
    switch (cmd) {
      case 'start':
      case 'help':
        return help();
      case 'new': {
        if (rec) await this.closeSession(rec);
        const r = this.createSession(target, arg ? this.resolveDir(arg) : undefined);
        return t('core.manager.new', { id: r.id.slice(0, 8), agent: r.agent, cwd: escapeHtml(r.cwd) });
      }
      case 'stop': {
        if (!live?.busy) return t('core.manager.stop.none');
        await this.interrupt(live, from ? t('turn.stop.byCommand', { name: from.name || String(from.id) }) : undefined);
        return undefined;
      }
      case 'status':
        return this.status(target);
      case 'cd': {
        if (!arg) return t('core.manager.cd.current', { cwd: escapeHtml(rec?.cwd ?? this.prefCwd(key)) });
        const dir = this.resolveDir(arg);
        this.store.setPrefs(key, { cwd: dir });
        if (rec) await this.closeSession(rec);
        const r = this.createSession(target, dir);
        return t('core.manager.cd.switched', { dir: escapeHtml(dir), id: r.id.slice(0, 8) });
      }
      case 'mode': // v0.1 alias
      case 'cli':
      case 'agent': {
        const want = cmd === 'mode' ? (arg === 'stream' ? 'claude-headless' : arg === 'tmux' ? 'claude' : '') : arg;
        if (!want || !this.cfg.agents[want]) {
          const cur = rec?.agent ?? this.prefAgent(key);
          const list = Object.entries(this.cfg.agents)
            .map(([id, a]) => `${id === cur ? '▸' : '•'} <code>${escapeHtml(id)}</code> ${escapeHtml(a.description ?? a.driver)}`)
            .join('\n');
          return `${want ? `${t('core.manager.agent.unknown', { agent: escapeHtml(want) })}\n\n` : ''}${t('core.manager.agent.current', { agent: escapeHtml(cur), list })}`;
        }
        if (from && this.escapes(target, target, want) && !mayAdminister(this.cfg, from.id, botOf(target))) return t('core.sandbox.leave', { agent: escapeHtml(want) });
        this.store.setPrefs(key, { agent: want });
        if (rec) await this.closeSession(rec);
        const r = this.createSession(target);
        return t('core.manager.agent.switched', { agent: escapeHtml(want), id: r.id.slice(0, 8) });
      }
      case 'attach': {
        if (!rec) return t('core.manager.noSession');
        if (!isTmuxAgent(this.spec(rec))) return t('core.manager.attach.headless', { agent: escapeHtml(rec.agent) });
        await this.ensureRunner(this.liveOf(rec));
        return t('core.manager.attach.cmd', { cmd: escapeHtml(tmuxAttach(rec)) });
      }
      case 'term': {
        const l = await this.termLink(target, from?.id);
        const html = t('core.manager.term.link', { n: l.minutes, url: escapeHtml(l.url) }) + loopbackHint(l.url);
        if (!from || target.chatId === from.id) return html;
        // The link is a credential: a group (command cascade, card button) never sees it.
        return this.tx.send({ chatId: from.id, bot: botOf(target) }, html).then(() => t('chat.tg.term.sentDm'), () => t('chat.tg.term.cannotDm'));
      }
      case 'close': {
        if (!rec) return t('core.manager.noSessionHere');
        await this.closeSession(rec);
        // ---- chatcore: botmux session-closed card: ▶️ resume button and the CLI's own resume command
        const card = this.closedCard(rec);
        await this.tx.send(target, card.html, { buttons: card.buttons });
        return '';
      }
      case 'screenshot': // display
      case 'shot':
      case 'display':
        return this.displayCommand(target, cmd, arg);
      default:
        return this.sessionCommand(target, cmd, arg, from);
    }
  }

  hasSession(target: Target): boolean {
    return !!this.store.activeFor(keyOf(target));
  }

  /** Inline-button callback. Returns the toast text. */
  async onButton(data: string, userId?: number, userName?: string): Promise<string> {
    // Buttons carry a session id or ask token, not a chat: run in that session's chat locale.
    const [k0, id0] = data.split(':');
    const tgt = k0 === 'aq' ? this.asks.get(id0)?.target : id0 ? this.store.get(id0)?.target : undefined;
    return withTargetLocale(tgt, () => this.onButtonIn(data, userId, userName));
  }

  private async onButtonIn(data: string, userId?: number, userName?: string): Promise<string> {
    const [kind, id, key] = data.split(':');
    if (kind === 'aq') {
      const q = this.questions.get(id);
      if (q && !this.mayAnswer(q.target, this.live.get(q.sessionId)?.starterId, userId)) return t('core.manager.ask.notYours');
      return this.onAskButton(id, key);
    }
    if (kind === 'rs') return this.resumeButton(id);
    const sb = kind === 'sb' ? this.sendMode.buttonOwner(id) : undefined;
    if (sb && !this.mayAnswer(sb.target, sb.starterId, userId)) return t('core.manager.ask.notYours');
    if (kind === 'sb') return this.sendMode.onButton(id, key, userId); // sendmode: `tgmux send --buttons`
    if (kind === 'stop') {
      const live = this.live.get(id);
      if (!live?.busy) return t('core.manager.btn.alreadyDone');
      await this.interrupt(live, userName || userId ? t('turn.stop.byButton', { name: userName || String(userId) }) : undefined);
      this.display.poke(live.rec);
      return t('core.manager.btn.stopping');
    }
    if (kind === 'shot' || kind === 'disp' || kind === 'retry') return this.displayButton(kind, id, key, userId);
    if (kind === 'restart') {
      // 🔄 on a stalled reply (src/status.ts): same as /restart in that session's chat.
      const rec = this.store.get(id);
      if (!rec || rec.status !== 'active') return t('core.manager.sessionClosed');
      const out = await this.restart(rec.target);
      void this.tx.send(rec.target, out).catch(() => {});
      return t('core.manager.btn.restarting');
    }
    const ask = this.asks.get(id);
    if (!ask) return t('core.manager.btn.requestExpired');
    if (kind === 'pp' && ask.resolve) {
      const opt = ask.options?.[Number(key)];
      if (opt === undefined) return '';
      const label = ask.labels?.[Number(key)] ?? opt;
      const resolve = ask.resolve;
      ask.resolve = undefined;
      resolve(opt);
      await this.closeAsk(id, label);
      const l = this.live.get(ask.sessionId);
      if (l) this.display.poke(l.rec);
      return label;
    }
    const live = this.live.get(ask.sessionId);
    if (!live?.runner) {
      await this.closeAsk(id, t('core.manager.ask.expiredExited'));
      return t('core.manager.expired');
    }
    if (kind === 'pp') {
      const opt = ask.options?.[Number(key)];
      if (opt === undefined) return '';
      live.runner.answerPermission?.(ask.requestId!, opt);
      const label = ask.labels?.[Number(key)] ?? opt;
      await this.closeAsk(id, label);
      this.display.poke(live.rec);
      return label;
    }
    if (kind === 'tk') {
      const keys = key === 'esc' ? ['Escape'] : key === 'enter' ? ['Enter'] : [key];
      await live.runner.sendKeys?.(...keys);
      // ---- chatcore: the result names the option picked, not its key
      const label = ask.labels?.[ask.options?.indexOf(key) ?? -1] ?? key;
      await this.closeAsk(id, key === 'esc' ? t('core.manager.ask.escPressed') : t('core.manager.ask.picked', { key: label }));
      this.display.poke(live.rec);
      // Rejecting a tool in the TUI ends the turn without a Stop hook.
      if (key === 'esc' && live.busy) await this.endTurn(live, 'interrupted');
      return t('core.manager.sent');
    }
    return '';
  }

  private async openAsk(
    live: Live,
    title: string,
    body: string,
    buttons: { text: string; data: (tok: string) => string }[],
    perm?: { requestId?: string; options: string[]; labels: string[]; resolve?: (optionId: string | undefined, said?: string) => void },
  ) {
    const tok = crypto.randomBytes(5).toString('hex');
    const ask: PendingAsk = { sessionId: live.rec.id, target: live.rec.target, title, openedAt: Date.now(), ...perm };
    this.asks.set(tok, ask);
    // ---- events (src/events.ts)
    events.emit('session.requires_attention', { ...whereOf(live.rec, botOf(live.rec.target)), reason: perm?.resolve || perm?.requestId ? 'permission_request' : 'prompt', message: title.replace(/<[^>]+>/g, '') });
    live.reply?.waiting(true);
    const btns = buttons.map((b) => ({ text: b.text, data: b.data(tok) }));
    try {
      ask.messageId = await this.tx.send(live.rec.target, body ? `${title}\n${body}` : title, {
        buttons: btns.length > 3 ? btns.map((b) => [b]) : [btns],
      });
    } catch (e: any) {
      // Callers fire and forget: a failed post (bot removed, topic deleted, rate limit) must not
      // become an unhandled rejection, and nobody can answer a question that was never shown.
      warn(`ask ${live.rec.id.slice(0, 8)}: could not post the question: ${e?.message || e}`);
      this.asks.delete(tok);
      ask.resolve?.(undefined);
      this.syncWaiting(live.rec.id);
    }
    return tok;
  }

  private async closeAsk(tok: string, result: string): Promise<void> {
    const ask = this.asks.get(tok);
    if (!ask) return;
    this.asks.delete(tok);
    ask.resolve?.(undefined);
    this.syncWaiting(ask.sessionId);
    if (ask.messageId) await this.tx.edit(ask.target, ask.messageId, `${ask.title}\n<i>${escapeHtml(result)}</i>`).catch(() => {});
  }

  private async expireAsks(sessionId: string): Promise<void> {
    for (const [tok, a] of this.asks) if (a.sessionId === sessionId) await this.closeAsk(tok, t('core.manager.expired'));
    this.expireQuestions(sessionId);
  }

  // ---------------------------------------------------------------- agent questions (ask forwarding)
  // An agent's question (AskUserQuestion, Codex request_user_input, agy ask_question) is shown
  // one question at a time with buttons: single choice answers on tap; multi choice toggles ✅
  // and needs 送出; "其他" (or a free-text question) takes the user's next text message.

  private questions = new Map<string, Questionnaire>();

  /** Show questions in the session's chat and wait for the answers (undefined: dismissed or timed out). */
  askUser(rec: SessionRec, questions: AskRequest['questions'], timeoutMs = ASK_WAIT_MS): Promise<{ answers?: string[][]; timedOut?: boolean }> {
    if (!questions.length) return Promise.resolve({});
    return new Promise((resolve) => {
      const tok = crypto.randomBytes(5).toString('hex');
      const q: Questionnaire = {
        tok,
        sessionId: rec.id,
        target: rec.target,
        agent: rec.agent,
        questions,
        idx: 0,
        answers: [],
        selected: new Set(),
        typing: !questions[0].options.length,
        resolve,
        timer: setTimeout(() => void this.closeQuestions(q, undefined, t('core.manager.ask.timedOut', { n: Math.round(timeoutMs / 60_000) }), true), timeoutMs),
      };
      q.timer.unref?.();
      this.questions.set(tok, q);
      // ---- events (src/events.ts)
      events.emit('session.requires_attention', { ...whereOf(rec, botOf(rec.target)), reason: 'agent_question', kind: 'decision', message: questions[0]?.question });
      this.live.get(rec.id)?.reply?.waiting(true);
      void this.renderQuestion(q).catch((e) => {
        warn('ask: cannot show question', e?.message);
        void this.closeQuestions(q, undefined, t('core.manager.ask.cannotShow'));
      });
    });
  }

  private async ipcAsk(rec: SessionRec, req: Extract<IpcRequest, { op: 'ask' }>): Promise<{ answers: string[][] | null; reason?: string }> {
    const questions = sanitizeQuestions(req.questions);
    if (!questions.length) throw new Error('no questions');
    const timeoutMs = Math.min(Math.max(Number(req.timeoutMs) || ASK_WAIT_MS, 10_000), ASK_WAIT_MS);
    audit('ask.forward', { session: rec.id, agent: rec.agent, questions: questions.length });
    const { answers, timedOut } = await this.askUser(rec, questions, timeoutMs);
    if (answers) return { answers };
    return {
      answers: null,
      reason: timedOut
        ? `tgmux showed these questions to the user in Telegram, but nobody answered within ${Math.round(timeoutMs / 60_000)} minutes, so they were withdrawn. Do not assume an answer; continue without it or ask again in your reply.`
        : undefined,
    };
  }

  /**
   * Claude PermissionRequest hook (src/ask-hook.ts runPermHook): allow / allow always / deny
   * buttons. Resolves with the decision, or null when the request was withdrawn (turn ended,
   * /stop, /close) so the hook prints nothing and Claude keeps its own dialog.
   */
  private async ipcPerm(rec: SessionRec, req: Extract<IpcRequest, { op: 'perm' }>): Promise<{ decision: PermDecision | null; reason?: string }> {
    const live = this.liveOf(rec);
    const tool = String(req.tool ?? '').slice(0, 100) || '?';
    const timeoutMs = Math.min(Math.max(Number(req.timeoutMs) || PERM_WAIT_MS, 10_000), PERM_WAIT_MS);
    audit('perm.forward', { session: rec.id, agent: rec.agent, tool });
    const options: PermDecision[] = req.always ? ['allow', 'always', 'deny'] : ['allow', 'deny'];
    const labels: Record<PermDecision, string> = { allow: t('core.manager.perm.allow'), always: t('core.manager.perm.always'), deny: t('core.manager.perm.deny') };
    const detail = describeToolInput(req.input);
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (opt: string | undefined, timedOut = false, said?: string) => {
        clearTimeout(timer);
        if (timedOut) resolve({ decision: 'deny', reason: `Nobody answered this permission request in Telegram within ${Math.round(timeoutMs / 60_000)} minutes, so tgmux denied it. Ask the user in your reply if you still need it.` });
        // ---- chatcore: denied by a text reply: the user's words are the reason (botmux)
        else if (said !== undefined) resolve({ decision: 'deny', reason: `The user denied this in Telegram and said: ${said}` });
        else resolve({ decision: (options as string[]).includes(opt ?? '') ? (opt as PermDecision) : null });
      };
      void this.openAsk(
        live,
        t('core.manager.perm.titleTool', { agent: escapeHtml(rec.agent), tool: escapeHtml(tool) }),
        detail ? `<pre>${escapeHtml(detail)}</pre>` : '',
        options.map((o, i) => ({ text: labels[o], data: (t: string) => `pp:${t}:${i}` })),
        { options, labels: options.map((o) => labels[o]), resolve: (opt: string | undefined, said?: string) => done(opt, false, said) },
      ).then((tok) => {
        timer = setTimeout(() => {
          const a = this.asks.get(tok);
          if (a?.resolve) {
            a.resolve = undefined;
            done(undefined, true);
            void this.closeAsk(tok, t('core.manager.perm.timedOut'));
          }
        }, timeoutMs);
        timer.unref?.();
      }, (e) => {
        warn('perm forward', e?.message);
        done(undefined);
      });
    });
  }

  private async renderQuestion(q: Questionnaire): Promise<void> {
    const cur = q.questions[q.idx];
    const n = q.questions.length;
    const lines = [n > 1 ? t('core.manager.q.titleN', { agent: escapeHtml(q.agent), i: q.idx + 1, n }) : t('core.manager.q.title', { agent: escapeHtml(q.agent) })];
    if (cur.header && cur.header !== cur.question) lines.push(`<b>${escapeHtml(cur.header)}</b>`);
    lines.push(escapeHtml(cur.question.slice(0, 2500)));
    const described = cur.options.some((o) => o.description && o.description !== o.label);
    if (described) {
      lines.push('', ...cur.options.map((o, i) => `${i + 1}. <b>${escapeHtml(o.label)}</b>${o.description && o.description !== o.label ? ` — ${escapeHtml(o.description.slice(0, 300))}` : ''}`));
    }
    const rows: Button[][] = [];
    if (q.typing) {
      lines.push('', t('core.manager.q.typeAnswer'));
      if (cur.options.length) rows.push([{ text: t('core.manager.q.back'), data: `aq:${q.tok}:b` }]);
    } else {
      cur.options.forEach((o, i) => {
        const mark = cur.multiSelect ? (q.selected.has(i) ? '✅ ' : '⬜ ') : '';
        rows.push([{ text: `${mark}${i + 1}. ${o.label}`.slice(0, 60), data: `aq:${q.tok}:o${i}` }]);
      });
      const extra: Button[] = [];
      if (cur.multiSelect) extra.push({ text: t('core.manager.q.submit', { n: q.selected.size }), data: `aq:${q.tok}:s` });
      if (cur.allowOther) extra.push({ text: t('core.manager.q.other'), data: `aq:${q.tok}:x` });
      if (extra.length) rows.push(extra);
    }
    rows.push([{ text: t('core.manager.q.skip'), data: `aq:${q.tok}:c` }]);
    const html = lines.join('\n');
    if (q.messageId) await this.tx.edit(q.target, q.messageId, html, { buttons: rows });
    else q.messageId = await this.tx.send(q.target, html, { buttons: rows });
  }

  private async onAskButton(tok: string, key: string | undefined): Promise<string> {
    const q = this.questions.get(tok);
    if (!q) return t('core.manager.q.expired');
    const cur = q.questions[q.idx];
    const k = key ?? '';
    if (k.startsWith('o')) {
      const i = Number(k.slice(1));
      const opt = cur.options[i];
      if (!opt) return '';
      if (!cur.multiSelect) {
        await this.nextQuestion(q, [opt.label]);
        return opt.label.slice(0, 60);
      }
      if (q.selected.has(i)) q.selected.delete(i);
      else q.selected.add(i);
      await this.renderQuestion(q);
      return '';
    }
    if (k === 's') {
      if (!q.selected.size) return t('core.manager.q.pickOne');
      await this.nextQuestion(q, [...q.selected].sort((a, b) => a - b).map((i) => cur.options[i].label));
      return t('core.manager.sent');
    }
    if (k === 'x' || k === 'b') {
      q.typing = k === 'x';
      await this.renderQuestion(q);
      return k === 'x' ? t('core.manager.q.sendText') : '';
    }
    if (k === 'c') {
      await this.closeQuestions(q, undefined, t('core.manager.skipped'));
      return t('core.manager.skipped');
    }
    return '';
  }

  /** A text message answers the pending question of this chat when it takes free text. */
  private async answerByText(m: InboundMessage): Promise<boolean> {
    const text = m.text.trim();
    if (!text) return false;
    const key = keyOf(m.target);
    // Somebody else's question: their text neither answers it nor is typed into the open dialog.
    const open = m.auto ? undefined : ([...this.asks.values()].find((a) => keyOf(a.target) === key) ?? [...this.questions.values()].find((q) => keyOf(q.target) === key));
    if (open && !this.mayAnswer(open.target, this.live.get(open.sessionId)?.starterId, m.fromId)) {
      await this.tx.send(m.target, t('core.manager.ask.waitOthers'), m.messageId ? { replyTo: m.messageId } : {}).catch(() => {});
      return true;
    }
    if (!m.auto && (await this.denyByText(m, text))) return true; // ---- chatcore
    for (const q of this.questions.values()) {
      if (keyOf(q.target) !== key) continue;
      const cur = q.questions[q.idx];
      if (!q.typing && !cur.allowOther) continue;
      if (m.messageId) void this.tx.react(m.target, m.messageId, '✍').catch(() => {});
      await this.nextQuestion(q, [text]);
      return true;
    }
    return false;
  }

  /**
   * ---- chatcore (botmux: a text reply while a permission card is open = deny, the text is the reason):
   * the text never reaches the CLI while its dialog is up. A hook-backed request is denied with the
   * text as the reason; a structured one (ACP / app-server) is denied and the text follows as the
   * next message; a dialog read off the screen gets Esc, and the text runs as the next turn.
   */
  private async denyByText(m: InboundMessage, text: string): Promise<boolean> {
    const key = keyOf(m.target);
    const hit = [...this.asks.entries()].find(([, a]) => keyOf(a.target) === key);
    if (!hit) return false;
    const [tok, ask] = hit;
    const live = this.live.get(ask.sessionId);
    if (m.messageId) void this.tx.react(m.target, m.messageId, '✍').catch(() => {});
    const result = t('turn.perm.deniedWith', { reason: snippet(text, 300) });
    if (ask.resolve) {
      // PermissionRequest hook: deny, with the user's words as the reason Claude sees.
      const resolve = ask.resolve;
      ask.resolve = undefined;
      resolve('deny', text);
      await this.closeAsk(tok, result);
      return true;
    }
    if (ask.requestId && live?.runner?.answerPermission) {
      const i = (ask.options ?? []).findIndex((o, n) => /deny|reject|cancel|decline|abort|no\b/i.test(`${o} ${ask.labels?.[n] ?? ''}`));
      const opt = ask.options?.[i >= 0 ? i : (ask.options?.length ?? 1) - 1];
      if (opt !== undefined) live.runner.answerPermission(ask.requestId, opt);
      await this.closeAsk(tok, result);
      return false; // the text continues as a message (the dialog is gone)
    }
    // Dialog read off the TUI screen: Esc rejects it (and ends Claude's turn); the text is the next turn.
    if (live?.runner) {
      await live.runner.sendKeys?.('Escape');
      await new Promise((r) => setTimeout(r, 300)); // let the dialog close before the text is typed
      await this.closeAsk(tok, result);
      if (live.busy) await this.endTurn(live, 'interrupted', t('turn.perm.deniedNote'));
      return false;
    }
    await this.closeAsk(tok, t('core.manager.ask.expiredExited'));
    return false;
  }

  /** ---- chatcore: 👀 → ✅ on a message whose turn consumed it (👌 where Telegram refuses ✅ as a reaction). */
  private doneEmoji = '✅';
  private async reactDone(target: Target, id: number): Promise<void> {
    try {
      await this.tx.react(target, id, this.doneEmoji);
    } catch (e: any) {
      if (this.doneEmoji === '👌' || !/REACTION_INVALID|reaction/i.test(String(e?.description ?? e?.message ?? e))) return;
      this.doneEmoji = '👌';
      await this.tx.react(target, id, this.doneEmoji).catch(() => {});
    }
  }

  /** ---- chatcore: the file a reply may attach for this path (Markdown image). Same rule as `tgmux send --files`. */
  private mayPostFile(rec: SessionRec, file: string): string | undefined {
    try {
      const staged = this.stageSendFiles(rec, [file]);
      if (staged) {
        setTimeout(() => staged.done(), 10 * 60_000).unref();
        return staged.files[0];
      }
      return fs.statSync(file).isFile() && fs.statSync(file).size <= MAX_UPLOAD ? file : undefined;
    } catch {
      return undefined;
    }
  }

  /** ---- chatcore: botmux buildSessionClosedCard: title, what ended, ▶️ resume, the CLI's resume command, the directory. */
  private closedCard(rec: SessionRec): { html: string; buttons: Button[][] } {
    const cmd = resumeCommand(this.cfg.agents[rec.agent], rec.cliSessionId);
    const lines = [
      t('turn.closed.title'),
      `<b>${escapeHtml(rec.title || snippet(rec.lastPrompt, 40) || rec.agent)}</b> · <code>${rec.id.slice(0, 8)}</code>`,
      t('turn.closed.terminated', { agent: escapeHtml(rec.agent) }) + (cmd ? t('turn.closed.resumeOrRun') : t('turn.closed.resumeOnly')),
      ...(cmd ? [`<pre>${escapeHtml(cmd)}</pre>`] : rec.cliSessionId ? [] : [t('turn.closed.noCliSession')]),
      t('turn.closed.dir', { cwd: escapeHtml(rec.cwd) }),
    ];
    return { html: lines.join('\n'), buttons: [[{ text: t('turn.closed.btnResume'), data: `rs:${rec.id}` }]] };
  }

  private async nextQuestion(q: Questionnaire, answer: string[]): Promise<void> {
    q.answers.push(answer);
    q.idx++;
    q.selected.clear();
    if (q.idx >= q.questions.length) return this.closeQuestions(q, q.answers);
    q.typing = !q.questions[q.idx].options.length;
    await this.renderQuestion(q);
  }

  private async closeQuestions(q: Questionnaire, answers: string[][] | undefined, note?: string, timedOut = false): Promise<void> {
    if (!this.questions.delete(q.tok)) return;
    clearTimeout(q.timer);
    this.syncWaiting(q.sessionId);
    q.resolve({ answers, timedOut });
    const req = { id: q.tok, questions: q.questions };
    const html = `${t('core.manager.q.title', { agent: escapeHtml(q.agent) })}\n${escapeHtml(describeAnswers(req, answers).slice(0, 3000))}${note ? `\n<i>${escapeHtml(note)}</i>` : ''}`;
    if (q.messageId) await this.tx.edit(q.target, q.messageId, html).catch(() => {});
  }

  private expireQuestions(sessionId: string): void {
    for (const q of this.questions.values()) if (q.sessionId === sessionId) void this.closeQuestions(q, undefined, t('core.manager.q.expiredTurnEnd'));
  }

  // ================================================================ session commands
  // /sessions /resume /retry /rename /restart /fork /cot /usage (aligned with botmux).

  private historyReader?: (q: HistoryQuery) => Promise<HistoryEvent[]>;

  /** The daemon registers how to read message history (used by /fork when the CLI cannot fork natively). */
  setHistoryReader(fn: (q: HistoryQuery) => Promise<HistoryEvent[]>): void {
    this.historyReader = fn;
  }

  /** Chats with a pending `/cot show` (one turn, botmux `ds.cotForced`). */
  private cotForced = new Set<string>();

  /**
   * Thinking / tool steps shown for a chat (botmux cot-message `cotEnabled`): bot option `cotEnabled`
   * (default on) and not `/cot off` in this chat; `/cot show` overrides both for one turn.
   */
  private cotOn(target: Target): boolean {
    return opt(this.cfg, botOf(target), 'cotEnabled') !== false && this.store.chatSettings(target.chatId, botOf(target)).cot !== false;
  }

  /** `/cot` (status) | `/cot on` | `/cot off` | `/cot show` (aligned with botmux cot-mode-store). */
  private cotCommand(target: Target, arg: string): string {
    const a = arg.trim().toLowerCase();
    const bot = botOf(target);
    const botOff = opt(this.cfg, bot, 'cotEnabled') === false;
    const running = () => {
      const rec = this.store.activeFor(keyOf(target));
      const r = rec ? this.live.get(rec.id)?.reply : undefined;
      return r?.running ? r : undefined;
    };
    if (a === 'on' || a === 'off') {
      // `on` clears the chat's opt-out (botmux removes it from noCotChats); the bot option still applies.
      this.store.setChatSettings(target.chatId, { cot: a === 'off' ? false : undefined }, bot);
      running()?.setShowTools(this.cotOn(target));
      if (a === 'off') return t('core.manager.cot.off');
      return botOff ? t('core.manager.cot.onBotOff') : t('core.manager.cot.on');
    }
    if (a === 'show') {
      const r = running();
      if (r) r.setShowTools(true);
      else this.cotForced.add(keyOf(target));
      return t('core.manager.cot.show');
    }
    if (this.cotOn(target)) return t('core.manager.cot.statusOn');
    return t('core.manager.cot.statusOff', { why: botOff ? t('core.manager.cot.whyBot') : t('core.manager.cot.whyChat') });
  }

  /** Model, effort, context and place of a session for the card (observed first, else configured). */
  private runtimeOf(rec: SessionRec, live = this.live.get(rec.id)): Runtime {
    const spec = this.cfg.agents[rec.agent];
    const o = (spec?.options ?? {}) as Record<string, unknown>;
    const argModel = (() => {
      if (!isClaudeDriver(driverKind(spec))) return undefined;
      const a = this.cfg.extraArgs ?? [];
      const i = a.indexOf('--model');
      return i >= 0 ? a[i + 1] : undefined;
    })();
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const model = live?.observedModel ?? rec.model ?? str(o.model) ?? argModel;
    const effort = rec.effort ?? str(o.reasoningEffort) ?? str(o.effort);
    const ctx = live?.turnCtx ?? rec.context;
    return {
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(ctx ? { ctxPct: contextPct(ctx.used, ctx.window, model) } : {}),
      cwd: rec.cwd,
      branch: gitBranch(rec.cwd),
    };
  }

  /** Push the runtime line into a reply (status header while running, footer when finished). */
  private showRuntime(live: Live, reply: ReplyStream | undefined): void {
    if (!reply) return;
    try {
      const r = this.runtimeOf(live.rec, live);
      reply.setRuntime(runtimeText(r), runtimeText(r, { ctx: false }));
    } catch (e: any) {
      warn('runtime line', e?.message);
    }
  }

  private async sessionCommand(target: Target, cmd: string, arg: string, from?: { id: number; name?: string }): Promise<string | undefined> {
    const key = keyOf(target);
    const rec = this.store.activeFor(key);
    switch (cmd) {
      case 'sessions':
        await this.listChatSessions(target);
        return '';
      case 'resume':
        return this.resumeCommand(target, arg);
      case 'retry':
        return this.retry(target, from?.id);
      case 'rename': {
        if (!rec) return t('core.manager.noSession');
        const title = arg.replace(/\s+/g, ' ').trim().slice(0, 64);
        if (!title) return this.renameBare(rec);
        this.store.update(rec, { title, titleByUser: true });
        audit('session.rename', { session: rec.id });
        const sync = await this.syncNativeName(rec, title);
        const note =
          sync === 'synced' ? t('core.manager.rename.synced')
          : sync === 'queued' ? t('core.manager.rename.queued')
          : sync === 'failed' ? t('core.manager.rename.syncFailed')
          : '';
        return t('core.manager.rename.done', { id: rec.id.slice(0, 8), title: escapeHtml(title), note });
      }
      case 'restart':
        return this.restart(target);
      case 'fork':
        return this.fork(target, arg, from?.id);
      case 'forklist':
        return this.forkList(target);
      case 'cot':
        // Admin-only, as botmux (`/cot` is operator-only there). Callers without a sender are local.
        if (from && !isAdmin(this.cfg, from.id, botOf(target))) return t('core.manager.cot.adminOnly');
        return this.cotCommand(target, arg);
      case 'usage':
        return this.usageCommand(target);
      case 'lang':
      case 'language':
        return this.langCommand(target, arg);
      default:
        return undefined;
    }
  }

  /** /lang [language|auto|reset]: this chat's UI language (src/i18n/resolve.ts). */
  private langCommand(target: Target, arg: string): string {
    const a = arg.trim().toLowerCase();
    const bot = botOf(target);
    if (a === 'reset' || a === 'default') {
      this.store.setChatSettings(target.chatId, { locale: undefined }, bot);
      return withLocale(this.localeFor(target), () => t('i18n.lang.reset', { locale: this.localeFor(target) }));
    }
    const want = parseLocaleSetting(a);
    if (!a || !want) {
      const set = this.store.chatSettings(target.chatId, bot).locale;
      return `${a ? `${t('i18n.lang.unknown', { value: escapeHtml(arg.trim()) })}\n` : ''}${t('i18n.lang.current', { locale: this.localeFor(target), setting: set ?? t('i18n.lang.inherit') })}\n${t('i18n.lang.usage', { list: SUPPORTED_LOCALES.map((l) => `${l} ${localeInfo(l).name}`).join(' · ') })}`;
    }
    this.store.setChatSettings(target.chatId, { locale: want }, bot);
    audit('chat.locale', { chatId: target.chatId, bot, locale: want });
    return withLocale(this.localeFor(target), () => t('i18n.lang.set', { locale: want === 'auto' ? `auto → ${this.localeFor(target)}` : want }));
  }

  private async listChatSessions(target: Target): Promise<void> {
    const all = this.store.listForChat(target.chatId, botOf(target));
    const active = all.filter((r) => r.status === 'active');
    const closed = all.filter((r) => r.status === 'closed').slice(0, 8);
    if (!active.length && !closed.length) {
      await this.tx.send(target, t('core.manager.sessions.none'));
      return;
    }
    const here = keyOf(target);
    const line = (r: SessionRec) => {
      const where = whereText(r.target);
      const name = r.title || snippet(r.lastPrompt, 30) || t('core.manager.untitled');
      const live = this.live.get(r.id);
      const st = r.status === 'closed' ? t('core.manager.state.closedAgo', { ago: ago(r.closedAt ?? r.updatedAt) }) : live?.busy ? t('core.manager.state.running') : live?.runner?.alive() ? t('core.manager.state.idle') : t('core.manager.state.notStarted');
      return `${r.key === here && r.status === 'active' ? '▸' : '•'} <code>${r.id.slice(0, 8)}</code> ${escapeHtml(name)}\n   ${escapeHtml(r.agent)} · ${where} · ${st}`;
    };
    const parts: string[] = [];
    if (active.length) parts.push(`${t('core.manager.sessions.active')}\n${active.map(line).join('\n')}`);
    if (closed.length) parts.push(`${t('core.manager.sessions.closed')}\n${closed.map(line).join('\n')}`);
    parts.push(t('core.manager.sessions.hint'));
    const buttons: Button[][] = closed.map((r) => [{ text: `▶ ${r.id.slice(0, 8)} ${(r.title || snippet(r.lastPrompt, 20) || '').slice(0, 24)}`.trim(), data: `rs:${r.id}` }]);
    await this.tx.send(target, parts.join('\n\n'), { buttons: buttons.length ? buttons : undefined });
  }

  private async resumeButton(id: string): Promise<string> {
    const rec = this.store.get(id);
    if (!rec) return t('core.manager.sessionNotFound');
    if (rec.status === 'active') return t('core.manager.sessionAlreadyActive');
    try {
      const msg = await this.reopen(rec);
      void this.tx.send(rec.target, msg).catch(() => {});
      return t('core.manager.resume.done');
    } catch (e: any) {
      return e instanceof UserError ? e.message : t('core.manager.resume.failed');
    }
  }

  private async resumeCommand(target: Target, arg: string): Promise<string | undefined> {
    const key = keyOf(target);
    const cur = this.store.activeFor(key);
    const want = arg.trim();
    if (!want) {
      // botmux: with a live session, /resume belongs to the CLI itself.
      if (cur) return undefined;
      const last = this.store.listForChat(target.chatId, botOf(target)).find((r) => r.status === 'closed' && r.key === key);
      if (!last) return t('core.manager.resume.none');
      return this.reopen(last);
    }
    if (!/^[0-9a-f-]{4,36}$/i.test(want)) return t('core.manager.resume.usage');
    const hits = this.store.listForChat(target.chatId, botOf(target)).filter((r) => r.id.startsWith(want.toLowerCase()));
    if (hits.length > 1) return t('core.manager.resume.ambiguous', { n: hits.length, id: escapeHtml(want) });
    let rec = hits[0];
    if (!rec) {
      // Another chat's session: copy it here as a fork (needs the full id, like botmux's cross-location resume).
      const found = want.length === 36 ? this.store.get(want.toLowerCase()) : undefined;
      // Sessions are per bot: another bot's session is never resumed or copied here.
      const other = found && botOf(found.target) === botOf(target) ? found : undefined;
      if (!other) return t('core.manager.resume.notFound', { id: escapeHtml(want) });
      return this.forkFrom(other, target, '', true);
    }
    if (rec.status === 'active' && rec.key === key) return t('core.manager.resume.current', { id: rec.id.slice(0, 8) });
    if (rec.key !== key) {
      if (rec.status === 'active') return t('core.manager.resume.activeElsewhere', { id: rec.id.slice(0, 8), where: whereText(rec.target) });
      // A closed session of another topic goes back to its own topic.
      const msg = await this.reopen(rec);
      void this.tx.send(rec.target, msg).catch(() => {});
      return t('core.manager.resume.doneElsewhere', { id: rec.id.slice(0, 8), where: whereText(rec.target) });
    }
    return this.reopen(rec);
  }

  /** Reopen a closed session in its own conversation: same agent, cwd and CLI session (resumed). */
  private async reopen(rec: SessionRec): Promise<string> {
    if (!this.cfg.agents[rec.agent]) throw new UserError(t('core.manager.resume.agentGone', { agent: rec.agent }));
    const cur = this.store.activeFor(rec.key);
    if (cur && cur.id !== rec.id) await this.closeSession(cur);
    this.store.reopen(rec);
    log(`session ${rec.id.slice(0, 8)} resumed`);
    audit('session.resume', { session: rec.id, chatId: rec.target.chatId, threadId: rec.target.threadId ?? 0 });
    // tmux agents: reattach if the pane survived, otherwise relaunch with --resume now so /attach and /term work.
    if (isTmuxAgent(this.cfg.agents[rec.agent])) void this.ensureRunner(this.liveOf(rec)).catch((e) => warn('resume', rec.id.slice(0, 8), e?.message));
    const lines = [
      t('core.manager.reopen.title', {
        id: rec.id.slice(0, 8),
        title: rec.title ? t('core.manager.quotedTitle', { title: escapeHtml(rec.title) }) : '',
        replaced: cur && cur.id !== rec.id ? t('core.manager.reopen.replaced', { id: cur.id.slice(0, 8) }) : '',
      }),
      t('core.manager.reopen.agentDir', { agent: escapeHtml(rec.agent), cwd: escapeHtml(rec.cwd) }),
      rec.cliSessionId ? t('core.manager.reopen.cli', { id: rec.cliSessionId.slice(0, 8) }) : t('core.manager.reopen.noCli'),
    ];
    return lines.join('\n');
  }

  private async retry(target: Target, by?: number): Promise<string> {
    const rec = this.store.activeFor(keyOf(target));
    if (!rec) return t('core.manager.noSession');
    if (!rec.lastPrompt) return t('core.manager.retry.nothing');
    const live = this.liveOf(rec);
    if (this.turnRunning(live)) return t('core.manager.retry.busy');
    if (live.lastRetryAt && Date.now() - live.lastRetryAt < 10_000) return t('core.manager.retry.tooSoon');
    live.lastRetryAt = Date.now();
    await this.tx.send(target, t('core.manager.retry.resending', { text: escapeHtml(snippet(rec.lastPrompt, 80)) }));
    void this.onMessage({ target, text: rec.lastPrompt, fromId: by ?? live.callerId }).catch((e) => warn('retry', e?.message));
    return '';
  }

  private async restart(target: Target): Promise<string> {
    const rec = this.store.activeFor(keyOf(target));
    if (!rec) return t('core.manager.noSession');
    const live = this.liveOf(rec);
    if (live.starting) await live.starting.catch(() => {});
    void this.expireAsks(rec.id);
    this.creds.revoke(rec.id);
    if (live.reply?.running) await live.reply.finish('interrupted', t('core.manager.restart.note'));
    live.reply = undefined;
    live.busy = false;
    live.interrupting = false;
    if (live.runner) {
      live.stopping = true;
      const old = live.runner;
      live.runner = undefined;
      live.gen++; // drop late events (exit) of the old process
      await old.stop().catch((e) => warn('restart stop', e?.message));
    } else if (isTmuxAgent(this.cfg.agents[rec.agent]) && tmuxHasSession(tmuxName(rec))) {
      await tmux(['kill-session', '-t', `=${tmuxName(rec)}`]).catch(() => {});
    }
    audit('session.restart', { session: rec.id });
    await this.ensureRunner(live);
    return rec.cliSessionId
      ? t('core.manager.restart.resumed', { id: rec.cliSessionId.slice(0, 8) })
      : t('core.manager.restart.fresh');
  }

  private async fork(target: Target, task: string, by?: number): Promise<string> {
    const parent = this.store.activeFor(keyOf(target));
    if (!parent) return t('core.manager.fork.noSession');
    if (!task.trim()) return t('core.manager.fork.usage');
    const live = this.live.get(parent.id);
    const inFlight = this.creds.restoredOpen(parent.id) && isTmuxAgent(this.cfg.agents[parent.agent]) && tmuxHasSession(tmuxName(parent));
    if (live?.busy || inFlight) {
      // botmux: a busy source waits; the fork runs from the context after this turn.
      // The queue lives in state.json (deduped), so a daemon restart does not lose it.
      const q = parent.pendingForks ?? [];
      const item = { target: { chatId: target.chatId, threadId: target.threadId, bot: botOf(target) }, task: task.trim(), ...(by ? { by } : {}) };
      const dup = q.some((f) => keyOf(f.target) === keyOf(item.target) && f.task === item.task);
      if (!dup) {
        this.store.update(parent, { pendingForks: [...q, { ...item, at: Date.now() }].slice(-20) });
        audit('session.fork_queued', { session: parent.id });
      }
      const n = parent.pendingForks?.length ?? 0;
      return dup
        ? t('core.manager.fork.dupQueued', { n })
        : t('core.manager.fork.queued', { id: parent.id.slice(0, 8), n });
    }
    return this.forkFrom(parent, target, task.trim(), false, by);
  }

  /** Work deferred until the turn ends: queued /fork requests and a /rename for the CLI. */
  private async afterTurn(live: Live): Promise<void> {
    if (live.busy || this.shuttingDown) return; // shutdown: queued forks stay in state.json for restore()
    const rec = live.rec;
    if (live.pendingName !== undefined && rec.status === 'active') {
      const name = live.pendingName;
      live.pendingName = undefined;
      await this.syncNativeName(rec, name).catch(() => {});
    }
    const forks = rec.pendingForks ?? [];
    if (forks.length) this.store.update(rec, { pendingForks: undefined });
    for (const f of forks) {
      if (rec.status !== 'active') {
        await this.tx.send(f.target, t('core.manager.fork.cancelled', { id: rec.id.slice(0, 8) })).catch(() => {});
        continue;
      }
      try {
        const msg = await this.forkFrom(rec, f.target, f.task, false, f.by);
        if (msg) await this.tx.send(f.target, msg);
      } catch (e: any) {
        await this.tx.send(f.target, escapeHtml(t('core.manager.fork.failed', { error: e instanceof UserError ? e.message : e?.message || String(e) }))).catch(() => {});
      }
    }
  }

  /**
   * Push a /rename into the CLI's own session name: Claude (tmux) gets its `/rename` slash command,
   * Codex `thread/name/set`. Other CLIs keep only the tgmux title.
   */
  private async syncNativeName(rec: SessionRec, title: string): Promise<'synced' | 'queued' | 'unsupported' | 'failed'> {
    const live = this.live.get(rec.id);
    const runner = live?.runner;
    if (!live || !runner?.setName || !runner.alive()) return 'unsupported';
    if (live.busy && runner.setNameWhileBusy !== true) {
      live.pendingName = title;
      return 'queued';
    }
    try {
      return (await runner.setName(title)) ? 'synced' : 'unsupported';
    } catch (e: any) {
      warn('native rename', e?.message);
      return 'failed';
    }
  }

  /**
   * `/rename` without a name (botmux bareRenamePassthrough): the CLI names the session itself.
   * Claude (tmux) gets a bare `/rename`; its `custom-title` transcript entry becomes the tgmux title.
   */
  private async renameBare(rec: SessionRec): Promise<string> {
    const usage = t('core.manager.rename.usage', { title: rec.title ? escapeHtml(rec.title) : t('core.manager.untitled') });
    const live = this.live.get(rec.id);
    const runner = live?.runner;
    if (!live || !runner?.renameSelf || !runner.alive()) return `${usage}\n${t('core.manager.rename.bareUnsupported')}`;
    if (live.busy) return `${usage}\n${t('core.manager.rename.bareBusy')}`;
    live.titleWaitUntil = Date.now() + 90_000;
    try {
      if (!(await runner.renameSelf())) return usage;
    } catch (e: any) {
      live.titleWaitUntil = undefined;
      return escapeHtml(t('core.manager.rename.bareFailed', { error: e?.message || String(e) }));
    }
    audit('session.rename', { session: rec.id, bare: true });
    return t('core.manager.rename.bareAsked');
  }

  /** `tgmux rename` from inside the session: the agent says what the session is about. A name the user gave stays. */
  agentRename(rec: SessionRec, name: string): { title: string } {
    const title = name.replace(/\s+/g, ' ').trim();
    if (!title) throw new Error(t('core.manager.rename.agentEmpty'));
    if (rec.titleByUser) throw new Error(t('core.manager.rename.agentUser', { title: rec.title ?? '' }));
    this.store.update(rec, { title: this.store.freeTitle(title, rec) });
    audit('session.rename', { session: rec.id, by: 'agent' });
    return { title: rec.title! };
  }

  /** `title` event: accept it only right after a bare /rename (old transcript entries must not rename the session). */
  private onCliTitle(live: Live, name: string): void {
    if (!live.titleWaitUntil || Date.now() > live.titleWaitUntil) return;
    live.titleWaitUntil = undefined;
    const title = name.replace(/\s+/g, ' ').trim().slice(0, 64);
    if (!title) return;
    this.store.update(live.rec, { title, titleByUser: true });
    void this.tx.send(live.rec.target, t('core.manager.rename.cliNamed', { id: live.rec.id.slice(0, 8), title: escapeHtml(title) })).catch(() => {});
  }

  /** /forklist: sessions forked from this one, with status and a link to their topic. */
  private forkList(target: Target): string {
    const rec = this.store.activeFor(keyOf(target));
    if (!rec) return t('core.manager.noSession');
    const forks = this.store.listForks(rec.id);
    const queued = rec.pendingForks?.length ?? 0;
    if (!forks.length && !queued) return t('core.manager.forklist.none', { id: rec.id.slice(0, 8) });
    const lines = [t('core.manager.forklist.title', { id: rec.id.slice(0, 8) })];
    for (const f of forks) {
      const name = f.title || snippet(f.lastPrompt, 30) || t('core.manager.untitled');
      const live = this.live.get(f.id);
      const st = f.status === 'closed' ? t('core.manager.state.closedAgo', { ago: ago(f.closedAt ?? f.updatedAt) }) : live?.busy ? t('core.manager.state.running') : live?.runner?.alive() ? t('core.manager.state.idle') : t('core.manager.state.notStarted');
      const link = topicLink(f.target);
      const where = f.target.threadId && link ? `<a href="${escapeHtml(link)}">${whereText(f.target)}</a>` : whereText(f.target);
      lines.push(`• <code>${f.id.slice(0, 8)}</code> ${escapeHtml(name)}\n   ${escapeHtml(f.agent)} · ${where} · ${st}${f.forkOf?.native ? ` · ${t('core.manager.forklist.native')}` : ''}`);
    }
    if (queued) lines.push(t('core.manager.forklist.queued', { n: queued }));
    if (forks.some((f) => f.status === 'closed')) lines.push(t('core.manager.forklist.resumeHint'));
    return lines.join('\n');
  }

  /**
   * Start a new session that inherits `parent`'s context (native CLI fork when possible,
   * otherwise a summary of recent history), in a new forum topic when the chat supports it.
   */
  private async forkFrom(parent: SessionRec, here: Target, task: string, viaResume: boolean, by?: number): Promise<string> {
    const spec = this.cfg.agents[parent.agent];
    if (!spec) throw new UserError(t('core.manager.fork.agentGone', { agent: parent.agent }));
    const native = !!parent.cliSessionId && canForkNatively(spec);
    if (viaResume && !native) return t('core.manager.fork.noNativeResume', { id: parent.id.slice(0, 8) });
    const name = `🍴 ${(task || parent.title || snippet(parent.lastPrompt, 40) || parent.id.slice(0, 8)).replace(/\s+/g, ' ').slice(0, 60)}`;

    // Destination: a new topic where possible; otherwise this chat (the current session is closed but kept).
    let dest: Target = { chatId: here.chatId, threadId: here.threadId, bot: botOf(here) };
    let newTopic = false;
    if (this.tx.createTopic) {
      try {
        dest = { chatId: here.chatId, threadId: await this.tx.createTopic(here.chatId, name, botOf(here)), bot: botOf(here) };
        newTopic = true;
      } catch (e: any) {
        log(`fork: no topic in ${here.chatId} (${e?.message || e}); using the same chat`);
      }
    }
    let replaced: SessionRec | undefined;
    if (!newTopic) {
      replaced = this.store.activeFor(keyOf(dest));
      if (replaced) await this.closeSession(replaced);
    }
    const rec = this.store.create(dest, parent.cwd, parent.agent);
    this.store.update(rec, {
      title: name.replace(/^🍴 /, '').slice(0, 64),
      forkOf: { sessionId: parent.id, cliSessionId: parent.cliSessionId, native },
    });
    log(`session ${rec.id.slice(0, 8)} forked from ${parent.id.slice(0, 8)} (${native ? 'native' : 'summary'}) for ${rec.key}`);
    audit('session.fork', { session: rec.id, parent: parent.id, chatId: dest.chatId, threadId: dest.threadId ?? 0, native });

    const how = native ? t('core.manager.fork.howNative') : t('core.manager.fork.howSummary');
    let intro = t('core.manager.fork.intro', { parent: parent.id.slice(0, 8), id: rec.id.slice(0, 8), how });
    if (!newTopic) {
      intro += `\n${replaced ? t('core.manager.fork.noTopicReplaced', { id: replaced.id.slice(0, 8) }) : t('core.manager.fork.noTopic')}`;
    }
    // Announce before the first turn starts, so the reply lands below it.
    await this.tx.send(dest, intro).catch(() => {});
    const prompt = native ? task : await this.forkSummaryPrompt(parent, task);
    if (prompt) void this.onMessage({ target: dest, text: prompt, fromId: by ?? this.live.get(parent.id)?.callerId }).catch((e) => warn('fork', e?.message));
    return newTopic ? t('core.manager.fork.done', { name: escapeHtml(name), id: rec.id.slice(0, 8) }) : '';
  }

  private async forkSummaryPrompt(parent: SessionRec, task: string): Promise<string> {
    let events: HistoryEvent[] = [];
    try {
      events = (await this.historyReader?.({ bot: botOf(parent.target), chatId: parent.target.chatId, threadId: parent.target.threadId ?? 0, sessionId: parent.id, limit: 60 })) ?? [];
    } catch (e: any) {
      warn('fork: history read failed', e?.message);
    }
    // Drop tgmux commands and the bot's answers to them, placeholders and reply footers.
    const lines: string[] = [];
    let afterCommand = false;
    for (const e of events) {
      const text = e.text
        .split('\n')
        .filter((l) => !/^\s*(⏳ .*|[✓⏹✗] .*· \d+s.*)$/.test(l))
        .join('\n')
        .trim();
      if (e.direction === 'in') {
        afterCommand = text.startsWith('/');
        if (afterCommand || !text) continue;
        lines.push(t('core.manager.forkctx.user', { text: text.slice(0, 800) }));
      } else if (!afterCommand && text) lines.push(t('core.manager.forkctx.assistant', { text: text.slice(0, 800) }));
    }
    let body = '';
    for (let i = lines.length - 1; i >= 0 && body.length + lines[i].length < 8000; i--) body = lines[i] + '\n\n' + body;
    if (!body && parent.lastPrompt) body = t('core.manager.forkctx.userLast', { text: parent.lastPrompt.slice(0, 2000) });
    const ctx = body
      ? t('core.manager.forkctx.history', { id: parent.id.slice(0, 8), cwd: parent.cwd, body: body.trim() })
      : t('core.manager.forkctx.empty', { id: parent.id.slice(0, 8) });
    return `${ctx}\n\n${task || t('core.manager.forkctx.ack')}`;
  }

  // ================================================================ usage ledger

  private ledger?: UsageLedger;
  private botId: string | ((botName: string) => string) = 'console';
  private pricing?: PricingTable;
  private budget?: BudgetTracker;

  private budgetTracker(): BudgetTracker | undefined {
    if (!this.cfg.budgets) return undefined;
    if (!this.budget) {
      const ledger = this.ledger ?? new UsageLedger(path.join(paths.home, 'usage'));
      this.budget = new BudgetTracker(this.cfg.budgets, (since) => ledger.read({ since }).records, process.env.TGMUX_TIMEZONE || this.cfg.timezone);
    }
    return this.budget.enabled() ? this.budget : undefined;
  }

  /** Why a new turn in `target` is paused (budget at 100% and no override), or undefined. */
  private budgetBlock(target: Target): string | undefined {
    const b = this.budgetTracker();
    if (!b) return undefined;
    try {
      const c = b.check(this.usageBotId(target), botOf(target), target.chatId);
      return c.over && c.worst ? fmtBudget(c.worst) : undefined;
    } catch (e: any) {
      warn('budget', e?.message);
      return undefined;
    }
  }

  /** `/budget [override|clear]` (registered by the daemon with the sender's user id). */
  budgetCommand(target: Target, arg: string, userId: number): string {
    const b = this.budgetTracker();
    if (!b) return t('core.manager.budget.none');
    const botId = this.usageBotId(target);
    const a = arg.trim().toLowerCase();
    if (a === 'override' || a === 'clear') {
      if (!isAdmin(this.cfg, userId, botOf(target))) {
        audit('budget.denied', { userId, chatId: target.chatId, action: a });
        return t('core.manager.budget.adminOnly');
      }
      audit('budget.' + a, { userId, chatId: target.chatId, bot: botOf(target) });
      if (a === 'override') {
        b.override(botId, target.chatId);
        return t('core.manager.budget.overridden');
      }
      return b.clearOverride(botId, target.chatId) ? t('core.manager.budget.restored') : t('core.manager.budget.notOverridden');
    }
    const c = b.check(botId, botOf(target), target.chatId);
    const lines = [t('core.manager.budget.title')];
    if (!c.states.length) lines.push(t('core.manager.budget.noneApplies'));
    for (const st of c.states) lines.push(`${st.ratio >= 1 ? '⛔' : st.ratio >= (this.cfg.budgets?.warnAt ?? 0.8) ? '⚠️' : '•'} ${escapeHtml(fmtBudget(st))}`);
    if (c.overridden) lines.push(t('core.manager.budget.isOverridden'));
    else if (c.over) lines.push(t('core.manager.budget.paused'));
    lines.push(t('core.manager.budget.costNote'));
    return lines.join('\n');
  }

  /** Price-table estimate for a usage delta without a reported cost. */
  private estimate(agent: string): ((d: UsageTotals, model?: string) => { usd: number; key: string } | undefined) | undefined {
    if (!this.pricing) return undefined;
    return (d, model) => {
      const p = priceFor(this.pricing, model, agent);
      return p ? { usd: estimateCost(p.price, d), key: p.key } : undefined;
    };
  }

  /** The daemon registers the ledger (under $TGMUX_HOME/usage) and the bot id (multi-bot: a function of the bot name). */
  setUsageLedger(ledger: UsageLedger, botId: string | ((botName: string) => string)): void {
    this.ledger = ledger;
    this.botId = botId;
  }

  private usageBotId(t: Target): string {
    return typeof this.botId === 'function' ? this.botId(botOf(t)) : this.botId;
  }

  private usageCtx(live: Live): UsageContext {
    const r = live.rec;
    return {
      bot: this.usageBotId(r.target),
      sessionId: r.id,
      agent: r.agent,
      cliSessionId: r.cliSessionId,
      chatId: r.target.chatId,
      threadId: r.target.threadId,
      title: r.title,
      cwd: r.cwd,
      callerId: live.callerId,
    };
  }

  private writeOwnership(live: Live): void {
    if (!this.ledger) return;
    try {
      this.ledger.ownership(this.usageCtx(live), live.rec.usage);
    } catch (e: any) {
      warn('usage ledger', e?.message);
    }
  }

  /** `usage` event from a runner: ledger line, session totals, reply footer. */
  private onUsage(live: Live, u: UsageDelta): void {
    const rec = live.rec;
    let totals = rec.usage;
    if (this.ledger) {
      try {
        const r = this.ledger.turn(this.usageCtx(live), rec.usage, u, Date.now(), this.estimate(rec.agent));
        totals = r.totals;
        if (r.record) this.budgetAfterUsage(rec, r.record);
      } catch (e: any) {
        warn('usage ledger', e?.message);
        totals = addTotals(rec.usage, deltaOf(u));
      }
    } else totals = addTotals(rec.usage, deltaOf(u));
    if (u.model && !u.model.startsWith('<')) live.observedModel = u.model;
    // A CLI that reports only the tokens in use gets the window of its model (botmux / model table).
    const win = u.contextWindow && u.contextWindow > 0 ? u.contextWindow : contextWindowFor(u.model ?? live.observedModel ?? rec.model);
    const ctx = u.contextUsed && u.contextUsed > 0 ? { used: Math.round(u.contextUsed), ...(win ? { window: Math.round(win) } : {}) } : undefined;
    this.store.update(rec, { usage: totals, ...(ctx ? { context: ctx } : {}) });

    // Footer: the open reply, or the one that just ended (usage may land right after turnEnd).
    let reply: ReplyStream | undefined;
    if (live.reply?.running) reply = live.reply;
    // ---- adapters: send mode finishes the card at the final; the turn's usage (model) lands when the CLI goes idle after it
    else if (live.reply && live.busy) reply = live.reply;
    else if (live.lastReply && live.lastReplyAt && Date.now() - live.lastReplyAt < 30_000) reply = live.lastReply;
    if (!reply) return;
    live.turnUsage = addTotals(live.turnUsage, deltaOf(u));
    if (ctx) live.turnCtx = ctx;
    this.showRuntime(live, reply);
    if (this.cfg.showUsageInFooter === false) return;
    const text = footerText(live.turnUsage, live.turnCtx);
    if (text) reply.setUsage(text);
  }

  /** Warn at `warnAt` and at 100% (once per scope and day). */
  private budgetAfterUsage(rec: SessionRec, record: import('./usage/ledger.js').UsageRecord): void {
    const b = this.budgetTracker();
    if (!b) return;
    for (const { state, level } of b.add(record, botOf(rec.target))) {
      const msg =
        level === 'over'
          ? t('core.manager.budget.over', { budget: escapeHtml(fmtBudget(state)) })
          : t('core.manager.budget.warn', { budget: escapeHtml(fmtBudget(state)) });
      void this.tx.send(rec.target, msg).catch(() => {});
      audit('budget.' + level, { chatId: rec.target.chatId, bot: botOf(rec.target), scope: state.scope, unit: state.unit });
    }
  }

  /** Ledger summary (dashboard / `/usage`). */
  usageSummary(q: { since?: number; until?: number; by: UsageGroupBy; chatId?: number; bot?: string }): UsageSummary {
    const ledger = this.ledger ?? new UsageLedger(path.join(paths.home, 'usage'));
    const { records, invalid } = ledger.read({ since: q.since, until: q.until });
    const rows = records.filter((r) => (q.chatId === undefined || r.chatId === q.chatId) && (q.bot === undefined || r.bot === q.bot));
    return summarize(rows, q.by, { since: q.since, until: q.until, invalid });
  }

  /** /usage: tgmux's own numbers at once, then a picture of the CLI's usage screen (after the running turn). */
  private usageCommand(target: Target): string {
    const text = this.usageReport(target);
    const rec = this.store.activeFor(keyOf(target));
    const cmd = rec && isTmuxAgent(this.spec(rec)) ? usageCommandOf(this.spec(rec)) : undefined;
    if (!rec || !cmd) return text;
    const live = this.liveOf(rec);
    if (!live.busy && !live.runner?.alive()) return `${text}\n${t('core.manager.usage.screenNotRunning')}`;
    if (live.usageQueued) return `${text}\n${t('core.manager.usage.screenLater')}`;
    const later = live.busy;
    live.usageQueued = true;
    void this.usagePicture(live, cmd, target)
      .catch(async (e) => {
        warn('usage screen', rec.id.slice(0, 8), e?.message || e);
        await this.tx.send(target, t('core.manager.usage.screenFailed', { cmd: escapeHtml(cmd) })).catch(() => {});
      })
      .finally(() => (live.usageQueued = false));
    return later ? `${text}\n${t('core.manager.usage.screenLater')}` : text;
  }

  private async usagePicture(live: Live, cmd: string, target: Target): Promise<void> {
    // A turn may start right after the one we waited for; wait again rather than type into it.
    // A CLI that is still starting (or shows a startup dialog) is not typed into either.
    const deadline = () => Date.now() + 60_000;
    let until = deadline();
    while (live.busy || live.starting || live.runner?.atPrompt?.() === false) {
      if (!live.busy) {
        if (live.starting) await live.starting.catch(() => {});
        else if (!live.runner?.alive()) break;
        else if (Date.now() > until) throw new Error('the CLI is not at its prompt');
      } else {
        await new Promise<void>((res) => (live.settleWaiters ??= []).push(res));
        until = deadline();
      }
      await new Promise((r) => setTimeout(r, 1000)); // the prompt box comes back; queued messages go first
    }
    if (live.stopping || live.rec.status !== 'active' || !live.runner?.alive()) return;
    const name = tmuxName(live.rec);
    const pane = `=${name}:`;
    const job = readUsageScreen(
      {
        capture: () => capturePane(name),
        type: (s) => tmux(['send-keys', '-t', pane, '-l', s]),
        key: (k) => tmux(['send-keys', '-t', pane, k]),
      },
      cmd,
    );
    const open = job.then(
      () => {},
      () => {},
    );
    live.usageScreen = open;
    let shot;
    try {
      shot = await job;
    } finally {
      if (live.usageScreen === open) live.usageScreen = undefined;
    }
    if (!shot) throw new Error('no usage screen');
    await this.display.sendShot(shot, target, t('core.manager.usage.screenCaption', { agent: escapeHtml(live.rec.agent), cmd: escapeHtml(cmd) }));
  }

  private usageReport(target: Target): string {
    const rec = this.store.activeFor(keyOf(target));
    const out: string[] = [t('core.manager.usage.title')];
    if (rec) out.push(t('core.manager.usage.session', { id: rec.id.slice(0, 8), usage: escapeHtml(usageLine(rec) || t('core.manager.usage.noneReported')) }));
    // ---- runners: send-mode TUIs have no usage source unless the model proxy is on for the agent
    if (rec && !usageLine(rec) && agentsWithoutUsage(this.cfg).includes(rec.agent)) out.push(t('core.manager.usage.proxyHint', { agent: escapeHtml(rec.agent) }));
    const now = Date.now();
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);
    const fmt = (s: UsageSummary) =>
      s.total.turns
        ? `${t('core.manager.usage.summary', { n: s.total.turns, input: fmtTokens(s.total.inputTokens + s.total.cacheReadTokens + s.total.cacheWriteTokens), cached: fmtTokens(s.total.cacheReadTokens), output: fmtTokens(s.total.outputTokens) })}${s.total.costUsd !== undefined ? ` · $${s.total.costUsd.toFixed(3)}` : ''}`
        : t('core.manager.usage.noRecords');
    try {
      out.push(t('core.manager.usage.today', { summary: fmt(this.usageSummary({ since: dayStart.getTime(), by: 'agent', chatId: target.chatId, bot: this.usageBotId(target) })) }));
      const week = this.usageSummary({ since: now - 7 * 86400_000, by: 'agent', chatId: target.chatId, bot: this.usageBotId(target) });
      out.push(t('core.manager.usage.week', { summary: fmt(week) }));
      for (const r of week.rows.slice(0, 5)) out.push(t('core.manager.usage.row', { key: escapeHtml(r.key), tokens: fmtTokens(tokensOf(r)), n: r.turns }));
    } catch (e: any) {
      out.push(t('core.manager.usage.readFailed', { error: escapeHtml(e?.message || String(e)) }));
    }
    out.push(t('core.manager.usage.allHint'));
    return out.join('\n');
  }

  // ---------------------------------------------------------------- dashboard / web terminal

  private termLinker?: (sessionId: string, by?: number) => { url: string; minutes: number };

  /** The dashboard registers how to mint writable terminal links (for /term). */
  setTermLinker(fn: (sessionId: string, by?: number) => { url: string; minutes: number }): void {
    this.termLinker = fn;
  }

  listSessions(): SessionView[] {
    return this.store.listActive().map((r) => {
      const live = this.live.get(r.id);
      const spec = this.cfg.agents[r.agent];
      return {
        id: r.id,
        title: r.title,
        agent: r.agent,
        driver: spec?.driver,
        target: r.target,
        cwd: r.cwd,
        status: live?.runner?.alive() ? (live.busy ? 'busy' : 'idle') : 'stopped',
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        tmux: isTmuxAgent(spec),
        attach: isTmuxAgent(spec) ? tmuxAttach(r) : undefined,
        usage: r.usage,
        context: r.context,
      };
    });
  }

  /** Closed sessions for the dashboard's 已關閉 view (newest first). */
  listClosed(limit = 200): ClosedSessionView[] {
    return this.store.listClosed().slice(0, limit).map((r) => {
      const spec = this.cfg.agents[r.agent];
      const busy = this.store.activeFor(r.key);
      return {
        id: r.id,
        title: r.title,
        agent: r.agent,
        driver: spec?.driver,
        target: r.target,
        cwd: r.cwd,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        closedAt: r.closedAt ?? r.updatedAt,
        lastPrompt: r.lastPrompt ? snippet(r.lastPrompt, 80) : undefined,
        cliSession: !!r.cliSessionId,
        resumable: !!spec,
        replaces: busy?.id,
        usage: r.usage,
      };
    });
  }

  /** Dashboard 恢復: the same as the ▶ button of /sessions (reopen in its own chat or topic). */
  async resumeById(id: string, by = t('core.manager.dashboard.by')): Promise<{ ok: boolean; message: string }> {
    const rec = this.store.get(id);
    if (!rec) return { ok: false, message: t('core.manager.sessionNotFound') };
    if (rec.status === 'active') return { ok: false, message: t('core.manager.sessionAlreadyActive') };
    try {
      const msg = await this.reopen(rec);
      void this.tx.send(rec.target, `${msg}\n${t('core.manager.dashboard.resumedBy', { by: escapeHtml(by) })}`).catch(() => {});
      return { ok: true, message: msg.replace(/<[^>]+>/g, '') };
    } catch (e: any) {
      return { ok: false, message: e instanceof UserError ? e.message : t('core.manager.resume.failedWith', { error: e?.message || String(e) }) };
    }
  }

  async closeById(id: string, by = t('core.manager.dashboard.by')): Promise<boolean> {
    const rec = this.store.get(id);
    if (!rec || rec.status !== 'active') return false;
    await this.closeSession(rec);
    void this.tx.send(rec.target, t('core.manager.dashboard.closedBy', { id: rec.id.slice(0, 8), by: escapeHtml(by) })).catch(() => {});
    return true;
  }

  async interruptById(id: string): Promise<boolean> {
    const live = this.live.get(id);
    if (!live?.busy || live.rec.status !== 'active') return false;
    await this.interrupt(live, t('turn.stop.dashboard'));
    return true;
  }

  /** tmux session name of an active tmux-backed session whose pane is alive. */
  terminalOf(id: string): string | undefined {
    const rec = this.store.get(id);
    if (!rec || rec.status !== 'active' || !isTmuxAgent(this.cfg.agents[rec.agent])) return undefined;
    return tmuxHasSession(tmuxName(rec)) ? tmuxName(rec) : undefined;
  }

  isActiveSession(id: string): boolean {
    return this.store.get(id)?.status === 'active';
  }

  // ---- dashboard2 (package A): read-only accessor for the dashboard's 需要你 state
  /** Why a session waits for the user: an open question / permission prompt, else undefined. */
  attentionOf(id: string): 'ask' | undefined {
    for (const a of this.asks.values()) if (a.sessionId === id) return 'ask';
    for (const q of this.questions.values()) if (q.sessionId === id) return 'ask';
    return undefined;
  }
  // ---- end dashboard2

  /** Writable web-terminal link for the session of this chat (starts the tmux pane if needed). */
  async termLink(target: Target, by?: number): Promise<{ url: string; minutes: number }> {
    const rec = this.store.activeFor(keyOf(target));
    if (!rec) throw new UserError(t('core.manager.term.noSession'));
    if (!isTmuxAgent(this.spec(rec))) throw new UserError(t('core.manager.term.headless', { agent: rec.agent }));
    if (!this.termLinker) throw new UserError(t('core.manager.term.noDashboard'));
    await this.ensureRunner(this.liveOf(rec));
    return this.termLinker(rec.id, by);
  }

  // ================================================================ display (src/display.ts)
  // Terminal screenshots (/screenshot, /display, 📸), the 🖥 / 🔁 buttons, waiting state.

  private display!: DisplayHub;

  private makeDisplay(): DisplayHub {
    const shot = this.cfg.screenshot;
    return new DisplayHub({
      tx: this.tx,
      capture: async (rec) => {
        const name = this.terminalOf(rec.id);
        return name ? capturePane(name) : undefined;
      },
      saveMode: (rec, mode) => this.store.update(rec, { display: mode }),
      noScreen: (rec) => (isTmuxAgent(this.spec(rec)) ? undefined : noScreenText(rec.agent)),
      shot: { fonts: shot?.fonts, fontSize: shot?.fontSize, scale: shot?.scale },
      intervalMs: shot?.intervalMs,
      defaultMode: shot?.defaultMode,
      update: shot?.update,
    });
  }

  /** Target of an active session (🖥 button → /term flow). */
  sessionTarget(id: string): Target | undefined {
    const rec = this.store.get(id);
    return rec?.status === 'active' ? rec.target : undefined;
  }

  /** The reply waits on the user while any permission request or question of the session is open. */
  private syncWaiting(sessionId: string): void {
    const open = [...this.asks.values()].some((a) => a.sessionId === sessionId) || [...this.questions.values()].some((q) => q.sessionId === sessionId);
    if (!open) this.live.get(sessionId)?.reply?.waiting(false);
  }

  private async displayCommand(target: Target, cmd: string, arg: string): Promise<string> {
    const rec = this.store.activeFor(keyOf(target));
    if (!rec) return t('core.manager.noSession');
    if (!isTmuxAgent(this.spec(rec))) return escapeHtml(noScreenText(rec.agent));
    const live = this.live.get(rec.id);
    if (cmd === 'display') {
      const a = arg.toLowerCase();
      const want: DisplayMode | undefined = ['screenshot', 'on', 'shot'].includes(a) ? 'screenshot' : ['hidden', 'off', 'hide'].includes(a) ? 'hidden' : undefined;
      if (!want) {
        const cur = this.display.mode(rec);
        return cur === 'screenshot' ? t('core.manager.display.statusOn') : t('core.manager.display.statusOff');
      }
      await this.display.setMode(rec, want, !!live?.busy);
      return want === 'screenshot' ? t('core.manager.display.on') : t('core.manager.display.off');
    }
    const err = await this.display.oneShot(rec, target);
    return err ? escapeHtml(err) : '';
  }

  private async displayButton(kind: string, id: string, key?: string, by?: number): Promise<string> {
    const rec = this.store.get(id);
    if (!rec || rec.status !== 'active') return t('core.manager.sessionClosed');
    const live = this.live.get(id);
    if (kind === 'retry') {
      const out = await this.retry(rec.target, by);
      return out ? out.replace(/<[^>]+>/g, '').slice(0, 180) : t('core.manager.display.resent');
    }
    if (kind === 'disp') {
      await this.display.setMode(rec, key === 'screenshot' ? 'screenshot' : 'hidden', !!live?.busy);
      return key === 'screenshot' ? t('core.manager.display.onShort') : t('core.manager.display.offShort');
    }
    // 📸: while running it toggles the live screenshot; afterwards it takes one shot.
    if (live?.busy) {
      const on = this.display.mode(rec) !== 'screenshot';
      await this.display.setMode(rec, on ? 'screenshot' : 'hidden', true);
      return on ? t('core.manager.display.onEvery') : t('core.manager.display.offShort');
    }
    const err = await this.display.oneShot(rec);
    return err ? err.slice(0, 180) : t('core.manager.display.shot');
  }

  // ---------------------------------------------------------------- IPC (tgmux send / hooks)

  async onIpc(req: IpcRequest): Promise<unknown> {
    if (req.op === 'status') return this.onIpcIn(req);
    let tgt: Target | undefined;
    try {
      tgt = this.authIpc(req as IpcAuthReq, req.op === 'hook' ? 'read' : 'chat').target;
    } catch {
      /* onIpcIn reports the auth error */
    }
    return withTargetLocale(tgt, () => this.onIpcIn(req));
  }

  private async onIpcIn(req: IpcRequest): Promise<unknown> {
    if (req.op === 'status') {
      return this.store.listActive().map((r) => ({
        id: r.id,
        title: r.title,
        target: r.target,
        agent: r.agent,
        cwd: r.cwd,
        running: !!this.live.get(r.id)?.runner?.alive(),
        busy: !!this.live.get(r.id)?.busy,
        ...(this.live.get(r.id)?.busy && r.turn ? { busySince: r.turn.startedAt } : {}),
        lastActive: this.lastActivity(r.id),
        ...(this.live.get(r.id)?.runner?.alive() && this.live.get(r.id)!.background ? { background: this.live.get(r.id)!.background } : {}),
        attach: isTmuxAgent(this.cfg.agents[r.agent]) ? tmuxAttach(r) : undefined,
      }));
    }
    const rec = this.authIpc(req as IpcAuthReq, req.op === 'hook' ? 'read' : 'chat');
    if (req.op === 'ask') {
      if (rec.status !== 'active') throw new Error('session is closed');
      return this.ipcAsk(rec, req);
    }
    if (req.op === 'perm') {
      if (rec.status !== 'active') throw new Error('session is closed');
      return this.ipcPerm(rec, req);
    }
    if (req.op === 'hook') {
      const live = this.live.get(rec.id);
      if (live?.runner instanceof TmuxRunner) live.runner.onHook(req.event, req.payload as any);
      else if (live?.runner instanceof AdapterRunner) live.runner.onHook(req.event, req.payload as any);
      return {};
    }
    if (req.op === 'send') {
      if (rec.status !== 'active') throw new Error('session is closed');
      const staged = this.stageSendFiles(rec, req.files);
      if (staged) {
        try {
          return await this.ipcSend(rec, { ...req, files: staged.files });
        } finally {
          staged.done();
        }
      }
      return this.ipcSend(rec, req);
    }
    throw new Error('unknown op');
  }

  private async ipcSend(rec: SessionRec, req: Extract<IpcRequest, { op: 'send' }>): Promise<unknown> {
    {
      // ---- sendmode: new-style sends (response kinds, mentions, buttons); the old shape below stays for old clients
      if (req.v === 2) {
        try {
          const turnId = events.currentTurn(rec.id); // the turn this send answers (taken before it can end)
          const r = await this.sendMode.handleSend(rec, req);
          if (req.dm !== undefined) audit('send.dm', { session: rec.id, userId: r.dm });
          // ---- events (src/events.ts): agent.send with the send-mode response kind (turn results take the final one)
          events.emit('agent.send', { ...whereOf(rec, botOf(rec.target)), text: req.text, files: req.files, responseKind: (r as { responseKind?: string }).responseKind ?? req.kind ?? 'final', dm: req.dm !== undefined || undefined, turnId });
          return r;
        } catch (e: any) {
          if (req.dm !== undefined && isDmRefused(e)) {
            audit('send.dm_refused', { session: rec.id });
            throw new Error(t('core.manager.ipc.dmRefused'));
          }
          throw e;
        }
      }
      const target = req.dm !== undefined ? this.dmTarget(rec, req.dm) : rec.target;
      const turnId = events.currentTurn(rec.id);
      try {
        if (req.text?.trim() && !req.files?.length) await this.tx.send(target, mdToHtml(req.text), { plain: req.text });
        for (const [i, f] of (req.files || []).entries()) {
          const st = fs.statSync(f);
          if (!st.isFile()) throw new Error(`not a file: ${f}`);
          if (st.size > MAX_UPLOAD) throw new Error(`file too large for Telegram (50MB): ${f}`);
          await this.tx.sendFile(target, f, i === 0 ? req.text : undefined);
        }
      } catch (e: any) {
        if (req.dm !== undefined && isDmRefused(e)) {
          audit('send.dm_refused', { session: rec.id, userId: target.chatId });
          throw new Error(t('core.manager.ipc.dmRefusedUser', { id: target.chatId }));
        }
        throw e;
      }
      if (req.dm !== undefined) audit('send.dm', { session: rec.id, userId: target.chatId });
      // ---- events (src/events.ts): send-mode's --response-kind (when present) marks the turn's final answer
      events.emit('agent.send', { ...whereOf(rec, botOf(rec.target)), text: req.text, files: req.files, responseKind: req.kind, dm: req.dm !== undefined || undefined, turnId });
      return { sent: true, ...(req.dm !== undefined ? { dm: target.chatId } : {}) };
    }
  }

  /**
   * Private chat with `dm` for a proactive DM. Only the session's caller (who sent the message
   * that started the latest turn) or an admin may be messaged; the bot is the session's bot.
   */
  private dmTarget(rec: SessionRec, dm: number | 'caller' | unknown): Target {
    const caller = this.live.get(rec.id)?.callerId ?? rec.callerId;
    const uid = dm === 'caller' ? caller : typeof dm === 'number' ? dm : Number(dm);
    if (!uid || !Number.isSafeInteger(uid) || uid <= 0) throw new Error(dm === 'caller' ? 'this session has no known caller yet' : 'bad --dm user id');
    if (uid !== caller && !isAdmin(this.cfg, uid, botOf(rec.target))) {
      audit('send.dm_denied', { session: rec.id, userId: uid });
      throw new Error(`--dm may only message this session's caller${caller ? ` (${caller})` : ''} or an admin`);
    }
    return { chatId: uid, bot: botOf(rec.target) };
  }

  // ---------------------------------------------------------------- lifecycle

  /** Reconnect to tmux sessions that survived a daemon restart, and pick up turns that were in flight. */
  async restore(): Promise<void> {
    resumeLogins();
    for (const rec of this.store.listActive()) {
      // Pollers start before restore() (multi-bot daemons start every bot first): a message that
      // arrived in that window already opened a turn and a card. Its rec.turn is not a leftover,
      // and resuming it would open a second card and orphan the first (stuck on 「長時間無進展」).
      if (this.live.get(rec.id)?.busy) {
        log(`restore: ${rec.id.slice(0, 8)} already started a new turn; not resuming`);
        continue;
      }
      const spec = this.cfg.agents[rec.agent];
      const alive = isTmuxAgent(spec) && this.tmuxAlive(rec);
      await withTargetLocale(rec.target, async () => {
        if (rec.turn) await this.resumeTurn(rec, alive).catch((e) => warn('resume turn', rec.id.slice(0, 8), e?.message));
        else if (alive) await this.ensureRunner(this.liveOf(rec)).catch((e) => warn('restore', rec.id, e.message));
      });
    }
    // Queued /fork requests survive restarts (state.json). A tmux turn still in flight runs them when
    // it ends; otherwise (headless processes died with the daemon) they run now.
    for (const rec of this.store.listActive()) {
      if (!rec.pendingForks?.length) continue;
      const inFlight = !!this.live.get(rec.id)?.busy || (this.creds.restoredOpen(rec.id) && isTmuxAgent(this.cfg.agents[rec.agent]) && tmuxHasSession(tmuxName(rec)));
      if (inFlight) continue;
      log(`restore: running ${rec.pendingForks.length} queued fork(s) of ${rec.id.slice(0, 8)}`);
      void withTargetLocale(rec.target, () => this.afterTurn(this.liveOf(rec))).catch((e) => warn('restore forks', e?.message));
    }
  }

  /**
   * A turn was in flight when the daemon stopped. Claude tmux: bind a reply to the same
   * message (or draft), re-read the transcript from where the turn started (nothing lost or
   * duplicated: the reply is rebuilt from scratch), and end it on the Stop hook, a turn-end
   * marker written while the daemon was down, or an idle pane. Other drivers cannot replay
   * their output: the reply is closed with a note.
   */
  private async resumeTurn(rec: SessionRec, alive: boolean): Promise<void> {
    const turn = rec.turn!;
    const live = this.liveOf(rec);
    live.callerId = turn.callerId;
    live.starterId = turn.starterId;
    live.people = turn.people;
    const snap: ReplySnapshot = { startedAt: turn.startedAt, msgIds: turn.msgIds ?? [], ...(turn.draftId ? { draftId: turn.draftId } : {}) };
    const claude = driverKind(this.cfg.agents[rec.agent]) === 'claude-tmux';
    // ---- sendmode: no transcript to replay. A screen agent still running keeps its card and the
    // sends recorded in the turn; the turn ends on the next idle screen like any other.
    if (this.sendMode.send && alive && isScreenAgent(this.cfg.agents[rec.agent])) {
      log(`resume: send-mode turn in flight in ${rec.id.slice(0, 8)} (started ${Math.round((Date.now() - turn.startedAt) / 1000)}s ago)`);
      const delivered = !!turn.send?.finalSent;
      if (!delivered) {
        live.reply = this.newReply(live, turn.replyTo, snap);
        void live.reply.begin();
      }
      live.busy = true;
      this.creds.beginTurn(rec.id);
      if (turn.send) this.sendMode.restoreTurn(live, turn.send);
      // Codex: the first turn of a fresh thread runs over the protocol (no TUI yet); the runner
      // needs to know a turn is open to rejoin it, or to report it lost (src/runners/codex.ts).
      if (driverKind(this.cfg.agents[rec.agent]) === 'codex-tmux') live.resumeTurnAt = turn.startedAt;
      try {
        const runner = await this.ensureRunner(live);
        runner.turnStarted?.();
      } finally {
        live.resumeTurnAt = undefined;
      }
      return;
    }
    if (alive && claude && (turn.transcript || rec.transcriptPath)) {
      log(`resume: turn in flight in ${rec.id.slice(0, 8)} (started ${Math.round((Date.now() - turn.startedAt) / 1000)}s ago)`);
      live.reply = this.newReply(live, turn.replyTo, snap);
      live.busy = true;
      this.creds.beginTurn(rec.id);
      void live.reply.begin();
      const file = turn.transcript ?? rec.transcriptPath!;
      if (file !== rec.transcriptPath) this.store.update(rec, { transcriptPath: file });
      // Without a recorded offset (transcript not known at turn start), read from where it is now; the idle check ends it.
      live.resumeOffset = turn.offset ?? (fs.existsSync(file) ? fs.statSync(file).size : 0);
      try {
        await this.ensureRunner(live);
      } finally {
        live.resumeOffset = undefined;
      }
      return;
    }
    // ---- runners: other tmux agents (agy, OpenCode, generic TUIs, Codex tmux) keep the open turn:
    // the reply binds to the same message, the TUI's screen / transcript / database (or Codex's thread
    // items) are read again from the turn's start, and the turn ends on the screen or protocol as usual.
    const driver = driverKind(this.cfg.agents[rec.agent]);
    if (alive && !this.sendMode.send && (driver === 'tui' || driver === 'codex-tmux')) {
      log(`resume: ${driver} turn in flight in ${rec.id.slice(0, 8)} (started ${Math.round((Date.now() - turn.startedAt) / 1000)}s ago)`);
      live.reply = this.newReply(live, turn.replyTo, snap);
      live.busy = true;
      this.creds.beginTurn(rec.id);
      void live.reply.begin();
      live.resumeTurnAt = turn.startedAt;
      live.resumeOffset = turn.transcript && turn.transcript === rec.transcriptPath ? turn.offset : undefined;
      try {
        const runner = await this.ensureRunner(live);
        runner.turnStarted?.();
      } finally {
        live.resumeTurnAt = undefined;
        live.resumeOffset = undefined;
      }
      return;
    }
    // Close the reply that was left open.
    const reply = this.newReply(live, turn.replyTo, snap, { quiet: true });
    const note = alive ? t('core.manager.restore.detached') : t('core.manager.restore.interrupted');
    await reply.finish('interrupted', note);
    live.lastReply = reply;
    live.lastReplyAt = Date.now();
    this.store.update(rec, { turn: undefined });
    if (alive) await this.ensureRunner(live).catch((e) => warn('restore', rec.id, e.message));
  }

  /** Persist (or update) the in-flight turn of a session. */
  private saveTurn(live: Live, pos?: { transcript?: string; offset: number }, snap?: ReplySnapshot): void {
    const reply = live.reply;
    if (!reply || reply.isNull) return;
    const s = snap ?? reply.snapshot();
    const prev = live.rec.turn;
    const turn: TurnState = {
      startedAt: s.startedAt,
      msgIds: s.msgIds,
      ...(s.draftId && reply.native() ? { draftId: s.draftId } : {}),
      ...(live.replyTo !== undefined ? { replyTo: live.replyTo } : prev?.replyTo !== undefined ? { replyTo: prev.replyTo } : {}),
      ...(live.callerId ? { callerId: live.callerId } : {}),
      ...(live.starterId ? { starterId: live.starterId } : {}),
      ...(live.people?.length ? { people: live.people } : {}),
      agent: live.rec.agent,
      stream: reply.native() ? 'native' : 'edit',
      ...(pos?.transcript ? { transcript: pos.transcript, offset: pos.offset } : prev?.transcript ? { transcript: prev.transcript, offset: prev.offset } : {}),
      ...(prev?.send ? { send: prev.send } : {}), // sendmode
    };
    this.store.update(live.rec, { turn });
  }

  /** Sessions with a turn running (for `tgmux status --json` / waiting restarts). */
  busySessions(): { id: string; agent: string; since?: number }[] {
    return [...this.live.values()].filter((l) => l.busy).map((l) => ({ id: l.rec.id, agent: l.rec.agent, since: l.rec.turn?.startedAt }));
  }

  /** The user tapped the native stop button of a streamed draft (Update stopped_message_generation). */
  async onDraftStopped(target: Target, draftId: number): Promise<void> {
    return withTargetLocale(target, () => this.onDraftStoppedIn(target, draftId));
  }

  private async onDraftStoppedIn(target: Target, draftId: number): Promise<void> {
    for (const live of this.live.values()) {
      if (live.busy && live.reply?.nativeDraftId === draftId && live.rec.target.chatId === target.chatId) {
        log(`draft stop: interrupting ${live.rec.id.slice(0, 8)}`);
        await this.interrupt(live, t('turn.stop.native'));
        this.display.poke(live.rec);
        return;
      }
    }
  }

  /** Set by shutdown(): no deferred work (queued forks, queued messages) starts any more. */
  private shuttingDown = false;

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    clearInterval(this.reaper);
    await this.display.disposeAll().catch((e) => warn('screenshots', e?.message));
    const stops: Promise<void>[] = [];
    for (const live of this.live.values()) {
      live.stopping = true;
      const reply = live.reply;
      if (reply?.running) {
        if (live.runner?.persistent && live.rec.turn) {
          // Survives the restart: flush pending edits; restore() picks the turn up again.
          this.saveTurn(live);
          await reply.settle().catch((e) => warn('shutdown flush', e?.message));
        } else {
          // The CLI process dies with the daemon: close the reply properly.
          await reply.finish('interrupted', t('core.manager.shutdown.interrupted', undefined, localeForTarget(live.rec.target))).catch((e) => warn('shutdown flush', e?.message));
          if (live.rec.turn) this.store.update(live.rec, { turn: undefined });
        }
      }
      // tmux sessions keep running on purpose; headless processes are resumed later.
      // Stopped in parallel: each waits for its process to exit (SIGKILL after a grace period).
      if (live.runner && !live.runner.persistent) stops.push(live.runner.stop().catch((e) => warn('shutdown stop', e?.message)));
    }
    await Promise.all(stops);
    this.store.flush();
  }

  private reapIdle(): void {
    const limit = this.cfg.idleMinutes * 60_000;
    for (const live of this.live.values()) {
      // Dashboard lock (src/dashboard/session-meta.ts): a locked session keeps its process.
      if (this.chat?.locked?.(live.rec.id)) continue;
      if (live.runner && !live.runner.persistent && !live.busy && Date.now() - live.lastActive > limit) {
        log(`idle: stopping ${live.rec.id.slice(0, 8)}`);
        live.stopping = true;
        void live.runner.stop();
      }
    }
  }

  // ---------------------------------------------------------------- internals

  private createSession(target: Target, cwd?: string, over?: { agent?: string; model?: string; effort?: string }): SessionRec {
    const key = keyOf(target);
    const agent = over?.agent && this.cfg.agents[over.agent] ? over.agent : this.prefAgent(key);
    const rec = this.store.create(target, cwd ?? this.prefCwd(key), agent);
    // chat features: /model, /effort of this conversation, then the bot's defaultModel / defaultEffort
    const pref = this.store.prefs(key);
    const def = this.chat?.sessionDefaults?.(target);
    const model = over?.model ?? pref.model ?? def?.model;
    const effort = over?.effort ?? pref.effort ?? def?.effort;
    if (model) this.store.update(rec, { model });
    if (effort) this.store.update(rec, { effort });
    log(`session ${rec.id.slice(0, 8)} created for ${key} (${rec.agent}, ${rec.cwd})`);
    audit('session.create', { session: rec.id, chatId: target.chatId, threadId: target.threadId ?? 0, agent: rec.agent, cwd: rec.cwd });
    return rec;
  }

  private prefCwd(key: string): string {
    return this.store.prefs(key).cwd ?? this.chat?.cwd?.(targetOfKey(key)) ?? this.botDefaults(botOfKey(key)).defaultCwd ?? this.cfg.defaultCwd;
  }

  private prefAgent(key: string): string {
    const a = this.store.prefs(key).agent;
    if (a && this.cfg.agents[a]) return a;
    const b = this.botDefaults(botOfKey(key)).defaultAgent;
    return b && this.cfg.agents[b] ? b : this.cfg.defaultAgent;
  }

  // ---- multi-bot: per-bot defaults (src/bots.ts)
  private botDefaults: (bot: string) => { defaultAgent?: string; defaultCwd?: string } = () => ({});

  setBotDefaults(fn: (bot: string) => { defaultAgent?: string; defaultCwd?: string }): void {
    this.botDefaults = fn;
  }

  private spec(rec: SessionRec): AgentSpec {
    const s = this.cfg.agents[rec.agent];
    if (!s) throw new UserError(t('core.manager.spec.agentGone', { agent: rec.agent }));
    return s;
  }

  private resolveDir(arg: string): string {
    const dir = path.resolve(expandHome(arg.trim()));
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new UserError(t('core.manager.dir.missing', { dir }));
    return dir;
  }

  private liveOf(rec: SessionRec): Live {
    let l = this.live.get(rec.id);
    if (!l) {
      l = { rec, busy: false, interrupting: false, stopping: false, lastActive: Date.now(), gen: 0 };
      this.live.set(rec.id, l);
    }
    return l;
  }

  private async closeSession(rec: SessionRec): Promise<void> {
    audit('session.close', { session: rec.id, chatId: rec.target.chatId, threadId: rec.target.threadId ?? 0 });
    // ---- events (src/events.ts)
    events.emit('session.exit', { ...whereOf(rec, botOf(rec.target)), reason: 'closed' });
    this.creds.revoke(rec.id);
    void this.expireAsks(rec.id);
    this.sendMode.forget(rec.id); // sendmode
    const live = this.live.get(rec.id);
    if (live) {
      live.stopping = true;
      if (live.starting) await live.starting.catch(() => {}); // else its pane would outlive it
      live.stopping = true;
      if (live.reply?.running) await live.reply.finish('interrupted', t('core.manager.close.note'));
      this.display.dispose(rec.id);
      await live.runner?.stop();
      this.live.delete(rec.id);
    } else if (tmuxHasSession(tmuxName(rec))) {
      await tmux(['kill-session', '-t', `=${tmuxName(rec)}`]).catch(() => {});
    }
    this.store.close(rec);
    // Also when the sandbox was turned off since.
    endLogin(sandboxDir(rec.id));
    fs.rmSync(sandboxDir(rec.id), { recursive: true, force: true });
  }

  private newReply(live: Live, replyTo?: number, resume?: ReplySnapshot, o: { quiet?: boolean; starting?: boolean } = {}): ReplyStream {
    live.turnUsage = undefined;
    live.turnCtx = undefined;
    live.replyTo = replyTo;
    // display: only the newest finished reply keeps its 🔁 / 📸 buttons.
    live.lastReply?.clearButtons();
    const rec = live.rec;
    const tmuxed = isTmuxAgent(this.cfg.agents[rec.agent]);
    const isPrivate = rec.target.chatId > 0;
    const mode = this.cfg.streamMode ?? 'auto';
    this.sendMode.onNewCard(rec); // sendmode: an older standalone final drops its 🔁 / 📸
    const reply = new (this.sendMode.send ? StatusCard : ReplyStream)(this.tx, rec.target, {
      intervalMs: this.cfg.editIntervalMs,
      // Groups share a 20 msg/min budget: refresh the elapsed time less often there.
      tickMs: o.quiet ? 0 : isPrivate ? 5000 : 10_000,
      agent: rec.agent,
      stopData: `stop:${rec.id}`,
      shotData: tmuxed ? `shot:${rec.id}` : undefined,
      termData: tmuxed && this.termLinker ? `term:${rec.id}` : undefined,
      retryData: `retry:${rec.id}`,
      restartData: `restart:${rec.id}`,
      replyTo,
      showTools: this.cotForced.delete(keyOf(rec.target)) || this.cotOn(rec.target),
      // Native streaming (drafts) in private chats unless streamMode is "edit".
      draft: isPrivate && mode !== 'edit',
      rich: mode === 'rich' || (mode === 'auto' && isPrivate),
      resume,
      onState: (snap) => {
        if (live.reply === reply && live.rec.turn) this.saveTurn(live, undefined, snap);
      },
      // ---- chatcore
      starting: o.starting,
      timeZone: process.env.TGMUX_TIMEZONE || this.cfg.timezone,
      allowFile: (f: string) => this.mayPostFile(rec, f),
    });
    if (tmuxed && !o.quiet) this.display.turnStart(rec);
    this.showRuntime(live, reply);
    return reply;
  }

  /** Output with no open reply (queued message, or typed directly into the attached TUI). */
  private replyFor(live: Live): ReplyStream {
    if (!live.reply || !live.reply.running) {
      live.reply = this.newReply(live);
      live.busy = true;
      this.creds.beginTurn(live.rec.id);
      // Started outside Telegram (typed into the TUI, queued message): persist from here on.
      this.saveTurn(live, live.runner?.position?.());
    }
    return live.reply;
  }

  private async endTurn(live: Live, state: 'done' | 'error' | 'interrupted', note?: string): Promise<void> {
    void this.expireAsks(live.rec.id);
    const reply = live.reply;
    live.reply = undefined;
    // ---- chatcore: joined messages were absorbed (👀 → ✅); who stopped an interrupted turn; failure classification
    for (const j of live.joined?.splice(0) ?? []) void this.reactDone(j.target, j.id);
    if (state === 'interrupted' && !note && live.stoppedBy) note = live.stoppedBy;
    live.stoppedBy = undefined;
    const failure = state === 'error' ? classifyFailure(note) : undefined;
    if (reply) {
      live.lastReply = reply;
      live.lastReplyAt = Date.now();
    }
    live.busy = false;
    live.interrupting = false;
    live.lastActive = Date.now();
    if (live.rec.turn) this.store.update(live.rec, { turn: undefined });
    this.creds.endTurn(live.rec.id);
    const finalText = this.sendMode.finalText(live.rec.id); // sendmode: the turn's `tgmux send` final
    const observeNote = state === 'done' && reply?.running ? this.observeFinal(live, reply) : undefined; // ---- runners
    this.sendMode.onEndTurn(live);
    if (live.afterFinalTimer) clearTimeout(live.afterFinalTimer);
    live.afterFinalTimer = undefined;
    for (const w of live.settleWaiters?.splice(0) ?? []) w();
    const waiters = live.turnWaiters?.splice(0) ?? [];
    if (waiters.length) {
      const text = finalText || (reply?.outputText?.() ?? '');
      for (const w of waiters) w(state, text);
    }
    // ---- events (src/events.ts): output = the turn's final `tgmux send` (send mode), else the reply text
    turnEnded(live.rec, botOf(live.rec.target), state, note, finalText || reply?.outputText?.(), live.callerId);
    // The final screenshot first, then the final reply, so the answer is the last message.
    const shotShown = this.display.isLive(live.rec);
    await this.display.turnEnd(live.rec).catch((e) => warn('final screenshot', e?.message));
    if (reply?.running) await reply.finish(state, note ?? observeNote, { repost: shotShown && !reply.native(), failure });
    try {
      this.chat?.onTurnEnd?.(live.rec, state, note);
    } catch (e: any) {
      warn('chat turn end', e?.message);
    }
    void this.afterTurn(live).catch((e) => warn('after turn', e?.message));
    if (live.afterFinal?.length) void this.drainAfterFinal(live); // sendmode: messages that came after the final
  }

  /**
   * ---- runners: replyMode "observe" delivers like botmux `replyDelivery: "transcript"`: only the
   * turn's last assistant message, nothing when it is the silence sentinel, and nothing at all
   * when the agent already sent its final with `tgmux send --response-kind final`. Returns a note.
   */
  private observeFinal(live: Live, reply: ReplyStream): string | undefined {
    if (this.sendMode.send) return undefined;
    if (this.sendMode.observeFinalSent(live.rec.id)) {
      reply.replaceText('');
      return t('core.manager.observe.sentFinal');
    }
    const last = reply.lastText();
    const { sentinel, rest } = splitSentinel(last);
    if (sentinel && !rest) {
      reply.replaceText('');
      return t('core.manager.observe.silent');
    }
    if (last !== reply.outputText() || sentinel) reply.replaceText(rest);
    return undefined;
  }

  private async interrupt(live: Live, by?: string): Promise<void> {
    live.interrupting = true;
    if (by) live.stoppedBy = by; // ---- chatcore: shown on the interrupted card
    this.expireQuestions(live.rec.id);
    const selfEnds = await live.runner?.interrupt();
    if (!selfEnds) await this.endTurn(live, 'interrupted');
  }

  runnerOptsPublic(rec: SessionRec) {
    return this.runnerOpts(rec);
  }

  private runnerOpts(rec: SessionRec) {
    const env = scrubEnv(process.env);
    env.TGMUX_SESSION = rec.id;
    // Short-lived credentials only (turn token file / process token); the long-lived secret stays
    // out of the CLI's env unless `ipc.secretInEnv` asks for the old behaviour.
    if (this.cfg.ipc?.secretInEnv === true) env.TGMUX_SECRET = rec.secret;
    env.TGMUX_SOCK = paths.sock;
    env.TGMUX_BOT = botOf(rec.target);
    if (process.env.TGMUX_HOME) env.TGMUX_HOME = process.env.TGMUX_HOME;
    env.PATH = `${this.binDir}${path.delimiter}${env.PATH ?? ''}`;
    // /fork: until the forked CLI reports its own id, launch from the parent's id.
    const fork = rec.forkOf?.native && !rec.cliSessionId ? rec.forkOf.cliSessionId : undefined;
    const claudeFork = !!fork && isClaudeDriver(driverKind(this.cfg.agents[rec.agent]));
    // Per-session model (scheduled tasks with --model): agent option for most drivers, --model for Claude.
    const modelArgs = rec.model && isClaudeDriver(driverKind(this.cfg.agents[rec.agent])) ? ['--model', rec.model] : [];
    // Reasoning effort (scheduled task --reasoning-effort): Claude --effort; Codex reads agentOptions.reasoningEffort.
    if (rec.effort && isClaudeDriver(driverKind(this.cfg.agents[rec.agent]))) modelArgs.push('--effort', rec.effort);
    const baseArgs = [...this.cfg.extraArgs, ...modelArgs];
    // ---- sendmode: Claude gets tgmux's skills as a per-process plugin (no ~/.claude edits)
    const pluginDir = this.sendMode.send && isClaudeDriver(driverKind(this.cfg.agents[rec.agent])) ? this.claudePluginDir() : undefined;
    if (pluginDir && this.cfg.agents[rec.agent]?.driver === 'claude-stream') baseArgs.push('--plugin-dir', pluginDir);
    env.TGMUX_REPLY_MODE = this.sendMode.mode;
    // A login shell (/etc/profile) can rebuild PATH for Claude's Bash tool and drop tgmux's bin dir.
    // CLAUDE_ENV_FILE (documented, per process) is sourced before each Bash command and puts it back.
    if (isClaudeDriver(driverKind(this.cfg.agents[rec.agent]))) {
      const envFile = this.claudeEnvFile();
      if (envFile) env.CLAUDE_ENV_FILE = envFile;
    }
    // ---- extensions (src/plugins/, src/proxy/, src/decide/): per-session env, Claude flags, prompt, sandbox paths
    const ext = this.applyExtenders(rec, baseArgs, env);
    return {
      replyMode: this.sendMode.mode,
      pluginDir,
      // Thinking side channel (send mode): bot option cotEnabled: false reads nothing at all.
      cot: opt(this.cfg, botOf(rec.target), 'cotEnabled') !== false,
      command: this.cfg.agents[rec.agent]?.command ?? [],
      agentOptions: { ...(this.cfg.agents[rec.agent]?.options ?? {}), ...(rec.model ? { model: rec.model } : {}), ...(rec.effort ? { reasoningEffort: rec.effort } : {}) },
      cwd: rec.cwd,
      permissionMode: this.cfg.permissionMode,
      extraArgs: claudeFork ? [...baseArgs, '--fork-session'] : baseArgs,
      resumeId: rec.cliSessionId ?? (claudeFork ? fork : undefined),
      forkFrom: claudeFork ? undefined : fork,
      systemPrompt: [this.sendMode.systemPrompt(SYSTEM_PROMPT), this.chat?.systemExtra?.(rec), ...ext.systemExtra].filter(Boolean).join('\n\n'),
      env,
      sessionName: tmuxName(rec),
      sessionKey: rec.id,
      hookCommand: `${shq(process.execPath)} ${shq(path.join(this.binDir, '..', 'dist', 'cli.js'))} hook`,
      transcriptPath: rec.transcriptPath,
      resumeOffset: this.live.get(rec.id)?.resumeOffset,
      resumeTurnAt: this.live.get(rec.id)?.resumeTurnAt, // ---- runners
      sandbox: sessionSandbox(this.sandboxOf(rec), { ro: [...ext.sandboxRo, ...(pluginDir ? [pluginDir] : [])], attachments: this.attachmentsOf(rec) }),
      // Claude tmux: PermissionRequest hook -> Telegram buttons (agent option "permissionHook": false turns it off).
      permissionHook: (this.cfg.agents[rec.agent]?.options as any)?.permissionHook !== false,
    };
  }

  private sandboxOf(rec: SessionRec) {
    return this.cfg.agents[rec.agent]?.sandbox || (this.chat?.sandbox?.(rec) ? true : undefined);
  }

  /**
   * The real path of the working directory, fixed the first time: another session that can write
   * above it could put a link to somewhere else in its place.
   */
  private sandboxCwd(rec: SessionRec): string {
    const now = fs.realpathSync(rec.cwd);
    if (!rec.realCwd) this.store.update(rec, { realCwd: now });
    if (rec.realCwd !== now) throw new UserError(t('core.sandbox.cwdMoved', { cwd: rec.cwd, now }));
    return now;
  }

  /** A pane started without the sandbox, or by a version that showed it more, does not go on: start it again. */
  private dropOldSandbox(rec: SessionRec): void {
    if (process.platform !== 'linux' || !this.sandboxOf(rec) || !tmuxHasSession(tmuxName(rec))) return;
    const r = spawnSync('tmux', ['-L', TMUX_SOCKET, 'list-panes', '-s', '-t', `=${tmuxName(rec)}`, '-F', '#{pane_start_command}'], { encoding: 'utf8' });
    if (r.stdout?.includes(sandboxDir(rec.id))) return;
    log(`sandbox: restarting ${tmuxName(rec)}, started without this sandbox`);
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'kill-session', '-t', `=${tmuxName(rec)}`]);
  }

  /** Attachments of the session's chat (src/tg.ts saves them there). */
  private attachmentsOf(rec: SessionRec): string {
    const dir = path.join(paths.attachments, String(rec.target.chatId));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /** Would work that goes from this session or chat to `to` (or to `agent` there) leave a sandbox? */
  escapes(from: SessionRec | Target, to: Target, agent = this.agentFor(to)): boolean {
    const [t, a] = 'target' in from ? [from.target, from.agent] : [from, this.agentFor(from)];
    return runsSandboxed(this.cfg, a, botOf(t)) && !runsSandboxed(this.cfg, agent, botOf(to));
  }

  /**
   * A sandboxed CLI only sees its cwd and a few configured paths, but the daemon reads `--files`
   * with the user's full rights: refuse anything outside what the sandbox exposes (raw IPC skips
   * the client-side checks of `tgmux send`). The files are copied first, so that nobody inside
   * can swap one for a link after the check.
   */
  private stageSendFiles(rec: SessionRec, files: unknown): { files: string[]; done(): void } | undefined {
    if (!Array.isArray(files) || !files.length) return undefined;
    const sb = this.sandboxOf(rec);
    if (!sb) return undefined;
    const { roots, denied } = sandboxRoots({ sandbox: sessionSandbox(sb, { attachments: this.attachmentsOf(rec) }), cwd: this.sandboxCwd(rec), session: rec.id });
    const tmp = sandboxTmp(rec.id);
    // Its /tmp is a directory of ours.
    const onHost = (f: string) => (f.startsWith('/tmp/') && !roots.some((r) => f.startsWith(r + path.sep)) ? path.join(tmp, f.slice(5)) : f);
    return stageFiles(files.map((f) => ({ name: String(f), path: onHost(path.normalize(String(f))) })), roots, path.join(paths.home, 'sandbox', 'outbox'), MAX_UPLOAD, denied);
  }

  private ensureRunner(live: Live): Promise<Runner> {
    if (live.usageScreen) return live.usageScreen.then(() => this.ensureRunner(live));
    if (live.runner?.alive()) return Promise.resolve(live.runner);
    if (live.starting) return live.starting;
    live.starting = (async () => {
      const rec = live.rec;
      const gen = ++live.gen;
      live.background = undefined;
      // Questions asked by an earlier process of this session can no longer be answered.
      this.expireQuestions(rec.id);
      // Events from a runner replaced by /restart must not touch the new one.
      const raw = this.events(live);
      const ev = Object.fromEntries(
        Object.entries(raw).map(([k, fn]) => [k, (...a: unknown[]) => (live.gen === gen ? (fn as (...x: unknown[]) => void)(...a) : undefined)]),
      ) as unknown as RunnerEvents;
      if (this.sandboxOf(rec)) this.sandboxCwd(rec);
      this.dropOldSandbox(rec);
      const opts = this.runnerOpts(rec);
      // Per-turn credentials: tmux panes read the rotating token file; headless processes get a per-process token.
      if (isTmuxAgent(this.spec(rec))) {
        opts.env.TGMUX_TURN_FILE = this.creds.prepare(rec.id);
        // Process token in <turn dir>/session: hooks and read-only calls between turns (rotated per launch).
        this.creds.mintProcess(rec.id, true);
      } else opts.env.TGMUX_TURN_TOKEN = this.creds.mintProcess(rec.id);
      if (!this.sendMode.send) this.opencodeAskEnv(this.spec(rec), opts.env); // sendmode: no CLI plugins/hooks
      const runner = this.runnerFactory(this.spec(rec), opts, ev);
      live.stopping = false;
      await runner.start();
      live.runner = runner;
      // ---- events (src/events.ts)
      const adoptedFrom = (runner as { adoptedFrom?: string }).adoptedFrom;
      events.emit('session.start', { ...whereOf(rec, botOf(rec.target)), reason: adoptedFrom ? 'adopt' : opts.resumeId ? 'resume' : 'new', adoptedFrom });
      this.writeOwnership(live);
      return runner;
    })().finally(() => {
      live.starting = undefined;
    });
    return live.starting;
  }

  /** OpenCode TUI: load tgmux's ask plugin for this process only (src/runners/opencode-ask.ts). */
  private opencodeAskEnv(spec: AgentSpec, env: NodeJS.ProcessEnv): void {
    if (driverKind(spec) !== 'tui' || (spec.options as any)?.profile !== 'opencode' || (spec.options as any)?.askPlugin === false) return;
    try {
      const file = installOpencodeAskPlugin(process.execPath, [path.join(this.binDir, '..', 'dist', 'cli.js'), 'hook', 'ask-opencode']);
      const content = opencodeConfigContent(file, env.OPENCODE_CONFIG_CONTENT);
      if (content) env.OPENCODE_CONFIG_CONTENT = content;
      else warn('opencode ask plugin: OPENCODE_CONFIG_CONTENT is set and not a JSON object; questions stay in the terminal');
    } catch (e: any) {
      warn('opencode ask plugin', e?.message);
    }
  }

  /** Runner callbacks run in the session's chat locale (they fire outside any Telegram update). */
  private events(live: Live): RunnerEvents {
    const ev = this.eventsIn(live) as unknown as Record<string, unknown>;
    for (const [k, f] of Object.entries(ev)) {
      if (typeof f === 'function') ev[k] = (...a: unknown[]) => withLocale(this.localeFor(live.rec.target), () => (f as (...x: unknown[]) => unknown)(...a));
    }
    return ev as unknown as RunnerEvents;
  }

  private eventsIn(live: Live): RunnerEvents {
    return {
      title: (name) => this.onCliTitle(live, name),
      init: (cliSessionId, transcriptPath) => {
        const learned = cliSessionId !== live.rec.cliSessionId;
        if (learned || (transcriptPath && transcriptPath !== live.rec.transcriptPath)) {
          this.store.update(live.rec, { cliSessionId, ...(transcriptPath ? { transcriptPath } : {}) });
        }
        if (learned) this.writeOwnership(live);
      },
      usage: (u) => this.onUsage(live, u),
      // ---- adapters: botmux worker user_notify (e.g. a launch setting the CLI could not honour)
      notice: (m) => void this.tx.send(live.rec.target, escapeHtml(m)).catch(() => {}),
      // ---- runners: background subtasks still running after the main turn (status card header)
      background: (n) => {
        live.background = n;
        live.reply?.setBackground(n);
        if (live.lastReply !== live.reply) live.lastReply?.setBackground(n);
      },
      // ---- sendmode: runner text is never the reply; tools / thinking only feed an open card
      text: (d) => (this.sendMode.send ? this.sendMode.onText(live, d) : this.replyFor(live).text(d)),
      textBreak: () => (this.sendMode.send ? this.sendMode.onTextBreak(live) : live.reply?.breakText()),
      tool: (s, id) => (toolStarted(live.rec, s, id), this.sendMode.send ? live.reply?.running && live.reply.tool(s, id) : this.replyFor(live).tool(s, id)), // ---- events: toolStarted
      toolResult: (id, ok) => (toolFinished(live.rec, botOf(live.rec.target), id, ok), live.reply?.toolResult(id, ok)), // ---- events: tool.finished
      thinking: (d) => (this.sendMode.send ? live.reply?.running && live.reply.think(d) : this.replyFor(live).think(d)),
      turnEnd: (info) => {
        // A late turn-end (e.g. a Stop after the user already interrupted) has nothing to close.
        if (!live.busy && !live.reply) return;
        if (this.sendMode.send) {
          void this.sendMode.onRunnerTurnEnd(live, info.ok, info.error).then(
            (handled) => {
              if (!handled) this.finishRunnerTurn(live, info);
            },
            (e) => {
              warn('sendmode turn end', e?.message);
              this.finishRunnerTurn(live, info);
            },
          );
          return;
        }
        this.finishRunnerTurn(live, info);
      },
      permission: (req) => {
        void this.openAsk(
          live,
          t('core.manager.perm.title', { agent: escapeHtml(live.rec.agent) }),
          `<code>${escapeHtml(req.title)}</code>`,
          req.options.map((o, i) => ({ text: o.label, data: (t: string) => `pp:${t}:${i}` })),
          { requestId: req.id, options: req.options.map((o) => o.id), labels: req.options.map((o) => o.label) },
        );
      },
      ask: (req) => {
        // Answer only the process that asked: a /restart or fork in between bumps the generation.
        const gen = live.gen;
        void this.askUser(live.rec, req.questions).then(({ answers }) => {
          if (live.gen === gen) live.runner?.answerAsk?.(req.id, answers);
        });
      },
      prompt: (message) => {
        void (async () => {
          // A PermissionRequest hook may already be showing buttons for this dialog (Notification and
          // PermissionRequest fire together); give it a moment, then skip the screen-scrape fallback.
          await new Promise((r) => setTimeout(r, 1200));
          const covered = [...this.asks.values()].some((a) => a.sessionId === live.rec.id && a.resolve && Date.now() - (a.openedAt ?? 0) < 10 * 60_000);
          if (covered) return;
          const raw = (await live.runner?.capture?.(30).catch(() => '')) || '';
          // Drop divider lines; keep the question and its numbered options.
          const lines = raw.split('\n').filter((l) => l.trim() && !/^[\s─╌━═-]+$/.test(l));
          const options = lines
            .map((l) => l.match(/^\s*(?:❯\s*)?(\d)\.\s+(.+?)\s*$/))
            .filter((m): m is RegExpMatchArray => !!m)
            .slice(0, 6);
          // Menus without numbers (agy): Enter picks the highlighted row, so the button names it.
          const selected = lines.slice(-12).map((l) => l.match(/^\s*[>❯›]\s+(\S.*?)\s*$/)?.[1]).filter(Boolean).pop();
          const buttons = options.length
            ? options.map((m) => ({ text: `${m[1]}. ${m[2].slice(0, 28)}`, data: (t: string) => `tk:${t}:${m[1]}` }))
            : [{ text: selected ? t('core.manager.prompt.enterOption', { option: selected.slice(0, 40) }) : t('core.manager.prompt.enter'), data: (t: string) => `tk:${t}:enter` }];
          buttons.push({ text: t('core.manager.perm.esc'), data: (tok: string) => `tk:${tok}:esc` });
          // ---- chatcore: the dialog's own first line ("Bash command") is the title, not the
          // notification text; the option labels are kept for the result.
          const first = lines.findIndex((l) => /^\s*(?:❯\s*)?\d\.\s/.test(l));
          let head = first;
          while (head > 0 && !/^\s*[●⏺✻✳·*]\s/.test(lines[head - 1]) && first - head < 8) head--;
          const heading = first > 0 ? lines.slice(head, first).map((l) => l.trim()).find(Boolean) : undefined;
          await this.openAsk(
            live,
            t('core.manager.prompt.title', { agent: escapeHtml(live.rec.agent), message: escapeHtml(heading || message) }),
            `${t('core.manager.prompt.hint')}\n<pre>${escapeHtml(lines.slice(-14).join('\n').slice(-2500))}</pre>`,
            buttons,
            options.length ? { options: options.map((m) => m[1]), labels: options.map((m) => m[2]) } : undefined,
          );
        })().catch((e) => warn('prompt forward', e?.message));
      },
      exit: (code, detail) => {
        live.runner = undefined;
        if (!isTmuxAgent(this.cfg.agents[live.rec.agent])) this.creds.revokeProcess(live.rec.id);
        const expected = live.stopping || live.interrupting;
        // ---- events (src/events.ts): not for /close (closeSession emits) or daemon shutdown
        if (!live.stopping) events.emit('session.exit', { ...whereOf(live.rec, botOf(live.rec.target)), reason: code === 0 ? 'graceful' : `exit_code_${code ?? 'unknown'}`, code });
        if (live.busy) void this.endTurn(live, live.interrupting ? 'interrupted' : 'error', expected ? undefined : t('core.manager.exit.note', { code: code ?? '?' }));
        if (!expected) {
          warn(`cli exited for ${live.rec.id.slice(0, 8)}: ${code}`, (detail || '').slice(-500));
          if (isTmuxAgent(this.cfg.agents[live.rec.agent])) {
            void this.tx.send(live.rec.target, t('core.manager.exit.tmux')).catch(() => {});
          }
        }
      },
    };
  }

  private finishRunnerTurn(live: Live, info: { ok: boolean; error?: string; costUsd?: number }): void {
    const state = live.interrupting ? 'interrupted' : info.ok ? 'done' : 'error';
    const note = info.ok ? (info.costUsd ? t('core.manager.turn.cost', { cost: info.costUsd.toFixed(3) }) : undefined) : state === 'error' ? info.error : undefined;
    void this.endTurn(live, state, note);
  }

  // ---------------------------------------------------------------- extensions (src/plugins/, src/proxy/, src/decide/)

  private extenders: SessionExtender[] = [];

  /** Add per-session launch options (env, Claude flags, system prompt, sandbox read paths). */
  addSessionExtender(fn: SessionExtender): void {
    this.extenders.push(fn);
  }

  private applyExtenders(rec: SessionRec, baseArgs: string[], env: NodeJS.ProcessEnv): { systemExtra: string[]; sandboxRo: string[] } {
    const out = { systemExtra: [] as string[], sandboxRo: [] as string[] };
    const spec = this.cfg.agents[rec.agent];
    const claude = isClaudeDriver(driverKind(spec));
    const paneKeys = new Set((env.TGMUX_PANE_ENV ?? '').split(',').filter(Boolean));
    for (const fn of this.extenders) {
      try {
        const x = fn({ rec, bot: botOf(rec.target), agent: rec.agent, spec, claude });
        if (!x) continue;
        for (const [k, v] of Object.entries(x.env ?? {})) {
          env[k] = v;
          paneKeys.add(k);
        }
        if (claude && x.claudeArgs?.length) baseArgs.push(...x.claudeArgs);
        if (x.systemExtra) out.systemExtra.push(x.systemExtra);
        if (x.sandboxRo) out.sandboxRo.push(...x.sandboxRo);
      } catch (e: any) {
        warn('session extender', e?.message);
      }
    }
    if (paneKeys.size) env.TGMUX_PANE_ENV = [...paneKeys].join(',');
    return out;
  }

  /** Usage measured outside the CLI (model proxy): same ledger / budget / footer path as runner usage. */
  recordExternalUsage(sessionId: string, u: UsageDelta): boolean {
    const live = this.live.get(sessionId);
    if (!live) return false;
    this.onUsage(live, u);
    return true;
  }

  /** Why calls of this session should be refused for budget (at 100%, no override), or undefined. */
  budgetBlockFor(sessionId: string): string | undefined {
    const rec = this.store.get(sessionId);
    return rec ? this.budgetBlock(rec.target) : undefined;
  }

  /** Shell snippet for CLAUDE_ENV_FILE: tgmux's bin dir first on PATH. */
  private claudeEnvFile(): string | undefined {
    try {
      const file = path.join(paths.run, 'claude-env.sh');
      const body = `# written by tgmux: keep its bin dir on PATH for Claude's Bash tool\nexport PATH=${shq(this.binDir)}:"$PATH"\n`;
      if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== body) {
        fs.mkdirSync(paths.run, { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, body, { mode: 0o600 });
      }
      return file;
    } catch (e: any) {
      warn('claude env file', e?.message);
      return undefined;
    }
  }

  /** sendmode: tgmux's Claude plugin dir (skills), shared by the sessions of this TGMUX_HOME. */
  private claudePluginDir(): string | undefined {
    try {
      return ensureClaudePlugin(path.join(paths.home, 'plugins', 'claude'));
    } catch (e: any) {
      warn('sendmode plugin dir', e?.message);
      return undefined;
    }
  }

  // ---------------------------------------------------------------- chat features (package B, src/chatcmd/)

  private chat?: ChatManagerHooks;

  setChatHooks(h: ChatManagerHooks): void {
    this.chat = h;
  }

  /** Active session of a conversation. */
  sessionOf(target: Target): SessionRec | undefined {
    return this.store.activeFor(keyOf(target));
  }

  /** Is a turn running in this session? A send-mode turn whose final is out counts as done. */
  isBusy(sessionId: string): boolean {
    return this.turnRunning(this.live.get(sessionId));
  }

  /** Last user / CLI activity of a session (ms epoch; its creation time when never live). */
  lastActivity(sessionId: string): number {
    const l = this.live.get(sessionId);
    return l?.lastActive ?? this.store.get(sessionId)?.updatedAt ?? 0;
  }

  /** Is the CLI process of this session running? */
  isRunning(sessionId: string): boolean {
    return !!this.live.get(sessionId)?.runner?.alive();
  }

  /** Driver of a session's agent. */
  driverOf(rec: SessionRec): string | undefined {
    return driverKind(this.cfg.agents[rec.agent]);
  }

  /** Terminal keys into a tmux-backed session (control row, /keys). */
  async sendKeys(sessionId: string, keys: string[]): Promise<boolean> {
    const live = this.live.get(sessionId);
    if (!live?.runner?.sendKeys) return false;
    await live.runner.sendKeys(...keys);
    this.display.poke(live.rec);
    return true;
  }

  /** Type a line into the CLI as-is (its own slash commands: /model, /compact, /rewind, /btw). Starts the process when needed. */
  async sendRaw(sessionId: string, text: string): Promise<void> {
    const rec = this.store.get(sessionId);
    if (!rec || rec.status !== 'active') throw new UserError(t('core.manager.sessionClosed'));
    const live = this.liveOf(rec);
    await this.settle(live); // sendmode: let a delivered turn's CLI go idle first
    const runner = await this.ensureRunner(live);
    live.lastActive = Date.now();
    await runner.send(text);
  }

  /** Last lines of a tmux-backed session's screen. */
  async capture(sessionId: string, lines = 40): Promise<string> {
    return (await this.live.get(sessionId)?.runner?.capture?.(lines).catch(() => '')) || '';
  }

  /** Change model / effort of a session (persisted); `restart` relaunches the CLI with them (resuming its context). */
  async setModel(rec: SessionRec, p: { model?: string | null; effort?: string | null; pinned?: boolean }, restart: boolean): Promise<string | undefined> {
    const patch: Partial<SessionRec> = {};
    if (p.model !== undefined) patch.model = p.model ?? undefined;
    if (p.effort !== undefined) patch.effort = p.effort ?? undefined;
    if (p.pinned !== undefined) patch.modelPinned = p.pinned || undefined;
    this.store.update(rec, patch);
    if (!restart) return undefined;
    const live = this.live.get(rec.id);
    if (live) await this.settle(live); // sendmode: do not cut a delivered turn's tail
    if (!live?.runner && !(isTmuxAgent(this.cfg.agents[rec.agent]) && tmuxHasSession(tmuxName(rec)))) return undefined; // next launch picks it up
    return this.restart(rec.target);
  }

  /** Re-key an active session to another conversation (/relay): same process, replies go there from now on. */
  relaySession(rec: SessionRec, to: Target): void {
    const old = this.store.activeFor(keyOf(to));
    if (old && old.id !== rec.id) throw new UserError(t('core.manager.relay.busy'));
    this.store.rebind(rec, to);
    this.sendMode.forget(rec.id);
    audit('session.relay', { session: rec.id, chatId: to.chatId, threadId: to.threadId ?? 0 });
  }

  private status(target: Target): string {
    const rec = this.store.activeFor(keyOf(target));
    if (!rec) return t('core.manager.status.none', { agent: escapeHtml(this.prefAgent(keyOf(target))), cwd: escapeHtml(this.prefCwd(keyOf(target))) });
    const live = this.live.get(rec.id);
    const lines = [
      t('core.manager.status.session', { id: rec.id.slice(0, 8), title: rec.title ? t('core.manager.quotedTitle', { title: escapeHtml(rec.title) }) : '' }),
      t('core.manager.status.agent', { agent: escapeHtml(rec.agent) }),
      t('core.manager.status.dir', { cwd: escapeHtml(rec.cwd) }),
      t('core.manager.status.cli', { id: rec.cliSessionId ? rec.cliSessionId.slice(0, 8) : t('core.manager.status.notStarted') }),
      t('core.manager.status.process', { state: live?.runner?.alive() ? (live.busy ? t('core.manager.state.running') : t('core.manager.state.idle')) : t('core.manager.state.notStarted') }),
    ];
    if (rec.forkOf) lines.push(t('core.manager.status.forkOf', { id: rec.forkOf.sessionId.slice(0, 8) }));
    const u = usageLine(rec);
    if (u) lines.push(t('core.manager.status.usage', { usage: escapeHtml(u) }));
    if (isTmuxAgent(this.cfg.agents[rec.agent])) lines.push(t('core.manager.status.attach', { cmd: escapeHtml(tmuxAttach(rec)) }));
    return lines.join('\n');
  }
}

export class UserError extends Error {}

/** ---- chatcore: the CLI's own command to resume a session in a terminal (botmux cliResumeCommand), when it has one. */
export function resumeCommand(spec: AgentSpec | undefined, cliSessionId: string | undefined): string | undefined {
  if (!spec || !cliSessionId) return undefined;
  const bin = path.basename(spec.command?.[0] || '');
  if (isClaudeDriver(driverKind(spec))) return `${bin || 'claude'} --resume ${cliSessionId}`;
  if (driverKind(spec) === 'codex-tmux' || spec.driver === 'codex-app') return `${bin || 'codex'} resume ${cliSessionId}`;
  return undefined;
}

interface Questionnaire {
  tok: string;
  sessionId: string;
  target: Target;
  agent: string;
  questions: AskRequest['questions'];
  idx: number;
  answers: string[][];
  /** Multi-select: option indexes ticked so far. */
  selected: Set<number>;
  /** Waiting for a free-text message. */
  typing: boolean;
  messageId?: number;
  timer: NodeJS.Timeout;
  resolve: (r: { answers?: string[][]; timedOut?: boolean }) => void;
}

/** Questions from a hook are untrusted input: keep the shape and bound the sizes. */
function sanitizeQuestions(raw: unknown): AskRequest['questions'] {
  if (!Array.isArray(raw)) return [];
  const s = (v: unknown, max: number) => (typeof v === 'string' ? v : v == null ? '' : String(v)).slice(0, max);
  return raw.slice(0, 10).map((q: any) => ({
    question: s(q?.question, 4000),
    header: q?.header ? s(q.header, 200) : undefined,
    multiSelect: !!q?.multiSelect,
    allowOther: !!q?.allowOther,
    options: (Array.isArray(q?.options) ? q.options : []).slice(0, 20).map((o: any) => ({ label: s(o?.label, 200), description: o?.description ? s(o.description, 1000) : undefined })),
  }));
}

export interface SessionView {
  id: string;
  title?: string;
  agent: string;
  driver?: string;
  target: Target;
  cwd: string;
  status: 'busy' | 'idle' | 'stopped';
  createdAt: number;
  updatedAt: number;
  /** tmux-backed: has a web terminal / attach command. */
  tmux: boolean;
  attach?: string;
  usage?: UsageTotals;
  context?: { used: number; window?: number };
}

/** A closed session as the dashboard lists it. */
export interface ClosedSessionView {
  id: string;
  title?: string;
  agent: string;
  driver?: string;
  target: Target;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  closedAt: number;
  lastPrompt?: string;
  /** Has a CLI session id: resuming continues the CLI's context. */
  cliSession: boolean;
  /** Its agent still exists in the config. */
  resumable: boolean;
  /** Id of the session currently active in the same chat / topic (resuming closes it). */
  replaces?: string;
  usage?: UsageTotals;
}

/** Remote / headless agents (stream-json, app-server, ACP) talk a protocol and have no screen at all. */
function noScreenText(agent: string): string {
  return t('core.manager.noScreen', { agent });
}

function isTmuxAgent(spec: AgentSpec | undefined): boolean {
  const d = driverKind(spec);
  return d === 'claude-tmux' || d === 'codex-tmux' || d === 'tui';
}

export type RunnerLaunchOptions = ReturnType<Manager['runnerOptsPublic']>;

function makeRunner(spec: AgentSpec, opts: RunnerLaunchOptions, ev: RunnerEvents): Runner {
  // ---- adapters: botmux CLI adapters (src/adapters/) run every ported CLI in send mode, including
  // agents that still name the tmux driver the adapter replaced. Observe mode reads the transcript
  // with the tmux runners.
  if (spec.driver === 'adapter' && (!spec.cli || !hasCliAdapter(spec.cli))) throw new UserError(t('adapters.unknownCli', { cli: String(spec.cli) }));
  const cli = adapterCliFor(spec);
  if (opts.replyMode === 'send' && cli && hasCliAdapter(cli)) return new AdapterRunner({ ...opts, cli, agentEnv: spec.env }, ev);
  if (spec.driver === 'adapter') return makeRunner({ ...spec, driver: driverKind(spec)! }, opts, ev);
  // ---- sendmode: tmux agents without hooks / transcript / database readers
  if (opts.replyMode === 'send') {
    const r = sendModeRunner(spec, opts, ev);
    if (r) return r;
  }
  switch (spec.driver) {
    case 'claude-tmux':
      return new TmuxRunner(opts, ev);
    case 'codex-tmux':
      return new CodexTmuxRunner(opts, ev);
    case 'tui': {
      const profile = tuiProfile(typeof spec.options?.profile === 'string' ? spec.options.profile : undefined);
      if (typeof spec.options?.readyPattern === 'string') profile.readyPattern = new RegExp(spec.options.readyPattern, 'm');
      return new TuiRunner(opts, profile, ev);
    }
    case 'claude-stream':
      return new StreamRunner(opts, ev);
    case 'codex-app':
      return new CodexAppRunner(opts, ev);
    case 'acp':
      return new AcpRunner(opts, ev);
    default:
      throw new UserError(`unknown driver: ${(spec as AgentSpec).driver}`);
  }
}

/** sendmode: the agent's turn and screen live in a tmux TUI (as opposed to a protocol stream). */
function isScreenAgent(spec: AgentSpec | undefined): boolean {
  // codex-tmux: send mode types into the `codex --remote` TUI and ends turns on its screen (CodexSendRunner).
  const d = driverKind(spec);
  return d === 'claude-tmux' || d === 'tui' || d === 'codex-tmux';
}

function tmuxName(rec: SessionRec): string {
  return `tgmux-${rec.id.slice(0, 8)}`;
}

function tmuxAttach(rec: SessionRec): string {
  return `tmux -L ${TMUX_SOCKET} attach -t ${tmuxName(rec)}`;
}

export function isClaudeDriver(d: string | undefined): boolean {
  return d === 'claude-tmux' || d === 'claude-stream';
}

/** Drivers whose CLI can fork a conversation itself (Claude --fork-session, Codex thread/fork). */
function canForkNatively(spec: AgentSpec): boolean {
  const d = driverKind(spec);
  return isClaudeDriver(d) || d === 'codex-tmux' || d === 'codex-app';
}

function snippet(s: string | undefined, n: number): string {
  if (!s) return '';
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

function ago(ms: number): string {
  const m = Math.round((Date.now() - ms) / 60_000);
  if (m < 1) return t('core.manager.ago.now');
  if (m < 60) return t('core.manager.ago.min', { n: m });
  const h = Math.round(m / 60);
  if (h < 48) return t('core.manager.ago.hour', { n: h });
  return t('core.manager.ago.day', { n: Math.round(h / 24) });
}

/** "話題 123" / "主聊天": where a session lives. */
function whereText(tg: Target): string {
  return tg.threadId ? t('core.manager.where.topic', { id: tg.threadId }) : t('core.manager.where.main');
}

/** "輸入 120k · 輸出 8.1k · 上下文 45k/200k (23%)" from the session's cumulative totals. */
function usageLine(rec: SessionRec): string {
  const u = rec.usage;
  const parts: string[] = [];
  if (u && tokensOf(u) > 0) {
    parts.push(t('core.manager.usageLine.input', { n: fmtTokens(u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens) }), t('core.manager.usageLine.output', { n: fmtTokens(u.outputTokens) }));
    if (u.costUsd !== undefined) parts.push(`$${u.costUsd.toFixed(3)}`);
  }
  const c = footerText(undefined, rec.context);
  if (c) parts.push(c);
  return parts.join(' · ');
}

/** Telegram refuses to open a private chat the user never started (or blocked the bot). */
export function isDmRefused(e: unknown): boolean {
  const any = e as { error_code?: number; description?: string; message?: string } | undefined;
  const msg = `${any?.description ?? ''} ${any?.message ?? ''}`;
  return any?.error_code === 403 || /\b403\b|Forbidden|bot can't initiate conversation|chat not found|bot was blocked/i.test(msg);
}

/** t.me link to a forum topic of a supergroup (-100… ids); undefined elsewhere. */
function topicLink(t: Target): string | undefined {
  const id = String(t.chatId);
  if (!t.threadId || !id.startsWith('-100')) return undefined;
  return `https://t.me/c/${id.slice(4)}/${t.threadId}`;
}

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** /help text, in the current locale. */
export function help(): string {
  return t('core.help');
}
