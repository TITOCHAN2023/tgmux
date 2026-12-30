/**
 * Dashboard route registry (seam for other packages).
 *
 * Feature modules expose JSON APIs without editing server.ts:
 *
 *   import { registerRoutes } from './dashboard/routes.js';
 *   registerRoutes('/api/grants', [
 *     { method: 'GET', path: '', handler: () => ({ grants: list() }) },
 *     { method: 'POST', path: '/:id/revoke', role: 'admin', handler: (c) => revoke(c.params.id) },
 *   ]);
 *
 * The server authenticates every /api request before it reaches a registered
 * route, and runs the same-origin + CSRF checks on every POST. Handlers return
 * a JSON-serialisable value (sent with 200) or throw `ApiError(status, msg)`.
 * See docs/dashboard-api.md for the conventions and the shapes the UI expects.
 */
import type http from 'node:http';
import type { GrantLogin } from './auth.js';

/**
 * Who is calling.
 *  - owner: logged in with the dashboard token (host access). Everything; the host terminal also needs shell-gate.ts.
 *  - admin: Telegram Mini App login of a user in `admins` (global or a bot's). Everything except host-level pages;
 *    admins of single bots only what scope.ts lists, for their bots.
 *  - viewer: Mini App login of an allowed (non-admin) user. Read-only routes marked `role: 'viewer'`, bots they may use.
 */
export type Role = 'owner' | 'admin' | 'viewer';

const RANK: Record<Role, number> = { viewer: 0, admin: 1, owner: 2 };

export function roleAtLeast(have: Role, need: Role): boolean {
  return RANK[have] >= RANK[need];
}

export interface Principal {
  role: Role;
  /** Telegram user id (Mini App login); absent for token logins. */
  userId?: number;
  /** Bot the Mini App was opened from. */
  bot?: string;
}

export interface RouteContext {
  req: http.IncomingMessage;
  url: URL;
  /** `:name` segments of the route path. */
  params: Record<string, string>;
  /** Parsed JSON body (POST routes with `body: true`), else undefined. */
  body: any;
  who: Principal;
  /** Remote address, for logs and audit. */
  remote: string;
  /** Hash of the caller's browser session (shell-gate.ts). */
  sessionKey: string;
  /** The caller's browser session, for links that have to end with it. */
  login?: GrantLogin;
  /** Does the caller see entries of this bot (no name: the primary one)? Use sees() / seesAll(). */
  canSee?(bot?: string): boolean;
  /** Owner or global admin: every bot, and what counts for all of them. */
  allBots?: boolean;
}

/** Lists: only entries of bots the caller sees (scope.ts). Without the server's word, only the owner sees any. */
export const sees = (c: RouteContext, bot?: string): boolean => (c.canSee ? c.canSee(bot) : c.who.role === 'owner');
export const seesAll = (c: RouteContext): boolean => c.allBots ?? c.who.role === 'owner';

export interface RouteDef {
  method: 'GET' | 'POST';
  /** Appended to the prefix; `:name` matches one path segment ([A-Za-z0-9_.:@-]+). '' = the prefix itself. */
  path: string;
  /**
   * Lowest role allowed. Default: 'admin' for POST, 'viewer' for GET is NOT assumed:
   * GET routes default to 'admin' too, so new read routes stay private unless marked 'viewer'.
   */
  role?: Role;
  /** POST only: read a JSON body (Content-Type application/json) up to `maxBody` bytes (default 64 KiB). */
  body?: boolean;
  maxBody?: number;
  handler(ctx: RouteContext): unknown | Promise<unknown>;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Extra JSON fields (e.g. `field` of a validation error). */
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

interface Compiled {
  def: RouteDef;
  re: RegExp;
  keys: string[];
  pattern: string;
}

const SEG = '([A-Za-z0-9_.:@-]+)';

function compile(full: string): { re: RegExp; keys: string[] } {
  const keys: string[] = [];
  const src = full
    .split('/')
    .map((part) => {
      if (part.startsWith(':')) {
        keys.push(part.slice(1));
        return SEG;
      }
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { re: new RegExp(`^${src}$`), keys };
}

export class RouteRegistry {
  private routes: Compiled[] = [];
  private prefixes = new Set<string>();

  /** Register the routes of one feature under `prefix` (must start with /api/). A prefix can be registered once. */
  register(prefix: string, defs: RouteDef[]): void {
    if (!/^\/api\/[a-z0-9][a-z0-9/_-]*$/.test(prefix) || prefix.endsWith('/')) throw new Error(`bad route prefix "${prefix}"`);
    if (this.prefixes.has(prefix)) throw new Error(`route prefix "${prefix}" is already registered`);
    const compiled: Compiled[] = [];
    for (const def of defs) {
      if (def.path && !def.path.startsWith('/')) throw new Error(`route path "${def.path}" must start with /`);
      if (def.body && def.method !== 'POST') throw new Error('only POST routes take a body');
      const pattern = `${def.method} ${prefix}${def.path}`;
      if (this.routes.some((r) => r.pattern === pattern) || compiled.some((r) => r.pattern === pattern)) throw new Error(`duplicate route ${pattern}`);
      compiled.push({ def, pattern, ...compile(prefix + def.path) });
    }
    this.prefixes.add(prefix);
    this.routes.push(...compiled);
  }

  /** Remove a prefix (tests, feature switched off at runtime). */
  unregister(prefix: string): void {
    this.prefixes.delete(prefix);
    this.routes = this.routes.filter((r) => !r.pattern.slice(r.pattern.indexOf(' ') + 1).startsWith(prefix + '/') && r.pattern.slice(r.pattern.indexOf(' ') + 1) !== prefix);
  }

  has(prefix: string): boolean {
    return this.prefixes.has(prefix);
  }

  /** The route for a request, or 'method' when the path exists with another method, or undefined. */
  match(method: string, pathname: string): { def: RouteDef; params: Record<string, string> } | 'method' | undefined {
    let other = false;
    for (const r of this.routes) {
      const m = r.re.exec(pathname);
      if (!m) continue;
      if (r.def.method !== method) {
        other = true;
        continue;
      }
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      return { def: r.def, params };
    }
    return other ? 'method' : undefined;
  }

  /** Registered prefixes (GET /api/meta lists them so the UI knows which optional APIs exist). */
  list(): string[] {
    return [...this.prefixes].sort();
  }
}

/** Process-wide registry the daemon's dashboard serves. Feature modules register here at startup. */
export const routes = new RouteRegistry();

export function registerRoutes(prefix: string, defs: RouteDef[]): void {
  routes.register(prefix, defs);
}

/** Effective minimum role of a route. */
export function requiredRole(def: RouteDef): Role {
  return def.role ?? 'admin';
}
