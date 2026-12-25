/**
 * Terminal screenshots for tmux-backed sessions (botmux "display mode" parity):
 * - one-shot photos (/screenshot, the 📸 button after a turn)
 * - per-session display mode `screenshot` (the default): while a turn runs, a new frame
 *   every 10 s, plus a one-shot +1 s after user input or a button action. Like botmux, each
 *   frame is sent as a new photo and the previous one deleted, so the latest frame sits at
 *   the bottom of the chat (`screenshot.update: 'edit'` edits one photo in place instead;
 *   when deleting is not allowed it falls back to editing). Identical frames are skipped
 *   (hash); a final frame without buttons is kept when the turn ends.
 * Without @napi-rs/canvas the same flow sends / edits a `<pre>` text snapshot.
 */
import crypto from 'node:crypto';
import { chatBudget, type ChatBudget } from './chat-budget.js';
import { warn } from './log.js';
import { escapeHtml } from './render.js';
import { tmux } from './runners/tmux.js';
import { ansiToText, renderAnsiPng, type RenderOpts, type ShotOptions } from './screenshot.js';
import type { SessionRec, Target } from './store.js';
import type { Button, Transport } from './transport.js';
import { t } from './i18n/index.js';

export type DisplayMode = 'hidden' | 'screenshot';

export interface PaneShot {
  ansi: string;
  cols: number;
  rows: number;
  /** Cursor cell relative to the captured screen; absent when hidden (or in copy mode). */
  cursor?: { x: number; y: number };
  /** The pane is in copy mode scrolled up this many lines; the shot shows that region. */
  scrolled?: number;
}

export interface DisplayDeps {
  tx: Transport;
  /** Visible pane of the session (with ANSI), or undefined when it has no live tmux pane. */
  capture(rec: SessionRec): Promise<PaneShot | undefined>;
  /** Why a session has no screen at all (remote / headless agent); undefined = it normally has one. */
  noScreen?(rec: SessionRec): string | undefined;
  /** Persist the session's display mode. */
  saveMode(rec: SessionRec, mode: DisplayMode): void;
  /** PNG renderer; default renderAnsiPng (undefined result = text fallback). */
  render?(ansi: string, opts: RenderOpts & ShotOptions): Promise<Buffer | undefined>;
  shot?: ShotOptions;
  /** Live refresh period. Default 10 s. */
  intervalMs?: number;
  /** One-shot delay after an action. Default 1 s. */
  actionDelayMs?: number;
  /** Min gap between screenshot sends/edits in one chat. Default 3 s. */
  chatGapMs?: number;
  /** Mode of sessions that never chose one. Default 'screenshot'. */
  defaultMode?: DisplayMode;
  /** 'resend' (default): new photo, then delete the previous one. 'edit': editMessageMedia in place. */
  update?: 'resend' | 'edit';
  /** Group send budget shared with status edits. Default: process-wide. */
  budget?: ChatBudget;
}

/** Groups: at least this long between live frames (20 messages / minute per group). */
const GROUP_MIN_INTERVAL_MS = 10_000;

/** Parse `display-message` output of PANE_INFO. */
export function parsePaneInfo(info: string): { cols: number; rows: number; cursor?: { x: number; y: number }; scrolled: number } {
  const [cols, rows, cx, cy, flag, inMode, scroll] = info.trim().split(/\s+/).map((v) => (v === '' || v === undefined ? NaN : Number(v)));
  const scrolled = inMode === 1 && scroll > 0 ? scroll : 0;
  const cursor = flag === 1 && !inMode && Number.isFinite(cx) && Number.isFinite(cy) ? { x: cx, y: cy } : undefined;
  return { cols: cols || 80, rows: rows || 24, cursor, scrolled };
}

const PANE_INFO = '#{pane_width} #{pane_height} #{cursor_x} #{cursor_y} #{cursor_flag} #{?pane_in_mode,1,0} #{?scroll_position,#{scroll_position},0}';

/**
 * tmux pane of a session: what the pane shows (with colors), its size and cursor. In copy
 * mode the scrolled-back region is captured instead of the live screen (and no cursor drawn).
 */
export async function capturePane(name: string): Promise<PaneShot> {
  const t = `=${name}:`;
  const p = parsePaneInfo(await tmux(['display-message', '-p', '-t', t, PANE_INFO]));
  const range = p.scrolled ? ['-S', String(-p.scrolled), '-E', String(p.rows - 1 - p.scrolled)] : [];
  const raw = await tmux(['capture-pane', '-p', '-e', ...range, '-t', t]);
  return { ansi: raw.endsWith('\n') ? raw.slice(0, -1) : raw, cols: p.cols, rows: p.rows, cursor: p.cursor, ...(p.scrolled ? { scrolled: p.scrolled } : {}) };
}

