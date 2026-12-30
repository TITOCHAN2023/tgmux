/**
 * What an admin of single bots may do in the dashboard (Telegram login, not in the global `admins`).
 * They keep the role `admin`, but every change has to name bots they manage. Changes this file does
 * not know are refused, so a new route is closed to them until it is listed here.
 */
import type { Config } from '../config.js';
import { adminsFor } from '../admin.js';

export interface ScopeLookup {
  /** Bot of a session (open or closed) / of a schedule. */
  session(id: string): string | undefined;
  schedule(id: string): string | undefined;
  /** Bot of an access request card / of a decision. */
  request(tok: string): string | undefined;
  decision(id: string): string | undefined;
}

export const isGlobalAdmin = (cfg: Config, userId: number | undefined) => userId !== undefined && cfg.admins.includes(userId);

/** Routes whose body names the bot. */
const BODY_BOT = new Set(['/api/sessions/start', '/api/dispatch', '/api/grants', '/api/grants/revoke', '/api/grants/block', '/api/schedules', '/api/roles']);
/** Changes nothing. */
const HARMLESS = new Set(['/api/schedules/preview', '/api/dispatch/recommend']);

/** Bots a request acts on; undefined: only a global admin may do it. */
export function botsOf(method: string, p: string, query: URLSearchParams, body: any, look: ScopeLookup): (string | undefined)[] | undefined {
  const s = p.split('/').slice(2); // '/api/x/y' -> ['x', 'y']
  const get = method !== 'POST';
  if (s[0] === 'sessions' && /^[0-9a-f-]{36}$/.test(s[1] ?? '')) return [look.session(s[1])];
  if (s[0] === 'schedules' && /^[0-9a-f]{8}$/.test(s[1] ?? '')) return [look.schedule(s[1])];
  if (s[0] === 'chats' && s.length > 2) return [s[1]];
  if (s[0] === 'bots' && s.length > 2) return [s[1]];
  if (s[0] === 'roles' && s.length > 1) return [s[1].split(':')[0]];
  if (p.startsWith('/api/turns/session/')) return [look.session(s[2])];
  if (get) {
    // Answers of any session by id, and the log of all bots.
    if (s[0] === 'turns' || s[0] === 'trigger' || p === '/api/logs') return undefined;
    return p === '/api/history/search' ? [query.get('bot') ?? undefined] : [];
  }
  if (HARMLESS.has(p)) return [];
  if (BODY_BOT.has(p)) return [typeof body?.bot === 'string' ? body.bot : undefined];
  // The new group gets these bots too, with a folder and a role.
  if (p === '/api/group-create') return [body?.bot, ...(Array.isArray(body?.agents) ? body.agents : [])].map((b) => (typeof b === 'string' ? b : undefined));
  if (s[0] === 'decisions' && s.length === 3) return [look.decision(s[1])];
  if (p === '/api/sessions/batch-close') return Array.isArray(body?.ids) ? body.ids.map((id: unknown) => look.session(String(id))) : undefined;
  if (s[0] === 'grants' && s[1] === 'requests' && s.length === 3) return [look.request(s[2])];
  if (p === '/api/settings/patch') return Array.isArray(body?.ops) && body.ops.length ? body.ops.map((o: any) => /^bots\.([^.]+)\./.exec(String(o?.path))?.[1]) : undefined;
  return undefined;
}

/** May this Telegram admin make the request? (The token login never gets here.) */
export function inScope(cfg: Config, userId: number, bots: (string | undefined)[] | undefined): boolean {
  if (isGlobalAdmin(cfg, userId)) return true;
  return !!bots && bots.every((b) => !!b && adminsFor(cfg, b.toLowerCase()).includes(userId));
}
