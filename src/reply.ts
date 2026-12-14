import { chunkMarkdown, escapeHtml, mdToHtml, stripMarkers, TOOL_MARK } from './render.js';
import type { Target } from './store.js';
import type { Button, Transport } from './transport.js';
import { warn } from './log.js';

type Item = { kind: 'text' | 'tool'; s: string };
export type EndState = 'done' | 'error' | 'interrupted';

/**
 * One streaming reply (one CLI turn). Owns one or more Telegram messages and
 * edits them in place, throttled, splitting at the 4096-char limit.
 */
export class ReplyStream {
  private items: Item[] = [];
  private msgIds: number[] = [];
  private rendered: string[] = [];
  private state: 'running' | EndState = 'running';
  private footer = '';
  private endNote?: string;
  private endSecs = 0;
  private usageNote = '';
  private chain: Promise<void> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private typingTimer?: NodeJS.Timeout;
  private lastFlush = 0;
  private startedAt = Date.now();
  private newTextBlock = true;

  constructor(
    private tx: Transport,
    private target: Target,
    private opts: { intervalMs: number; stopData?: string; replyTo?: number; /** Show tool-call lines (/cot). Default true. */ showTools?: boolean },
  ) {
    this.typingTimer = setInterval(() => this.tx.typing(target).catch(() => {}), 4500);
    this.tx.typing(target).catch(() => {});
  }

  get running(): boolean {
    return this.state === 'running';
  }

  /** Send the placeholder right away so the user sees the turn started. */
  begin(): Promise<void> {
    return this.enqueue();
  }

  text(delta: string): void {
    if (!delta) return;
    const last = this.items[this.items.length - 1];
    if (last && last.kind === 'text' && !this.newTextBlock) last.s += delta;
    else this.items.push({ kind: 'text', s: delta });
    this.newTextBlock = false;
    this.schedule();
  }

  /** Next text starts a new paragraph (new assistant message / content block). */
  breakText(): void {
    this.newTextBlock = true;
  }

  tool(line: string): void {
    if (this.opts.showTools === false) {
      this.newTextBlock = true;
      return;
    }
    this.items.push({ kind: 'tool', s: line.replace(/\s+/g, ' ').slice(0, 200) });
    this.newTextBlock = true;
    this.schedule();
  }

  async finish(state: EndState, note?: string): Promise<void> {
    if (this.state !== 'running') return;
    this.state = state;
    clearInterval(this.typingTimer);
    this.endSecs = Math.round((Date.now() - this.startedAt) / 1000);
    this.endNote = note;
    this.renderFooter();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.enqueue();
  }

  /** Token / context usage shown in the final footer. May arrive after finish(); then the footer is edited once more. */
  setUsage(text: string): void {
    if (text === this.usageNote) return;
    this.usageNote = text;
    if (this.state !== 'running') {
      this.renderFooter();
      void this.enqueue();
    }
  }

  private renderFooter(): void {
    const state = this.state;
    const icon = state === 'done' ? '✓' : state === 'interrupted' ? '⏹' : '✗';
    const label = state === 'done' ? '完成' : state === 'interrupted' ? '已中斷' : '出錯';
    const note = this.endNote;
    const usage = this.usageNote ? ` · ${escapeHtml(this.usageNote)}` : '';
    this.footer = `<i>${icon} ${label} · ${this.endSecs}s${note ? ' · ' + escapeHtml(note) : ''}${usage}</i>`;
  }

  private raw(): string {
    let s = '';
    this.items.forEach((it, i) => {
      const prev = this.items[i - 1];
      if (i > 0) s += it.kind === 'tool' && prev?.kind === 'tool' ? '\n' : '\n\n';
      s += it.kind === 'tool' ? TOOL_MARK + it.s : it.s.replace(/^\n+/, '');
    });
    return s;
  }

  private schedule(): void {
    if (this.timer || this.state !== 'running') return;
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

  private async flush(): Promise<void> {
    this.lastFlush = Date.now();
    const running = this.state === 'running';
    const raw = this.raw();
    const chunks = raw ? chunkMarkdown(raw) : [''];
    for (let i = 0; i < chunks.length; i++) {
      const last = i === chunks.length - 1;
      let body = chunks[i] ? mdToHtml(chunks[i]) : '';
      let plain = stripMarkers(chunks[i]);
      if (last) {
        const foot = running ? '<i>⏳ 執行中…</i>' : this.footer;
        if (!body && running) body = '<i>⏳ 思考中…</i>';
        else if (!body) body = '<i>（沒有文字輸出）</i>\n\n' + foot;
        else body += '\n\n' + foot;
        plain += '\n\n' + foot.replace(/<[^>]+>/g, '');
      }
      const buttons: Button[][] | undefined =
        last && running && this.opts.stopData ? [[{ text: '⏹ 停止', data: this.opts.stopData }]] : undefined;
      const sig = body + (buttons ? '#b' : '');
      if (this.rendered[i] === sig) continue;
      if (this.msgIds[i] === undefined) {
        this.msgIds[i] = await this.tx.send(this.target, body, {
          buttons,
          plain,
          replyTo: i === 0 ? this.opts.replyTo : undefined,
        });
      } else {
        await this.tx.edit(this.target, this.msgIds[i], body, { buttons, plain });
      }
      this.rendered[i] = sig;
    }
  }
}
