/**
 * replyMode "send": the agent replies by running `tgmux send` (botmux `botmux send`), never by
 * tgmux reading its transcript or screen text.
 *
 *   inbound message ──► envelope (<sender>, <chat>, reminder) ──► CLI
 *   CLI runs `tgmux send --response-kind progress|final|auxiliary` ──► IPC ──► handleSend()
 *   CLI idle (screen / OSC 7501 / protocol turn end) ──► onRunnerTurnEnd(): delivered | silent |
 *     protocol fallback | one reminder pasted into the CLI | notice + screenshot in the chat
 *
 * The manager owns sessions, cards (ReplyStream) and runners; this module only sees the narrow
 * SendLive / SendHost views of them (see the "sendmode" hooks in src/manager.ts).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { escapeHtml, mdToHtml } from '../render.js';
import { ReplyStream, splitBody } from '../reply.js';
import { fmtElapsed } from '../status.js';
import { footerText, type UsageTotals } from '../usage/ledger.js';
import { tmux } from '../runners/tmux.js';
import { log, warn } from '../log.js';
import type { Runner } from '../runners/types.js';
import type { SessionRec, Target } from '../store.js';
import type { Button, Transport } from '../transport.js';
import {
  AFTER_SEND_HINT,
  countSentinelLines,
  envelope,
  NO_FINAL_REMINDER,
  noFinalNotice,
  routingBlock,
  type ChatInfo,
  type ResponseKind,
  type SenderInfo,
} from './prompts.js';
import { SendTurn, type Verdict } from './turn.js';

export type ReplyMode = 'send' | 'observe';

export function replyModeOf(cfg: { replyMode?: string }): ReplyMode {
  return cfg.replyMode === 'observe' ? 'observe' : 'send';
}

/** What the controller needs of the manager's per-session state. */
export interface SendLive {
  rec: SessionRec;
  reply?: ReplyStream;
  runner?: Runner;
  busy: boolean;
  interrupting: boolean;
  callerId?: number;
  turnUsage?: UsageTotals;
  turnCtx?: { used: number; window?: number };
}

export interface SendHost {
  tx: Transport;
  live(sessionId: string): SendLive | undefined;
  /** tmux-backed (screen) session, as opposed to a headless protocol driver. */
  isTmux(rec: SessionRec): boolean;
  /** Driver whose `text` events are a protocol's own reply (stream-json, app-server, ACP). */
  isHeadless(rec: SessionRec): boolean;
  /** tmux session name of a session (sentinel check). */
  paneName(rec: SessionRec): string;
  endTurn(live: SendLive, state: 'done' | 'error' | 'interrupted', note?: string): Promise<void>;
  /** One screenshot into the session's chat; '' when sent, else why not. */
  screenshot(rec: SessionRec): Promise<string>;
  /** A button press comes back as a message. */
  deliver(m: { target: Target; text: string; fromId?: number }): Promise<unknown>;
  dmTarget(rec: SessionRec, dm: number | 'caller' | unknown): Target;
  showUsage(): boolean;
  maxUpload: number;
}

export interface SendRequest {
  text?: string;
  files?: string[];
  dm?: number | 'caller';
  kind?: ResponseKind;
  mention?: string[];
  mentionBack?: boolean;
  noMention?: boolean;
  buttons?: string[];
}

export interface SendResult {
  success: true;
  messageId?: number;
  messageIds: number[];
  responseKind: ResponseKind;
  hint: string;
  dm?: number;
}

export interface InboundInfo {
  text: string;
  sender?: SenderInfo;
  chat?: ChatInfo;
  attachments?: string[];
  context?: string;
  messageId?: number;
  automated?: boolean;
  silent?: boolean;
}

/** Card for send mode: status only, the answer comes as its own message. */
export class StatusCard extends ReplyStream {
  /** Body under the header once finished (replaces "no text output"). */
  bodyHint = '';
  pages(): string[] {
    return super.pages().map((p) => p.replace('<i>（沒有文字輸出）</i>', this.bodyHint ? `<i>${escapeHtml(this.bodyHint)}</i>` : ''));
  }
  richPages(): string[] {
    return super.richPages().map((p) => p.replace('*（沒有文字輸出）*', this.bodyHint ? `*${this.bodyHint}*` : ''));
  }
}

