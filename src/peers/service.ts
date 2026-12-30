/**
 * Sessions talking to sessions: `tgmux peers`, `tgmux ask <name> <question>`, `tgmux assign <name> <task>`.
 *
 * The addressee answers in its own chat, as an ordinary (automated) turn; the text of its final goes
 * back to the session that asked. A quick answer is picked up by the waiting `tgmux ask` (it polls),
 * a later one starts a turn in the asking session. Both chats show what was asked.
 *
 * Who may reach whom: the person behind the asking turn must be an admin of the addressee's bot, or
 * the owner of that session. Neither the agent nor a guest of a group gets further than that person.
 * A session that is answering another one may pass a question on once, never back, and may not assign work.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { isAdmin } from '../admin.js';
import { isVirtual } from '../api/virtual.js';
import { audit } from '../audit.js';
import { t } from '../i18n/index.js';
import { withTargetLocale } from '../i18n/resolve.js';
import type { Config } from '../config.js';
import type { EventBus } from '../events.js';
import { warn } from '../log.js';
import { UserError, type AutoResult, type InboundMessage } from '../manager.js';
import { escapeHtml } from '../render.js';
import { readPrivateFile, writePrivateFileAtomic } from '../secure-fs.js';
import { SENTINEL } from '../sendmode/prompts.js';
import { botOf, type SessionRec, type Store, type Target } from '../store.js';
import { runsSandboxed } from '../access/opts.js';

export type PeerKind = 'ask' | 'task';
export type PeerState = 'queued' | 'running' | 'done' | 'failed';

export interface PeerRequest {
  id: string;
  kind: PeerKind;
  /** Session ids. */
  from: string;
  to: string;
  fromName: string;
  toName: string;
  /** The person on whose behalf it is asked. */
  user: number;
  text: string;
  /** Sessions waiting on this answer, oldest first (`from` is the last one). */
  path: string[];
  state: PeerState;
  createdAt: number;
  finishedAt?: number;
  answer?: string;
  error?: string;
  /** The asking session has the answer (or was told that there is none). */
  delivered?: boolean;
}

export interface PeerRow {
  id: string;
  name: string;
  agent: string;
  cwd: string;
  state: 'busy' | 'idle' | 'stopped';
  lastActive: number;
  about?: string;
}

/** What `tgmux ask` / `assign` / `ask --wait` print. */
export interface PeerView {
  id: string;
  kind: PeerKind;
  to: string;
  state: PeerState;
  answer?: string;
  error?: string;
  /** The asking session is itself answering somebody: it must not finish without this answer. */
  nested?: boolean;
}

export interface PeerDeps {
  file: string;
  cfg: Pick<Config, 'admins' | 'allowedUsers' | 'bots' | 'agents'>;
  store: Pick<Store, 'get' | 'listActive' | 'chatSettings' | 'setChatSettings'>;
  bus: EventBus;
  onMessage: (m: InboundMessage) => Promise<AutoResult | void>;
  busy: (sessionId: string) => boolean;
  running: (sessionId: string) => boolean;
  lastActivity: (sessionId: string) => number;
  callerOf: (sessionId: string) => number | undefined;
  send: (target: Target, html: string) => Promise<unknown>;
  now?: () => number;
  /** Tests: polling step and the time a finished answer waits for `tgmux ask` to fetch it. */
  tickMs?: number;
  pickupMs?: number;
}

const MAX_TEXT = 8000;
const MAX_ANSWER = 20_000;
const MAX_DEPTH = 2;
const PER_10_MIN = 12;
/** Without a message from a person in between: stops two sessions that keep each other going. */
const PER_DAY_ALONE = 30;
const DAY = 24 * 3600_000;
export const TIMEOUT_MS: Record<PeerKind, number> = { ask: 30 * 60_000, task: 6 * 3600_000 };

/** Name shown and accepted as address; private chats have no group name. */
export const peerName = (r: Pick<SessionRec, 'id' | 'title' | 'target'>) => r.title ?? (r.target.chatId > 0 ? `${t('core.peers.dm')} ` : '') + r.id.slice(0, 8);
const open = (r: PeerRequest) => r.state === 'queued' || r.state === 'running';

