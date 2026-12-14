import { chunkMarkdown, escapeHtml, mdToHtml } from './render.js';
import { panelToRich, RICH_BODY_CHUNK, RICH_MAX, richSafeMarkdown, richState } from './rich.js';
import { isRunning, isStalled, STALL_MS, statusPanel, type Phase, type StatusModel, type ToolEntry } from './status.js';
import type { Target } from './store.js';
import type { Button, Transport } from './transport.js';
import { warn } from './log.js';

export type EndState = 'done' | 'error' | 'interrupted';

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
  /** Bot API 9.3 sendMessageDraft for the live body (private chats). */
  draft?: boolean;
  /** Bot API 10.1 rich messages (streamMode "rich"); falls back to HTML when refused. */
  rich?: boolean;
}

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
  private draftFailed = false;
  private lastDraft = '';
  private richFailed = false;

  constructor(
    private tx: Transport,
    private target: Target,
    private opts: ReplyOpts,
  ) {
    this.startedAt = this.lastProgress = this.now();
    this.typingTimer = setInterval(() => this.tx.typing(target).catch(() => {}), 4500);
    this.typingTimer.unref?.();
    this.tx.typing(target).catch(() => {});
    const tick = opts.tickMs ?? 5000;
    if (tick > 0) {
      this.tickTimer = setInterval(() => this.schedule(), tick);
      this.tickTimer.unref?.();
    }
    if (opts.draft && (tx.draft || (opts.rich && tx.richDraft))) this.draftId = 1 + Math.floor(Math.random() * 2_000_000_000);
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
    if (this.phase === 'waiting') this.beforeWait = p;
    else this.phase = p;
  }

  async finish(state: EndState, note?: string): Promise<void> {
    if (!this.running) return;
    this.phase = state;
    this.endedAt = this.now();
    this.note = note;
    this.stopTimers();
    await this.enqueue();
  }

  /** Token / context usage shown in the final footer. May arrive after finish(); then the footer is edited once more. */
  setUsage(text: string): void {
    if (text === this.usageNote) return;
    this.usageNote = text;
    if (!this.running) void this.enqueue();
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
      showTools: this.opts.showTools !== false,
      thinking: this.thinking,
      note: this.note,
      ...(stall > 0 && this.running && idle >= stall ? { stalledMs: Math.max(idle, STALL_MS), stallHint: this.stallHint() } : {}),
    };
  }

  /** Plain text of the reply so far (workflows pass it to the next step). */
  outputText(): string {
    return this.raw();
  }

  /** Suggestions under a stalled header, naming only the buttons this reply has. */
  private stallHint(): string {
    const o = this.opts;
    const tips: string[] = [];
    if (o.shotData) tips.push('📸 看目前畫面（可能卡在確認提示）');
    if (o.termData) tips.push('🖥 開終端處理');
    if (o.restartData) tips.push('🔄 重啟 CLI（保留上下文）');
    if (o.stopData) tips.push('⏹ 停止後再 🔁 重試');
    return tips.length ? `可以試試：${tips.join('、')}。` : '';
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
      if (o.stopData) row.push({ text: '⏹ 停止', data: o.stopData });
      if (o.shotData) row.push({ text: '📸 截圖', data: o.shotData });
      if (o.termData) row.push({ text: '🖥 終端', data: o.termData });
      const rows = row.length ? [row] : [];
      if (o.restartData && isStalled(this.model())) rows.push([{ text: '🔄 重啟 CLI', data: o.restartData }]);
      return rows.length ? rows : undefined;
    }
    if (this.buttonsCleared) return undefined;
    const row: Button[] = [];
    if (o.retryData) row.push({ text: '🔁 重試', data: o.retryData });
    if (o.shotData) row.push({ text: '📸 截圖', data: o.shotData });
    return row.length ? [row] : undefined;
  }

  private footer(): string {
    if (this.running || !this.usageNote) return '';
    return `<i>${escapeHtml(this.usageNote)}</i>`;
  }

  /** Message HTML for the current state (exposed for tests). */
  pages(): string[] {
    const raw = this.raw();
    const bodies = raw ? splitBody(raw) : [''];
    const footer = this.footer();
    const lastBody = bodies[bodies.length - 1];
    let lastHtml = lastBody ? mdToHtml(lastBody) : this.running ? '' : '<i>（沒有文字輸出）</i>';
    // Draft mode streams the body through sendMessageDraft; the message keeps only the status.
    const drafting = this.drafting();
    const pages = drafting ? [] : bodies.slice(0, -1).map((b) => mdToHtml(b));
    if (drafting) lastHtml = '';
    const budget = TG_MAX - lastHtml.length - footer.length - 8;
    const panel = statusPanel(this.model(), budget);
    pages.push([panel, lastHtml, footer].filter(Boolean).join('\n\n'));
    return pages;
  }

  /** Rich messages in use for this reply (asked for, supported by the transport, not refused). */
  get rich(): boolean {
    return !!this.opts.rich && !richState.unsupported && !this.richFailed;
  }

  private drafting(): boolean {
    return !!this.draftId && !this.draftFailed && this.running && !!(this.rich ? this.tx.richDraft : this.tx.draft);
  }

  /** Rich Markdown pages (streamMode "rich"): bigger pages, the agent's Markdown rendered natively. */
  richPages(): string[] {
    const raw = this.raw();
    const bodies = raw ? chunkMarkdown(raw, RICH_BODY_CHUNK).map(richSafeMarkdown) : [''];
    const footer = this.footer();
    const drafting = this.drafting();
    const pages = drafting ? [] : bodies.slice(0, -1);
    let last = drafting ? '' : bodies[bodies.length - 1];
    if (!last && !this.running) last = '*（沒有文字輸出）*';
    const budget = Math.max(500, RICH_MAX - last.length - footer.length - 200);
    const panel = panelToRich(statusPanel(this.model(), Math.min(budget, 6000)));
    pages.push([panel, last, footer ? panelToRich(footer) : ''].filter(Boolean).join('\n\n'));
    return pages;
  }

  private async flush(): Promise<void> {
    this.lastFlush = Date.now();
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
    await this.flushDraft();
  }

  private async flushPages(rich: boolean): Promise<void> {
    const pages = rich ? this.richPages() : this.pages();
    const buttons = this.buttons();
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
      } else {
        await this.tx.edit(this.target, this.msgIds[i], body, { buttons: b, plain, ...extra });
      }
      this.rendered[i] = sig;
    }
  }

  private async flushDraft(): Promise<void> {
    if (!this.drafting()) return;
    const raw = this.raw();
    const rich = this.rich;
    let content: string;
    if (rich) {
      const bodies = raw ? chunkMarkdown(raw, RICH_BODY_CHUNK) : [''];
      content = richSafeMarkdown(bodies[bodies.length - 1]);
    } else {
      const bodies = raw ? splitBody(raw) : [''];
      content = bodies[bodies.length - 1] ? mdToHtml(bodies[bodies.length - 1]) : '';
    }
    if (content === this.lastDraft) return;
    try {
      if (rich) {
        if (content) await this.tx.richDraft!(this.target, this.draftId, content);
      } else await this.tx.draft!(this.target, this.draftId, content);
      this.lastDraft = content;
    } catch (e: any) {
      // Not supported here (group chat, old server): fall back to editing messages.
      warn('sendMessageDraft failed, using edits', e?.message || e);
      this.draftFailed = true;
      this.schedule();
    }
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
