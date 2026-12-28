import os from 'node:os';
import path from 'node:path';
import { warn } from './log.js';
import { appendPrivate } from './secure-fs.js';

/**
 * Append-only JSONL audit log of security-relevant events:
 *   <TGMUX_HOME>/audit/YYYY-MM.jsonl   (0600, one JSON object per line)
 *
 * Hook points for other modules: call `audit(event, fields)`. Fields whose name
 * looks like a credential are replaced with "[redacted]" and long strings are
 * truncated, so callers cannot accidentally log a secret.
 */
export type AuditEvent =
  | 'user.refused' // Telegram user not in allowedUsers
  | 'pairing.attempt' // onboarding: /pair code tried (A)
  | 'pairing.success'
  | 'pairing.failed'
  | 'dashboard.login' // dashboard login ok (B)
  | 'dashboard.login_failed'
  | 'dashboard.rotate'
  | 'ipc.auth_failed' // bad session/secret on the unix socket
  | 'session.create'
  | 'session.close'
  | 'secret.write'
  | 'secret.delete'
  | 'hub.handoff'
  | 'bot.handoff_refused'
  | 'secret.migrate'
  | 'history.read'
  | 'history.denied'
  | 'hub.auth_failed'
  | 'hub.forbidden'
  | 'hub.token_create'
  | 'hub.token_revoke'
  | (string & {});

// Field names ending in one of these are redacted (tokenId / keyId are fine, botToken / masterKey are not).
const SENSITIVE = /(token|secret|password|passwd|cookie|authorization|credential|key)$/i;

let dirOverride: string | undefined;

/** Tests and the hub server can point the log somewhere else. */
export function setAuditDir(dir: string | undefined): void {
  dirOverride = dir;
}

export function auditDir(): string {
  return dirOverride ?? path.join(process.env.TGMUX_HOME || path.join(os.homedir(), '.tgmux'), 'audit');
}

export function sanitize(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return v.length > 500 ? v.slice(0, 500) + '…' : v;
  if (v === null || typeof v !== 'object') return v;
  if (depth > 3) return '[…]';
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => sanitize(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = SENSITIVE.test(k) ? '[redacted]' : sanitize(x, depth + 1);
  return out;
}

export function audit(event: AuditEvent, fields: Record<string, unknown> = {}): void {
  const ts = new Date();
  const line = JSON.stringify({ ts: ts.toISOString(), event, pid: process.pid, ...(sanitize(fields) as object) }) + '\n';
  try {
    appendPrivate(path.join(auditDir(), `${ts.toISOString().slice(0, 7)}.jsonl`), line);
  } catch (e: any) {
    // Auditing must never break the caller.
    warn('audit write failed', e?.message);
  }
}