interface ButtonSet {
  sessionId: string;
  target: Target;
  labels: string[];
  messageId: number;
  html: string;
}

const MAX_BUTTONS = 8;

export class SendModeController {
  private turns = new Map<string, SendTurn>();
  private introduced = new WeakSet<Runner>();
  private sentinelBase = new Map<string, Promise<number>>();
  /** Newest final message per session: keeps 🔁 / 📸 until the next turn starts. */
  private lastFinal = new Map<string, { target: Target; id: number; html: string; keep?: Button[][] }>();
  private buttonSets = new Map<string, ButtonSet>();
  private progressN = 0;

  constructor(
    readonly mode: ReplyMode,
    private host: SendHost,
    private now: () => number = Date.now,
  ) {}

  get send(): boolean {
    return this.mode === 'send';
  }

  /** System prompt / developer instructions / first-message preamble for this mode. */
  systemPrompt(legacy: string): string {
    return this.send ? routingBlock() : legacy;
  }

  turn(sessionId: string): SendTurn {
    let t = this.turns.get(sessionId);
    if (!t) this.turns.set(sessionId, (t = new SendTurn(this.now)));
    return t;
  }

  // ------------------------------------------------------------- inbound

  /**
   * Text for the CLI. Slash commands pass through untouched (the CLI's own commands) and expect no
   * reply; everything else gets the envelope.
   */
  prepare(live: SendLive, runner: Runner, m: InboundInfo): string {
    if (!this.send) return m.text;
    const text = m.text.trim();
    if (/^\/[\w:-]+(\s|$)/.test(text) && !m.attachments?.length && !m.context) return text;
    const first = !this.introduced.has(runner);
    this.introduced.add(runner);
    return envelope({
      first,
      sessionId: live.rec.id,
      text,
      sender: m.sender,
      chat: m.chat,
      attachments: m.attachments,
      context: m.context,
      automated: m.automated,
    });
  }

  /** A Telegram (or automated) message starts a turn, or joins the running one. */
  beginTurn(live: SendLive, m: InboundInfo, joining: boolean): void {
    if (!this.send) return;
    const slash = /^\/[\w:-]+(\s|$)/.test(m.text.trim());
    const expectReply = !slash && !m.silent;
    const info = { sender: m.sender, replyTo: m.messageId, automated: m.automated };
    const t = this.turn(live.rec.id);
    if (joining && t.open) t.followup(info, expectReply);
    else {
      t.begin(info, expectReply);
      if (this.host.isTmux(live.rec)) this.sentinelBase.set(live.rec.id, this.sentinelCount(live.rec));
    }
  }

  /** A new card is about to start: the previous final loses its buttons (one live 🔁 per session). */
  onNewCard(rec: SessionRec): void {
    const f = this.lastFinal.get(rec.id);
    if (!f) return;
    this.lastFinal.delete(rec.id);
    void this.host.tx.edit(f.target, f.id, f.html, f.keep ? { buttons: f.keep } : {}).catch(() => {});
  }

  // ------------------------------------------------------------- runner events

  /** `text` from the runner: headless protocols buffer it (fallback); screen text is ignored. */
  onText(live: SendLive, delta: string): void {
    if (this.host.isHeadless(live.rec)) this.turn(live.rec.id).protocol(delta);
  }

  onTextBreak(live: SendLive): void {
    if (this.host.isHeadless(live.rec)) this.turn(live.rec.id).protocolBreak();
  }

  /**
   * The CLI went idle. Returns true when the turn stays open (a reminder was pasted);
   * false when the manager should end it as usual.
   */
  async onRunnerTurnEnd(live: SendLive, ok: boolean, error?: string): Promise<boolean> {
    if (!this.send) return false;
    const t = this.turn(live.rec.id);
    if (live.interrupting || !ok) {
      t.close();
      return false;
    }
    const headless = this.host.isHeadless(live.rec);
    const sentinel = !headless && t.open && !t.finalSent ? await this.sawSentinel(live.rec) : false;
    const v = t.judge({ sentinel, headless });
    return this.apply(live, t, v, error);
  }

