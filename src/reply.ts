import { chatBudget, type ChatBudget } from './chat-budget.js';
import { chunkMarkdown, escapeHtml, markdownImagePaths, mdToHtml } from './render.js';
import { isRichUnsupported, panelToRich, RICH_BODY_CHUNK, RICH_MAX, richSafeMarkdown, richState } from './rich.js';
import { fmtElapsed, isRunning, isStalled, STALL_MS, statusPanel, type Phase, type StatusModel, type ToolEntry } from './status.js';
import type { Target } from './store.js';
import type { Button, Transport } from './transport.js';
import { log, warn } from './log.js';
import { t, tDyn } from './i18n/index.js';
// ---- chatcore: failure card (botmux classification), long replies as answer.md
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { failureCauseKey, turnRetryOffer, type FailureInfo, type TurnRetryOffer } from './error-classify.js';

export type EndState = 'done' | 'error' | 'interrupted' | 'limited';

/** ---- chatcore: HTML mode, past this many pages the finished reply folds the rest and attaches answer.md. */
export const LONG_REPLY_PAGES = 3;

/** Telegram's message limit; HTML length is an upper bound of the parsed length. */
const TG_MAX = 4096;
/** Markdown chunk size; leaves room for the status panel in the last message. */
const BODY_CHUNK = 2800;
/** A chunk whose HTML grows past this (escaping) is split again. */
const BODY_HTML_MAX = 3600;

export interface ReplyOpts {
  intervalMs: number;
  /** Refresh of the elapsed time while nothing else changes. Default 5000; 0 = off. */
  tickMs?: number;
  /** Agent name shown in the header. */
  agent?: string;
  stopData?: string;
  /** 📸 / 🖥 buttons (tmux-backed sessions). */
  shotData?: string;
  termData?: string;
  /** 🔁 on the finished reply. */
  retryData?: string;
  /** 🔄 restart-the-CLI button, offered when the turn looks stalled. */
  restartData?: string;
  /** No output / tool event for this long = stalled. Default STALL_MS (2 min); 0 = never. */
  stallMs?: number;
  /** Clock (tests). */
  now?: () => number;
  replyTo?: number;
  /** Show tool calls and thinking (/cot). Default true. */
  showTools?: boolean;
  /**
   * Native streaming (private chats): while the turn runs, the whole reply (status header with
   * live elapsed time, tool steps, thinking, reply text) is a Telegram draft; the final message
   * is sent when the turn ends. Rich drafts (with `rich`) show thinking in a <tg-thinking> block.
   * Falls back per chat: rich draft → HTML draft → edited messages.
   */
  draft?: boolean;
  /** Bot API 10.1 rich messages; falls back to HTML when refused. */
  rich?: boolean;
  /** Native stop button on drafts (can_stop). Default true. */
  canStop?: boolean;
  /** Continue a turn that was in flight when the daemon restarted. */
  resume?: ReplySnapshot;
  /** Message ids / draft id changed (the manager persists them for restarts). */
  onState?: (s: ReplySnapshot) => void;
  /** Group send budget shared with screenshots (default: process-wide). */
  budget?: ChatBudget;
  /** Never posted (silent automated turn): nothing to persist or resume. */
  silent?: boolean;
  // ---- chatcore
  /** The CLI is still booting: the card opens as 「啟動中」 until started() or the first event. */
  starting?: boolean;
  /** Time zone for clock times on the card (limit reset). Default: host. */
  timeZone?: string;
  /** Local images the answer shows as ![alt](/path) are sent after it when this allows the file. */
  allowFile?: (file: string) => string | undefined;
}

/** ---- chatcore: what finish() can say about how the turn ended. */
export interface FinishOpts {
  repost?: boolean;
  /** A failed turn, classified (src/error-classify.ts): human reason in the header, raw error collapsed. */
  failure?: FailureInfo;
}

/** What survives a daemon restart: where the reply lives and when the turn started. */
export interface ReplySnapshot {
  startedAt: number;
  msgIds: number[];
  draftId?: number;
}

/** Native streaming level of a chat: rich draft, HTML draft, or edited messages. */
export type NativeLevel = 'rich' | 'html' | 'edit';
const LEVEL_ORDER: NativeLevel[] = ['rich', 'html', 'edit'];

