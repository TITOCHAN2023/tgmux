import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { t } from '../i18n/index.js';
/**
 * Model-facing text for replyMode "send" (botmux parity: <botmux_routing>, the follow-up
 * <botmux_reminder>, the post-send hints and the BOTMUX_NOTHING_TO_SEND sentinel), rewritten for
 * Telegram. User-facing strings are Traditional Chinese (Taiwan).
 *
 * Delivery (same split as botmux):
 *   - Claude Code (tmux and stream-json): the routing block goes into `--append-system-prompt`.
 *   - Codex: thread `developerInstructions` (protocol field).
 *   - Every other CLI: the routing block rides on the first message of the session (TUI / ACP preamble).
 * The first message of a CLI process (and the first one after its context was compacted) carries the
 * full envelope: <session_id>, <chat>, <sender>, <attachments>. Later ones depend on the runner:
 *   - lean (the rules stay in context, see Runner.keepsRules): the user's text alone; <sender> only when
 *     the sender changed, other blocks only when there is something in them. A turn that ends without a
 *     final is reminded once (noFinalReminder), so the rule is not repeated with every message.
 *   - otherwise: <tgmux_reminder> and <sender> with every message.
 */

export const SENTINEL = 'TGMUX_NOTHING_TO_SEND';

export type ResponseKind = 'progress' | 'final' | 'auxiliary';

/** The <tgmux_routing> block (system prompt / first-message preamble). Kept short: it is paid on every turn of a session. */
/** Absolute path of the tgmux launcher (bin/tgmux next to dist/), for shells that reset PATH. */
const TGMUX_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'tgmux');

export function routingBlock(): string {
  return t('prompts.sendmode.routing', { sentinel: SENTINEL, bin: TGMUX_BIN });
}

/** Follow-up reminder on every later message (botmux ai.followup.reminder), in the current locale. */
export function followupReminder(): string {
  return t('prompts.sendmode.followup', { sentinel: SENTINEL });
}

/** Pasted into the CLI once when a turn ends without a final send or the sentinel (current locale). */
export function noFinalReminder(): string {
  return t('prompts.sendmode.noFinalReminder', { sentinel: SENTINEL });
}

/** zh-TW texts, kept for importers of the old constants (use followupReminder() / noFinalReminder()). */
export const FOLLOWUP_REMINDER = t('prompts.sendmode.followup', { sentinel: SENTINEL }, 'zh-TW');
export const NO_FINAL_REMINDER = t('prompts.sendmode.noFinalReminder', { sentinel: SENTINEL }, 'zh-TW');

/** Chat notice when the reminder did not help either (botmux worker.empty_final_completed). */
export function noFinalNotice(agent: string, hasScreen: boolean): string {
  return t('prompts.sendmode.noFinalNotice', { agent, screen: hasScreen ? t('prompts.sendmode.noFinalNotice.screen') : '' });
}

export type AfterSendHintKey = ResponseKind | 'advanced' | 'standalone' | 'unified';
const HINT_KEYS: AfterSendHintKey[] = ['unified', 'final', 'progress', 'auxiliary', 'advanced', 'standalone'];

/** Printed (stderr) after a successful `tgmux send` (botmux ai.send.after_success_*), in the current locale. */
export function afterSendHint(key: AfterSendHintKey): string {
  return HINT_KEYS.includes(key) ? t(`prompts.sendmode.hint.${key}`, { sentinel: SENTINEL }) : '';
}

/** All hints in the current locale (keyed like the old AFTER_SEND_HINT constant). */
export function afterSendHints(): Record<AfterSendHintKey, string> {
  return Object.fromEntries(HINT_KEYS.map((k) => [k, afterSendHint(k)])) as Record<AfterSendHintKey, string>;
}

export interface SenderInfo {
  id?: number;
  name?: string;
  username?: string;
  isBot?: boolean;
}

export interface ChatInfo {
  type?: string;
  title?: string;
  topic?: string;
  topicId?: number;
}

export interface EnvelopeInput {
  /** First message for this CLI process: full context. */
  first: boolean;
  sessionId: string;
  text: string;
  sender?: SenderInfo;
  chat?: ChatInfo;
  attachments?: string[];
  /** Earlier group messages this bot missed (src/group-context.ts). */
  context?: string;
  /** Automated turn (schedule / workflow / hand-off): no human sender to @. */
  automated?: boolean;
  /** Later messages without <tgmux_reminder>, and without <sender> when it is the same as before. */
  lean?: boolean;
  /** lean: the sender is the one of the previous message. */
  sameSender?: boolean;
}

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\r\n]+/g, ' ');

