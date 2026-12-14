import type { EventBus, EventPayload } from '../events.js';
import { isVirtual } from './virtual.js';

/**
 * Turn results (botmux: turn-results.md): a read-only, in-memory record of each turn with three
 * independent facts: did the CLI finish (`execution`), is there a final answer (`output`), and did
 * it reach Telegram (`deliveries`).
 *
 * Output source, best first: the last `tgmux send --response-kind final` of the turn (send-mode),
 * else the streamed reply text. Nothing here parses CLI transcripts.
 */

export interface TurnResult {
  version: 1;
  ref: { bot?: string; sessionId: string; turnId: string };
  source: { kind: 'telegram' | 'auto' | 'virtual'; chatId?: number; threadId?: number; messageId?: number; senderId?: number };
  execution: { status: 'running' | 'completed' | 'failed' | 'cancelled'; error?: string };
  output: { status: 'available' | 'empty' | 'unavailable'; format?: 'markdown'; source?: 'send' | 'reply'; content?: string; reason?: string };
  deliveries: { channel: 'telegram'; status: 'delivered' | 'unknown' | 'suppressed'; chatId?: number; messages: { kind: 'primary' | 'message' | 'attachment'; messageId: number }[] }[];
  startedAt?: string;
  finishedAt?: string;
}

interface Entry {
  r: TurnResult;
  /** The last agent send of the turn, and whether it was marked final. */
  sends: { text: string; final: boolean }[];
  messages: { kind: 'text' | 'file' | 'photo'; id?: number }[];
  at: number;
  size: number;
}

const MAX_TURNS = 128;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_RESULT = 1024 * 1024;
const KEEP_DONE_MS = 15 * 60_000;
const KEEP_OPEN_MS = 5 * 60_000 + 24 * 3600_000; // open turns may run long; cap at a day

/** The final answer of a turn from its sends and reply text. */
export function pickOutput(sends: { text: string; final: boolean }[], reply: string | undefined): { content: string; source: 'send' | 'reply' } | undefined {
  const fin = [...sends].reverse().find((s) => s.final);
  if (fin) return { content: fin.text, source: 'send' };
  if (reply?.trim()) return { content: reply, source: 'reply' };
  return undefined;
}

export class TurnLedger {
  private turns = new Map<string, Entry>();
  /** sessionId -> open turn id */
  private open = new Map<string, string>();
  private bytes = 0;
  private unsubs: (() => void)[] = [];

  constructor(private now: () => number = Date.now) {}

  private bus?: EventBus;

  /** Open turn of a session: seen in prompt.submit, or bound by the core after creating the session. */
  private openTurn(sessionId: string, p: { bot?: string; chatId?: number; threadId?: number }): Entry | undefined {
    let id = this.open.get(sessionId);
    if (!id) {
      id = this.bus?.currentTurn(sessionId);
      if (!id) return undefined;
      this.open.set(sessionId, id);
    }
    return this.turns.get(id) ?? this.entry(sessionId, id, p);
  }

  attach(bus: EventBus): () => void {
    this.bus = bus;
    this.unsubs.push(
      bus.subscribe('prompt.submit', (p) => this.onSubmit(p)),
      bus.subscribe('agent.send', (p) => this.onAgentSend(p)),
      bus.subscribe('outbound.send', (p) => this.onOutbound(p)),
      bus.subscribe('turn.finished', (p) => this.onFinished(p)),
    );
    return () => this.unsubs.splice(0).forEach((u) => u());
  }

  private entry(sessionId: string, turnId: string, p: { bot?: string; chatId?: number; threadId?: number }): Entry {
    let e = this.turns.get(turnId);
    if (!e) {
      e = {
        r: {
          version: 1,
          ref: { bot: p.bot, sessionId, turnId },
          source: { kind: isVirtual({ chatId: p.chatId ?? 0 }) ? 'virtual' : 'telegram', chatId: p.chatId, threadId: p.threadId },
          execution: { status: 'running' },
          output: { status: 'unavailable', reason: 'result_not_settled' },
          deliveries: [],
          startedAt: new Date(this.now()).toISOString(),
        },
        sends: [],
        messages: [],
        at: this.now(),
        size: 0,
      };
      this.turns.set(turnId, e);
      this.prune();
    }
    return e;
  }

  private onSubmit(p: EventPayload<'prompt.submit'>): void {
    if (!p.sessionId) return; // a new session: the turn is recorded when it finishes (sessionId known then)
    const e = this.entry(p.sessionId, p.turnId, p);
    if (p.source === 'auto') e.r.source.kind = isVirtual({ chatId: p.chatId ?? 0 }) ? 'virtual' : 'auto';
    if (p.messageId) e.r.source.messageId = p.messageId;
    if (p.sender?.id) e.r.source.senderId = p.sender.id;
    this.open.set(p.sessionId, p.turnId);
  }

