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
 * All tokens are dropped on /close and /restart. Only their sha256 hashes and expiry are
 * persisted (run/turn/state.json, 0600), so an in-flight turn survives a daemon restart for at
 * most `restartWindowMs`. tmux sessions also get a process token file (`session`) for hooks and
 * read ops, replacing the long-lived secret in the pane env.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readPrivateFile, timingSafeEqualStr, writePrivateFileAtomic } from './secure-fs.js';

export const DEFAULT_TURN_GRACE_MS = 2 * 60_000;
/** After a daemon restart, a turn that was open keeps its token (and the turn window) this long at most. */
export const DEFAULT_RESTART_WINDOW_MS = 30 * 60_000;
export type SecretPolicy = 'grace' | 'always' | 'never';

interface Tok {
  /** sha256 of the token; the token itself is never persisted. */
  hash: string;
  expiresAt: number;
  /** Plain token, in memory only (the newest turn token, to return it again while the turn is open). */
  token?: string;
}

interface SessCreds {
  /** Current and earlier (still in grace) turn tokens. */
  turns: Tok[];
  /** Hash of the process token (headless env token, or a tmux session's `session` file). */
  proc?: string;
  open: boolean;
  /** Set for a turn restored after a daemon restart: the window closes then even without endTurn. */
  openUntil?: number;
  lastEnd?: number;
}

export type CredKind = 'turn' | 'process';
export type CredLevel = 'read' | 'chat';

const STATE_FILE = 'state.json';
const hashOf = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

export class TurnCredentials {
  private s = new Map<string, SessCreds>();

  constructor(
    readonly dir: string,
    readonly graceMs = DEFAULT_TURN_GRACE_MS,
    private now: () => number = Date.now,
    /** How long a turn that was open when the daemon stopped stays valid after the restart. 0 = do not persist. */
    readonly restartWindowMs = DEFAULT_RESTART_WINDOW_MS,
  ) {
    if (restartWindowMs > 0) this.load();
  }

  /** Directory holding one session's token file (bind-mounted read-only into its sandbox). */
  sessionDir(sessionId: string): string {
    return path.join(this.dir, safeId(sessionId));
  }