/** Per-chat downgrade after Telegram refused a draft method there (logged once per chat). */
export const nativeFallback = new Map<string, NativeLevel>();

function chatKey(t: Target): string {
  return `${t.bot ?? ''}:${t.chatId}`;
}

/** A refusal that means "not here" (400 / 404, unknown method) rather than a transient failure. */
function isRefusal(e: any): boolean {
  const code = e?.error_code;
  return code === 400 || code === 404 || code === 403 || isRichUnsupported(e) || /method not found|not supported|unknown method/i.test(String(e?.description ?? e?.message ?? ''));
}

/** Re-send an unchanged draft this often: a draft is an ephemeral ~30 s preview. */
const DRAFT_KEEPALIVE_MS = 15_000;
/** Body tail shown in a draft (the full text arrives with the final message). */
const DRAFT_BODY = 3000;

/**
 * One streaming reply (one CLI turn). Owns one or more Telegram messages and
 * edits them in place, throttled, splitting at the 4096-char limit. The last
 * message carries the status panel (state, agent, elapsed, tools, thinking).
 */
export class ReplyStream {
  private texts: string[] = [];
  private tools: ToolEntry[] = [];
  private thinking = '';
  private newThinking = true;
  private phase: Phase = 'thinking';
  private beforeWait: Phase = 'thinking';
  private msgIds: number[] = [];
  private rendered: string[] = [];
  private note?: string;
  private endedAt = 0;
  private usageNote = '';
  private runtimeLive = '';
  private runtimeFinal = '';
  private forcedTools?: boolean;
  private background = 0;
  private chain: Promise<void> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private typingTimer?: NodeJS.Timeout;
  private tickTimer?: NodeJS.Timeout;
  private lastFlush = 0;
  private startedAt: number;
  private lastProgress: number;
  private newTextBlock = true;
  private buttonsCleared = false;
  private draftId = 0;
  private level: NativeLevel = 'edit';
  private lastDraft = '';
  private lastDraftAt = 0;
  private richFailed = false;
  private repostPending = false;
  private budget: ChatBudget;
  // ---- chatcore
  private failure?: FailureInfo;
  private retryOffer?: TurnRetryOffer;
  private retryTimer?: NodeJS.Timeout;
  private answerDocSent = false;
  private imagesSent = false;
  /** Finished without any buttons (botmux 「AI 判斷無需回覆」 card). */
  noButtons = false;

  constructor(
    private tx: Transport,
    private target: Target,
    private opts: ReplyOpts,
  ) {
    this.startedAt = this.lastProgress = this.now();
    this.budget = opts.budget ?? chatBudget;
    if (opts.starting) this.phase = 'starting'; // ---- chatcore
    if (opts.resume) {
      this.startedAt = opts.resume.startedAt;
      this.msgIds = [...opts.resume.msgIds];
    }
    this.typingTimer = setInterval(() => this.tx.typing(target).catch(() => {}), 4500);
    this.typingTimer.unref?.();
    this.tx.typing(target).catch(() => {});
    const tick = opts.tickMs ?? 5000;
    if (tick > 0) {
      // Elapsed-time refresh. In groups it is optional traffic and yields to the per-chat budget.
      this.tickTimer = setInterval(() => {
        if (this.native() || this.budget.allow(target.chatId)) this.schedule();
      }, tick);
      this.tickTimer.unref?.();
    }
    if (opts.draft) {
      const want: NativeLevel = opts.rich && tx.richDraft ? 'rich' : tx.draft ? 'html' : 'edit';
      const floor = nativeFallback.get(chatKey(target)) ?? 'rich';
      this.level = LEVEL_ORDER[Math.max(LEVEL_ORDER.indexOf(want), LEVEL_ORDER.indexOf(floor))];
      if (this.level !== 'edit') this.draftId = opts.resume?.draftId ?? 1 + Math.floor(Math.random() * 2_000_000_000);
    }
  }

  get isNull(): boolean {
    return !!this.opts.silent;
  }

  /** Where this reply lives (persisted for daemon restarts). */
  snapshot(): ReplySnapshot {
    return { startedAt: this.startedAt, msgIds: [...this.msgIds], ...(this.draftId ? { draftId: this.draftId } : {}) };
  }