/** Caption suffix for a copy-mode shot. */
function scrollNote(shot: PaneShot): string {
  return shot.scrolled ? t('core.display.scrolled', { n: shot.scrolled }) : '';
}

function clock(): string {
  const d = new Date();
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

/** Per-chat spacing of screenshot uploads (Telegram flood limits are per chat). */
class ChatGate {
  private last = new Map<number, number>();
  constructor(private gapMs: number) {}
  waitMs(chatId: number): number {
    const t = this.last.get(chatId);
    return t === undefined ? 0 : Math.max(0, t + this.gapMs - Date.now());
  }
  mark(chatId: number): void {
    this.last.set(chatId, Date.now());
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The live screenshot message of one turn. */
class LiveShot {
  msgId?: number;
  private kind?: 'photo' | 'text';
  private lastHash = '';
  private interval?: NodeJS.Timeout;
  private pending?: NodeJS.Timeout;
  private inFlight?: Promise<void>;
  private stopped = false;
  /** deleteMessage was refused here: edit the frame in place from now on. */
  private noDelete = false;

  constructor(
    private hub: DisplayHub,
    private rec: SessionRec,
  ) {}

  start(): void {
    void this.frame();
    this.loop();
  }

  private loop(): void {
    clearInterval(this.interval);
    const group = this.rec.target.chatId < 0;
    this.interval = setInterval(() => void this.frame(), group ? Math.max(GROUP_MIN_INTERVAL_MS, this.hub.intervalMs) : this.hub.intervalMs);
  }

  /** One frame +1 s after an action, then the regular cadence again. */
  poke(): void {
    if (this.stopped) return;
    clearTimeout(this.pending);
    clearInterval(this.interval);
    this.interval = undefined;
    this.pending = setTimeout(() => {
      this.pending = undefined;
      void this.frame().then(() => {
        if (!this.stopped) this.loop();
      });
    }, this.hub.actionDelayMs);
  }

  /** Final frame (waits for the chat gate), then no more updates. */
  async stop(final: boolean): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.interval);
    clearTimeout(this.pending);
    if (this.inFlight) await this.inFlight.catch(() => {});
    if (final) await this.frame(true);
  }

  /** Delete the live frame (daemon shutdown); best effort. */
  async removeFrame(tx: Transport): Promise<void> {
    if (this.msgId === undefined || !tx.deleteMessage) return;
    await tx.deleteMessage(this.rec.target, this.msgId).catch(() => {});
    this.msgId = undefined;
  }

  private frame(final = false): Promise<void> {
    if (this.inFlight) return this.inFlight;
    if (this.stopped && !final) return Promise.resolve();
    this.inFlight = this.draw(final)
      .catch((e) => {
        warn('screenshot', e?.message || e);
        // The message may be gone (deleted by the user): start a new one next time.
        if (/message to edit not found|MESSAGE_ID_INVALID/i.test(String(e?.message))) this.msgId = undefined;
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }

  private async draw(final: boolean): Promise<void> {
    const shot = await this.hub.deps.capture(this.rec);
    if (!shot) return;
    const hash = crypto.createHash('sha1').update(`${shot.cols}x${shot.rows} ${shot.cursor?.x},${shot.cursor?.y} ${shot.scrolled ?? 0}\n${shot.ansi}`).digest('hex');
    // The final frame always goes out when a message exists, to drop its buttons.
    if (hash === this.lastHash && !(final && this.msgId !== undefined)) return;
    const chat = this.rec.target.chatId;
    const wait = this.hub.gate.waitMs(chat);
    if (wait > 0) {
      if (!final) return; // the next tick catches up
      await sleep(wait);
    }
    // Groups: live frames are optional traffic and leave room for the reply itself.
    if (!final && !this.hub.budget.allow(chat)) return;
    const caption = t('core.display.caption.live', { mode: final ? t('core.display.caption.final') : t('core.display.caption.liveMode'), time: clock(), note: scrollNote(shot) });
    const buttons: Button[][] | undefined = final ? undefined : [[{ text: t('core.display.hide'), data: `disp:${this.rec.id}:hidden` }]];
    this.hub.gate.mark(chat);
    this.hub.budget.note(chat);
    const tgt = this.rec.target;
    const tx = this.hub.deps.tx;
    const png = this.kind === 'text' ? undefined : await this.hub.renderPng(shot);
    const resend = this.msgId !== undefined && this.hub.update === 'resend' && !this.noDelete && !!tx.deleteMessage;
    const old = this.msgId;
    if (png && tx.sendPhoto) {
      this.kind = 'photo';
      if (this.msgId === undefined || resend) this.msgId = await tx.sendPhoto(tgt, png, { caption, buttons });
      else await tx.editPhoto!(tgt, this.msgId, png, { caption, buttons });
    } else {
      this.kind = 'text';
      const html = `${caption}\n${textSnapshot(shot.ansi)}`;
      if (this.msgId === undefined || resend) this.msgId = await tx.send(tgt, html, { buttons });
      else await tx.edit(tgt, this.msgId, html, { buttons });
    }
    // Send first, then delete: there is never a moment without a frame.
    if (resend && old !== undefined) {
      await tx.deleteMessage!(tgt, old).catch((e: any) => {
        // Too old (48 h) or no rights in this group: keep editing the newest frame instead.
        warn('screenshot: deleting the previous frame failed, editing in place from now on', e?.description || e?.message || e);
        this.noDelete = true;
      });
    }
    this.lastHash = hash;
  }
}

/** `<pre>` snapshot used when the PNG renderer is unavailable. */
export function textSnapshot(ansi: string, max = 3500): string {
  const text = ansiToText(ansi, max);
  return `<pre>${escapeHtml(text || t('core.display.empty'))}</pre>`;
}

export class DisplayHub {
  readonly gate: ChatGate;
  readonly intervalMs: number;
  readonly actionDelayMs: number;
  readonly update: 'resend' | 'edit';
  readonly budget: ChatBudget;
  private lives = new Map<string, LiveShot>();

  constructor(readonly deps: DisplayDeps) {
    this.gate = new ChatGate(deps.chatGapMs ?? 3000);
    this.update = deps.update ?? 'resend';
    this.budget = deps.budget ?? chatBudget;
    this.intervalMs = deps.intervalMs ?? 10_000;
    this.actionDelayMs = deps.actionDelayMs ?? 1000;
  }

  renderPng(shot: PaneShot): Promise<Buffer | undefined> {
    const r = this.deps.render ?? renderAnsiPng;
    return r(shot.ansi, { cols: shot.cols, rows: shot.rows, cursor: shot.cursor, ...this.deps.shot }).catch((e) => {
      warn('screenshot render', e?.message || e);
      return undefined;
    });
  }

  mode(rec: SessionRec): DisplayMode {
    return rec.display ?? this.deps.defaultMode ?? 'screenshot';
  }

  isLive(rec: SessionRec): boolean {
    return this.lives.has(rec.id);
  }

  /** A turn started: in screenshot mode, open its live screenshot message. */
  turnStart(rec: SessionRec): void {
    if (this.mode(rec) !== 'screenshot' || this.lives.has(rec.id) || this.deps.noScreen?.(rec)) return;
    const l = new LiveShot(this, rec);
    this.lives.set(rec.id, l);
    l.start();
  }

  /** User input or a button action: refresh +1 s later. */
  poke(rec: SessionRec): void {
    this.lives.get(rec.id)?.poke();
  }

  /** The turn ended: final frame, stop refreshing. */
  async turnEnd(rec: SessionRec): Promise<void> {
    const l = this.lives.get(rec.id);
    if (!l) return;
    this.lives.delete(rec.id);
    await l.stop(true);
  }

  /** Session closed: stop without a final frame. */
  dispose(id: string): void {
    const l = this.lives.get(id);
    this.lives.delete(id);
    void l?.stop(false);
  }

  /**
   * Daemon stopping: stop every live screenshot. In resend mode the live frame is deleted
   * (its hide button stops working; a resumed turn starts a new frame below the reply).
   */
  async disposeAll(): Promise<void> {
    const all = [...this.lives.entries()];
    this.lives.clear();
    for (const [, l] of all) {
      await l.stop(false);
      if (this.update === 'resend') await l.removeFrame(this.deps.tx);
    }
  }

  /** Persist the mode; start / stop the live message if a turn is running. */
  async setMode(rec: SessionRec, mode: DisplayMode, busy: boolean): Promise<void> {
    this.deps.saveMode(rec, mode);
    if (mode === 'screenshot' && busy) this.turnStart(rec);
    if (mode === 'hidden') await this.turnEnd(rec);
  }

  /** Send one screenshot now. Returns an error text, or '' when sent. */
  async oneShot(rec: SessionRec, target: Target = rec.target): Promise<string> {
    const none = this.deps.noScreen?.(rec);
    if (none) return none;
    const shot = await this.deps.capture(rec).catch(() => undefined);
    if (!shot) return t('core.display.noScreen');
    await this.sendShot(shot, target, t('core.display.caption.once', { time: clock(), note: scrollNote(shot) }));
    return '';
  }

  /** Post a captured screen: a picture, or text where pictures are not possible. */
  async sendShot(shot: PaneShot, target: Target, caption: string): Promise<void> {
    this.gate.mark(target.chatId);
    const png = await this.renderPng(shot);
    if (png && this.deps.tx.sendPhoto) await this.deps.tx.sendPhoto(target, png, { caption });
    else await this.deps.tx.send(target, `${caption}\n${textSnapshot(shot.ansi)}`);
  }
}
