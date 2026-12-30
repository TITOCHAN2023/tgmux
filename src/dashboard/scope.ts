/**
 * What an admin of single bots may see and do in the dashboard (Telegram login, not in the global
 * `admins`). They keep the role `admin`, but every change has to name bots they manage, and lists
 * hold the entries of those bots only. Routes this file does not know are refused, read or write,
 * so a new route is closed to them until it is listed here. Viewers see the bots they may use.
 */
import type { Config } from '../config.js';
import { adminsFor, allowedFor } from '../admin.js';
import { t } from '../i18n/index.js';
import { ApiError, type Principal } from './routes.js';

export interface ScopeLookup {
  /** Bot of a session (open or closed) / of a schedule. */
  session(id: string): string | undefined;
  schedule(id: string): string | undefined;
  /** Bot of an access request card / of a decision. */
  request(tok: string): string | undefined;
  decision(id: string): string | undefined;
  /** Bots that join a new group of this bot when the form names none (`groupCreation.agents`). */
  groupAgents?(bot: unknown): string[];
  /** Bot of a workflow run. */
  run(id: string): string | undefined;
}

export const isGlobalAdmin = (cfg: Config, userId: number | undefined) => userId !== undefined && cfg.admins.includes(userId);

export const primaryOf = (cfg: Config): string => String(cfg.bots?.[0]?.name ?? 'main').toLowerCase();
/** Configured bot names. */
export const botNames = (cfg: Config): string[] => (cfg.bots?.length ? cfg.bots : [{ name: 'main' }]).map((b) => String(b.name).toLowerCase());

/** Entries of every bot, and settings that count for all of them. */
export const seesAllBots = (cfg: Config, who: Principal) => who.role === 'owner' || isGlobalAdmin(cfg, who.userId);

/** Does the caller see entries of this bot (no name: the primary one)? Admins of single bots: theirs; viewers: those they may use. */
export function canSeeBot(cfg: Config, who: Principal, bot?: string): boolean {
  if (seesAllBots(cfg, who)) return true;
  if (who.userId === undefined) return false;
  const name = bot?.toLowerCase() || primaryOf(cfg);
  return adminsFor(cfg, name).includes(who.userId) || (who.role === 'viewer' && allowedFor(cfg, name).includes(who.userId));
}

/** A session as this role gets it: viewers get no paths of the host and nothing people wrote. */
export function sessionFor<T extends { cwd: string }>(s: T, role: Principal['role']): T {
  return role === 'viewer' ? { ...s, cwd: '', attach: undefined, lastPrompt: undefined } : s;
}

/** Routes whose body names the bot. */
const BODY_BOT = new Set(['/api/sessions/start', '/api/dispatch', '/api/grants', '/api/grants/revoke', '/api/grants/block', '/api/schedules', '/api/roles']);
/** Reads whose answer holds only entries of bots the caller sees (RouteContext.canSee, or trim() below). */
const LISTS = new Set([
  '/api/sessions', '/api/sessions/closed', '/api/sessions/board', '/api/headless/sessions', '/api/overview', '/api/usage', '/api/insights',
  '/api/schedules', '/api/chats', '/api/bots', '/api/settings', '/api/grants', '/api/roles', '/api/dispatch', '/api/decisions',
  '/api/workflows', '/api/whiteboards', '/api/projects', '/api/feedback', '/api/group-create',
  // Ids and descriptions only.
  '/api/agents',
  // Load of the host and session totals, no entries.
  '/api/monitor', '/api/monitor/history',
]);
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
    if (p === '/api/history/search') return [query.get('bot') ?? undefined];
    if (s[0] === 'workflows' && s[1] === 'runs' && s.length > 2) return [look.run(s[2])];
    // One board: trim() checks its chat.
    return LISTS.has(p) || (s[0] === 'whiteboards' && s.length === 2) ? [] : undefined;
  }
  if (HARMLESS.has(p)) return [];
  if (BODY_BOT.has(p)) return [typeof body?.bot === 'string' ? body.bot : undefined];
  // The new group gets these bots too, with a folder and a role.
  if (p === '/api/group-create') return [body?.bot, ...(Array.isArray(body?.agents) && body.agents.length ? body.agents : look.groupAgents?.(body?.bot) ?? [])].map((b) => (typeof b === 'string' ? b : undefined));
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

/**
 * Cuts answers of packages that know nothing of bots down to what the caller sees. `knows`: a chat
 * of a bot they manage; whiteboards and projects belong to a chat, not to a bot. Never a private chat: its id is the same for every bot.
 */
export function trim(p: string, out: any, canSee: (bot?: string) => boolean, knows: (chatId: unknown) => boolean): unknown {
  if (p === '/api/headless/sessions') return { ...out, sessions: out.sessions.filter((x: any) => canSee(x.bot)) };
  if (p === '/api/projects') return { ...out, projects: out.projects.filter((x: any) => knows(x.chatId)) };
  if (p === '/api/whiteboards') return { ...out, boards: out.boards.filter((x: any) => knows(x.chatId)) };
  if (p.startsWith('/api/whiteboards/') && !knows(out?.chatId)) throw new ApiError(403, t('dashboard.api.otherBot'));
  return out;
}