export class PeerService {
  private reqs = new Map<string, PeerRequest>();
  private polled = new Map<string, number>();
  private timers = new Map<string, NodeJS.Timeout>();
  /** Per session: one thing at a time (its questions, and answers coming back to it). */
  private chains = new Map<string, Promise<void>>();
  /** Open turns that a person started or joined. */
  private humanTurns = new Set<string>();
  private lastHuman = new Map<string, number>();
  /** turn id → text of its final send. */
  private finals = new Map<string, string>();
  private unsubs: (() => void)[] = [];
  private stopped = false;

  constructor(private d: PeerDeps) {
    this.load();
    this.unsubs.push(
      d.bus.subscribe('prompt.submit', (p) => {
        if (p.source !== 'user') return;
        this.humanTurns.add(p.turnId);
        if (this.humanTurns.size > 500) this.humanTurns.delete(this.humanTurns.values().next().value!);
        if (p.sessionId) this.lastHuman.set(p.sessionId, this.now());
      }),
      d.bus.subscribe('agent.send', (p) => {
        if (p.responseKind !== 'final' || p.dm || !p.sessionId || !this.serving(p.sessionId)) return;
        this.finals.set(p.sessionId, [p.text ?? '', ...(p.files ?? [])].filter(Boolean).join('\n'));
      }),
    );
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  // ---------------------------------------------------------------- who may reach whom

  /** The person behind the session's current turn. */
  private userOf(rec: SessionRec): number {
    const user = this.serving(rec.id)?.user ?? this.d.callerOf(rec.id);
    if (!user) throw new UserError(t('core.peers.noUser'));
    return user;
  }

  /** The request this session is working on right now. */
  private serving(sessionId: string): PeerRequest | undefined {
    for (const r of this.reqs.values()) if (r.to === sessionId && r.state === 'running') return r;
    return undefined;
  }

  private sandboxed(rec: SessionRec): boolean {
    return runsSandboxed(this.d.cfg, rec.agent, botOf(rec.target));
  }

  private isOff(rec: SessionRec): boolean {
    return !!this.d.store.chatSettings(rec.target.chatId, botOf(rec.target)).peersOff;
  }

  private mayReach(me: SessionRec, user: number, to: SessionRec): boolean {
    if (to.id === me.id || isVirtual(to.target)) return false;
    if (this.sandboxed(me) && !this.sandboxed(to)) return false; // a way out of the sandbox
    return isAdmin(this.d.cfg, user, botOf(to.target)) || to.ownerId === user;
  }

  private reachable(me: SessionRec): SessionRec[] {
    const user = this.userOf(me);
    return this.d.store.listActive().filter((r) => this.mayReach(me, user, r));
  }

  /** By session id (4+ characters), exact name, or a part of the name that fits one session only. */
  find(me: SessionRec, ref: string): SessionRec {
    const want = ref.trim().replace(/^\[|\]$/g, '').toLowerCase();
    const all = this.reachable(me);
    const pick = (hits: SessionRec[]) => {
      if (hits.length > 1) throw new UserError(t('core.peers.ambiguous', { ref, list: hits.map((r) => `${peerName(r)} [${r.id.slice(0, 8)}]`).join(', ') }));
      return hits[0];
    };
    const hit = want
      ? pick(all.filter((r) => peerName(r).toLowerCase() === want)) ?? (want.length >= 4 ? pick(all.filter((r) => r.id.startsWith(want))) : undefined) ?? pick(all.filter((r) => peerName(r).toLowerCase().includes(want)))
      : undefined;
    if (!hit) throw new UserError(t('core.peers.notFound', { ref }));
    if (this.isOff(hit)) throw new UserError(t('core.peers.isOff', { name: peerName(hit) }));
    return hit;
  }

  list(me: SessionRec): PeerRow[] {
    return this.reachable(me)
      .filter((r) => !this.isOff(r))
      .map((r): PeerRow => {
        const about = r.lastPrompt && !r.lastPrompt.startsWith('<') ? r.lastPrompt.replace(/\s+/g, ' ').slice(0, 80) : undefined;
        return { id: r.id, name: peerName(r), agent: r.agent, cwd: r.cwd, state: this.d.busy(r.id) ? 'busy' : this.d.running(r.id) ? 'idle' : 'stopped', lastActive: this.d.lastActivity(r.id), ...(about ? { about } : {}) };
      })
      .sort((a, b) => b.lastActive - a.lastActive);
  }

  // ---------------------------------------------------------------- asking

  async request(me: SessionRec, kind: PeerKind, ref: string, message: string): Promise<PeerView> {
    const text = message.trim();
    if (!text) throw new UserError(t('core.peers.empty'));
    if (text.length > MAX_TEXT) throw new UserError(t('core.peers.tooLong', { max: MAX_TEXT }));
    const parent = this.serving(me.id);
    if (kind === 'task') {
      const turn = this.d.bus.currentTurn(me.id);
      if (parent || !turn || !this.humanTurns.has(turn)) throw new UserError(t('core.peers.taskNeedsUser'));
    }
    const to = this.find(me, ref);
    const path = [...(parent?.path ?? []), me.id];
    if (path.includes(to.id)) throw new UserError(t('core.peers.loop', { name: peerName(to) }));
    if (path.length > MAX_DEPTH) throw new UserError(t('core.peers.tooDeep'));
    this.rateLimit(me.id);
    const r: PeerRequest = {
      id: crypto.randomBytes(4).toString('hex'), kind, from: me.id, to: to.id, fromName: peerName(me), toName: peerName(to),
      user: this.userOf(me), text, path, state: 'queued', createdAt: this.now(),
    };
    this.reqs.set(r.id, r);
    this.polled.set(r.id, this.now());
    this.save();
    audit('peer.request', { id: r.id, kind, from: me.id, to: to.id, userId: r.user });
    this.arm(r);
    this.enqueue(r);
    await this.d.send(me.target, t(`core.peers.notice.out.${kind}`, { name: escapeHtml(r.toName), text: escapeHtml(preview(text)) })).catch((e) => warn('peers: notice', e?.message));
    return this.view(r);
  }

  /** `tgmux ask` waiting for the answer. Handing out a settled request counts as its delivery. */
  result(me: SessionRec, id: string): PeerView {
    const r = this.reqs.get(id.trim());
    if (!r || r.from !== me.id) throw new UserError(t('core.peers.noRequest', { id }));
    this.polled.set(r.id, this.now());
    if (!open(r) && !r.delivered) {
      r.delivered = true;
      this.save();
    }
    return this.view(r);
  }

  private view(r: PeerRequest): PeerView {
    return { id: r.id, kind: r.kind, to: r.toName, state: r.state, ...(r.answer !== undefined ? { answer: r.answer } : {}), ...(r.error ? { error: r.error } : {}), ...(r.path.length > 1 ? { nested: true } : {}) };
  }

  private rateLimit(from: string): void {
    const now = this.now();
    const mine = [...this.reqs.values()].filter((r) => r.from === from).map((r) => r.createdAt);
    const alone = Math.max(now - DAY, this.lastHuman.get(from) ?? 0);
    if (mine.filter((x) => now - x < 10 * 60_000).length >= PER_10_MIN || mine.filter((x) => x > alone).length >= PER_DAY_ALONE) throw new UserError(t('core.peers.rateLimited'));
  }

  // ---------------------------------------------------------------- answering

  /** Run `fn` after everything queued for this session, once it is idle. */
  private whenFree(sessionId: string, still: () => boolean, fn: () => Promise<void>): void {
    const run = (this.chains.get(sessionId) ?? Promise.resolve()).then(async () => {
      while (!this.stopped && still() && this.d.busy(sessionId)) await sleep(this.d.tickMs ?? 500);
      if (!this.stopped && still()) await fn();
    }).catch((e) => warn('peers', e?.message || e));
    this.chains.set(sessionId, run);
    void run.then(() => {
      if (this.chains.get(sessionId) === run) this.chains.delete(sessionId);
    });
  }

  private enqueue(r: PeerRequest): void {
    this.whenFree(r.to, () => r.state === 'queued', async () => {
      const rec = this.d.store.get(r.to);
      if (!rec || rec.status !== 'active') return this.settle(r, { error: 'closed' });
      r.state = 'running';
      this.finals.delete(r.to);
      this.save();
      try {
        const m = withTargetLocale(rec.target, (): InboundMessage => ({
          target: rec.target,
          text: t(`prompts.peers.${r.kind}`, { from: attr(r.fromName), text: inert(r.text) }),
          fromId: r.user,
          auto: { notice: t(`core.peers.notice.in.${r.kind}`, { name: escapeHtml(r.fromName), text: escapeHtml(preview(r.text)) }) },
        }));
        const res = await this.d.onMessage(m);
        if (!res) throw new Error('not dispatched');
        const state = await res.done;
        const reply = (await res.output?.catch(() => '')) ?? '';
        await Promise.resolve(); // the final's event is delivered in a microtask
        this.finish(r, state, reply);
      } catch (e: any) {
        if (!this.stopped) this.settle(r, { error: 'failed', detail: String(e?.message || e) });
      }
    });
  }

  private finish(r: PeerRequest, state: 'done' | 'error' | 'interrupted', reply: string): void {
    if (this.stopped) return; // picked up again by resume()
    const text = (this.finals.get(r.to) ?? reply).trim();
    this.finals.delete(r.to);
    // A final that went out counts, however the CLI ended afterwards.
    if (text && text !== SENTINEL && (state === 'done' || text !== reply.trim())) return this.settle(r, { answer: text });
    this.settle(r, state === 'done' ? { error: 'noAnswer' } : state === 'interrupted' ? { error: 'stopped' } : { error: 'failed', detail: reply });
  }

  private settle(r: PeerRequest, o: { answer?: string; error?: 'closed' | 'failed' | 'noAnswer' | 'stopped' | 'timeout' | 'restarted'; detail?: string }): void {
    if (!open(r)) return;
    clearTimeout(this.timers.get(r.id));
    this.timers.delete(r.id);
    r.finishedAt = this.now();
    if (o.answer !== undefined) {
      r.state = 'done';
      r.answer = o.answer.length > MAX_ANSWER ? `${o.answer.slice(0, MAX_ANSWER)}\n…` : o.answer;
    } else {
      r.state = 'failed';
      const from = this.d.store.get(r.from);
      const say = () => t(`core.peers.error.${o.error!}`, { name: r.toName }) + (o.detail?.trim() ? ` (${o.detail.trim().slice(-300)})` : '');
      r.error = from ? withTargetLocale(from.target, say) : say();
    }
    this.save();
    audit('peer.settled', { id: r.id, state: r.state, ...(o.error ? { error: o.error } : {}) });
    this.bringBack(r);
  }

  /** Give `tgmux ask` the time to fetch the answer; if nobody waits for it, start a turn with it. */
  private bringBack(r: PeerRequest): void {
    const grace = this.d.pickupMs ?? 5000;
    const waiting = this.now() - (this.polled.get(r.id) ?? 0) < grace;
    setTimeout(() => {
      this.whenFree(r.from, () => !r.delivered, async () => {
        r.delivered = true;
        this.save();
        const from = this.d.store.get(r.from);
        if (!from) return;
        const ok = r.state === 'done';
        const lost = async () => void (await this.d.send(from.target, withTargetLocale(from.target, () => t(`core.peers.notice.${ok ? 'late' : 'lateFailed'}`, { name: escapeHtml(r.toName), text: escapeHtml(preview(r.answer ?? r.error ?? '', 3000)) }))).catch(() => {}));
        if (from.status !== 'active') return lost(); // the session was closed meanwhile: the people there still get it
        const m = withTargetLocale(from.target, (): InboundMessage => ({
          target: from.target,
          text: t(ok ? 'prompts.peers.answer' : 'prompts.peers.noAnswer', { from: attr(r.toName), id: r.id, question: inert(preview(r.text)), text: inert(r.answer ?? r.error ?? '') }),
          fromId: r.user,
          auto: { notice: t(ok ? 'core.peers.notice.back' : 'core.peers.notice.backFailed', { name: escapeHtml(r.toName) }) },
        }));
        await this.d.onMessage(m).catch((e) => (warn('peers: answer', e?.message || e), lost()));
      });
    }, waiting ? grace : 0).unref?.();
  }

  private arm(r: PeerRequest): void {
    const left = Math.max(0, r.createdAt + TIMEOUT_MS[r.kind] - this.now());
    const timer = setTimeout(() => this.settle(r, { error: 'timeout' }), left);
    timer.unref?.();
    this.timers.set(r.id, timer);
  }

  // ---------------------------------------------------------------- restart

  /** After the sessions are restored: carry on with what was open when the daemon stopped. */
  resume(): void {
    for (const r of this.reqs.values()) {
      if (!open(r)) {
        if (!r.delivered) this.bringBack(r);
        continue;
      }
      this.arm(r);
      if (r.state === 'running' && this.d.busy(r.to)) {
        // Its turn survived the restart.
        const off = this.d.bus.subscribe('turn.finished', (p) => {
          if (p.sessionId !== r.to) return;
          off();
          this.finish(r, p.terminalStatus === 'completed' ? 'done' : p.terminalStatus === 'cancelled' ? 'interrupted' : 'error', p.output ?? p.error ?? '');
        });
        this.unsubs.push(off);
      } else if (r.state === 'running' && r.kind === 'task') {
        this.settle(r, { error: 'restarted' }); // half-done work is not started a second time
      } else {
        r.state = 'queued';
        this.enqueue(r);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    for (const x of this.timers.values()) clearTimeout(x);
    for (const u of this.unsubs.splice(0)) u();
  }

  private load(): void {
    if (!fs.existsSync(this.d.file)) return;
    try {
      const list = JSON.parse(readPrivateFile(this.d.file)) as PeerRequest[];
      for (const r of list) this.reqs.set(r.id, r);
    } catch (e: any) {
      warn('peers: cannot read', this.d.file, e?.message);
    }
  }

  private save(): void {
    const now = this.now();
    for (const r of this.reqs.values()) {
      if (r.delivered && now - (r.finishedAt ?? r.createdAt) > DAY) {
        this.reqs.delete(r.id);
        this.polled.delete(r.id);
      }
    }
    try {
      writePrivateFileAtomic(this.d.file, JSON.stringify([...this.reqs.values()], null, 1));
    } catch (e: any) {
      warn('peers: cannot save', e?.message);
    }
  }

  // ---------------------------------------------------------------- /peers

  /** `/peers [on|off]`: may other sessions reach the sessions of this chat? */
  command(target: Target, arg: string): string {
    const a = arg.trim().toLowerCase();
    const bot = botOf(target);
    if (a === 'on' || a === 'off') {
      this.d.store.setChatSettings(target.chatId, { peersOff: a === 'off' ? true : undefined }, bot);
      audit('peer.switch', { chatId: target.chatId, on: a === 'on' });
    } else if (a && a !== 'status') return t('core.peers.usage');
    const off = this.d.store.chatSettings(target.chatId, bot).peersOff;
    const recent = [...this.reqs.values()]
      .filter((r) => [r.from, r.to].some((id) => {
        const rec = this.d.store.get(id);
        return rec?.target.chatId === target.chatId && botOf(rec.target) === bot;
      }))
      .slice(-5)
      .map((r) => `• ${escapeHtml(r.fromName)} → ${escapeHtml(r.toName)}: ${escapeHtml(preview(r.text, 60))} <i>(${t(`core.peers.state.${r.state}`)})</i>`);
    return [t(off ? 'core.peers.status.off' : 'core.peers.status.on'), ...(recent.length ? ['', t('core.peers.recent'), ...recent] : [])].join('\n');
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const preview = (s: string, max = 300) => (s.length > max ? `${s.slice(0, max)}…` : s);
const attr = (s: string) => s.replace(/["<>\r\n]+/g, ' ').trim();
/** Text of another session must not close our block or open one of tgmux's own. */
const inert = (s: string) => s.replace(/<(?=\/?(?:tgmux_\w+|user_message|sender|session_id|chat|attachments|role|whiteboard)\b)/gi, '\u2039');
