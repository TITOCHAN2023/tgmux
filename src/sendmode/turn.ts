/**
 * Per-session turn state for replyMode "send" (botmux turn-send-ledger + blind-turn rules, in memory).
 *
 *  - exactly one `final` per turn; after it `progress` is refused, `auxiliary` is allowed;
 *  - a message queued while the turn runs is a follow-up: the next final "advances" to it
 *    (botmux ai.send.after_success_steer_advanced) instead of being refused;
 *  - when the CLI goes idle the turn is judged: delivered / silent (sentinel) / protocol fallback /
 *    one reminder pasted into the CLI / a notice in the chat.
 *
 * Pure: no I/O, no timers. src/sendmode/controller.ts feeds it.
 */
import type { ResponseKind, SenderInfo } from './prompts.js';
import { t } from '../i18n/index.js';
import { splitSentinel } from './prompts.js';

export type Verdict =
  /** No open Telegram turn (local input typed in the TUI, or already settled). */
  | { kind: 'quiet' }
  /** The final went out. */
  | { kind: 'delivered' }
  /** The agent chose silence (sentinel). */
  | { kind: 'silent' }
  /** Headless protocol: the agent did not send, but the protocol has a final text: post it. */
  | { kind: 'fallback'; text: string }
  /** First time without a final: paste a reminder into the CLI, keep the turn open. */
  | { kind: 'remind' }
  /** Still nothing after the reminder: tell the chat. */
  | { kind: 'notice' };

export interface TurnInfo {
  sender?: SenderInfo;
  replyTo?: number;
  automated?: boolean;
  /** ---- chatcore: the message spoke to the bot directly (private chat, @bot, reply to the bot). */
  direct?: boolean;
}

/** What survives a daemon restart (store TurnState.send): the sends of the turn, not their text. */
export interface SendTurnSnapshot {
  startedAt: number;
  expectReply: boolean;
  finalSent: boolean;
  sentAny: boolean;
  reminded: boolean;
  info: TurnInfo;
  followups: TurnInfo[];
}

export class SendTurn {
  open = false;
  startedAt = 0;
  /** A human asked something: a missing final is reminded / reported. Slash commands and silent automation do not expect one. */
  expectReply = false;
  finalSent = false;
  /** Any send (any kind) during the open logical turn. */
  sentAny = false;
  reminded = false;
  info: TurnInfo = {};
  /** Messages queued while this turn ran (each one is answered by its own final). */
  private followups: TurnInfo[] = [];
  /** Text a headless protocol streamed this turn (fallback only; never shown live). */
  protocolText = '';
  /** Final text (workflows read a turn's output). */
  finalText = '';

  constructor(private now: () => number = Date.now) {}

  begin(info: TurnInfo, expectReply: boolean): void {
    this.open = true;
    this.startedAt = this.now();
    this.expectReply = expectReply;
    this.finalSent = false;
    this.sentAny = false;
    this.reminded = false;
    this.info = info;
    this.followups = [];
    this.protocolText = '';
    this.finalText = '';
  }

  /** Another message arrived while the turn runs (pasted into the busy CLI). */
  followup(info: TurnInfo, expectReply: boolean): void {
    if (!this.open) return this.begin(info, expectReply);
    if (this.finalSent) {
      // The previous logical turn is answered: this message starts the next one right away.
      this.finalSent = false;
      this.sentAny = false;
      this.reminded = false;
      this.info = info;
      this.expectReply = expectReply;
      this.protocolText = '';
      return;
    }
    this.followups.push(info);
    if (expectReply) this.expectReply = true;
  }

  get pendingFollowups(): number {
    return this.followups.length;
  }

  /**
   * The open turn's final went out and nothing is queued behind it: the answer is delivered and the
   * CLI is only winding down (botmux: a final ends the turn). New messages wait for the next turn.
   */
  get delivered(): boolean {
    return this.open && this.finalSent && !this.followups.length;
  }

  /** May a send of this kind go out now? */
  check(kind: ResponseKind): { ok: true } | { ok: false; error: string } {
    if (!this.open) return { ok: true };
    if (kind === 'final' && this.finalSent) {
      return { ok: false, error: t('prompts.sendmode.turn.finalTwice') };
    }
    if (kind === 'progress' && this.finalSent) {
      return { ok: false, error: t('prompts.sendmode.turn.progressAfterFinal') };
    }
    return { ok: true };
  }

  /** A send went out. Returns the hint key for the CLI and whether a queued follow-up became current. */
  record(kind: ResponseKind, text?: string): { hint: ResponseKind | 'advanced' | 'standalone'; advanced: boolean } {
    if (!this.open) return { hint: 'standalone', advanced: false };
    this.sentAny = true;
    if (kind !== 'final') return { hint: kind, advanced: false };
    this.finalSent = true;
    if (text) this.finalText = this.finalText ? `${this.finalText}\n\n${text}` : text;
    const next = this.followups.shift();
    if (next) {
      this.finalSent = false;
      this.sentAny = false;
      this.reminded = false;
      this.info = next;
      return { hint: 'advanced', advanced: true };
    }
    return { hint: 'final', advanced: false };
  }

  /** Text streamed by a headless protocol driver this turn. */
  protocol(delta: string): void {
    if (this.open) this.protocolText += delta;
  }

  protocolBreak(): void {
    if (this.open && this.protocolText && !this.protocolText.endsWith('\n\n')) this.protocolText += '\n\n';
  }

  /**
   * The CLI is idle again. `sentinel`: the screen (tmux) shows a new sentinel line.
   * `headless`: protocol driver (protocolText is its final text).
   */
  judge(e: { sentinel?: boolean; headless?: boolean }): Verdict {
    if (!this.open) return { kind: 'quiet' };
    if (this.finalSent) return { kind: 'delivered' };
    if (e.headless) {
      const { sentinel, rest } = splitSentinel(this.protocolText);
      // botmux: sentinel alone = silence; prose + sentinel after a send = narration, suppressed.
      if (sentinel && (!rest || this.sentAny)) return { kind: 'silent' };
      if (rest && this.expectReply) return { kind: 'fallback', text: rest };
    }
    if (e.sentinel) return { kind: 'silent' };
    if (!this.expectReply) return { kind: 'quiet' };
    if (!this.reminded) {
      this.reminded = true;
      this.protocolText = '';
      return { kind: 'remind' };
    }
    return { kind: 'notice' };
  }

  snapshot(): SendTurnSnapshot | undefined {
    if (!this.open) return undefined;
    const { startedAt, expectReply, finalSent, sentAny, reminded, info } = this;
    return { startedAt, expectReply, finalSent, sentAny, reminded, info, followups: [...this.followups] };
  }

  /** Continue a turn that was open when the daemon stopped. */
  restore(s: SendTurnSnapshot): void {
    this.open = true;
    this.startedAt = s.startedAt;
    this.expectReply = s.expectReply;
    this.finalSent = s.finalSent;
    this.sentAny = s.sentAny;
    this.reminded = s.reminded;
    this.info = s.info ?? {};
    this.followups = [...(s.followups ?? [])];
    this.protocolText = '';
    this.finalText = '';
  }

  close(): void {
    this.open = false;
    this.followups = [];
  }
}
