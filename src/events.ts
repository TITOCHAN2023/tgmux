import crypto from 'node:crypto';
import { warn } from './log.js';

/**
 * Typed in-process event bus (seam 1). The core (manager.ts, tg.ts) calls `events.emit()` at a
 * handful of lifecycle points; integrations (lifecycle hooks, turn results, the trigger API,
 * webhooks, recovery) `subscribe()` without touching the core.
 *
 * Two kinds of consumers:
 *   - listeners (`subscribe`): notified asynchronously (microtask), errors are logged, never thrown
 *     back into the core;
 *   - gates (`addGate`): awaited by the core before a decision (`prompt.submit`, `chat.bot_added`).
 *     Every gate must allow; the first deny wins. No gate registered = no cost, always allow.
 *
 * Event names follow botmux's lifecycle hooks (docs: hooks.md); `topic.new` is botmux's name for
 * the first message of a conversation (`message.new` is accepted as an alias by the hooks layer).
 */

/** Fields every event carries (filled in by `emit`). */
export interface EventBase {
  event: EventName;
  /** ISO time. */
  emittedAt: string;
}

/** Where an event happened. `chatId` is the Telegram chat (negative for groups); `bot` the config bot name. */
export interface Where {
  bot?: string;
  chatId?: number;
  threadId?: number;
  sessionId?: string;
}

export interface SessionInfo {
  agent?: string;
  cwd?: string;
  title?: string;
}

export interface Sender {
  id?: number;
  name?: string;
  username?: string;
  isBot?: boolean;
}

export interface EventMap {
  /** First message of a new conversation (a new session is created for it). */
  'topic.new': Where & SessionInfo & { messageId?: number; sender?: Sender; content: string; attachments?: string[] };
  /** A message continuing an existing session. */
  'thread.reply': Where & SessionInfo & { messageId?: number; sender?: Sender; content: string; attachments?: string[] };
  /** Right before a prompt is handed to the CLI (after built-in permission checks). Gate-able. */
  'prompt.submit': Where & SessionInfo & {
    turnId: string;
    messageId?: number;
    sender?: Sender;
    content: string;
    /** Attachment metadata only (file names), never contents. */
    attachments?: { type: string; name: string }[];
    /** `user` (Telegram), `auto` (schedule / workflow / handoff / trigger API). */
    source: 'user' | 'auto';
  };
  /** A new message was posted by the bot (not edits of a streaming reply). */
  'outbound.send': Where & { messageId?: number; content: string; kind: 'text' | 'file' | 'photo'; replyTo?: number };
  /** The agent pushed a message with `tgmux send` (send-mode: `responseKind` marks the final answer). */
  'agent.send': Where & { text?: string; files?: string[]; responseKind?: string; dm?: boolean; turnId?: string };
  /** A schedule run was checked and submitted (or skipped / failed). */
  'schedule.fired': Where & { id: string; name?: string; schedule: string; status: 'ok' | 'error' | 'skipped'; error?: string; runAt: string };
  /** The CLI process started (new, resumed, or adopted). */
  'session.start': Where & SessionInfo & { reason: 'new' | 'resume' | 'adopt'; adoptedFrom?: string };
  /** The CLI exited or the session was closed. */
  'session.exit': Where & SessionInfo & { reason: string; code?: number | null };
  /** The session became idle (`enter`) or busy again (`exit`). */
  'session.idle': Where & SessionInfo & { transition: 'enter' | 'exit'; prevState: 'busy' | 'idle'; newState: 'busy' | 'idle'; source: string };
  /** Something needs a human (permission prompt, question, failed turn). */
  'session.requires_attention': Where & SessionInfo & { reason: string; message?: string; kind?: string };
  /** A turn ended. `status` is simplified; `terminalStatus` keeps cancelled apart from failed. */
  'turn.finished': Where & SessionInfo & {
    turnId: string;
    status: 'success' | 'error';
    terminalStatus: 'completed' | 'failed' | 'cancelled';
    error?: string;
    senderId?: number;
    /** The reply text the user saw (plain); consumers decide whether to forward it. */
    output?: string;
  };
  /** A tool call of the CLI finished (dashboard insights). `target`: short file / command head, never output. */
  'tool.finished': Where & SessionInfo & { tool: string; target?: string; ok: boolean; durationMs?: number };
  /** The bot was added to a group (Telegram `my_chat_member`). Gate-able: deny = the bot leaves. */
  'chat.bot_added': Where & { operator?: Sender; chatTitle?: string; chatType?: string; isForum?: boolean };
}

export type EventName = keyof EventMap;
export type EventPayload<E extends EventName = EventName> = EventMap[E] & EventBase;
export type GateEvent = 'prompt.submit' | 'chat.bot_added';
export const GATE_EVENTS: readonly GateEvent[] = ['prompt.submit', 'chat.bot_added'];
export const EVENT_NAMES: readonly EventName[] = [
  'topic.new',
  'thread.reply',
  'prompt.submit',
  'outbound.send',
  'agent.send',
  'schedule.fired',
  'session.start',
  'session.exit',
  'session.idle',
  'session.requires_attention',
  'turn.finished',
  'tool.finished',
  'chat.bot_added',
];