  private async apply(live: SendLive, t: SendTurn, v: Verdict, _error?: string): Promise<boolean> {
    const card = live.reply instanceof StatusCard ? live.reply : undefined;
    switch (v.kind) {
      case 'quiet':
      case 'delivered':
        t.close();
        await this.host.endTurn(live, 'done');
        return true;
      case 'silent':
        t.close();
        if (card) card.bodyHint = '沒有需要回覆的內容';
        await this.host.endTurn(live, 'done');
        return true;
      case 'fallback': {
        // Headless protocol final text the agent did not send itself (documented fallback).
        await this.deliver(live, { kind: 'final', text: v.text, noMention: true }, 'fallback').catch((e) => warn('sendmode fallback', e?.message));
        t.close();
        await this.host.endTurn(live, 'done');
        return true;
      }
      case 'remind': {
        log(`sendmode: ${live.rec.id.slice(0, 8)} ended without a final; reminding once`);
        try {
          if (!live.runner) throw new Error('no runner');
          if (this.host.isTmux(live.rec)) this.sentinelBase.set(live.rec.id, this.sentinelCount(live.rec));
          await live.runner.send(NO_FINAL_REMINDER);
          return true;
        } catch (e: any) {
          warn('sendmode reminder', e?.message);
          return this.apply(live, t, t.judge({}), _error);
        }
      }
      case 'notice': {
        t.close();
        const tmuxed = this.host.isTmux(live.rec);
        await this.host.tx.send(live.rec.target, escapeHtml(noFinalNotice(live.rec.agent, tmuxed))).catch(() => {});
        if (tmuxed) await this.host.screenshot(live.rec).catch(() => '');
        if (card) card.bodyHint = '沒有收到最終答覆';
        await this.host.endTurn(live, 'done', '沒有交付最終答覆');
        return true;
      }
    }
  }

  /** Manager ended the turn (any reason): forget it. */
  onEndTurn(live: SendLive): void {
    this.turns.get(live.rec.id)?.close();
    this.sentinelBase.delete(live.rec.id);
  }

  /** Final text of the turn that just ended (workflow output). */
  finalText(sessionId: string): string {
    return this.turns.get(sessionId)?.finalText ?? '';
  }

  forget(sessionId: string): void {
    this.turns.delete(sessionId);
    this.sentinelBase.delete(sessionId);
    this.lastFinal.delete(sessionId);
  }

  private async sentinelCount(rec: SessionRec): Promise<number> {
    try {
      return countSentinelLines(await tmux(['capture-pane', '-p', '-J', '-S', '-3000', '-t', `=${this.host.paneName(rec)}:`]));
    } catch {
      return 0;
    }
  }

  /** A new sentinel line appeared on screen since the turn (or the reminder) started. */
  private async sawSentinel(rec: SessionRec): Promise<boolean> {
    const base = await (this.sentinelBase.get(rec.id) ?? Promise.resolve(0));
    return (await this.sentinelCount(rec)) > base;
  }

  // ------------------------------------------------------------- tgmux send

  async handleSend(rec: SessionRec, req: SendRequest): Promise<SendResult> {
    const live = this.host.live(rec.id);
    return this.deliver(live ?? { rec, busy: false, interrupting: false }, req, 'agent');
  }

