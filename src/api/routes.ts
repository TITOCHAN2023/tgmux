import crypto from 'node:crypto';
import type http from 'node:http';
import { audit } from '../audit.js';
import { HttpError, bearerOf, readJson, sendError, sendJson, type ApiCtx, type ApiHandler } from './http.js';
import type { ApiTokenStore } from './tokens.js';
import type { Actor, TriggerService } from './trigger.js';
import type { TurnLedger } from './turns.js';

/**
 * HTTP routes of the integration API. Authenticated by `Authorization: Bearer tga_…` (API tokens,
 * src/api/tokens.ts) — separate from the dashboard cookie — or, from the dashboard UI, by its
 * cookie session (+ CSRF for writes). Both route tables share one implementation.
 */

const MAX_BODY = 512 * 1024;
const SID = '([0-9a-f-]{36})';

export interface RouteDeps {
  triggers: TriggerService;
  tokens: ApiTokenStore;
  ledger?: TurnLedger;
  turnResultsEnabled: () => boolean;
}

async function route(d: RouteDeps, req: http.IncomingMessage, res: http.ServerResponse, url: URL, actor: Actor | (() => Actor)): Promise<boolean> {
  const p = url.pathname;
  const method = req.method || 'GET';
  const matchers: [string, RegExp][] = [
    ['trigger', /^\/api\/trigger\/?$/],
    ['triggerGet', /^\/api\/trigger\/(trg_[0-9a-f-]{36})$/],
    ['result', new RegExp(`^/api/sessions/${SID}/trigger-result$`)],
    ['interrupt', new RegExp(`^/api/sessions/${SID}/turns/(trg_[0-9a-f-]{36})/interrupt$`)],
    ['close', new RegExp(`^/api/sessions/${SID}/close$`)],
    ['session', new RegExp(`^/api/sessions/${SID}$`)],
    ['turns', new RegExp(`^/api/sessions/${SID}/turns$`)],
    ['turnResult', new RegExp(`^/api/sessions/${SID}/turns/(turn_[0-9a-f-]{36})/result$`)],
    ['turnGet', /^\/api\/turns\/(turn_[0-9a-f-]{36})$/],
    ['headless', /^\/api\/headless\/sessions$/],
  ];
  let name: string | undefined;
  let m: RegExpExecArray | null = null;
  for (const [n, re] of matchers) {
    m = re.exec(p);
    if (m) {
      name = n;
      break;
    }
  }
  if (!name || !m) return false;
  let a: Actor;
  const want = (meth: string) => {
    if (method !== meth) throw new HttpError(405, 'method_not_allowed', `use ${meth}`);
  };
  try {
    a = typeof actor === 'function' ? actor() : actor;
    switch (name) {
      case 'trigger': {
        want('POST');
        const body = await readJson(req, MAX_BODY);
        const out = await d.triggers.trigger(body, a);
        return sendJson(res, out.status, out.body);
      }
      case 'triggerGet': {
        want('GET');
        const r = d.triggers.findById(m[1]);
        if (!r) return sendJson(res, 200, { ok: true, state: 'not_found' });
        const out = d.triggers.result(r.sessionId, r.triggerId, a);
        return sendJson(res, out.status, out.body);
      }
      case 'result': {
        want('GET');
        const out = d.triggers.result(m[1], url.searchParams.get('triggerId') ?? undefined, a);
        return sendJson(res, out.status, out.body);
      }
      case 'interrupt': {
        want('POST');
        req.resume();
        const out = await d.triggers.interruptTurn(m[1], m[2], a);
        return sendJson(res, out.status, out.body);
      }
      case 'close': {
        want('POST');
        req.resume();
        const out = await d.triggers.closeSession(m[1], a);
        return sendJson(res, out.status, out.body);
      }
      case 'session':
        want('GET');
        return sendJson(res, 200, d.triggers.sessionInfo(m[1], a));
      case 'headless':
        want('GET');
        return sendJson(res, 200, { ok: true, sessions: d.triggers.listVirtual(a, url.searchParams.get('bot') ?? undefined) });
      case 'turns':
      case 'turnResult':
      case 'turnGet': {
        want('GET');
        if (!d.turnResultsEnabled() || !d.ledger) return sendJson(res, 200, { status: 'unavailable', reason: 'disabled' });
        if (name === 'turns') {
          d.triggers.sessionInfo(m[1], a); // access check
          return sendJson(res, 200, { ok: true, turns: d.ledger.list(m[1]) });
        }
        const sid = name === 'turnResult' ? m[1] : undefined;
        const tid = name === 'turnResult' ? m[2] : m[1];
        const r = d.ledger.get(tid, sid);
        if (r.status === 'not_found' || !r.result) return sendJson(res, 200, { status: 'not_found' });
        d.triggers.sessionInfo(r.result.ref.sessionId, a); // access check
        return sendJson(res, 200, r);
      }
    }
    return false;
  } catch (e) {
    return sendError(res, e);
  }
}