  private onAgentSend(p: EventPayload<'agent.send'>): void {
    if (!p.sessionId || !p.text) return;
    // The send names its turn (taken when it was received): attribute it there, not to whatever turn is open now.
    const e = p.turnId ? this.entry(p.sessionId, p.turnId, p) : this.openTurn(p.sessionId, p);
    if (!e) {
      this.pendingSends(p.sessionId).push({ text: p.text, final: p.responseKind === 'final' });
      return;
    }
    e.sends.push({ text: p.text, final: p.responseKind === 'final' });
  }

  private early = new Map<string, { text: string; final: boolean }[]>();
  private pendingSends(sessionId: string) {
    let l = this.early.get(sessionId);
    if (!l) this.early.set(sessionId, (l = []));
    if (l.length > 20) l.shift();
    return l;
  }

  private onOutbound(p: EventPayload<'outbound.send'>): void {
    if (!p.sessionId) return;
    const e = this.openTurn(p.sessionId, p);
    if (e && e.r.execution.status === 'running') e.messages.push({ kind: p.kind, id: p.messageId });
  }

  private onFinished(p: EventPayload<'turn.finished'>): void {
    if (!p.sessionId) return;
    const e = this.entry(p.sessionId, p.turnId, p);
    this.open.delete(p.sessionId);
    const early = this.early.get(p.sessionId);
    if (early) {
      e.sends.unshift(...early);
      this.early.delete(p.sessionId);
    }
    e.r.execution = { status: p.terminalStatus, ...(p.error ? { error: p.error } : {}) };
    e.r.finishedAt = new Date(this.now()).toISOString();
    e.at = this.now();
    if (p.terminalStatus !== 'completed') {
      e.r.output = { status: 'unavailable', reason: p.terminalStatus };
    } else {
      const out = pickOutput(e.sends, p.output);
      if (!out) e.r.output = { status: 'empty' };
      else if (Buffer.byteLength(out.content) > MAX_RESULT) e.r.output = { status: 'unavailable', reason: 'result_too_large' };
      else e.r.output = { status: 'available', format: 'markdown', source: out.source, content: out.content };
    }
    const virtual = e.r.source.kind === 'virtual';
    const msgs = e.messages.filter((m) => typeof m.id === 'number').map((m, i) => ({ kind: (m.kind === 'text' ? (i === 0 ? 'primary' : 'message') : 'attachment') as 'primary' | 'message' | 'attachment', messageId: m.id! }));
    e.r.deliveries = [{ channel: 'telegram', status: virtual ? 'suppressed' : msgs.length ? 'delivered' : 'unknown', chatId: virtual ? undefined : p.chatId, messages: msgs }];
    this.bytes -= e.size;
    e.size = Buffer.byteLength(JSON.stringify(e.r));
    this.bytes += e.size;
    this.prune();
  }

  private prune(): void {
    const now = this.now();
    for (const [id, e] of this.turns) {
      const done = e.r.execution.status !== 'running';
      if (now - e.at > (done ? KEEP_DONE_MS : KEEP_OPEN_MS)) this.drop(id, e);
    }
    while (this.turns.size > MAX_TURNS || this.bytes > MAX_BYTES) {
      const [id, e] = this.turns.entries().next().value as [string, Entry];
      this.drop(id, e);
    }
  }

  private drop(id: string, e: Entry): void {
    this.turns.delete(id);
    this.bytes -= e.size;
    if (this.open.get(e.r.ref.sessionId) === id) this.open.delete(e.r.ref.sessionId);
  }

  /** `ready` (finished), `not_ready` (still running), `not_found`. */
  get(turnId: string, sessionId?: string): { status: 'ready' | 'not_ready' | 'not_found'; result?: TurnResult } {
    this.prune();
    const e = this.turns.get(turnId);
    if (!e || (sessionId && e.r.ref.sessionId !== sessionId)) return { status: 'not_found' };
    return { status: e.r.execution.status === 'running' ? 'not_ready' : 'ready', result: e.r };
  }

  /** Recent turns of a session, newest first. */
  list(sessionId: string): TurnResult[] {
    this.prune();
    return [...this.turns.values()].filter((e) => e.r.ref.sessionId === sessionId).map((e) => e.r).reverse();
  }

  /**
   * Send-mode final of one turn (the trigger API prefers it to reply text). Correlated by turn id:
   * never another turn of the session, even one that started or finished since. The message that
   * opened the turn is answered by its first final (later finals answer queued follow-ups).
   */
  finalSend(sessionId: string, turnId: string): string | undefined {
    const e = this.turns.get(turnId);
    if (!e || e.r.ref.sessionId !== sessionId) return undefined;
    return e.sends.find((s) => s.final)?.text;
  }
}
