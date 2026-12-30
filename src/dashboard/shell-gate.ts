/**
 * Lock in front of the host terminal. The token login (role owner) is not enough for a shell:
 *
 *  1. The feature is off until `tgmux dashboard shell on <id>` on the host registers a global admin
 *     (`dashboard.hostTerminal.users`). Neither the bot nor a dashboard page can do that.
 *  2. Each use needs a confirmation in Telegram by a registered admin, who has to press the number
 *     shown on the page (so that a request somebody else started is not confirmed by habit).
 *  3. The unlock belongs to one browser session. It ends after IDLE_MS without input, after MAX_MS,
 *     on logout, on `/dash shell lock` and when the daemon restarts (nothing is stored on disk).
 */
import crypto from 'node:crypto';
import { audit } from '../audit.js';
import { hasNonce } from './auth.js';
import { log } from '../log.js';
import { t } from '../i18n/index.js';

export const PENDING_MS = 3 * 60_000;
export const IDLE_MS = 15 * 60_000;
export const MAX_MS = 2 * 60 * 60_000;
/** Requests per window over all browsers: whoever holds a stolen login cannot flood the admins. */
const REQ_MAX = 6;
const REQ_WINDOW_MS = 10 * 60_000;

/** Callback data prefix of the card's buttons. */
export const SHELL_CB = 'hsh';

export type CardState = 'pending' | 'open' | Ended;

export interface ShellRequest {
  id: string;
  /** Hash of the browser session. */
  key: string;
  code: string;
  choices: string[];
  remote: string;
  agent: string;
  createdAt: number;
}

export interface GateStatus {
  state: 'locked' | 'pending' | 'open';
  /** Number to press in Telegram (pending). */
  code?: string;
  /** Milliseconds until the current state ends (pending, open). */
  left?: number;
  /** Why the last request or unlock ended. */
  last?: Ended;
}

/** `unanswered`: nobody pressed a button in time. */
type Ended = 'denied' | 'unanswered' | 'expired' | 'locked';

export interface GateDeps {
  /** Registered people who are still global admins. */
  users(): number[];
  /** Send the card to these people; the result updates every card sent. Rejects when nobody got it. */
  notify(to: number[], r: ShellRequest): Promise<(state: CardState, by?: number | 'cli') => void>;
  now?(): number;
}

interface Entry {
  req: ShellRequest;
  state: 'pending' | 'open';
  update: (state: CardState, by?: number | 'cli') => void;
  openedAt: number;
  /** Who confirmed (open). */
  by?: number;
  lastInput: number;
}

/**
 * Names a browser session; the session value is a credential, so only its hash is kept. '' for a login
 * from before cookies had a random part: whoever has the token could work such a cookie out and
 * share its unlock, so it never opens.
 */
export const sessionKey = (session: string): string =>
  hasNonce(session) ? crypto.createHash('sha256').update(session).digest('hex') : '';

export class ShellLockedError extends Error {
  constructor(
    message: string,
    readonly status = 429,
  ) {
    super(message);
  }
}

export class ShellGate {
  private entries = new Map<string, Entry>();
  private last = new Map<string, Ended>();
  private requests: number[] = [];
  private timer?: NodeJS.Timeout;

  constructor(private d: GateDeps) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  enabled(): boolean {
    return this.d.users().length > 0;
  }

  private until(e: Entry): number {
    return e.state === 'pending' ? e.req.createdAt + PENDING_MS : Math.min(e.openedAt + MAX_MS, e.lastInput + IDLE_MS);
  }

