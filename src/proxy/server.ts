/**
 * Local model proxy: an Anthropic- and OpenAI-compatible HTTP endpoint on 127.0.0.1 that opted-in
 * sessions reach through per-session env (ANTHROPIC_BASE_URL / OPENAI_BASE_URL).
 *
 *   http://127.0.0.1:<port>/s/<session>.<mac>/anthropic   → <anthropic upstream>/v1/messages …
 *   http://127.0.0.1:<port>/s/<session>.<mac>/openai/v1   → <openai upstream>/v1/chat/completions, /v1/responses …
 *
 * `<mac>` = HMAC-SHA256(proxy key, session id): a per-session token that survives daemon restarts
 * (an adopted tmux CLI keeps its env) and dies with the session. Per request the proxy
 *   1. authenticates the session token and refuses browsers (Origin header) and closed sessions,
 *   2. lets only the calls below (ENDPOINTS) through; anything else is 404,
 *   3. checks the daily budget (src/usage/budget.ts) and refuses with 403 when it is used up,
 *   4. routes by model to an upstream, falling back on network errors / 429 / 5xx,
 *   5. swaps the credentials for the upstream's API key from the encrypted secret store (or passes
 *      the CLI's own credentials through when the upstream has none),
 *   6. streams the response back unchanged while reading its usage into the ledger.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { warn, log } from '../log.js';
import type { UsageDelta } from '../runners/types.js';
import { routeFor, upstreamsOf, type ModelProxyConfig, type ProxyProtocol, type ProxyUpstream } from './config.js';
import { UsageTap } from './usage.js';

export interface ProxyHooks {
  /** Is this an active session? */
  sessionOk(sessionId: string): boolean;
  /** Record usage (ledger, budget, footer). Called only when accounting applies to the session. */
  usage(sessionId: string, u: UsageDelta): void;
  /** Should usage of this session be recorded here? */
  account(sessionId: string): boolean;
  /** Budget block reason, or undefined. */
  budgetBlock(sessionId: string): string | undefined;
  getSecret(name: string): string | undefined;
}

export interface ProxyCall {
  at: number;
  session: string;
  protocol: ProxyProtocol;
  path: string;
  model?: string;
  upstream?: string;
  tried: string[];
  status: number;
  ms: number;
  tokens?: number;
  error?: string;
}

const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'trailers', 'transfer-encoding', 'upgrade', 'host', 'content-length', 'accept-encoding', 'origin', 'referer', 'cookie']);
const RETRY = new Set([408, 429, 500, 502, 503, 504, 529]);

/**
 * What the CLIs need of each API. The stored key could do much more (files, batches, admin calls), and
 * a generating call missing here would escape the budget: `generates` marks the ones it covers.
 * Some Anthropic clients leave out /v1 (their upstream's baseUrl then has it).
 */
const ENDPOINTS: { protocol: ProxyProtocol; method: 'GET' | 'POST'; path: RegExp; generates?: true }[] = [
  { protocol: 'anthropic', method: 'POST', path: /^(\/v1)?\/messages$/, generates: true },
  { protocol: 'anthropic', method: 'POST', path: /^(\/v1)?\/messages\/count_tokens$/ },
  { protocol: 'openai', method: 'POST', path: /^\/v1\/chat\/completions$/, generates: true },
  { protocol: 'openai', method: 'POST', path: /^\/v1\/responses$/, generates: true },
  { protocol: 'openai', method: 'POST', path: /^\/v1\/responses\/compact$/, generates: true }, // Codex /compact
  ...(['anthropic', 'openai'] as const).map((protocol) => ({ protocol, method: 'GET' as const, path: /^\/v1\/models(\/[\w.:@%-]+)?$/ })),
];

export function endpointFor(protocol: ProxyProtocol, method: string | undefined, path: string): { generates?: true } | undefined {
  // `..` (also as %2e%2e) would be resolved on the way upstream, after this check.
  if (new URL(`http://x${path}`).pathname !== path) return undefined;
  return ENDPOINTS.find((e) => e.protocol === protocol && e.method === method && e.path.test(path));
}

