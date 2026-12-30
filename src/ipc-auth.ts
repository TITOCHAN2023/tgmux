import { audit } from './audit.js';
import { timingSafeEqualStr } from './secure-fs.js';
import type { SessionRec, Store } from './store.js';
import type { SecretPolicy, TurnCredentials } from './turn-cred.js';

/** Authenticate an IPC call made from inside a session (TGMUX_SESSION / TGMUX_SECRET). */
export function authSession(store: Pick<Store, 'get'>, req: { op: string; session?: unknown; secret?: unknown }): SessionRec {
  const rec = typeof req.session === 'string' ? store.get(req.session) : undefined;
  if (!rec || rec.status === 'closed' || typeof req.secret !== 'string' || !timingSafeEqualStr(rec.secret, req.secret)) {
    audit('ipc.auth_failed', { op: req.op, session: String(req.session).slice(0, 64) });
    throw new Error('unknown session or bad secret');
  }
  return rec;
}

/**
 * `read`: hooks, history, bots — the session secret or a process token is enough, until the session is closed.
 * `chat`: send, schedule, handoff, ask — a valid turn/process token, or the session secret
 * while a turn is open or in grace (policy `grace`; `always` = old behaviour, `never` = token only).
 */
export type IpcLevel = 'read' | 'chat';

export interface IpcAuthReq {
  op: string;
  session?: unknown;
  secret?: unknown;
  turn?: unknown;
  /** tmux sessions: the process token from the session's `session` file. */
  ptok?: unknown;
}

export function authIpc(
  store: Pick<Store, 'get'>,
  creds: TurnCredentials,
  policy: SecretPolicy,
  req: IpcAuthReq,
  level: IpcLevel,
): SessionRec {
  const sid = typeof req.session === 'string' ? req.session : '';
  const rec = sid ? store.get(sid) : undefined;
  const fail = (reason: string): never => {
    audit('ipc.auth_failed', { op: String(req.op).slice(0, 32), session: sid.slice(0, 64), reason, level });
    const why: Record<string, string> = {
      outside_turn: 'this session is not in a turn: tgmux send/schedule/handoff/ask only work while the agent is answering a message (or shortly after)',
      expired_token: 'the turn credential has expired (the turn ended); retry during the next turn',
      session_closed: 'this session is closed',
      turn_token_required: 'a per-turn credential is required (ipc.sessionSecret = "never") and none was presented',
    };
    throw new Error(why[reason] ?? 'unknown session or bad secret');
  };
  if (!rec) return fail('unknown_session');
  let turnReason: string | undefined;
  for (const tok of [req.turn, req.ptok]) {
    if (typeof tok !== 'string' || !tok) continue;
    const v = creds.verify(rec.id, tok, level);
    if (v.ok) return rec;
    turnReason ??= v.reason;
  }
  const secretOk = typeof req.secret === 'string' && !!req.secret && timingSafeEqualStr(rec.secret, req.secret);
  if (secretOk) {
    // Tokens are dropped on /close; the secret stays in state.json, so it has to be refused here.
    if (rec.status === 'closed') return fail('session_closed');
    if (level === 'read' || policy === 'always') return rec;
    if (policy === 'grace' && creds.inWindow(rec.id)) return rec;
    return fail(turnReason ?? (policy === 'never' ? 'turn_token_required' : 'outside_turn'));
  }
  return fail(turnReason ?? 'bad_secret');
}