  private async deliver(live: SendLive, req: SendRequest, source: 'agent' | 'fallback'): Promise<SendResult> {
    const rec = live.rec;
    const kind: ResponseKind = req.kind ?? 'progress';
    if (!['progress', 'final', 'auxiliary'].includes(kind)) throw new Error('--response-kind 只支援 progress|final|auxiliary');
    const t = this.turn(rec.id);
    const tracked = this.send && t.open;
    if (tracked) {
      const c = t.check(kind);
      if (!c.ok) throw new Error(c.error);
    }
    const text = (req.text ?? '').replace(/\s+$/, '');
    const files = req.files ?? [];
    if (!text.trim() && !files.length) throw new Error('沒有內容可傳送（正文或附件至少一個）');
    for (const f of files) {
      const st = fs.statSync(f);
      if (!st.isFile()) throw new Error(`不是檔案：${f}`);
      if (st.size > this.host.maxUpload) throw new Error(`檔案超過 Telegram 上限 50MB：${f}`);
    }
    const target = req.dm !== undefined ? this.host.dmTarget(rec, req.dm) : rec.target;
    const mentionHtml = this.mentions(rec, t, req, target);
    const labels = (req.buttons ?? []).map((b) => b.trim()).filter(Boolean);
    if (labels.length > MAX_BUTTONS) throw new Error(`--buttons 最多 ${MAX_BUTTONS} 個`);
    if (labels.some((l) => l.length > 32)) throw new Error('--buttons 每個選項最多 32 字');

    const isFinal = kind === 'final';
    const finalTurn = isFinal && tracked;
    // Footer and 🔁 / 📸 on the final of a tracked turn (botmux: footer signature on final only).
    let footer = '';
    let finalButtons: Button[] | undefined;
    if (finalTurn && req.dm === undefined) {
      const parts = [`✅ ${rec.agent}`, fmtElapsed(this.now() - t.startedAt)];
      const u = this.host.showUsage() ? footerText(live.turnUsage, live.turnCtx) : '';
      if (u) parts.push(u);
      if (source === 'fallback') parts.push('協定最終輸出');
      footer = `<i>${escapeHtml(parts.join(' · '))}</i>`;
      finalButtons = [{ text: '🔁 重試', data: `retry:${rec.id}` }];
      if (this.host.isTmux(rec)) finalButtons.push({ text: '📸 截圖', data: `shot:${rec.id}` });
    }
    let tok: string | undefined;
    const userRows: Button[][] = [];
    if (labels.length) {
      tok = crypto.randomBytes(5).toString('hex');
      const btns = labels.map((l, i) => ({ text: l, data: `sb:${tok}:${i}` }));
      for (let i = 0; i < btns.length; i += labels.length > 4 ? 2 : 4) userRows.push(btns.slice(i, i + (labels.length > 4 ? 2 : 4)));
    }

    const ids: number[] = [];
    let btnMsg: { id: number; html: string } | undefined;
    const replyTo = isFinal && req.dm === undefined ? t.info.replyTo : undefined;
    let lastHtml = '';
    if (text.trim()) {
      const chunks = splitBody(text);
      for (let i = 0; i < chunks.length; i++) {
        const lastChunk = i === chunks.length - 1;
        let html = mdToHtml(chunks[i]);
        if (i === 0 && mentionHtml) html = `${mentionHtml}\n${html}`;
        if (lastChunk && footer && !files.length) html = `${html}\n\n${footer}`;
        const rows = lastChunk && !files.length ? [...userRows, ...(finalButtons ? [finalButtons] : [])] : lastChunk ? userRows : [];
        const id = await this.host.tx.send(target, html, {
          plain: i === 0 ? chunks[i] : undefined,
          ...(rows.length ? { buttons: rows } : {}),
          ...(i === 0 && replyTo ? { replyTo } : {}),
        });
        ids.push(id);
        lastHtml = html;
        if (lastChunk && userRows.length) btnMsg = { id, html };
      }
    } else if (mentionHtml) {
      const id = await this.host.tx.send(target, mentionHtml, userRows.length ? { buttons: userRows } : {});
      ids.push(id);
      if (userRows.length) btnMsg = { id, html: mentionHtml };
    }
    for (const f of files) await this.host.tx.sendFile(target, f);
    if (files.length && (footer || (!text.trim() && userRows.length && !mentionHtml))) {
      // Attachments go after the text: footer / buttons ride on a short closing line.
      const html = footer || '📎';
      const rows = [...(text.trim() ? [] : userRows), ...(finalButtons ? [finalButtons] : [])];
      const id = await this.host.tx.send(target, html, rows.length ? { buttons: rows } : {});
      ids.push(id);
      lastHtml = html;
      if (!btnMsg && userRows.length && !text.trim()) btnMsg = { id, html };
    }
    const lastId = ids[ids.length - 1];
    if (tok && btnMsg) this.buttonSets.set(tok, { sessionId: rec.id, target, labels, messageId: btnMsg.id, html: btnMsg.html });

    // Turn bookkeeping.
    const rec2 = tracked ? t.record(kind, text) : { hint: (this.send ? 'standalone' : kind) as ResponseKind | 'standalone', advanced: false };
    const card = live.reply?.running ? live.reply : undefined;
    if (finalTurn && finalButtons && lastId !== undefined) {
      this.onNewCard(rec); // an older final (same session) loses its buttons
      this.lastFinal.set(rec.id, { target, id: lastId, html: lastHtml, ...(userRows.length && !files.length ? { keep: userRows } : {}) });
    }
    if (card) {
      if (finalTurn && !rec2.advanced) {
        if (card instanceof StatusCard) card.bodyHint = '已用 tgmux send 回覆 ↓';
        await card.finish('done');
        card.clearButtons();
      } else {
        const id = `send-${++this.progressN}`;
        const what = isFinal ? '最終答覆' : kind === 'auxiliary' ? '補充' : '進度';
        card.tool(`💬 ${what}：${(text || files.map((f) => f.split('/').pop()).join(', ')).replace(/\s+/g, ' ').slice(0, 100)}`, id);
        card.toolResult(id, true);
      }
    }
    return {
      success: true,
      ...(ids[0] !== undefined ? { messageId: ids[0] } : {}),
      messageIds: ids,
      responseKind: kind,
      hint: AFTER_SEND_HINT[rec2.hint as keyof typeof AFTER_SEND_HINT] ?? '',
      ...(req.dm !== undefined ? { dm: target.chatId } : {}),
    };
  }