  /** Draft id of the native stream (matches Update stopped_message_generation). */
  get nativeDraftId(): number | undefined {
    return this.native() ? this.draftId : undefined;
  }

  /** Streaming natively right now (the reply is a draft, not a message). */
  native(): boolean {
    return this.level !== 'edit' && this.running;
  }

  /** Streaming level in use (tests / status). */
  get streamLevel(): NativeLevel {
    return this.level;
  }

  private now(): number {
    return this.opts?.now ? this.opts.now() : Date.now();
  }

  /** Output, a tool event or thinking arrived: the turn is making progress. */
  private progress(): void {
    this.lastProgress = this.now();
  }

  get running(): boolean {
    return isRunning(this.phase);
  }

  /** Current state (for tests / status). */
  get state(): Phase {
    return this.phase;
  }

  /** Send the placeholder right away so the user sees the turn started. */
  begin(): Promise<void> {
    return this.enqueue();
  }

  /** ---- chatcore: the CLI is up (cold start over): 「啟動中」 → 「思考中」. */
  started(): void {
    if (this.phase !== 'starting') return;
    this.phase = 'thinking';
    this.progress();
    this.schedule();
  }

  text(delta: string): void {
    if (!delta || !this.running) return;
    this.progress();
    const i = this.texts.length - 1;
    if (i >= 0 && !this.newTextBlock) this.texts[i] += delta;
    else this.texts.push(delta);
    this.newTextBlock = false;
    this.newThinking = true;
    this.setPhase('writing');
    this.schedule();
  }

  /** sendmode: the agent's `tgmux send --response-kind final` becomes the whole body (progress text is dropped). */
  replaceText(md: string): void {
    if (!this.running) return;
    this.progress();
    this.texts = md ? [md] : [];
    this.newTextBlock = true;
    this.setPhase('writing');
  }

  /** sendmode: `tgmux send --buttons` rows shown above 🔁 / 📸 on the finished reply. */
  extraButtons?: Button[][];
  /** chat features: footer signature on the finished reply (footerSignature). */
  signature?: string;

  /** Next text starts a new paragraph (new assistant message / content block). */
  breakText(): void {
    this.newTextBlock = true;
  }

  /** Thinking delta (stream-json thinking_delta, transcript thinking block). */
  think(delta: string): void {
    if (!delta || !this.running) return;
    this.progress();
    if (this.newThinking) this.thinking = '';
    this.newThinking = false;
    this.thinking = (this.thinking + delta).slice(-4000);
    this.setPhase('thinking');
    this.schedule();
  }

  tool(line: string, id?: string): void {
    this.newTextBlock = true;
    this.newThinking = true;
    if (!this.running) return;
    this.progress();
    this.tools.push({ s: line.replace(/\s+/g, ' ').slice(0, 200), id });
    if (this.tools.length > 500) this.tools.splice(0, this.tools.length - 500);
    this.setPhase('tool');
    this.schedule();
  }

  /** A tool finished. Without an id, the oldest unresolved tool is marked. */
  toolResult(id: string | undefined, ok: boolean): void {
    const t = id ? this.tools.find((x) => x.id === id) : this.tools.find((x) => x.ok === undefined);
    if (!t || t.ok !== undefined) return;
    this.progress();
    t.ok = ok;
    if (this.phase === 'tool' && this.tools.every((x) => x.ok !== undefined)) this.setPhase('thinking');
    this.schedule();
  }

  /** The agent waits on the user (permission / question). */
  waiting(on: boolean): void {
    if (!this.running) return;
    if (on && this.phase !== 'waiting') {
      this.beforeWait = this.phase;
      this.phase = 'waiting';
    } else if (!on && this.phase === 'waiting') {
      this.phase = this.beforeWait;
      // Time spent waiting on the user is not a stall.
      this.progress();
    } else return;
    this.schedule();
  }

  private setPhase(p: Phase): void {
    if (this.phase === 'waiting') this.beforeWait = p === 'starting' ? 'thinking' : p;
    else this.phase = p;
  }

