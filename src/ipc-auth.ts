import { audit } from './audit.js';
import { timingSafeEqualStr } from './secure-fs.js';
import type { SessionRec, Store } from './store.js';

/** Authenticate an IPC call made from inside a session (TGMUX_SESSION / TGMUX_SECRET). */
export function authSession(store: Pick<Store, 'get'>, req: { op: string; session?: unknown; secret?: unknown }): SessionRec {
  const rec = typeof req.session === 'string' ? store.get(req.session) : undefined;
  if (!rec || typeof req.secret !== 'string' || !timingSafeEqualStr(rec.secret, req.secret)) {
    audit('ipc.auth_failed', { op: req.op, session: String(req.session).slice(0, 64) });
    throw new Error('unknown session or bad secret');
  }
  return rec;
}