export interface GateDecision {
  allow: boolean;
  /** Shown to the user on deny (at most 300 chars). */
  reason?: string;
}

type Listener = (p: EventPayload, name: EventName) => void | Promise<void>;
type Gate = (p: EventPayload) => Promise<GateDecision>;

export class EventBus {
  private listeners = new Map<EventName | '*', Set<Listener>>();
  private gates = new Map<GateEvent, Set<Gate>>();
  private openTurns = new Map<string, string>();

  /** Listen to one event or every event (`*`). Returns an unsubscribe function. */
  subscribe<E extends EventName>(event: E | '*', fn: (p: EventPayload<E>, name: E) => void | Promise<void>): () => void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(fn as Listener);
    this.listeners.set(event, set);
    return () => void set.delete(fn as Listener);
  }

  /** Notify listeners (asynchronously; never throws into the caller). */
  emit<E extends EventName>(event: E, payload: EventMap[E]): EventPayload<E> {
    const full = { event, emittedAt: new Date().toISOString(), ...stripUndefined(payload) } as EventPayload<E>;
    const fns = [...(this.listeners.get(event) ?? []), ...(this.listeners.get('*') ?? [])];
    if (!fns.length) return full;
    queueMicrotask(() => {
      for (const fn of fns) {
        try {
          const r = fn(full as EventPayload, event);
          if (r && typeof (r as Promise<void>).catch === 'function') (r as Promise<void>).catch((e) => warn(`events: ${event} listener`, e?.message || e));
        } catch (e: any) {
          warn(`events: ${event} listener`, e?.message || e);
        }
      }
    });
    return full;
  }

  /** Register a decision gate. Returns an unregister function. */
  addGate(event: GateEvent, fn: (p: EventPayload) => Promise<GateDecision>): () => void {
    const set = this.gates.get(event) ?? new Set();
    set.add(fn);
    this.gates.set(event, set);
    return () => void set.delete(fn);
  }

  hasGate(event: GateEvent): boolean {
    return !!this.gates.get(event)?.size;
  }

  /** Ask every gate in turn; the first deny wins. A throwing gate counts as allow (gates handle their own onError). */
  async gate<E extends GateEvent>(event: E, payload: EventMap[E]): Promise<GateDecision> {
    const set = this.gates.get(event);
    if (!set?.size) return { allow: true };
    const full = { event, emittedAt: new Date().toISOString(), ...stripUndefined(payload) } as EventPayload;
    for (const g of [...set]) {
      try {
        const d = await g(full);
        if (!d.allow) return { allow: false, reason: d.reason?.slice(0, 300) };
      } catch (e: any) {
        warn(`events: ${event} gate`, e?.message || e);
      }
    }
    return { allow: true };
  }

  // ---- turn ids: the core has no turn object, so the bus hands out one per session turn.

  /** Id of the session's open turn, opening one if needed. */
  openTurn(sessionId: string): string {
    let id = this.openTurns.get(sessionId);
    if (!id) {
      id = `turn_${crypto.randomUUID()}`;
      this.openTurns.set(sessionId, id);
    }
    return id;
  }

  /** Close the session's open turn and return its id (a fresh id when none was open, e.g. typed in the TUI). */
  closeTurn(sessionId: string): string {
    const id = this.openTurns.get(sessionId) ?? `turn_${crypto.randomUUID()}`;
    this.openTurns.delete(sessionId);
    return id;
  }

  currentTurn(sessionId: string): string | undefined {
    return this.openTurns.get(sessionId);
  }

  /** A provisional id for a turn whose session does not exist yet; `bindTurn` attaches it once it does. */
  newTurnId(): string {
    return `turn_${crypto.randomUUID()}`;
  }

  bindTurn(sessionId: string, id: string): void {
    if (!this.openTurns.has(sessionId)) this.openTurns.set(sessionId, id);
  }

  /** Tests: drop every listener and gate. */
  reset(): void {
    this.listeners.clear();
    this.gates.clear();
    this.openTurns.clear();
  }
}

function stripUndefined<T extends object>(o: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as T;
}

/** Attachment metadata for the prompt.submit gate (names only, never contents). */
export function attachmentMeta(files: string[] | undefined): { type: string; name: string }[] | undefined {
  if (!files?.length) return undefined;
  return files.map((f) => {
    const name = f.split('/').pop() ?? f;
    const type = /\.(png|jpe?g|webp|gif)$/i.test(name) ? 'image' : /\.(ogg|oga|mp3|m4a|wav)$/i.test(name) ? 'audio' : /\.(mp4|mov|webm)$/i.test(name) ? 'video' : 'file';
    return { type, name: name.replace(/^\d{10,}-/, '') };
  });
}

/** The process-wide bus. */
export const events = new EventBus();