function senderTag(s: SenderInfo | undefined, automated?: boolean): string {
  if (automated) return `<sender automated="true" note="${attr(t('prompts.sendmode.envelope.automatedNote'))}"/>`;
  if (!s?.id) return '<sender unknown="true"/>';
  const parts = [`id="${s.id}"`];
  if (s.name) parts.push(`name="${attr(s.name)}"`);
  if (s.username) parts.push(`username="@${attr(s.username.replace(/^@/, ''))}"`);
  if (s.isBot) parts.push('bot="true"');
  return `<sender ${parts.join(' ')}/>`;
}

function chatTag(c: ChatInfo | undefined): string {
  const parts = [`type="${attr(c?.type ?? 'unknown')}"`];
  if (c?.title) parts.push(`title="${attr(c.title)}"`);
  if (c?.topic) parts.push(`topic="${attr(c.topic)}"`);
  if (c?.topicId) parts.push(`topic_id="${c.topicId}"`);
  return `<chat ${parts.join(' ')}/>`;
}

/** Tags the routing block tells the model to trust: a user's own text must not pass for one. */
const OWN_TAG = /<\/?(?:tgmux_\w+|session_id|chat|sender|attachments|role|whiteboard|user_message)\b/i;

/**
 * May this text go into the CLI's input box as it is? Not when it could be read as something else:
 * a leading `!` (shell), `#`, `/` or `?` is a TUI command, `@x` / `/x` / `$x` opens a completion menu that
 * takes the Enter, and tgmux's own tags would look like hidden context.
 */
export function plainInputSafe(text: string): boolean {
  return /^[\p{L}\p{N}]/u.test(text) && !/(?:^|\s)[@/$]\S*/u.test(text) && !OWN_TAG.test(text);
}

/** Who the CLI was last told is talking (EnvelopeInput.sameSender). */
export function senderKey(s: SenderInfo | undefined, automated?: boolean): string {
  return senderTag(s, automated);
}

/** Wrap one inbound message (the text the CLI sees). */
export function envelope(i: EnvelopeInput): string {
  const out: string[] = [];
  const lean = !i.first && !!i.lean;
  if (i.first) {
    out.push(`<session_id>${i.sessionId.slice(0, 8)}</session_id>`, chatTag(i.chat));
  } else if (!lean) {
    out.push(`<tgmux_reminder>${followupReminder()}</tgmux_reminder>`);
  }
  if (!lean || !i.sameSender) out.push(senderTag(i.sender, i.automated));
  if (i.attachments?.length) {
    out.push(`<attachments hint="${attr(t('prompts.sendmode.envelope.attachmentsHint'))}">\n${i.attachments.map((p) => `- ${p}`).join('\n')}\n</attachments>`);
  }
  if (i.context) out.push(i.context);
  if (lean && !out.length && plainInputSafe(i.text)) return i.text;
  out.push(`<user_message>\n${i.text}\n</user_message>`);
  return out.join('\n');
}

/** A line that is just the sentinel (bullets / markdown decorations allowed). */
export function isSentinelLine(line: string): boolean {
  return line.replace(/^[\s⏺●•◦·*>`_-]+|[\s`*_.。]+$/g, '') === SENTINEL;
}

/** Count sentinel lines in a screen capture (turn-start vs turn-end comparison). */
export function countSentinelLines(screen: string): number {
  return screen.split('\n').filter(isSentinelLine).length;
}

/**
 * Protocol final text (headless drivers) ending with the sentinel: botmux bridge-fallback-gate rules.
 * Returns the prose left after removing a trailing sentinel line, and whether the sentinel was there.
 */
export function splitSentinel(text: string): { sentinel: boolean; rest: string } {
  const lines = text.replace(/\s+$/, '').split('\n');
  if (lines.length && isSentinelLine(lines[lines.length - 1])) {
    return { sentinel: true, rest: lines.slice(0, -1).join('\n').trim() };
  }
  return { sentinel: false, rest: text.trim() };
}
