/**
 * Per-turn rotating IPC credentials (botmux: "per-turn rotating credential bound to its session").
 *
 * Every session still has its long-lived secret (TGMUX_SECRET, state.json). On top of it the
 * daemon mints short-lived tokens:
 *
 *   - turn token: minted when a turn starts, written to $TGMUX_HOME/run/turn/<session>/token
 *     (0600, dir 0700, atomic replace). tmux agents read it on every `tgmux send|history|
 *     schedule|ask|handoff` call (env TGMUX_TURN_FILE, or the default path for sessions
 *     started before this existed). Valid until turnEnd + grace.
 *   - process token: headless agents (one process per session, stdio) get TGMUX_TURN_TOKEN in
 *     their env; it rotates with every process and only counts while a turn is open (or in grace).
 *
 * Ops that act on the chat (send, schedule, handoff, ask) need a valid turn/process token, or the
 * session secret while a turn is open / in grace (policy `ipc.sessionSecret`: grace | always | never).
 * Read-only ops (hook, history, bots) still accept the session secret at any time.
 * All tokens are dropped on /close and /restart, and live only in the daemon's memory.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readPrivateFile, timingSafeEqualStr, writePrivateFileAtomic } from './secure-fs.js';

export const DEFAULT_TURN_GRACE_MS = 2 * 60_000;
export type SecretPolicy = 'grace' | 'always' | 'never';

interface Tok {
  token: string;
  expiresAt: number;
}

interface SessCreds {
  /** Current and earlier (still in grace) turn tokens. */
  turns: Tok[];
  /** Headless process token. */
  proc?: string;
  open: boolean;
  lastEnd?: number;
}

export type CredKind = 'turn' | 'process';

export class TurnCredentials {
  private s = new Map<string, SessCreds>();

  constructor(
    readonly dir: string,
    readonly graceMs = DEFAULT_TURN_GRACE_MS,
    private now: () => number = Date.now,
  ) {}

  /** Directory holding one session's token file (bind-mounted read-only into its sandbox). */
  sessionDir(sessionId: string): string {
    return path.join(this.dir, safeId(sessionId));
  }

  filePath(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), 'token');
  }

  /** Create the session's token dir (before a sandboxed CLI starts, so it can be bound). */
  prepare(sessionId: string): string {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.sessionDir(sessionId), { recursive: true, mode: 0o700 });
    return this.filePath(sessionId);
  }

  private of(sessionId: string): SessCreds {
    let c = this.s.get(sessionId);
    if (!c) this.s.set(sessionId, (c = { turns: [], open: false }));
    return c;
  }

  /** A turn starts: mint and publish a fresh token. Earlier tokens get at most `grace` more. No-op while a turn is open. */
  beginTurn(sessionId: string): string {
    this.filePath(sessionId); // validates the id before anything is minted
    const c = this.of(sessionId);
    const now = this.now();
    if (c.open && c.turns.length) return c.turns[c.turns.length - 1].token;
    for (const t of c.turns) t.expiresAt = Math.min(t.expiresAt, now + this.graceMs);
    const token = crypto.randomBytes(24).toString('base64url');
    c.turns = [...c.turns.filter((t) => t.expiresAt > now), { token, expiresAt: Infinity }];
    c.open = true;
    try {
      writePrivateFileAtomic(this.prepare(sessionId), token + '\n');
    } catch {
      // The env/secret paths still work; a missing file only affects tmux clients.
    }
    return token;
  }

  /** The turn ended: its token stays valid for the grace period. */
  endTurn(sessionId: string): void {
    const c = this.s.get(sessionId);
    if (!c?.open) return;
    const now = this.now();
    c.open = false;
    c.lastEnd = now;
    for (const t of c.turns) t.expiresAt = Math.min(t.expiresAt, now + this.graceMs);
  }

  isOpen(sessionId: string): boolean {
    return !!this.s.get(sessionId)?.open;
  }

  /** A turn is open, or ended less than `grace` ago. */
  inWindow(sessionId: string): boolean {
    const c = this.s.get(sessionId);
    if (!c) return false;
    return c.open || (c.lastEnd !== undefined && this.now() < c.lastEnd + this.graceMs);
  }

  /** Mint the env token for a new headless process (replaces the previous process's). */
  mintProcess(sessionId: string): string {
    const token = crypto.randomBytes(24).toString('base64url');
    this.of(sessionId).proc = token;
    return token;
  }

  revokeProcess(sessionId: string, token?: string): void {
    const c = this.s.get(sessionId);
    if (c && (token === undefined || c.proc === token)) c.proc = undefined;
  }

  /** /close, /restart: forget every token of the session and delete its file. */
  revoke(sessionId: string): void {
    this.s.delete(sessionId);
    try {
      fs.rmSync(this.sessionDir(sessionId), { recursive: true, force: true });
    } catch {}
  }

  /**
   * Which kind of credential `token` is for this session right now, or why not.
   * A process token only counts inside the turn window.
   */
  verify(sessionId: string, token: string): { ok: true; kind: CredKind } | { ok: false; reason: 'unknown_token' | 'expired_token' | 'outside_turn' } {
    const c = this.s.get(sessionId);
    if (!c) return { ok: false, reason: 'unknown_token' };
    const now = this.now();
    for (const t of c.turns) {
      if (timingSafeEqualStr(t.token, token)) return t.expiresAt > now ? { ok: true, kind: 'turn' } : { ok: false, reason: 'expired_token' };
    }
    if (c.proc && timingSafeEqualStr(c.proc, token)) return this.inWindow(sessionId) ? { ok: true, kind: 'process' } : { ok: false, reason: 'outside_turn' };
    return { ok: false, reason: 'unknown_token' };
  }
}

function safeId(id: string): string {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error('bad session id');
  return id;
}

/** Default token file of a session (sessions launched before TGMUX_TURN_FILE existed). */
export function defaultTurnFile(runDir: string, sessionId: string): string {
  return path.join(runDir, 'turn', sessionId, 'token');
}

/**
 * Client side: credentials for an IPC call from inside a session.
 * Turn token: TGMUX_TURN_TOKEN (headless), else the token file. Missing file = no turn token.
 */
export function sessionAuthFromEnv(runDir: string, env: NodeJS.ProcessEnv = process.env): { session: string; secret: string; turn?: string } | undefined {
  const session = env.TGMUX_SESSION;
  const secret = env.TGMUX_SECRET ?? '';
  if (!session) return undefined;
  let turn = env.TGMUX_TURN_TOKEN?.trim() || undefined;
  if (!turn && /^[A-Za-z0-9-]{1,64}$/.test(session)) {
    const file = env.TGMUX_TURN_FILE || defaultTurnFile(runDir, session);
    try {
      turn = readPrivateFile(file).trim() || undefined;
    } catch {}
  }
  if (!secret && !turn) return undefined;
  return { session, secret, ...(turn ? { turn } : {}) };
}