/** Pre-auth handler (before the dashboard's cookie check): bearer-token API. Webhooks are separate. */
export function bearerHandler(d: RouteDeps): ApiHandler {
  return async (req, res, url) => {
    if (!url.pathname.startsWith('/api/')) return false;
    const bearer = bearerOf(req);
    if (!bearer || !bearer.startsWith('tga_')) return false;
    const rec = d.tokens.verify(bearer);
    if (!rec) {
      return route(d, req, res, url, () => {
        audit('api.auth_failed', { path: url.pathname, remote: req.socket.remoteAddress });
        throw new HttpError(401, 'unauthorized', 'invalid or revoked API token');
      });
    }
    return route(d, req, res, url, { kind: 'token', rec });
  };
}

/** Post-auth handler (the dashboard verified the cookie): the same API for the web UI. */
export function cookieHandler(d: RouteDeps): ApiHandler {
  return async (req, res, url, ctx?: ApiCtx) => {
    if (!ctx?.cookie) return false;
    // The dashboard has its own close / interrupt routes for browser sessions.
    if (/^\/api\/sessions\/[0-9a-f-]{36}\/close$/.test(url.pathname)) return false;
    if ((req.method ?? 'GET') !== 'GET' && !ctx.csrfOk) {
      return route(d, req, res, url, () => {
        throw new HttpError(403, 'csrf', 'bad csrf token or cross-origin request');
      });
    }
    return route(d, req, res, url, { kind: 'cookie' });
  };
}

// ---------------------------------------------------------------- host IPC (tgmux session …)

export interface HostIpcReq {
  op: 'api';
  host: string;
  action: 'trigger' | 'result' | 'wait' | 'list' | 'close' | 'interrupt' | 'session' | 'bind';
  body?: unknown;
  sessionId?: string;
  triggerId?: string;
  bot?: string;
  timeoutMs?: number;
  bind?: { chatId: number; threadId?: number; topic?: boolean; title?: string; replay?: 'latest' | 'none'; summary?: string };
}

export function hostIpc(d: RouteDeps & { hostToken: () => string; bind?: (sessionId: string, b: NonNullable<HostIpcReq['bind']>) => Promise<Record<string, unknown>> }) {
  return async (req: HostIpcReq): Promise<unknown> => {
    const want = Buffer.from(d.hostToken());
    const got = Buffer.from(String(req.host ?? ''));
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) throw new Error('tgmux session: bad host credential (run it as the daemon user, outside sandboxes)');
    const host: Actor = { kind: 'host' };
    const wrap = async (fn: () => Promise<unknown> | unknown) => {
      try {
        return await fn();
      } catch (e) {
        if (e instanceof HttpError) return { ok: false, status: e.status, errorCode: e.code, error: e.message };
        throw e;
      }
    };
    return wrap(async () => {
      switch (req.action) {
        case 'trigger': {
          const out = await d.triggers.trigger(req.body, host);
          return { ...out.body, status: out.status };
        }
        case 'result':
          return d.triggers.result(String(req.sessionId), req.triggerId, host).body;
        case 'wait': {
          const sid = String(req.sessionId);
          const deadline = Date.now() + Math.min(Math.max(1000, req.timeoutMs ?? 300_000), 86_400_000);
          for (;;) {
            const r = d.triggers.result(sid, req.triggerId, host).body;
            if (r.state !== 'running' || Date.now() >= deadline) return { ...r, ...(r.state === 'running' ? { timedOut: true } : {}) };
            const tid = String(r.triggerId ?? req.triggerId ?? '');
            const p = tid ? d.triggers.wait(tid) : undefined;
            await Promise.race([p ?? new Promise((x) => setTimeout(x, 1000)), new Promise((x) => setTimeout(x, Math.min(5000, Math.max(0, deadline - Date.now()))))]);
          }
        }
        case 'list':
          return { ok: true, sessions: d.triggers.listVirtual(host, req.bot) };
        case 'close':
          return (await d.triggers.closeSession(String(req.sessionId), host)).body;
        case 'interrupt':
          return (await d.triggers.interruptTurn(String(req.sessionId), String(req.triggerId), host)).body;
        case 'session':
          return d.triggers.sessionInfo(String(req.sessionId), host);
        case 'bind':
          if (!d.bind || !req.bind) throw new HttpError(400, 'bad_request', 'bind is not available');
          return d.bind(String(req.sessionId), req.bind);
      }
      throw new HttpError(400, 'bad_request', 'unknown action');
    });
  };
}
