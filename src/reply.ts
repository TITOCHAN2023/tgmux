import { chunkMarkdown, escapeHtml, mdToHtml } from './render.js';
import { isRunning, statusPanel, type Phase, type StatusModel, type ToolEntry } from './status.js';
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
  replyTo?: number;
  /** Show tool calls and thinking (/cot). Default true. */
  showTools?: boolean;
  /** Bot API 9.3 sendMessageDraft for the live body (private chats). */
  draft?: boolean;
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
  private startedAt = Date.now();
  private newTextBlock = true;
  private buttonsCleared = false;
  private draftId = 0;
  private draftFailed = false;
  private lastDraft = '';

  constructor(
    private tx: Transport,
    private target: Target,
    private opts: ReplyOpts,
  ) {
    this.typingTimer = setInterval(() => this.tx.typing(target).catch(() => {}), 4500);
    this.typingTimer.unref?.();
    this.tx.typing(target).catch(() => {});
    const tick = opts.tickMs ?? 5000;
    if (tick > 0) {
      this.tickTimer = setInterval(() => this.schedule(), tick);
      this.tickTimer.unref?.();
    }
    if (opts.draft && tx.draft) this.draftId = 1 + Math.floor(Math.random() * 2_000_000_000);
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
    this.tools.push({ s: line.replace(/\s+/g, ' ').slice(0, 200), id });
    if (this.tools.length > 500) this.tools.splice(0, this.tools.length - 500);
    this.setPhase('tool');
    this.schedule();
  }

  /** A tool finished. Without an id, the oldest unresolved tool is marked. */
  toolResult(id: string | undefined, ok: boolean): void {
    const t = id ? this.tools.find((x) => x.id === id) : this.tools.find((x) => x.ok === undefined);
    if (!t || t.ok !== undefined) return;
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
    this.endedAt = Date.now();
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
    return {
      phase: this.phase,
      agent: this.opts.agent,
      elapsedMs: (this.endedAt || Date.now()) - this.startedAt,
      tools: this.tools,
      showTools: this.opts.showTools !== false,
      thinking: this.thinking,
      note: this.note,
    };
  }

  /** Plain text of the reply so far (workflows pass it to the next step). */
  outputText(): string {
    return this.raw();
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
      return row.length ? [row] : undefined;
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
    const drafting = this.draftId && !this.draftFailed && this.running;
    const pages = drafting ? [] : bodies.slice(0, -1).map((b) => mdToHtml(b));
    if (drafting) lastHtml = '';
    const budget = TG_MAX - lastHtml.length - footer.length - 8;
    const panel = statusPanel(this.model(), budget);
    pages.push([panel, lastHtml, footer].filter(Boolean).join('\n\n'));
    return pages;
  }

  private async flush(): Promise<void> {
    this.lastFlush = Date.now();
    const pages = this.pages();
    const buttons = this.buttons();
    for (let i = 0; i < pages.length; i++) {
      const last = i === pages.length - 1;
      const body = pages[i];
      const b = last ? buttons : undefined;
      const plain = htmlToPlain(body);
      const sig = body + (b ? '#' + JSON.stringify(b) : '');
      if (this.rendered[i] === sig) continue;
      if (this.msgIds[i] === undefined) {
        this.msgIds[i] = await this.tx.send(this.target, body, { buttons: b, plain, replyTo: i === 0 ? this.opts.replyTo : undefined });
      } else {
        await this.tx.edit(this.target, this.msgIds[i], body, { buttons: b, plain });
      }
      this.rendered[i] = sig;
    }
    await this.flushDraft();
  }

  private async flushDraft(): Promise<void> {
    if (!this.draftId || this.draftFailed || !this.running || !this.tx.draft) return;
    const raw = this.raw();
    const bodies = raw ? splitBody(raw) : [''];
    const html = bodies[bodies.length - 1] ? mdToHtml(bodies[bodies.length - 1]) : '';
    if (html === this.lastDraft) return;
    try {
      await this.tx.draft(this.target, this.draftId, html);
      this.lastDraft = html;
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

function htmlToPlain(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}