  /**
   * End the turn. `repost`: the reply's messages are re-sent below everything posted since
   * (live screenshots) and the old ones deleted, so the final answer is the last message.
   */
  async finish(state: EndState, note?: string, opts?: FinishOpts): Promise<void> {
    if (!this.running) return;
    if (opts?.repost && this.msgIds.length && this.tx.deleteMessage) this.repostPending = true;
    this.phase = state;
    this.endedAt = this.now();
    this.note = note;
    // ---- chatcore: a classified failure (botmux failure card): reason, retry offer, reset time
    const f = opts?.failure;
    if (f && state !== 'interrupted') {
      this.failure = f;
      this.phase = f.state === 'limited' ? 'limited' : 'error';
      this.retryOffer = turnRetryOffer(f);
      const reason = tDyn(failureCauseKey(f.code));
      const at = f.retryAtMs !== undefined ? this.clock(f.retryAtMs) : '';
      this.note = [reason, at ? t('turn.failure.retryAt', { at }) : f.state === 'limited' ? t('turn.failure.limitNoTime') : ''].filter(Boolean).join(' · ');
      if (f.state === 'limited' && f.retryAtMs !== undefined) {
        const wait = Math.max(0, f.retryAtMs - this.now());
        this.retryTimer = setTimeout(() => this.markRetryReady(), Math.min(wait, 2 ** 31 - 1));
        this.retryTimer.unref?.();
      }
    }
    this.stopTimers();
    await this.enqueue();
  }

  /** ---- chatcore: limit reset time reached: 限額已達 → 可重試 (the 🔁 appears). */
  markRetryReady(): void {
    if (this.phase !== 'limited') return;
    this.phase = 'retryReady';
    this.note = t('turn.failure.retryReadyNote');
    void this.enqueue();
  }

  /** Classified failure of the finished turn (tests / status). */
  get failureInfo(): FailureInfo | undefined {
    return this.failure;
  }