// ---------------------------------------------------------------- core call-site helpers
// Kept here so each emit block in manager.ts / tg.ts stays a few lines long.

interface RecLike {
  id: string;
  agent: string;
  cwd: string;
  title?: string;
  target: { chatId: number; threadId?: number; bot?: string };
}

/** Where + session info of a session record. */
export function whereOf(rec: RecLike, bot?: string): Where & SessionInfo {
  return { bot: bot ?? rec.target.bot, chatId: rec.target.chatId, threadId: rec.target.threadId, sessionId: rec.id, agent: rec.agent, cwd: rec.cwd, title: rec.title };
}

/**
 * Manager.onMessage, before a session is created: topic.new / thread.reply and prompt.submit
 * notifications, then the prompt.submit gates (user messages only; automation is pre-configured
 * and bypasses them, like botmux). Returns the turn id and, on deny, the reason ('' = none given).
 */
export async function promptSubmit(
  m: { target: { chatId: number; threadId?: number; bot?: string }; text: string; messageId?: number; attachments?: string[]; fromId?: number; auto?: unknown },
  existing: RecLike | undefined,
  busy: boolean,
  bot: string,
  agent: string,
): Promise<{ turnId: string; denied?: string }> {
  const turnId = existing && busy ? events.openTurn(existing.id) : events.newTurnId();
  const where: Where & SessionInfo = existing ? whereOf(existing, bot) : { bot, chatId: m.target.chatId, threadId: m.target.threadId, agent };
  const sender = m.fromId ? { id: m.fromId } : undefined;
  if (!m.auto) events.emit(existing ? 'thread.reply' : 'topic.new', { ...where, messageId: m.messageId, sender, content: m.text, attachments: m.attachments });
  const payload: EventMap['prompt.submit'] = { ...where, turnId, messageId: m.messageId, sender, content: m.text, attachments: attachmentMeta(m.attachments), source: m.auto ? 'auto' : 'user' };
  events.emit('prompt.submit', payload);
  if (m.auto || !events.hasGate('prompt.submit')) return { turnId };
  const d = await events.gate('prompt.submit', payload);
  return d.allow ? { turnId } : { turnId, denied: d.reason ?? '' };
}

// Open tool calls per session: tool() starts a span, toolResult() (or the turn end) finishes it.
const openTools = new Map<string, { id?: string; summary: string; at: number }[]>();

/** "🔧 Bash: ls -la" → { tool: "Bash", target: "ls -la" }. */
export function parseToolSummary(s: string): { tool: string; target?: string } {
  const t = s.replace(/^[^\p{L}\p{N}]+/u, '').trim();
  const m = /^([\w.\-/]{1,60}?)(?::\s*|\s+)(.*)$/su.exec(t);
  if (!m) return { tool: t.slice(0, 60) || 'tool' };
  return { tool: m[1], ...(m[2].trim() ? { target: m[2].trim().slice(0, 120) } : {}) };
}

/** Runner `tool` event (manager.ts). */
export function toolStarted(rec: RecLike, summary: string, id?: string): void {
  const l = openTools.get(rec.id) ?? [];
  if (l.length >= 64) l.shift();
  l.push({ id, summary, at: Date.now() });
  openTools.set(rec.id, l);
}

/** Runner `toolResult` event; without an id the oldest open tool. Turn end: `all` flushes as ok. */
export function toolFinished(rec: RecLike, bot: string, id: string | undefined, ok: boolean, all = false): void {
  const l = openTools.get(rec.id);
  if (!l?.length) return;
  const done = all ? l.splice(0) : (() => {
    const i = id ? l.findIndex((x) => x.id === id) : 0;
    return i >= 0 ? l.splice(i, 1) : [];
  })();
  if (!l.length) openTools.delete(rec.id);
  const now = Date.now();
  for (const t of done) events.emit('tool.finished', { ...whereOf(rec, bot), ...parseToolSummary(t.summary), ok, durationMs: now - t.at });
}

/** Manager.endTurn: turn.finished, session.idle enter, and requires_attention for a failed turn. */
export function turnEnded(rec: RecLike, bot: string, state: 'done' | 'error' | 'interrupted', note: string | undefined, output: string | undefined, senderId?: number): void {
  const where = whereOf(rec, bot);
  toolFinished(rec, bot, undefined, true, true); // tools without a result event
  const turnId = events.closeTurn(rec.id);
  events.emit('turn.finished', {
    ...where,
    turnId,
    status: state === 'done' ? 'success' : 'error',
    terminalStatus: state === 'done' ? 'completed' : state === 'error' ? 'failed' : 'cancelled',
    ...(state === 'error' && note ? { error: note } : {}),
    senderId,
    output,
  });
  events.emit('session.idle', { ...where, transition: 'enter', prevState: 'busy', newState: 'idle', source: 'turn_end' });
  if (state === 'error') events.emit('session.requires_attention', { ...where, reason: 'turn_failed', ...(note ? { message: note } : {}) });
}
