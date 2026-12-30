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
import { ReplyStream, sendReplyFiles, splitBody } from '../reply.js';
import { footerText, type UsageTotals } from '../usage/ledger.js';
import { tmux } from '../runners/tmux.js';
import { log, warn } from '../log.js';
import type { Runner } from '../runners/types.js';
import type { SessionRec, Target } from '../store.js';
import type { Button, Transport } from '../transport.js';
import { t as tr } from '../i18n/index.js';
import {
  afterSendHint,
  type AfterSendHintKey,
  countSentinelLines,
  envelope,
  noFinalNotice,
  isSentinelLine,
  noFinalReminder,
  routingBlock,
  senderKey,
  type ChatInfo,
  type ResponseKind,
  type SenderInfo,
} from './prompts.js';
import { SendTurn, type SendTurnSnapshot, type Verdict } from './turn.js';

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
  starterId?: number;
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
  /** The final went into the status card: finish it now (final screenshot first, card last). */
  finishCard(live: SendLive, card: ReplyStream): Promise<void>;
  /** Persist the turn's send state into the in-flight turn record (restart recovery). */
  saveSendState(live: SendLive, s: SendTurnSnapshot | undefined): void;
  /** One screenshot into the session's chat; '' when sent, else why not. */
  screenshot(rec: SessionRec): Promise<string>;
  /** A button press comes back as a message. */
  deliver(m: { target: Target; text: string; fromId?: number }): Promise<unknown>;
  dmTarget(rec: SessionRec, dm: number | 'caller' | unknown): Target;
  showUsage(): boolean;
  maxUpload: number;
  /** chat features (src/chatcmd/): rows (feedback, command buttons) and a footer signature for a final answer. */
  finalExtras?(rec: SessionRec): { rows: Button[][]; footer?: string } | undefined;
  /** chat features: a final answer was posted (feedback coverage). */
  onFinal?(rec: SessionRec, messageId: number): void;
  /** Bot option `turnReminder: true`: repeat the reminder and the sender with every message. */
  leanPrompts?(rec: SessionRec): boolean;
  /** Runtime identity for the final footer (model · effort · dir (branch)). */
  runtime?(rec: SessionRec): string;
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
  /** ---- chatcore: spoken to directly (private chat, @bot, reply to the bot). */
  direct?: boolean;
}

/** Card for send mode: status only, the answer comes as its own message. */
export class StatusCard extends ReplyStream {
  /** Body under the header once finished (replaces "no text output"). */
  bodyHint = '';
  pages(): string[] {
    return super.pages().map((p) => p.replace(tr('core.reply.noTextHtml'), this.bodyHint ? `<i>${escapeHtml(this.bodyHint)}</i>` : ''));
  }
  richPages(): string[] {
    return super.richPages().map((p) => p.replace(tr('core.reply.noTextMd'), this.bodyHint ? `*${this.bodyHint}*` : ''));
  }
}

interface ButtonSet {
  sessionId: string;
  target: Target;
  labels: string[];
  messageId: number;
  /** Whose turn asked: a guest may only answer their own. */
  starterId?: number;
}

const MAX_BUTTONS = 8;