  /** `--mention` / `--mention-back` / `--no-mention` → HTML prefix. Groups must pick one (botmux rule). */
  private mentions(rec: SessionRec, t: SendTurn, req: SendRequest, target: Target): string {
    const list = req.mention ?? [];
    const chosen = (list.length ? 1 : 0) + (req.mentionBack ? 1 : 0) + (req.noMention ? 1 : 0);
    if (req.noMention && (list.length || req.mentionBack)) throw new Error('--no-mention 不能和 --mention / --mention-back 一起用');
    if (!chosen && target.chatId < 0) {
      throw new Error('群組裡每條 tgmux send 必須三選一：--mention <user id|@username> / --mention-back / --no-mention');
    }
    const out: string[] = [];
    if (req.mentionBack) {
      const s = t.open ? t.info.sender : undefined;
      const id = s?.id ?? (t.open && !t.info.automated ? this.host.live(rec.id)?.callerId : undefined);
      if (!id || t.info.automated) throw new Error('本輪沒有發訊者（例如定時任務），不能用 --mention-back；改用 --mention 指定收件人或 --no-mention');
      out.push(userLink(id, s?.name || (s?.username ? `@${s.username}` : '使用者')));
    }
    for (const m of list) {
      const v = m.trim();
      if (/^@\w{3,}$/.test(v)) out.push(escapeHtml(v));
      else {
        const mm = v.match(/^(\d{1,15})(?::(.+))?$/);
        if (!mm) throw new Error(`--mention 格式錯誤：${v}（用 Telegram user id、id:名字 或 @username）`);
        const id = Number(mm[1]);
        const known = t.info.sender?.id === id ? t.info.sender.name : undefined;
        out.push(userLink(id, mm[2] || known || '使用者'));
      }
    }
    return out.join(' ');
  }

  // ------------------------------------------------------------- --buttons

  /** `sb:<tok>:<i>` pressed. */
  async onButton(tok: string, idx: string | undefined, userId?: number): Promise<string> {
    const set = this.buttonSets.get(tok);
    if (!set) return '這個選項已失效';
    const label = set.labels[Number(idx)];
    if (label === undefined) return '';
    this.buttonSets.delete(tok);
    await this.host.tx.edit(set.target, set.messageId, `${set.html}\n\n<i>→ 已選：${escapeHtml(label)}</i>`).catch(() => {});
    const rec = this.host.live(set.sessionId)?.rec;
    const target = rec?.target ?? set.target;
    void this.host.deliver({ target, text: `（點了按鈕「${label}」）`, ...(userId ? { fromId: userId } : {}) }).catch((e) => warn('sendmode button', e?.message));
    return `已選：${label}`;
  }
}

function userLink(id: number, name: string): string {
  return `<a href="tg://user?id=${id}">${escapeHtml(name)}</a>`;
}