  filePath(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), 'token');
  }

  /** Process-token file of a tmux session (read by hooks and `tgmux` calls from the pane). */
  sessionFilePath(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), 'session');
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
    const cur = c.turns[c.turns.length - 1];
    if (c.open && c.openUntil === undefined && cur?.token) return cur.token;
    for (const t of c.turns) t.expiresAt = Math.min(t.expiresAt, now + this.graceMs);
    const token = crypto.randomBytes(24).toString('base64url');
    for (const t of c.turns) t.token = undefined;
    c.turns = [...c.turns.filter((t) => t.expiresAt > now), { hash: hashOf(token), expiresAt: Infinity, token }];
    c.open = true;
    c.openUntil = undefined;
    try {
      writePrivateFileAtomic(this.prepare(sessionId), token + '\n');
    } catch {
      // The env/secret paths still work; a missing file only affects tmux clients.
    }
    this.save();
    return token;
  }

  /** The turn ended: its token stays valid for the grace period. */
  endTurn(sessionId: string): void {
    const c = this.s.get(sessionId);
    if (!c?.open) return;
    const now = this.now();
    c.open = false;
    c.openUntil = undefined;
    c.lastEnd = now;
    for (const t of c.turns) t.expiresAt = Math.min(t.expiresAt, now + this.graceMs);
    this.save();
  }

  isOpen(sessionId: string): boolean {
    const c = this.s.get(sessionId);
    return !!c?.open && (c.openUntil === undefined || this.now() < c.openUntil);
  }

  /** The turn was open when the daemon stopped and has not ended since (restored from disk). */
  restoredOpen(sessionId: string): boolean {
    const c = this.s.get(sessionId);
    return !!c?.open && c.openUntil !== undefined && this.now() < c.openUntil;
  }

  /** A turn is open, or ended less than `grace` ago. */
  inWindow(sessionId: string): boolean {
    const c = this.s.get(sessionId);
    if (!c) return false;
    return this.isOpen(sessionId) || (c.lastEnd !== undefined && this.now() < c.lastEnd + this.graceMs);
  }

  /**
   * Mint the process token for a new process (replaces the previous one). Headless agents get it
   * in their env; tmux agents (`file`) read it from `<sessionDir>/session` on every call.
   */
  mintProcess(sessionId: string, file = false): string {
    const token = crypto.randomBytes(24).toString('base64url');
    this.of(sessionId).proc = hashOf(token);
    if (file) {
      try {
        this.prepare(sessionId);
        writePrivateFileAtomic(this.sessionFilePath(sessionId), token + '\n');
      } catch {}
    }
    this.save();
    return token;
  }

  revokeProcess(sessionId: string, token?: string): void {
    const c = this.s.get(sessionId);
    if (c && (token === undefined || (c.proc && timingSafeEqualStr(c.proc, hashOf(token))))) {
      c.proc = undefined;
      this.save();
    }
  }

  /** /close, /restart: forget every token of the session and delete its files. */
  revoke(sessionId: string): void {
    this.s.delete(sessionId);
    try {
      fs.rmSync(this.sessionDir(sessionId), { recursive: true, force: true });
    } catch {}
    this.save();
  }

  /**
   * Which kind of credential `token` is for this session right now, or why not.
   * A process token always counts for `read` ops; for `chat` ops only inside the turn window.
   */
  verify(sessionId: string, token: string, level: CredLevel = 'chat'): { ok: true; kind: CredKind } | { ok: false; reason: 'unknown_token' | 'expired_token' | 'outside_turn' } {
    const c = this.s.get(sessionId);
    if (!c || !token) return { ok: false, reason: 'unknown_token' };
    const now = this.now();
    const h = hashOf(token);
    for (const t of c.turns) {
      if (timingSafeEqualStr(t.hash, h)) return t.expiresAt > now ? { ok: true, kind: 'turn' } : { ok: false, reason: 'expired_token' };
    }
    if (c.proc && timingSafeEqualStr(c.proc, h)) return level === 'read' || this.inWindow(sessionId) ? { ok: true, kind: 'process' } : { ok: false, reason: 'outside_turn' };
    return { ok: false, reason: 'unknown_token' };
  }

  // ---- persistence: hashes and expiry only, 0600, under the (sandbox-hidden) turn dir

  private get stateFile(): string {
    return path.join(this.dir, STATE_FILE);
  }

  private load(): void {
    let raw: any;
    try {
      raw = JSON.parse(readPrivateFile(this.stateFile));
    } catch {
      return;
    }
    const now = this.now();
    const until = now + this.restartWindowMs;
    for (const [sid, v] of Object.entries<any>(raw?.sessions ?? {})) {
      if (!/^[A-Za-z0-9-]{1,64}$/.test(sid) || !v || typeof v !== 'object') continue;
      const open = v.open === true && (typeof v.openUntil !== 'number' || v.openUntil > now);
      const turns: Tok[] = (Array.isArray(v.turns) ? v.turns : [])
        .filter((t: any) => typeof t?.hash === 'string' && /^[0-9a-f]{64}$/.test(t.hash))
        .map((t: any) => {
          const exp = typeof t.expiresAt === 'number' ? t.expiresAt : Infinity;
          // The open turn's token had no expiry; after a restart it gets the restart window.
          return { hash: t.hash, expiresAt: exp === Infinity ? (open ? Math.min(until, typeof v.openUntil === 'number' ? v.openUntil : until) : now) : exp };
        })
        .filter((t: Tok) => t.expiresAt > now);
      const c: SessCreds = { turns, open, ...(open ? { openUntil: typeof v.openUntil === 'number' ? Math.min(v.openUntil, until) : until } : {}) };
      if (typeof v.proc === 'string' && /^[0-9a-f]{64}$/.test(v.proc)) c.proc = v.proc;
      if (typeof v.lastEnd === 'number') c.lastEnd = v.lastEnd;
      if (c.turns.length || c.proc || c.open) this.s.set(sid, c);
    }
  }

  private save(): void {
    if (this.restartWindowMs <= 0) return;
    const now = this.now();
    const sessions: Record<string, unknown> = {};
    for (const [sid, c] of this.s) {
      const turns = c.turns.filter((t) => t.expiresAt > now).map((t) => ({ hash: t.hash, expiresAt: Number.isFinite(t.expiresAt) ? t.expiresAt : null }));
      if (!turns.length && !c.proc && !c.open) continue;
      sessions[sid] = { turns, ...(c.proc ? { proc: c.proc } : {}), open: c.open, ...(c.openUntil !== undefined ? { openUntil: c.openUntil } : {}), ...(c.lastEnd !== undefined ? { lastEnd: c.lastEnd } : {}) };
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writePrivateFileAtomic(this.stateFile, JSON.stringify({ v: 1, savedAt: now, sessions }) + '\n');
    } catch {}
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
 *   turn: TGMUX_TURN_TOKEN (headless process token), else the turn token file;
 *   ptok: the tmux session's process-token file (`session`, next to the turn file);
 *   secret: TGMUX_SECRET, only for sessions launched before the secret left the env
 *           (or with `ipc.secretInEnv: true`).
 */
export function sessionAuthFromEnv(runDir: string, env: NodeJS.ProcessEnv = process.env): { session: string; secret: string; turn?: string; ptok?: string } | undefined {
  const session = env.TGMUX_SESSION;
  const secret = env.TGMUX_SECRET ?? '';
  if (!session) return undefined;
  let turn = env.TGMUX_TURN_TOKEN?.trim() || undefined;
  let ptok: string | undefined;
  if (!turn && /^[A-Za-z0-9-]{1,64}$/.test(session)) {
    const file = env.TGMUX_TURN_FILE || defaultTurnFile(runDir, session);
    try {
      turn = readPrivateFile(file).trim() || undefined;
    } catch {}
    try {
      ptok = readPrivateFile(path.join(path.dirname(file), 'session')).trim() || undefined;
    } catch {}
  }
  if (!secret && !turn && !ptok) return undefined;
  return { session, secret, ...(turn ? { turn } : {}), ...(ptok ? { ptok } : {}) };
}