export class SendModeController {
  private turns = new Map<string, SendTurn>();
  /** CLI processes that got the full envelope, and the sender they were last told about. */
  private introduced = new WeakMap<Runner, string>();
  private sentinelBase = new Map<string, Promise<number>>();
  /** Newest final message per session: keeps 🔁 / 📸 until the next turn starts. */
  private lastFinal = new Map<string, { target: Target; id: number; html: string; keep?: Button[][]; reply?: ReplyStream }>();
  private buttonSets = new Map<string, ButtonSet>();
  private progressN = 0;
  /** ---- runners: observe mode, sessions whose running turn already sent a `final` via `tgmux send`. */
  private observeFinals = new Set<string>();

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
    // ---- integrations: an /adopt bridge types into a CLI tgmux did not start: plain text, no envelope
    if ((runner as { adoptedFrom?: string }).adoptedFrom) return m.text;
    const text = m.text.trim();
    if (/^\/[\w:-]+(\s|$)/.test(text) && !m.attachments?.length && !m.context) return text;
    const compacted = runner.takeCompacted?.() ?? false;
    const first = compacted || !this.introduced.has(runner);
    const who = senderKey(m.sender, m.automated);
    const sameSender = this.introduced.get(runner) === who;
    this.introduced.set(runner, who);
    return envelope({
      first,
      lean: !!runner.keepsRules && this.host.leanPrompts?.(live.rec) !== false,
      sameSender,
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
    if (!this.send) {
      if (!joining) this.observeFinals.delete(live.rec.id);
      return;
    }
    const slash = /^\/[\w:-]+(\s|$)/.test(m.text.trim());
    const expectReply = !slash && !m.silent;
    const info = { sender: m.sender, replyTo: m.messageId, automated: m.automated, ...(m.direct ? { direct: true } : {}) };
    const t = this.turn(live.rec.id);
    if (joining && t.open) t.followup(info, expectReply);
    else {
      t.begin(info, expectReply);
      if (this.host.isTmux(live.rec)) this.sentinelBase.set(live.rec.id, this.sentinelCount(live.rec));
    }
  }

  /** The session's turn has its final out and is only waiting for the CLI to go idle. */
  delivered(sessionId: string): boolean {
    return this.send && !!this.turns.get(sessionId)?.delivered;
  }

  /** A new card is about to start: the previous final loses its buttons (one live 🔁 per session). */
  onNewCard(rec: SessionRec): void {
    const f = this.lastFinal.get(rec.id);
    if (!f) return;
    this.lastFinal.delete(rec.id);
    if (f.reply) return f.reply.clearButtons(); // ---- chatcore: a standalone final is a finished reply too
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
    const sentinel = !headless && t.open && !t.finalSent ? await this.sawSentinel(live) : false;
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
      case 'silent': {
        // ---- chatcore (botmux 「本轮已结束（AI 判断无需回复）」): spoken to directly (private chat, @bot,
        // reply to the bot) the card stays as a small 「完成 · 無需回覆」 without buttons; any other
        // group message gets a reaction instead and the card is removed.
        t.close();
        const direct = !!t.info.direct || !t.info.replyTo || !card;
        if (card) {
          card.bodyHint = '';
          card.noButtons = true;
        }
        await this.host.endTurn(live, 'done', tr('turn.silent.note'));
        if (!direct && card) {
          const del = this.host.tx.deleteMessage?.bind(this.host.tx);
          if (del) for (const id of card.snapshot().msgIds) await del(live.rec.target, id).catch(() => {});
          await this.host.tx.react(live.rec.target, t.info.replyTo!, '👌').catch(() => {});
        }
        return true;
      }
      case 'fallback': {
        // Headless protocol final text the agent did not send itself (documented fallback).
        await this.deliver(live, { kind: 'final', text: v.text, noMention: true }, 'fallback').catch((e) => warn('sendmode fallback', e?.message));
        t.close();
        await this.host.endTurn(live, 'done');
        return true;
      }
      case 'remind': {
        // An /adopt bridge is the user's own CLI: never paste tgmux protocol text into it.
        if ((live.runner as { adoptedFrom?: string } | undefined)?.adoptedFrom) return this.apply(live, t, { kind: 'quiet' }, _error);
        log(`sendmode: ${live.rec.id.slice(0, 8)} ended without a final; reminding once`);
        try {
          if (!live.runner) throw new Error('no runner');
          if (this.host.isTmux(live.rec)) this.sentinelBase.set(live.rec.id, this.sentinelCount(live.rec));
          await live.runner.send(noFinalReminder());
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
        if (card) card.bodyHint = tr('integrations.sendmode.card.noFinal');
        await this.host.endTurn(live, 'done', tr('integrations.sendmode.card.noFinalNote'));
        return true;
      }
    }
  }

  /** Store the open turn's sends with the in-flight turn record. */
  persist(live: SendLive): void {
    if (this.send) this.host.saveSendState(live, this.turns.get(live.rec.id)?.snapshot());
  }

  /** Daemon restart: continue the turn recorded in `s`. */
  restoreTurn(live: SendLive, s: SendTurnSnapshot): void {
    this.turn(live.rec.id).restore(s);
    if (this.host.isTmux(live.rec)) this.sentinelBase.set(live.rec.id, this.sentinelCount(live.rec));
  }

  /** Manager ended the turn (any reason): forget it. */
  onEndTurn(live: SendLive): void {
    this.observeFinals.delete(live.rec.id);
    this.turns.get(live.rec.id)?.close();
    this.sentinelBase.delete(live.rec.id);
  }

  /** Observe mode: the running turn's final already went out through `tgmux send` (nothing else is forwarded). */
  observeFinalSent(sessionId: string): boolean {
    return !this.send && this.observeFinals.has(sessionId);
  }

  /** Final text of the turn that just ended (workflow output). */
  finalText(sessionId: string): string {
    const t = this.turns.get(sessionId);
    // ---- integrations: silent turns (trigger API / headless) never get the protocol fallback
    // delivered, so their output is the headless protocol's own final text.
    return t?.finalText || t?.protocolText.trim() || '';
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

  /**
   * The agent chose silence. The CLI's transcript says so exactly; the screen is the fallback for CLIs
   * without one: a new sentinel line since the turn (or the reminder) started. The count alone misses
   * it in a full-screen TUI, which keeps no scrollback: an older line scrolls off as the new one appears.
   */
  private async sawSentinel(live: SendLive): Promise<boolean> {
    const rec = live.rec;
    const last = live.runner?.lastText?.()?.trimEnd().split('\n').pop();
    if (last && isSentinelLine(last)) return true;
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
    if (!['progress', 'final', 'auxiliary'].includes(kind)) throw new Error(tr('prompts.sendmode.send.badKind'));
    const t = this.turn(rec.id);
    const tracked = this.send && t.open;
    if (tracked) {
      const c = t.check(kind);
      if (!c.ok) throw new Error(c.error);
    }
    const text = (req.text ?? '').replace(/\s+$/, '');
    const files = req.files ?? [];
    if (!text.trim() && !files.length) throw new Error(tr('prompts.sendmode.send.empty'));
    for (const f of files) {
      const st = fs.statSync(f);
      if (!st.isFile()) throw new Error(tr('prompts.sendmode.send.notFile', { file: f }));
      if (st.size > this.host.maxUpload) throw new Error(tr('prompts.sendmode.send.tooLarge', { file: f }));
    }
    const target = req.dm !== undefined ? this.host.dmTarget(rec, req.dm) : rec.target;
    const mentions = this.mentions(rec, t, req, target);
    const labels = (req.buttons ?? []).map((b) => b.trim()).filter(Boolean);
    if (labels.length > MAX_BUTTONS) throw new Error(tr('prompts.sendmode.send.tooManyButtons', { max: MAX_BUTTONS }));
    if (labels.some((l) => l.length > 32)) throw new Error(tr('prompts.sendmode.send.buttonTooLong'));
    let tok: string | undefined;
    const userRows: Button[][] = [];
    if (labels.length) {
      tok = crypto.randomBytes(5).toString('hex');
      const per = labels.length > 4 ? 2 : 4;
      const btns = labels.map((l, i) => ({ text: l, data: `sb:${tok}:${i}` }));
      for (let i = 0; i < btns.length; i += per) userRows.push(btns.slice(i, i + per));
    }

    // The turn's status card carries progress and the final (botmux unified reply card): in private
    // chats it is the native draft, and the final becomes the persisted rich message with footer
    // and 🔁 / 📸. Everything else (auxiliary, DMs, finals of queued follow-ups) is its own message.
    const card = tracked && req.dm === undefined && live.reply?.running && !live.reply.isNull ? live.reply : undefined;
    const ids: number[] = [];
    let hintKey: AfterSendHintKey;
    if (card && kind === 'final' && !t.pendingFollowups) {
      const body = [mentions.map((m) => m.md).join(' '), text.trim() ? text : files.length ? tr('integrations.sendmode.card.attachmentsBelow') : ''].filter(Boolean).join('\n');
      card.replaceText(body);
      const extras = this.host.finalExtras?.(rec);
      if (userRows.length || extras?.rows.length) card.extraButtons = [...userRows, ...(extras?.rows ?? [])];
      if (extras?.footer) card.signature = extras.footer;
      hintKey = t.record('final', text).hint;
      this.persist(live);
      await this.host.finishCard(live, card);
      ids.push(...card.snapshot().msgIds);
      if (ids.length) this.host.onFinal?.(rec, ids[ids.length - 1]);
      // ---- chatcore: the final's files reply to it (images as an album)
      await sendReplyFiles(this.host.tx, target, files, ids[ids.length - 1] ?? t.info.replyTo);
    } else if (card && kind === 'progress' && !files.length && !userRows.length && !mentions.length) {
      card.breakText();
      card.text(text);
      card.breakText();
      t.record('progress', text);
      this.persist(live);
      hintKey = 'unified';
      ids.push(...card.snapshot().msgIds.slice(-1));
    } else {
      ids.push(...(await this.standalone(live, t, { kind, text, files, target, mentions, userRows, tracked, dm: req.dm !== undefined, source })));
      const r = tracked ? t.record(kind, text) : { hint: (this.send ? 'standalone' : kind) as AfterSendHintKey, advanced: false };
      hintKey = r.hint;
      if (tracked) this.persist(live);
      // ---- chatcore: a final (of an earlier message of this turn) is an answer, not a step of the running card
      const open = live.reply?.running && kind !== 'final' ? live.reply : undefined;
      if (open) {
        const id = `send-${++this.progressN}`;
        const what = tr(kind === 'final' ? 'integrations.sendmode.card.kindFinal' : kind === 'auxiliary' ? 'integrations.sendmode.card.kindAuxiliary' : 'integrations.sendmode.card.kindMessage');
        const preview = (text || files.map((f) => f.split('/').pop()).join(', ')).replace(/\s+/g, ' ').slice(0, 100);
        open.tool(tr('integrations.sendmode.card.sent', { what, preview }), id);
        open.toolResult(id, true);
      }
    }
    // ---- runners: observe mode remembers a final sent during a running turn (botmux transcript delivery).
    if (!this.send && kind === 'final' && req.dm === undefined && live.busy) this.observeFinals.add(rec.id);
    if (tok) this.buttonSets.set(tok, { sessionId: rec.id, target, labels, messageId: ids[ids.length - 1] ?? 0, starterId: live.starterId });
    return {
      success: true,
      ...(ids[0] !== undefined ? { messageId: ids[0] } : {}),
      messageIds: ids,
      responseKind: kind,
      hint: afterSendHint(hintKey),
      ...(req.dm !== undefined ? { dm: target.chatId } : {}),
    };
  }

  /**
   * A send as its own Telegram message(s). A tracked final is rendered like the status card's final
   * (same renderer: rich in private chats, header, footer, 🔁 / 📸); anything else is Markdown → HTML,
   * chunked. Files reply to the message they belong to; one file with a short text carries it as its caption.
   */
  private async standalone(
    live: SendLive,
    t: SendTurn,
    o: { kind: ResponseKind; text: string; files: string[]; target: Target; mentions: Mention[]; userRows: Button[][]; tracked: boolean; dm: boolean; source: 'agent' | 'fallback' },
  ): Promise<number[]> {
    if (o.kind === 'final' && o.tracked && !o.dm) return this.standaloneFinal(live, t, o);
    const mentionHtml = o.mentions.map((m) => m.html).join(' ');
    const replyTo = o.kind === 'final' && !o.dm ? t.info.replyTo : undefined;
    const ids: number[] = [];
    const chunks = o.text.trim() ? splitBody(o.text) : [];
    const firstHtml = chunks.length === 1 ? [mentionHtml, mdToHtml(chunks[0])].filter(Boolean).join('\n') : '';
    // ---- chatcore: one file + a short text: the text is the file's caption (Telegram caption ≤ 1024)
    if (o.files.length === 1 && chunks.length <= 1 && !o.userRows.length && firstHtml.length <= 1000) {
      await this.host.tx.sendFile(o.target, o.files[0], firstHtml || undefined, { ...(replyTo ? { replyTo } : {}), ...(firstHtml ? { html: true } : {}) });
      return ids;
    }
    if (!chunks.length && (mentionHtml || !o.files.length)) chunks.push('');
    for (let i = 0; i < chunks.length; i++) {
      const lastChunk = i === chunks.length - 1;
      let html = chunks[i] ? mdToHtml(chunks[i]) : '';
      if (i === 0 && mentionHtml) html = html ? `${mentionHtml}\n${html}` : mentionHtml;
      if (!html) continue;
      const rows = lastChunk && !o.files.length ? o.userRows : [];
      ids.push(
        await this.host.tx.send(o.target, html, {
          plain: chunks[i] || undefined,
          ...(rows.length ? { buttons: rows } : {}),
          ...(i === 0 && replyTo ? { replyTo } : {}),
        }),
      );
    }
    await sendReplyFiles(this.host.tx, o.target, o.files, ids[ids.length - 1] ?? replyTo);
    if (o.files.length && o.userRows.length) ids.push(await this.host.tx.send(o.target, '📎', { buttons: o.userRows, ...(ids.length ? { replyTo: ids[ids.length - 1] } : {}) }));
    return ids;
  }

  /** ---- chatcore: a tracked final outside the card: a finished reply in the card's own format. */
  private async standaloneFinal(
    live: SendLive,
    t: SendTurn,
    o: { text: string; files: string[]; target: Target; mentions: Mention[]; userRows: Button[][]; source: 'agent' | 'fallback' },
  ): Promise<number[]> {
    const rec = live.rec;
    const extras = this.host.finalExtras?.(rec);
    const tmuxed = this.host.isTmux(rec);
    const reply = new ReplyStream(this.host.tx, o.target, {
      intervalMs: 0,
      tickMs: 0,
      agent: rec.agent,
      retryData: `retry:${rec.id}`,
      ...(tmuxed ? { shotData: `shot:${rec.id}` } : {}),
      replyTo: t.info.replyTo,
      rich: live.reply ? live.reply.rich : o.target.chatId > 0,
      resume: { startedAt: t.startedAt || this.now(), msgIds: [] },
    });
    const body = [o.mentions.map((m) => m.md).join(' '), o.text.trim() ? o.text : o.files.length ? tr('integrations.sendmode.card.attachmentsBelow') : ''].filter(Boolean).join('\n');
    reply.replaceText(body);
    const keepRows = [...o.userRows, ...(extras?.rows ?? [])];
    if (keepRows.length) reply.extraButtons = keepRows;
    const sig = [o.source === 'fallback' ? tr('integrations.sendmode.footer.protocolFinal') : '', extras?.footer ?? ''].filter(Boolean).join(' · ');
    if (sig) reply.signature = sig;
    const rt = this.host.runtime?.(rec);
    if (rt) reply.setRuntime(rt);
    const u = this.host.showUsage() ? footerText(live.turnUsage, live.turnCtx) : '';
    if (u) reply.setUsage(u);
    await reply.finish('done');
    reply.dispose();
    const ids = reply.snapshot().msgIds;
    const last = ids[ids.length - 1];
    await sendReplyFiles(this.host.tx, o.target, o.files, last ?? t.info.replyTo);
    if (last !== undefined) {
      this.onNewCard(rec); // an older standalone final loses its buttons
      this.lastFinal.set(rec.id, { target: o.target, id: last, html: '', reply });
      this.host.onFinal?.(rec, last);
    }
    return ids;
  }

  /** `--mention` / `--mention-back` / `--no-mention`. Groups must pick one (botmux rule). */
  private mentions(rec: SessionRec, t: SendTurn, req: SendRequest, target: Target): Mention[] {
    const list = req.mention ?? [];
    const chosen = (list.length ? 1 : 0) + (req.mentionBack ? 1 : 0) + (req.noMention ? 1 : 0);
    if (req.noMention && (list.length || req.mentionBack)) throw new Error(tr('prompts.sendmode.send.mentionConflict'));
    if (!chosen && target.chatId < 0) {
      throw new Error(tr('prompts.sendmode.send.mentionRequired'));
    }
    const out: Mention[] = [];
    if (req.mentionBack) {
      const s = t.open ? t.info.sender : undefined;
      const id = s?.id ?? (t.open && !t.info.automated ? this.host.live(rec.id)?.callerId : undefined);
      if (!id || t.info.automated) throw new Error(tr('prompts.sendmode.send.noSender'));
      out.push(userMention(id, s?.name || (s?.username ? `@${s.username}` : tr('integrations.sendmode.user'))));
    }
    for (const m of list) {
      const v = m.trim();
      if (/^@\w{3,}$/.test(v)) out.push({ html: escapeHtml(v), md: v });
      else {
        const mm = v.match(/^(\d{1,15})(?::(.+))?$/);
        if (!mm) throw new Error(tr('prompts.sendmode.send.badMention', { value: v }));
        const id = Number(mm[1]);
        const known = t.info.sender?.id === id ? t.info.sender.name : undefined;
        out.push(userMention(id, mm[2] || known || tr('integrations.sendmode.user')));
      }
    }
    return out;
  }

  // ------------------------------------------------------------- --buttons

  /** Chat of a `sb:` button and who it was meant for. */
  buttonOwner(tok: string): { target: Target; starterId?: number } | undefined {
    return this.buttonSets.get(tok);
  }

  /** `sb:<tok>:<i>` pressed. */
  async onButton(tok: string, idx: string | undefined, userId?: number): Promise<string> {
    const set = this.buttonSets.get(tok);
    if (!set) return tr('integrations.sendmode.button.expired');
    const label = set.labels[Number(idx)];
    if (label === undefined) return '';
    this.buttonSets.delete(tok);
    const rec = this.host.live(set.sessionId)?.rec;
    const target = rec?.target ?? set.target;
    void this.host.deliver({ target, text: tr('prompts.sendmode.send.buttonClicked', { label }), ...(userId ? { fromId: userId } : {}) }).catch((e) => warn('sendmode button', e?.message));
    return tr('integrations.sendmode.button.chosen', { label });
  }
}

interface Mention {
  html: string;
  md: string;
}

function userMention(id: number, name: string): Mention {
  const md = name.replace(/[[\]()]/g, '');
  return { html: `<a href="tg://user?id=${id}">${escapeHtml(name)}</a>`, md: `[${md || tr('integrations.sendmode.user')}](tg://user?id=${id})` };
}