  /** The entry if it still holds; ends it otherwise. */
  private live(key: string): Entry | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (this.now() >= this.until(e)) {
      this.end(e, e.state === 'open' ? 'expired' : 'unanswered');
      return undefined;
    }
    // Turned off, or whoever confirmed is no longer registered.
    if (e.state === 'open' ? !this.d.users().includes(e.by!) : !this.enabled()) {
      this.end(e, 'locked');
      return undefined;
    }
    return e;
  }

  private end(e: Entry, why: Ended, by?: number | 'cli'): void {
    if (this.entries.get(e.req.key) !== e) return;
    this.entries.delete(e.req.key);
    this.last.set(e.req.key, why);
    if (this.last.size > 200) this.last.delete(this.last.keys().next().value!);
    audit('dashboard.shell_gate', { action: e.state === 'open' ? 'lock' : why, reason: why, request: e.req.id, by, remote: e.req.remote });
    log(`dashboard: host terminal ${e.state === 'open' ? 'locked' : 'request ended'} (${why})`);
    e.update(why, by);
    if (!this.entries.size) this.stop();
  }

  async request(key: string, from: { remote: string; agent: string }): Promise<GateStatus> {
    if (!key) throw new ShellLockedError(t('dashboard.shell.oldLogin'), 409);
    if (this.live(key)) return this.status(key);
    const now = this.now();
    this.requests = this.requests.filter((x) => now - x < REQ_WINDOW_MS);
    if (this.requests.length >= REQ_MAX) throw new ShellLockedError(t('dashboard.shell.tooMany'));
    this.requests.push(now);
    const nums = new Set<string>();
    while (nums.size < 3) nums.add(String(crypto.randomInt(10, 100)));
    const choices = [...nums];
    const req: ShellRequest = { id: crypto.randomBytes(6).toString('hex'), key, code: choices[crypto.randomInt(3)], choices, remote: from.remote, agent: from.agent, createdAt: now };
    const e: Entry = { req, state: 'pending', update: () => {}, openedAt: 0, lastInput: 0 };
    this.entries.set(key, e);
    this.last.delete(key);
    audit('dashboard.shell_gate', { action: 'request', request: req.id, remote: from.remote, agent: from.agent });
    try {
      const update = await this.d.notify(this.d.users(), req);
      e.update = update;
      // Answered or cancelled while the cards were still being sent.
      if (this.entries.get(key) !== e) update(this.last.get(key) ?? 'locked');
      else if (e.state === 'open') update('open', e.by);
    } catch (err) {
      if (this.entries.get(key) === e) this.entries.delete(key);
      this.requests.pop();
      throw err;
    }
    this.timer ??= setInterval(() => [...this.entries.keys()].forEach((k) => this.live(k)), 5000).unref();
    return this.status(key);
  }

  status(key: string): GateStatus {
    const e = this.live(key);
    if (!e) return { state: 'locked', last: this.last.get(key) };
    return { state: e.state, left: Math.max(0, this.until(e) - this.now()), ...(e.state === 'pending' ? { code: e.req.code } : {}) };
  }

  open(key: string): boolean {
    return this.live(key)?.state === 'open';
  }

  /** Input arrived: the idle clock starts again. */
  touch(key: string): void {
    const e = this.live(key);
    if (e?.state === 'open') e.lastInput = this.now();
  }

  /** Card buttons: `hsh:<id>:<number>` | `hsh:<id>:no` | `hsh:<id>:lock`. Returns the toast. */
  callback(data: string, userId: number): string {
    const [, id, what] = data.split(':');
    const e = [...this.entries.values()].find((x) => x.req.id === id);
    if (!this.d.users().includes(userId)) {
      audit('dashboard.shell_gate', { action: 'refused', request: id, by: userId });
      return t('dashboard.shell.notYou');
    }
    if (!e || !this.live(e.req.key)) return t('dashboard.shell.gone');
    if (what === 'lock' || what === 'no') {
      this.end(e, what === 'no' ? 'denied' : 'locked', userId);
      return t(what === 'no' ? 'dashboard.shell.denied' : 'dashboard.shell.locked');
    }
    if (e.state !== 'pending') return t('dashboard.shell.gone');
    if (what !== e.req.code) {
      this.end(e, 'denied', userId);
      return t('dashboard.shell.wrong');
    }
    e.state = 'open';
    e.by = userId;
    e.openedAt = e.lastInput = this.now();
    audit('dashboard.shell_gate', { action: 'unlock', request: id, by: userId, remote: e.req.remote });
    log(`dashboard: host terminal unlocked by ${userId}`);
    e.update('open', userId);
    return t('dashboard.shell.opened');
  }

  /** Lock one browser session, or all. Returns how many were open or waiting. */
  lock(key?: string, by?: number | 'cli'): number {
    const list = [...this.entries.values()].filter((e) => key === undefined || e.req.key === key);
    for (const e of list) this.end(e, 'locked', by);
    if (key === undefined) this.requests = [];
    return list.length;
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