function errorBody(protocol: ProxyProtocol, status: number, code: string, message: string): string {
  if (protocol === 'anthropic') {
    const type = status === 401 ? 'authentication_error' : status === 403 ? 'permission_error' : status === 404 ? 'not_found_error' : status === 413 ? 'request_too_large' : status === 400 ? 'invalid_request_error' : 'api_error';
    return JSON.stringify({ type: 'error', error: { type, message: `${message} (${code})` } });
  }
  return JSON.stringify({ error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error', code } });
}

export class ModelProxy {
  private server?: http.Server;
  private port = 0;
  private calls: ProxyCall[] = [];
  private counts = { requests: 0, errors: 0, fallbacks: 0 };

  constructor(
    private cfg: () => ModelProxyConfig | undefined,
    private key: Buffer,
    private hooks: ProxyHooks,
    private o: { portFile?: string; agent?: http.Agent } = {},
  ) {}

  token(sessionId: string): string {
    return `${sessionId}.${crypto.createHmac('sha256', this.key).update(`model-proxy:${sessionId}`).digest('base64url').slice(0, 32)}`;
  }

  /** Session from a token, or undefined when it does not verify. */
  verify(token: string): string | undefined {
    const dot = token.lastIndexOf('.');
    if (dot <= 0) return undefined;
    const sid = token.slice(0, dot);
    const want = Buffer.from(this.token(sid));
    const got = Buffer.from(token);
    return want.length === got.length && crypto.timingSafeEqual(want, got) ? sid : undefined;
  }

  /** Base URL a session's CLI is given (Anthropic SDKs add /v1/…, OpenAI SDKs expect …/v1). */
  baseUrl(sessionId: string, protocol: ProxyProtocol): string {
    return `http://127.0.0.1:${this.port}/s/${this.token(sessionId)}/${protocol}${protocol === 'openai' ? '/v1' : ''}`;
  }

  get listening(): number {
    return this.port;
  }

  status() {
    return { port: this.port, running: !!this.server?.listening, ...this.counts, upstreams: Object.entries(upstreamsOf(this.cfg())).map(([name, u]) => ({ name, protocol: u.protocol, baseUrl: u.baseUrl, key: u.keySecret ? !!this.hooks.getSecret(u.keySecret) : false })), routes: this.cfg()?.routes ?? [], recent: this.calls.slice(-50).reverse() };
  }

  async start(): Promise<number> {
    const want = this.cfg()?.port;
    let prev: number | undefined;
    if (!want && this.o.portFile) {
      try {
        prev = Number(fs.readFileSync(this.o.portFile, 'utf8').trim()) || undefined;
      } catch {}
    }
    const listen = (port: number) =>
      new Promise<number>((resolve, reject) => {
        const s = http.createServer((req, res) => void this.handle(req, res).catch((e) => this.fail(res, 'openai', 500, 'proxy_error', e?.message || String(e))));
        s.once('error', reject);
        s.listen(port, '127.0.0.1', () => {
          s.off('error', reject);
          this.server = s;
          resolve((s.address() as { port: number }).port);
        });
      });
    try {
      this.port = await listen(want || prev || 0);
    } catch (e: any) {
      if (want) throw e;
      this.port = await listen(0);
    }
    if (this.o.portFile) {
      try {
        fs.writeFileSync(this.o.portFile, String(this.port), { mode: 0o600 });
      } catch {}
    }
    log(`model proxy listening on 127.0.0.1:${this.port}`);
    return this.port;
  }

  async close(): Promise<void> {
    const s = this.server;
    this.server = undefined;
    if (!s) return;
    s.closeAllConnections?.();
    await new Promise<void>((r) => s.close(() => r()));
  }

  private fail(res: http.ServerResponse, protocol: ProxyProtocol, status: number, code: string, message: string): void {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(errorBody(protocol, status, code, message));
  }

  private note(c: ProxyCall): void {
    this.calls.push(c);
    if (this.calls.length > 200) this.calls.splice(0, this.calls.length - 200);
    if (c.status >= 400 || c.error) this.counts.errors++;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const t0 = Date.now();
    const m = /^\/s\/([^/]+)\/(anthropic|openai)(\/[^?#]*)?(\?[^#]*)?$/.exec(req.url ?? '');
    const protocol: ProxyProtocol = m?.[2] === 'anthropic' ? 'anthropic' : 'openai';
    if (req.headers.origin) return this.fail(res, protocol, 403, 'browser_not_allowed', 'browser requests are not accepted');
    if (!m) return this.fail(res, protocol, 404, 'not_found', 'unknown path');
    const sid = this.verify(decodeURIComponent(m[1]));
    if (!sid) return this.fail(res, protocol, 401, 'bad_session_token', 'invalid session token');
    if (!this.hooks.sessionOk(sid)) return this.fail(res, protocol, 403, 'session_closed', 'the tgmux session is not active');
    this.counts.requests++;
    const subPath = (m[3] || '/') + (m[4] ?? '');
    const apiPath = subPath.split('?')[0];
    const endpoint = endpointFor(protocol, req.method, apiPath);
    if (!endpoint) {
      this.note({ at: t0, session: sid.slice(0, 8), protocol, path: apiPath.slice(0, 200), tried: [], status: 404, ms: 0, error: 'endpoint not allowed' });
      return this.fail(res, protocol, 404, 'not_found', `${req.method} ${apiPath.slice(0, 200)} is not available through the tgmux model proxy`);
    }
    const generative = !!endpoint.generates;
    const cfg = this.cfg();

    // Body (needed for routing by model and for replay on fallback).
    const max = cfg?.maxBodyBytes ?? 32 * 1024 * 1024;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > max) return this.fail(res, protocol, 413, 'body_too_large', 'request body too large');
      chunks.push(c as Buffer);
    }
    let body = Buffer.concat(chunks);
    let json: any;
    if (body.length && (generative || /json/i.test(String(req.headers['content-type'] ?? '')))) {
      try {
        json = JSON.parse(body.toString('utf8'));
      } catch {}
    }
    const model: string | undefined = typeof json?.model === 'string' ? json.model : undefined;

    if (generative && cfg?.enforceBudget !== false) {
      const block = this.hooks.budgetBlock(sid);
      if (block) {
        this.note({ at: t0, session: sid.slice(0, 8), protocol, path: subPath, model, tried: [], status: 403, ms: 0, error: 'budget' });
        return this.fail(res, protocol, 403, 'budget_exceeded', `tgmux daily budget used up: ${block}`);
      }
    }

    const route = routeFor(cfg, protocol, model);
    if (!route.chain.length) return this.fail(res, protocol, 502, 'no_upstream', `no ${protocol} upstream configured`);
    if (json && route.model && route.model !== model) json.model = route.model;
    // OpenAI chat streams report usage only when asked; without it the call would not count.
    if (json && protocol === 'openai' && json.stream === true && apiPath === '/v1/chat/completions' && json.stream_options?.include_usage !== true) {
      json.stream_options = { ...(json.stream_options ?? {}), include_usage: true };
    }
    if (json && (route.model || json.stream_options)) body = Buffer.from(JSON.stringify(json));

    const ups = upstreamsOf(cfg);
    const tried: string[] = [];
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    let lastErr = '';
    for (let i = 0; i < route.chain.length; i++) {
      const name = route.chain[i];
      const up = ups[name];
      tried.push(name);
      if (i > 0) this.counts.fallbacks++;
      const last = i === route.chain.length - 1;
      let upRes: http.IncomingMessage;
      try {
        upRes = await this.forward(up, req, subPath, body, sid, abort.signal);
      } catch (e: any) {
        lastErr = e?.message || String(e);
        warn(`model proxy: ${name}`, lastErr);
        if (abort.signal.aborted) return;
        if (!last) continue;
        this.note({ at: t0, session: sid.slice(0, 8), protocol, path: subPath, model, upstream: name, tried, status: 502, ms: Date.now() - t0, error: lastErr.slice(0, 200) });
        return this.fail(res, protocol, 502, 'upstream_unreachable', `upstream ${name} failed`);
      }
      if (RETRY.has(upRes.statusCode ?? 0) && !last) {
        upRes.resume();
        lastErr = `HTTP ${upRes.statusCode}`;
        continue;
      }
      await this.relay(upRes, res, protocol, sid, generative);
      const call: ProxyCall = { at: t0, session: sid.slice(0, 8), protocol, path: subPath.split('?')[0], model: json?.model ?? model, upstream: name, tried, status: upRes.statusCode ?? 0, ms: Date.now() - t0 };
      const u = (upRes as any).tgmuxUsage as UsageDelta | undefined;
      if (u) call.tokens = (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
      this.note(call);
      return;
    }
  }

  private forward(up: ProxyUpstream, req: http.IncomingMessage, subPath: string, body: Buffer, sid: string, signal: AbortSignal): Promise<http.IncomingMessage> {
    const url = new URL(up.baseUrl + subPath);
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP.has(k.toLowerCase()) && !k.toLowerCase().startsWith('x-tgmux-')) headers[k] = v;
    const token = this.token(sid);
    const key = up.keySecret ? this.hooks.getSecret(up.keySecret) : undefined;
    if (key) {
      delete headers.authorization;
      delete headers['x-api-key'];
      if (up.protocol === 'anthropic') headers['x-api-key'] = key;
      else headers.authorization = `Bearer ${key}`;
    } else {
      // Pass the CLI's own login through, but never our session token.
      if (headers['x-api-key'] === token) delete headers['x-api-key'];
      if (headers.authorization === `Bearer ${token}`) delete headers.authorization;
    }
    for (const [k, v] of Object.entries(up.headers ?? {})) if (!/^(authorization|x-api-key)$/i.test(k)) headers[k.toLowerCase()] = v;
    headers['accept-encoding'] = 'identity';
    headers['content-length'] = String(body.length);
    const mod = url.protocol === 'https:' ? https : http;
    const agent = url.protocol === 'https:' ? (this.o.agent ?? envAgent()) : undefined;
    return new Promise((resolve, reject) => {
      const r = mod.request(url, { method: req.method, headers, agent, signal, timeout: up.timeoutMs ?? 120_000 }, resolve);
      r.on('timeout', () => r.destroy(new Error('upstream timeout')));
      r.on('error', reject);
      r.end(body);
    });
  }

  private relay(upRes: http.IncomingMessage, res: http.ServerResponse, protocol: ProxyProtocol, sid: string, generative: boolean): Promise<void> {
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(upRes.headers)) if (v !== undefined && !['connection', 'keep-alive', 'transfer-encoding', 'set-cookie'].includes(k)) headers[k] = v;
    res.writeHead(upRes.statusCode ?? 502, headers);
    const ok = (upRes.statusCode ?? 0) < 400;
    const tap = generative && ok ? new UsageTap(protocol, String(upRes.headers['content-type'] ?? '')) : undefined;
    return new Promise((resolve) => {
      upRes.on('data', (c: Buffer) => {
        tap?.push(c);
        res.write(c);
      });
      upRes.on('end', () => {
        res.end();
        const u = tap?.result();
        if (u) {
          (upRes as any).tgmuxUsage = u;
          try {
            if (this.hooks.account(sid)) this.hooks.usage(sid, u);
          } catch (e: any) {
            warn('model proxy usage', e?.message);
          }
        }
        resolve();
      });
      upRes.on('error', () => {
        res.destroy();
        resolve();
      });
      res.on('close', () => {
        if (!upRes.complete) upRes.destroy();
        resolve();
      });
    });
  }
}

let envAgentCache: { p: string; a?: http.Agent } | undefined;
function envAgent(): http.Agent | undefined {
  const p = process.env.TGMUX_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || '';
  if (envAgentCache?.p !== p) envAgentCache = { p, a: /^https?:/.test(p) ? (new HttpsProxyAgent(p) as unknown as http.Agent) : undefined };
  return envAgentCache.a;
}