  private clock(ms: number): string {
    const tz = this.opts.timeZone;
    const o: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hour12: false, ...(tz ? { timeZone: tz } : {}) };
    if (ms - this.now() > 20 * 3_600_000) Object.assign(o, { month: '2-digit', day: '2-digit' });
    try {
      return new Intl.DateTimeFormat('en-GB', o).format(new Date(ms));
    } catch {
      return new Date(ms).toISOString().slice(11, 16);
    }
  }

  /**
   * Runtime identity (botmux status / reply card): `live` under the running header (model · effort ·
   * ctx % · dir (branch)), `final` at the start of the finished footer (context % is in the usage part).
   */
  setRuntime(live: string, final = live): void {
    if (live === this.runtimeLive && final === this.runtimeFinal) return;
    this.runtimeLive = live;
    this.runtimeFinal = final;
    if (this.running) this.schedule();
    else void this.enqueue();
  }

  /** `/cot show` / `/cot on|off` while the turn runs: show or hide the tool timeline and thinking now. */
  setShowTools(on: boolean): void {
    if (this.forcedTools === on) return;
    this.forcedTools = on;
    if (this.running) this.schedule();
  }

  private get showTools(): boolean {
    return this.forcedTools ?? this.opts.showTools !== false;
  }

  /** Token / context usage shown in the final footer. May arrive after finish(); then the footer is edited once more. */
  setUsage(text: string): void {
    if (text === this.usageNote) return;
    this.usageNote = text;
    if (!this.running) void this.enqueue();
  }

  /**
   * Background subtasks still running (runner `background` event). Shown once the main turn is done
   * (「主回合已結束 · 後台子任務運行中（N）」); a finished card is edited when the count changes.
   */
  setBackground(n: number): void {
    const v = Math.max(0, Math.floor(n) || 0);
    if (v === this.background) return;
    this.background = v;
    if (!this.running && this.phase === 'done') void this.enqueue();
  }

  /** Background subtasks known to run (tests / status). */
  get backgroundTasks(): number {
    return this.background;
  }

  /** Drop the buttons of a finished reply (a newer reply took over). */
  clearButtons(): void {
    if (this.running || this.buttonsCleared) return;
    this.buttonsCleared = true;
    void this.enqueue();
  }

  /** Stop timers without touching the messages (daemon shutdown). */
  dispose(): void {
    this.stopTimers();
    clearTimeout(this.retryTimer); // ---- chatcore
  }

  /** Daemon shutdown: push the current state out (pending throttled edit), then stop the timers. */
  async settle(): Promise<void> {
    this.stopTimers();
    if (this.running) await this.enqueue();
    else await this.chain;
  }

  private stopTimers(): void {
    clearInterval(this.typingTimer);
    clearInterval(this.tickTimer);
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Visible for tests. */
  model(): StatusModel {
    const stall = this.opts.stallMs ?? STALL_MS;
    const idle = this.now() - this.lastProgress;
    return {
      phase: this.phase,
      agent: this.opts.agent,
      elapsedMs: (this.endedAt || this.now()) - this.startedAt,
      tools: this.tools,
      showTools: this.showTools,
      thinking: this.thinking,
      note: this.note,
      ...(this.runtimeLive ? { runtime: this.runtimeLive } : {}),
      ...(this.background ? { background: this.background } : {}),
      ...(this.failure?.raw ? { detail: `<blockquote expandable>${escapeHtml(this.failure.raw.slice(0, 1500))}</blockquote>` } : {}), // ---- chatcore
      ...(stall > 0 && this.running && idle >= stall ? { stalledMs: Math.max(idle, STALL_MS), stallHint: this.stallHint() } : {}),
    };
  }

  /** The last text block (the agent's last message of the turn). */
  lastText(): string {
    for (let i = this.texts.length - 1; i >= 0; i--) {
      const v = this.texts[i].replace(/^\n+/, '').replace(/\s+$/, '');
      if (v) return v;
    }
    return '';
  }

  /** Plain text of the reply so far (workflows pass it to the next step). */
  outputText(): string {
    return this.raw();
  }

  /** Suggestions under a stalled header, naming only the buttons this reply has. */
  private stallHint(): string {
    const o = this.opts;
    const tips: string[] = [];
    if (this.native()) {
      // A draft has no buttons: name the commands instead.
      if (o.shotData) tips.push(t('core.reply.tip.cmdShot'));
      if (o.restartData) tips.push(t('core.reply.tip.cmdRestart'));
      tips.push(t('core.reply.tip.cmdStop'));
      return t('core.reply.tip.try', { tips: tips.join(t('core.reply.tip.sep')) });
    }
    if (o.shotData) tips.push(t('core.reply.tip.shot'));
    if (o.termData) tips.push(t('core.reply.tip.term'));
    if (o.restartData) tips.push(t('core.reply.tip.restart'));
    if (o.stopData) tips.push(t('core.reply.tip.stop'));
    return tips.length ? t('core.reply.tip.try', { tips: tips.join(t('core.reply.tip.sep')) }) : '';
  }

  /** Stalled right now (tests / status). */
  get stalled(): boolean {
    return isStalled(this.model());
  }

  private raw(): string {
    return this.texts
      .map((t) => t.replace(/^\n+/, '').replace(/\s+$/, ''))
      .filter(Boolean)
      .join('\n\n');
  }

  private schedule(): void {
    if (this.timer || !this.running) return;
    const wait = Math.max(0, this.opts.intervalMs - (Date.now() - this.lastFlush));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.enqueue();
    }, wait);
  }

  private enqueue(): Promise<void> {
    this.chain = this.chain.then(() => this.flush()).catch((e) => warn('reply flush', e?.message || e));
    return this.chain;
  }

  private buttons(): Button[][] | undefined {
    const o = this.opts;
    if (this.running) {
      const row: Button[] = [];
      if (o.stopData) row.push({ text: t('core.reply.btn.stop'), data: o.stopData });
      if (o.shotData) row.push({ text: t('core.reply.btn.shot'), data: o.shotData });
      if (o.termData) row.push({ text: t('core.reply.btn.term'), data: o.termData });
      const rows = row.length ? [row] : [];
      if (o.restartData && isStalled(this.model())) rows.push([{ text: t('core.reply.btn.restart'), data: o.restartData }]);
      return rows.length ? rows : undefined;
    }
    if (this.buttonsCleared || this.noButtons) return this.extraButtons?.length ? this.extraButtons : undefined;
    const row: Button[] = [];
    // ---- chatcore: no 🔁 while a limit holds, nor when re-sending cannot help (auth, invalid request)
    const retry = this.phase === 'limited' ? false : this.phase === 'error' && this.failure ? this.retryOffer !== 'none' : true;
    if (o.retryData && retry) row.push({ text: t('core.reply.btn.retry'), data: o.retryData });
    if (o.shotData) row.push({ text: t('core.reply.btn.shot'), data: o.shotData });
    const rows = [...(this.extraButtons ?? []), ...(row.length ? [row] : [])];
    return rows.length ? rows : undefined;
  }

  private footer(): string {
    if (this.running) return '';
    const parts = [this.runtimeFinal, this.usageNote, this.signature].filter(Boolean);
    return parts.length ? `<i>${escapeHtml(parts.join(' · '))}</i>` : '';
  }

  /** Message HTML for the current state (exposed for tests). */
  pages(): string[] {
    const raw = this.raw();
    const bodies = raw ? splitBody(raw) : [''];
    if (!this.running && bodies.length > LONG_REPLY_PAGES) return this.longPages(bodies); // ---- chatcore
    const footer = this.footer();
    const lastBody = bodies[bodies.length - 1];
    const lastHtml = lastBody ? mdToHtml(lastBody) : this.running ? '' : t('core.reply.noTextHtml');
    const pages = bodies.slice(0, -1).map((b) => mdToHtml(b));
    const budget = TG_MAX - lastHtml.length - footer.length - 8;
    const panel = statusPanel(this.model(), budget);
    pages.push([panel, lastHtml, footer].filter(Boolean).join('\n\n'));
    return pages;
  }

  /**
   * ---- chatcore: a finished reply longer than LONG_REPLY_PAGES (botmux: over the card limit the answer
   * becomes a Markdown attachment): page 1 as usual, the rest folded into an expandable quote on the
   * last message (as much as fits), and the whole answer as answer.md (sent once, replying to it).
   */
  private longPages(bodies: string[]): string[] {
    const footer = this.footer();
    const panel = statusPanel(this.model(), 1200);
    const note = `<i>${escapeHtml(t('turn.long.note', { pages: bodies.length }))}</i>`;
    const room = TG_MAX - panel.length - footer.length - note.length - 80;
    const rest = bodies.slice(1).join('\n\n');
    // Cut on the escaped length (entities make HTML longer than the text), at a word boundary.
    let html = escapeHtml(rest);
    if (html.length > room) {
      let cut = Math.max(0, room - 1);
      for (;;) {
        html = escapeHtml(rest.slice(0, cut).replace(/\s+\S*$/, '')) + '…';
        if (html.length <= room || cut <= 0) break;
        cut = Math.floor((cut * room) / html.length) - 1;
      }
    }
    const quote = `<blockquote expandable>${html}</blockquote>`;
    return [mdToHtml(bodies[0]), [panel, quote, note, footer].filter(Boolean).join('\n\n')];
  }

  /** ---- chatcore: the long answer as answer.md, replying to the reply's last message. */
  private async sendAnswerDoc(): Promise<void> {
    if (this.answerDocSent || this.running || this.rich || !this.msgIds.length) return;
    const raw = this.raw();
    if (!raw || splitBody(raw).length <= LONG_REPLY_PAGES) return;
    this.answerDocSent = true;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-answer-'));
    const file = path.join(dir, 'answer.md');
    try {
      fs.writeFileSync(file, raw + '\n', { mode: 0o600 });
      await this.tx.sendFile(this.target, file, undefined, { replyTo: this.msgIds[this.msgIds.length - 1] });
    } catch (e: any) {
      warn('send answer.md', e?.description || e?.message || e);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** ---- chatcore: local images of the answer (![alt](/path)) as photos replying to it; several as an album. */
  private async sendImages(): Promise<void> {
    if (this.imagesSent || this.running || !this.opts.allowFile || !this.msgIds.length) return;
    this.imagesSent = true;
    const files = markdownImagePaths(this.raw()).slice(0, 20).flatMap((f) => this.opts.allowFile!(f) ?? []);
    await sendReplyFiles(this.tx, this.target, files, this.msgIds[this.msgIds.length - 1]).catch((e) => warn('send answer images', e?.description || e?.message || e));
  }

  /** Rich messages in use for this reply (asked for, supported by the transport, not refused). */
  get rich(): boolean {
    return !!this.opts.rich && !richState.unsupported && !this.richFailed;
  }

  /** Rich Markdown pages (streamMode "rich"): bigger pages, the agent's Markdown rendered natively. */
  richPages(): string[] {
    const raw = this.raw();
    const bodies = raw ? chunkMarkdown(raw, RICH_BODY_CHUNK).map(richSafeMarkdown) : [''];
    const footer = this.footer();
    const pages = bodies.slice(0, -1);
    let last = bodies[bodies.length - 1];
    if (!last && !this.running) last = t('core.reply.noTextMd');
    const budget = Math.max(500, RICH_MAX - last.length - footer.length - 200);
    const panel = panelToRich(statusPanel(this.model(), Math.min(budget, 6000)));
    pages.push([panel, last, footer ? panelToRich(footer) : ''].filter(Boolean).join('\n\n'));
    return pages;
  }

  private async flush(): Promise<void> {
    this.lastFlush = Date.now();
    if (this.native() && (await this.flushNative())) return;
    if (this.rich) {
      try {
        await this.flushPages(true);
      } catch (e: any) {
        // Refused (old server, unsupported chat, content it cannot parse): HTML from here on.
        warn('rich message failed, using HTML', e?.description || e?.message || e);
        this.richFailed = true;
        this.rendered = [];
        await this.flushPages(false);
      }
    } else await this.flushPages(false);
  }

  private async flushPages(rich: boolean): Promise<void> {
    const pages = rich ? this.richPages() : this.pages();
    const buttons = this.buttons();
    let stale: number[] = [];
    if (this.repostPending) {
      // Final answer below the live screenshot: send it again, then delete the old messages.
      this.repostPending = false;
      stale = this.msgIds;
      this.msgIds = [];
      this.rendered = [];
    } else if (!this.running && this.msgIds.length > pages.length && this.tx.deleteMessage) {
      // Leftovers of a reply rebuilt after a restart.
      stale = this.msgIds.splice(pages.length);
      this.rendered.splice(pages.length);
    }
    let changed = false;
    for (let i = 0; i < pages.length; i++) {
      const last = i === pages.length - 1;
      const body = pages[i];
      const b = last ? buttons : undefined;
      const sig = (rich ? 'R' : 'H') + body + (b ? '#' + JSON.stringify(b) : '');
      if (this.rendered[i] === sig) continue;
      const plain = rich ? richToPlain(body) : htmlToPlain(body);
      const extra = rich ? { rich: true } : {};
      if (this.msgIds[i] === undefined) {
        this.msgIds[i] = await this.tx.send(this.target, body, { buttons: b, plain, replyTo: i === 0 ? this.opts.replyTo : undefined, ...extra });
        changed = true;
      } else {
        await this.tx.edit(this.target, this.msgIds[i], body, { buttons: b, plain, ...extra });
      }
      this.budget.note(this.target.chatId);
      this.rendered[i] = sig;
    }
    for (const id of stale) await this.tx.deleteMessage?.(this.target, id).catch((e) => warn('delete old reply message', e?.description || e?.message || e));
    if (changed || stale.length) this.opts.onState?.(this.snapshot());
    if (!rich && !this.running) await this.sendAnswerDoc(); // ---- chatcore
    if (!this.running) await this.sendImages(); // ---- chatcore
  }

  /** Native draft content: status header, tool steps, thinking and the tail of the reply text. */
  draftContent(): string {
    const m = this.model();
    const raw = this.raw();
    if (this.level === 'rich') {
      const bodies = raw ? chunkMarkdown(raw, DRAFT_BODY) : [''];
      const body = richSafeMarkdown(bodies[bodies.length - 1]);
      const panel = panelToRich(statusPanel({ ...m, thinking: '' }, 3000));
      // The <tg-thinking> block: the CoT read passively from the CLI (tail), kept while the answer
      // streams in; without any yet, a placeholder with a seconds counter that keeps ticking even when
      // the side channel is silent (the tick timer re-renders the draft).
      let think = '';
      const th = m.showTools ? (this.thinking ?? '').replace(/\s+/g, ' ').trim() : '';
      if (th) think = `<tg-thinking>${escapeHtml(th.length > 400 ? '…' + th.slice(-399) : th)}</tg-thinking>`;
      else if (this.phase === 'thinking' || this.phase === 'tool') think = `<tg-thinking>${escapeHtml(t('core.reply.thinkingFor', { elapsed: fmtElapsed(m.elapsedMs) }))}</tg-thinking>`;
      return [panel, think && panelToRich(think), body].filter(Boolean).join('\n\n');
    }
    const bodies = raw ? splitBody(raw, DRAFT_BODY) : [''];
    const last = bodies[bodies.length - 1];
    const lastHtml = last ? mdToHtml(last) : '';
    const panel = statusPanel(m, TG_MAX - lastHtml.length - 8);
    return [panel, lastHtml].filter(Boolean).join('\n\n');
  }

  /** Send the draft. false = drafts are refused in this chat; the caller falls back to messages. */
  private async flushNative(): Promise<boolean> {
    const content = this.draftContent();
    if (content === this.lastDraft && Date.now() - this.lastDraftAt < DRAFT_KEEPALIVE_MS) return true;
    const dopts = { canStop: this.opts.canStop !== false, keepOnStop: true };
    try {
      if (this.level === 'rich') await this.tx.richDraft!(this.target, this.draftId, content, dopts);
      else await this.tx.draft!(this.target, this.draftId, content, dopts);
      this.lastDraft = content;
      this.lastDraftAt = Date.now();
      return true;
    } catch (e: any) {
      if (!isRefusal(e)) {
        // Transient (network, flood wait beyond auto-retry): try again on the next flush.
        warn('draft failed', e?.description || e?.message || e);
        return true;
      }
      const next = LEVEL_ORDER[LEVEL_ORDER.indexOf(this.level) + 1] ?? 'edit';
      const down: NativeLevel = next === 'html' && !this.tx.draft ? 'edit' : next;
      const key = chatKey(this.target);
      if (nativeFallback.get(key) !== down) {
        nativeFallback.set(key, down);
        log(`native streaming: ${this.level} draft refused in chat ${this.target.chatId} (${e?.description || e?.message || e}); using ${down === 'edit' ? 'message edits' : 'HTML drafts'} there`);
      }
      this.level = down;
      this.lastDraft = '';
      if (down !== 'edit') return this.flushNative();
      this.draftId = 0;
      this.opts.onState?.(this.snapshot());
      return false;
    }
  }
}

/**
 * ---- chatcore: files that belong to a reply, replying to it (botmux embeds a final's images in its card):
 * photos as albums of up to 10 (one photo alone), other files as documents.
 */
export async function sendReplyFiles(tx: Transport, target: Target, files: string[], replyTo: number | undefined, captionHtml?: string): Promise<void> {
  const isImage = (f: string) => /\.(png|jpe?g|webp)$/i.test(f) && safeSize(f) < 10 * 1024 * 1024;
  const images = files.filter(isImage);
  const docs = files.filter((f) => !isImage(f));
  let caption = captionHtml;
  const take = () => {
    const c = caption;
    caption = undefined;
    return c;
  };
  for (let i = 0; i < images.length; i += 10) {
    const group = images.slice(i, i + 10);
    if (group.length >= 2 && tx.sendMediaGroup) {
      const c = take();
      await tx.sendMediaGroup(target, group, { replyTo, ...(c ? { caption: c } : {}) });
    } else
      for (const f of group) {
        const c = take();
        await tx.sendFile(target, f, c, { replyTo, ...(c ? { html: true } : {}) });
      }
  }
  for (const f of docs) {
    const c = take();
    await tx.sendFile(target, f, c, { replyTo, ...(c ? { html: true } : {}) });
  }
}

function safeSize(f: string): number {
  try {
    return fs.statSync(f).size;
  } catch {
    return Infinity;
  }
}

/** Split markdown so every chunk's HTML fits comfortably in one message. */
export function splitBody(md: string, max = BODY_CHUNK): string[] {
  const out: string[] = [];
  for (const c of chunkMarkdown(md, max)) {
    if (mdToHtml(c).length > BODY_HTML_MAX && max > 400) out.push(...splitBody(c, Math.floor(max / 2)));
    else out.push(c);
  }
  return out;
}

/** Rich Markdown page → plain text (history / trigger observers read `plain`). */
function richToPlain(md: string): string {
  return htmlToPlain(md.replace(/<br\s*\/?>/gi, '\n')).replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)));
}

function htmlToPlain(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}
