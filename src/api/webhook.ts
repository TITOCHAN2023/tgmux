import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { audit } from '../audit.js';
import { warn } from '../log.js';
import { appendPrivate, readPrivateFile, writePrivateFileAtomic } from '../secure-fs.js';
import { HttpError, bearerOf, header, readRaw, sendError, sendJson } from './http.js';
import type { TriggerRequest, TriggerService } from './trigger.js';

/**
 * Webhook connectors (botmux: webhook.md). An external system POSTs JSON to
 * `/webhook/<id>/<token>` (or signs it with HMAC); the body becomes untrusted event data after the
 * connector's trusted instruction, and a turn runs through the trigger API.
 *
 * Delivery: `fixed` (one chat / topic), `request` (chatId per request, or none with wait/async =
 * virtual session), `new_topic` (a new forum topic per event, or one per dedup value).
 * Config: $TGMUX_HOME/api/connectors.json (token hashes only; HMAC keys live in the secret store).
 * Call log: $TGMUX_HOME/api/webhook-logs/YYYY-MM-DD.jsonl (0600, credentials redacted, 14 days).
 */

export interface Connector {
  id: string;
  name: string;
  enabled: boolean;
  bot?: string;
  verify: { mode: 'token' | 'hmac'; tokenHash?: string; toleranceSeconds?: number; signatureHeader?: string; timestampHeader?: string; nonceHeader?: string };
  delivery: { mode: 'fixed' | 'request' | 'new_topic'; chatId?: number; threadId?: number; allowChats?: number[]; dedupKeyPath?: string; topicName?: string };
  instruction?: string;
  /** Message posted when a new topic starts; null = none; `{source}` = connector name. */
  topicMessage?: string | null;
  trustPayload?: boolean;
  rateLimit?: { windowSeconds: number; maxRequests: number } | null;
  maxBodyBytes?: number;
  headerAllowlist?: string[];
  includeRawText?: boolean;
  idempotency?: { keyPath?: string; disabled?: boolean };
  /** Keep (redacted) request bodies in the call log. Default true. */
  logBodies?: boolean;
  agent?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface ConnectorState {
  /** new_topic + dedupKeyPath: dedup value -> thread id. */
  topics?: Record<string, number>;
}

interface FileShape {
  version: 1;
  connectors: Connector[];
  state?: Record<string, ConnectorState>;
}

export interface CallLog {
  at: string;
  connectorId: string;
  ok: boolean;
  status: number;
  ms: number;
  errorCode?: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: unknown;
  bodyOmitted?: string;
  route?: Record<string, unknown>;
  triggerId?: string;
  sessionId?: string;
  idempotency?: string;
}

const DEFAULT_MAX_BODY = 256 * 1024;
const MAX_LOG_BODY = 128 * 1024;
const LOG_DAYS = 14;
const IDEM_MS = 10 * 60_000;
const IDEM_MAX = 10_000;
const SENSITIVE = /(pass(word)?|secret|token|api[-_]?key|authorization|cookie|signature|credential|private[-_]?key)/i;

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export function redactDeep(v: unknown, depth = 0): unknown {
  if (depth > 12) return '[…]';
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, depth + 1));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = SENSITIVE.test(k) ? '[REDACTED]' : redactDeep(x, depth + 1);
    return out;
  }
  return v;
}

/** `a.b[0].c` or `$.a.b`: value at a JSON path (undefined when missing). */
export function jsonPath(obj: unknown, p: string): unknown {
  const parts = p.replace(/^\$\.?/, '').split(/\.|\[(\d+)\]/).filter((x) => x !== undefined && x !== '');
  let cur: any = obj;
  for (const k of parts) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}

/** `{{a.b}}`, `{{source}}`, `{{dedupKey}}`, `{{requestId}}` in a template. */
export function renderTemplate(t: string, body: unknown, vars: Record<string, string>): string {
  return t.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, k: string) => {
    if (k in vars) return vars[k];
    const v = jsonPath(body, k);
    return v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}

export class ConnectorStore {
  readonly file: string;
  private cache?: { mtimeMs: number; data: FileShape };

  constructor(dir: string) {
    this.file = path.join(dir, 'connectors.json');
  }

  load(): FileShape {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(this.file);
    } catch {
      return { version: 1, connectors: [] };
    }
    if (this.cache && this.cache.mtimeMs === st.mtimeMs) return this.cache.data;
    const data = JSON.parse(readPrivateFile(this.file)) as FileShape;
    if (data.version !== 1 || !Array.isArray(data.connectors)) throw new Error(`${this.file}: unsupported format`);
    this.cache = { mtimeMs: st.mtimeMs, data };
    return data;
  }

  save(data: FileShape): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    writePrivateFileAtomic(this.file, JSON.stringify(data, null, 2) + '\n');
    this.cache = undefined;
  }

  list(): Connector[] {
    return this.load().connectors;
  }

  get(id: string): Connector | undefined {
    return this.list().find((c) => c.id === id);
  }

  state(id: string): ConnectorState {
    return this.load().state?.[id] ?? {};
  }

  setState(id: string, s: ConnectorState): void {
    const data = this.load();
    data.state = { ...(data.state ?? {}), [id]: s };
    this.save(data);
  }

  /** Create; returns the token (token mode) or the HMAC key, shown once. */
  create(c: Omit<Connector, 'id' | 'createdAt' | 'enabled' | 'verify'> & { verify?: Partial<Connector['verify']>; enabled?: boolean; secret?: string }, setSecret: (name: string, v: string) => void): { connector: Connector; secret: string } {
    validateConnector(c as Connector);
    const id = `conn_${crypto.randomBytes(6).toString('hex')}`;
    const secret = c.secret?.trim() || crypto.randomBytes(24).toString('base64url');
    const mode = c.verify?.mode ?? 'token';
    const { secret: _s, ...rest } = c;
    const connector: Connector = { ...rest, id, enabled: c.enabled !== false, verify: { ...c.verify, mode, ...(mode === 'token' ? { tokenHash: sha(secret) } : {}) }, logBodies: c.logBodies !== false, createdAt: new Date().toISOString() };
    if (mode === 'hmac') setSecret(secretName(id), secret);
    const data = this.load();
    data.connectors.push(connector);
    this.save(data);
    return { connector, secret };
  }

  update(id: string, patch: Partial<Connector> & { rotateSecret?: boolean; secret?: string }, setSecret: (name: string, v: string) => void): { connector: Connector; secret?: string } {
    const data = this.load();
    const i = data.connectors.findIndex((c) => c.id === id);
    if (i < 0) throw new HttpError(404, 'not_found', 'unknown connector');
    const cur = data.connectors[i];
    const { rotateSecret, secret: newSecret, id: _id, createdAt: _c, ...rest } = patch;
    const next: Connector = { ...cur, ...rest, verify: { ...cur.verify, ...(rest.verify ?? {}) }, delivery: { ...cur.delivery, ...(rest.delivery ?? {}) }, updatedAt: new Date().toISOString() };
    if (patch.rateLimit === null) delete next.rateLimit;
    validateConnector(next);
    let secret: string | undefined;
    const modeChanged = next.verify.mode !== cur.verify.mode;
    if (rotateSecret || newSecret?.trim() || modeChanged) {
      secret = newSecret?.trim() || crypto.randomBytes(24).toString('base64url');
      if (next.verify.mode === 'token') next.verify.tokenHash = sha(secret);
      else {
        delete next.verify.tokenHash;
        setSecret(secretName(id), secret);
      }
    }
    data.connectors[i] = next;
    this.save(data);
    return { connector: next, ...(secret ? { secret } : {}) };
  }

  remove(id: string): boolean {
    const data = this.load();
    const n = data.connectors.length;
    data.connectors = data.connectors.filter((c) => c.id !== id);
    if (data.state) delete data.state[id];
    if (data.connectors.length === n) return false;
    this.save(data);
    return true;
  }
}

export const secretName = (id: string) => `webhook-${id}`;

export function validateConnector(c: Connector): void {
  if (!c.name || typeof c.name !== 'string' || c.name.length > 100) throw new HttpError(400, 'bad_request', 'name is required (at most 100 characters)');
  const d = c.delivery;
  if (!d || !['fixed', 'request', 'new_topic'].includes(d.mode)) throw new HttpError(400, 'bad_request', 'delivery.mode must be fixed, request or new_topic');
  if ((d.mode === 'fixed' || d.mode === 'new_topic') && !Number.isSafeInteger(d.chatId)) throw new HttpError(400, 'bad_request', `delivery.chatId is required for ${d.mode}`);
  if (c.verify && !['token', 'hmac'].includes(c.verify.mode)) throw new HttpError(400, 'bad_request', 'verify.mode must be token or hmac');
  if (c.topicMessage !== undefined && c.topicMessage !== null && (typeof c.topicMessage !== 'string' || c.topicMessage.length > 200)) throw new HttpError(400, 'bad_request', 'topicMessage: at most 200 characters, or null');
  if (c.maxBodyBytes !== undefined && !(Number.isInteger(c.maxBodyBytes) && c.maxBodyBytes > 0 && c.maxBodyBytes <= 10 * 1024 * 1024)) throw new HttpError(400, 'bad_request', 'maxBodyBytes: 1 … 10 MB');
  if (c.rateLimit && !(c.rateLimit.windowSeconds > 0 && c.rateLimit.maxRequests > 0)) throw new HttpError(400, 'bad_request', 'rateLimit needs windowSeconds and maxRequests');
}

/** Public view: no hashes. */
export function connectorView(c: Connector, baseUrl?: string): Record<string, unknown> {
  const { verify, ...rest } = c;
  return { ...rest, verify: { mode: verify.mode, toleranceSeconds: verify.toleranceSeconds }, url: `${baseUrl ?? ''}/webhook/${c.id}${verify.mode === 'token' ? '/<token>' : ''}` };
}

export interface WebhookDeps {
  store: ConnectorStore;
  triggers: TriggerService;
  getSecret: (name: string) => string | undefined;
  setSecret: (name: string, v: string) => void;
  logDir: string;
  primaryBot: string;
  baseUrl?: () => string;
  now?: () => number;
}

export class WebhookService {
  private nonces = new Map<string, number>();
  private rate = new Map<string, number[]>();
  private idem = new Map<string, { at: number; hash: string; triggerId?: string; pending?: Promise<void>; failed?: boolean }>();
  private now: () => number;

  constructor(private d: WebhookDeps) {
    this.now = d.now ?? Date.now;
  }

  // ---------------------------------------------------------------- inbound

  /** `/webhook/<id>[/<token>]` (pre-auth: the connector's own token / HMAC). */
  handler = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> => {
    const m = /^\/webhook\/(conn_[0-9a-f]{12})(?:\/([^/]+))?\/?$/.exec(url.pathname);
    if (!m) return url.pathname.startsWith('/webhook/') ? sendJson(res, 404, { ok: false, errorCode: 'not_found', error: 'unknown or disabled connector' }) : false;
    const t0 = this.now();
    const log: CallLog = { at: new Date(t0).toISOString(), connectorId: m[1], ok: false, status: 0, ms: 0 };
    const finish = (status: number, body: Record<string, unknown>) => {
      log.status = status;
      log.ok = status < 400;
      log.ms = this.now() - t0;
      if (body.errorCode) log.errorCode = String(body.errorCode);
      if (body.triggerId) log.triggerId = String(body.triggerId);
      const tgt = body.target as { sessionId?: string } | undefined;
      if (tgt?.sessionId) log.sessionId = tgt.sessionId;
      this.writeLog(log);
      return sendJson(res, status, body);
    };
    try {
      const c = this.d.store.get(m[1]);
      if (!c || !c.enabled) return finish(404, { ok: false, errorCode: 'not_found', error: 'unknown or disabled connector' });
      const method = req.method || 'GET';
      if (method !== 'POST' && method !== 'GET') return finish(405, { ok: false, errorCode: 'method_not_allowed' });
      const raw = await readRaw(req, c.maxBodyBytes ?? DEFAULT_MAX_BODY);
      log.query = Object.fromEntries([...url.searchParams].filter(([k]) => k !== 'token'));
      log.headers = redactDeep(Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v)]))) as Record<string, string>;
      this.verify(c, req, url, m[2], raw);
      this.rateCheck(c);
      if (method === 'GET') return this.poll(c, url, finish);

      let body: unknown;
      let rawText: string | undefined;
      const text = raw.toString('utf8');
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        body = undefined;
        rawText = text;
      }
      if (c.logBodies !== false) {
        if (raw.length > MAX_LOG_BODY) log.bodyOmitted = `body larger than ${MAX_LOG_BODY} bytes`;
        else log.body = body !== undefined ? redactDeep(body) : '[non-JSON body]';
      } else log.bodyOmitted = 'connector does not keep bodies';

      const q = url.searchParams;
      const flag = (k: string, h?: string) => q.get(k) === '1' || q.get(k) === 'true' || (h ? header(req, h) === '1' : false);
      const wait = flag('wait');
      const async = flag('async');
      const durable = flag('durable');
      const dryRun = flag('dryRun', 'x-tgmux-dry-run') || flag('dryRun', 'x-botmux-dry-run');
      if (wait && async) throw new HttpError(400, 'bad_request', 'wait and async are mutually exclusive');
      const pick = (k: string, ...hs: string[]) => q.get(k) ?? hs.map((h) => header(req, h)).find((v) => v !== undefined) ?? (body && typeof body === 'object' ? (body as any)[k] : undefined);
      const reqChat = pick('chatId', 'x-tgmux-chat-id', 'x-botmux-chat-id');
      const reqThread = pick('threadId', 'x-tgmux-thread-id') ?? pick('rootMessageId', 'x-botmux-root-message-id');
      const reqSession = q.get('sessionId') ?? undefined;

      // Idempotency key: headers, query, or a JSON path in the body.
      let idemKey: string | undefined;
      if (!c.idempotency?.disabled) {
        idemKey = header(req, 'x-tgmux-idempotency-key') ?? header(req, 'x-botmux-idempotency-key') ?? header(req, 'idempotency-key') ?? header(req, 'x-idempotency-key') ?? q.get('idempotencyKey') ?? undefined;
        if (!idemKey && c.idempotency?.keyPath && body !== undefined) {
          const v = jsonPath(body, c.idempotency.keyPath);
          if (v !== undefined && v !== null) idemKey = String(v);
        }
        if (idemKey && idemKey.length > 200) idemKey = undefined;
      }
      if (idemKey) log.idempotency = idemKey;

      // Target.
      const target: TriggerRequest['target'] = { kind: 'turn', botId: c.bot ?? this.d.primaryBot };
      let allowChats: number[] | undefined;
      let topicVars: Record<string, string> = {};
      let topicName: string | undefined;
      let rememberTopic: string | undefined;
      if (durable && (c.verify.mode !== 'token' || c.delivery.mode !== 'request' || c.idempotency?.disabled || !async || wait || dryRun || !idemKey || reqChat !== undefined || reqSession || reqThread !== undefined)) {
        throw new HttpError(400, 'bad_request', 'durable=1 needs a token connector with delivery "request", async=1, an idempotency key, and no chatId / sessionId / threadId / wait / dryRun');
      }
      if (reqSession) {
        target.sessionId = reqSession;
        if (c.delivery.mode !== 'request' && !c.trustPayload) allowChats = c.delivery.chatId !== undefined ? [c.delivery.chatId] : undefined;
      }
      if (c.delivery.mode === 'fixed') {
        if (!reqSession) Object.assign(target, { chatId: c.delivery.chatId, threadId: c.delivery.threadId });
        allowChats = [c.delivery.chatId!];
      } else if (c.delivery.mode === 'request') {
        allowChats = c.delivery.allowChats;
        if (reqChat !== undefined && !reqSession) {
          const chatId = Number(reqChat);
          if (!Number.isSafeInteger(chatId)) throw new HttpError(400, 'bad_request', 'bad chatId');
          if (allowChats?.length && !allowChats.includes(chatId)) throw new HttpError(403, 'chat_not_allowed', 'chat is not in this connector\'s allowed chats');
          target.chatId = chatId;
          if (reqThread !== undefined) target.threadId = Number(reqThread);
        } else if (!reqSession && !wait && !async && !dryRun) throw new HttpError(400, 'target_required', 'target chatId is required (or use wait=1 / async=1)');
      } else if (!reqSession) {
        if (dryRun) throw new HttpError(400, 'bad_request', 'dryRun is not available for new_topic connectors');
        allowChats = [c.delivery.chatId!];
        target.chatId = c.delivery.chatId;
        let dedup: string | undefined;
        if (c.delivery.dedupKeyPath) {
          const v = body === undefined ? undefined : jsonPath(body, c.delivery.dedupKeyPath);
          if (v === undefined || v === null || v === '') throw new HttpError(400, 'dedup_key_not_found', `no value at ${c.delivery.dedupKeyPath}`);
          dedup = String(v).slice(0, 200);
        }
        topicVars = { source: c.name, dedupKey: dedup ?? '', requestId: idemKey ?? crypto.randomBytes(4).toString('hex') };
        const existing = dedup ? this.d.store.state(c.id).topics?.[dedup] : undefined;
        if (existing) target.threadId = existing;
        else {
          target.newTopic = true;
          topicName = (c.delivery.topicName ? renderTemplate(c.delivery.topicName, body, topicVars) : `${c.name}: ${dedup ?? topicVars.requestId}`).slice(0, 128) || c.name;
          rememberTopic = dedup;
        }
      }
      log.route = { ...target };

      const headers: Record<string, unknown> = {};
      for (const h of c.headerAllowlist ?? []) {
        const v = header(req, h);
        if (v !== undefined && !durable) headers[h.toLowerCase()] = v;
      }
      const tr: TriggerRequest = {
        source: { type: 'webhook', connectorId: c.id, ...(idemKey ? { requestId: idemKey } : {}) },
        target,
        ...(c.instruction ? { instruction: c.instruction } : {}),
        envelope: {
          format: 'json',
          sourceName: c.name,
          trusted: false,
          ...(Object.keys(headers).length ? { headers } : {}),
          ...(body !== undefined ? { payload: body } : {}),
          ...(rawText !== undefined || c.includeRawText ? { rawText: rawText ?? raw.toString('utf8') } : {}),
        },
        presentation: {
          title: (topicName ?? c.name).slice(0, 200),
          ...(c.topicMessage === null ? { topicMessage: null } : c.topicMessage ? { topicMessage: renderTemplate(c.topicMessage.replace(/\{source\}/g, c.name), body, { source: c.name, ...topicVars }).slice(0, 200) || null } : {}),
        },
        options: {
          ...(async ? { asyncReturnSessionId: true } : {}),
          ...(wait ? { waitForFinalOutput: true } : {}),
          ...(dryRun ? { dryRun: true } : {}),
          ...(wait && q.get('timeoutMs') ? { timeoutMs: Math.min(300_000, Math.max(1000, Number(q.get('timeoutMs')) || 120_000)) } : {}),
          ...(durable ? { idempotencyKey: idemKey } : {}),
          ...(c.agent ? { agent: c.agent } : {}),
        },
        ...(c.trustPayload ? { payloadTrusted: true } : {}),
      };
      const remember = (out: { body: Record<string, unknown> }) => {
        const th = (out.body.target as { threadId?: number } | undefined)?.threadId;
        if (rememberTopic && th) {
          const st = this.d.store.state(c.id);
          this.d.store.setState(c.id, { ...st, topics: { ...(st.topics ?? {}), [rememberTopic]: th } });
        }
      };
      const actor = { kind: 'webhook' as const, connectorId: c.id, allowChats, trustedPayload: c.trustPayload };

      // In-memory dedup (10 min): retries of the same event are merged.
      const hash = sha(raw.toString('base64'));
      if (idemKey && !durable && !dryRun) {
        const k = `${c.id}:${idemKey}`;
        this.pruneIdem();
        const hit = this.idem.get(k);
        if (hit && !hit.failed) {
          if (hit.hash !== hash) warn(`webhook ${c.id}: idempotency key reused with a different body; processing again`);
          else {
            if (hit.pending) await Promise.race([hit.pending, new Promise((r) => setTimeout(r, 30_000))]);
            const again = this.idem.get(k);
            if (again && !again.failed && again.triggerId) return finish(200, { ok: true, action: 'ignored', idempotency: { action: 'duplicate', key: idemKey, firstTriggerId: again.triggerId } });
            if (again?.pending) return finish(503, { ok: false, errorCode: 'idempotency_pending', error: 'the first delivery is still in progress; retry later' });
          }
        }
        let resolve!: () => void;
        const entry: { at: number; hash: string; triggerId?: string; pending?: Promise<void>; failed?: boolean } = { at: this.now(), hash, pending: new Promise<void>((r) => (resolve = r)) };
        this.idem.set(k, entry);
        try {
          const out = await this.d.triggers.trigger(tr, actor);
          remember(out);
          entry.triggerId = String(out.body.triggerId ?? '');
          return finish(out.status, { ...out.body, idempotency: { action: 'accepted', key: idemKey } });
        } catch (e) {
          // wait=1 timeouts keep the key (the turn runs); other failures release it.
          if (e instanceof HttpError && e.code === 'wait_timeout') entry.triggerId = 'timeout';
          else entry.failed = true;
          throw e;
        } finally {
          entry.pending = undefined;
          resolve();
        }
      }
      const out = await this.d.triggers.trigger(tr, actor);
      remember(out);
      return finish(out.status, out.body);
    } catch (e) {
      if (!(e instanceof HttpError)) warn('webhook', (e as Error)?.message || e);
      const status = e instanceof HttpError ? e.status : 500;
      const body = e instanceof HttpError ? { ok: false, errorCode: e.code, error: e.message, ...(e.extra ?? {}) } : { ok: false, errorCode: 'internal_error', error: 'internal error' };
      return finish(status, body);
    }
  };

  private poll(c: Connector, url: URL, finish: (s: number, b: Record<string, unknown>) => true): true {
    const q = url.searchParams;
    if (q.get('capabilities') === '1') {
      return finish(200, { ok: true, capabilities: { async: true, wait: true, dryRun: c.delivery.mode !== 'new_topic', durableAsync: c.verify.mode === 'token' && c.delivery.mode === 'request' && !c.idempotency?.disabled } });
    }
    const sid = q.get('sessionId');
    if (!sid) throw new HttpError(400, 'bad_request', 'sessionId is required');
    const r = this.d.triggers.result(sid, q.get('triggerId') ?? undefined, { kind: 'webhook', connectorId: c.id });
    const st = r.body.state;
    if (st === 'failed' || st === 'not_found') return finish(404, { ...r.body, ok: false });
    return finish(r.status, r.body);
  }

  private verify(c: Connector, req: http.IncomingMessage, url: URL, pathToken: string | undefined, raw: Buffer): void {
    if (c.verify.mode === 'token') {
      const presented = pathToken ?? url.searchParams.get('token') ?? bearerOf(req) ?? header(req, 'x-tgmux-token') ?? header(req, 'x-botmux-token');
      const want = Buffer.from(c.verify.tokenHash ?? '0'.repeat(64), 'hex');
      const got = Buffer.from(sha(presented ?? '\0'), 'hex');
      if (!presented || want.length !== got.length || !crypto.timingSafeEqual(got, want)) throw new HttpError(401, 'invalid_signature', 'bad or missing token');
      return;
    }
    const key = this.d.getSecret(secretName(c.id));
    const h = (name: string | undefined, ...defs: string[]) => [name, ...defs].filter(Boolean).map((n) => header(req, n!)).find((v) => v !== undefined);
    const ts = h(c.verify.timestampHeader, 'x-tgmux-timestamp', 'x-botmux-timestamp');
    const nonce = h(c.verify.nonceHeader, 'x-tgmux-nonce', 'x-botmux-nonce');
    const sig = h(c.verify.signatureHeader, 'x-tgmux-signature', 'x-botmux-signature');
    if (!key || !ts || !sig) throw new HttpError(401, 'invalid_signature', 'missing signature headers');
    const tsNum = Number(ts);
    const tsMs = tsNum > 1e12 ? tsNum : tsNum * 1000;
    const tol = (c.verify.toleranceSeconds ?? 300) * 1000;
    if (!Number.isFinite(tsMs) || Math.abs(this.now() - tsMs) > tol) throw new HttpError(401, 'replay', 'timestamp outside the allowed window');
    const mac = crypto.createHmac('sha256', key).update(`${ts}.`).update(raw).digest();
    const given = sig.replace(/^sha256=/, '');
    const candidates = [Buffer.from(given, 'hex'), Buffer.from(given, 'base64url')];
    if (!candidates.some((b) => b.length === mac.length && crypto.timingSafeEqual(b, mac))) throw new HttpError(401, 'invalid_signature', 'bad signature');
    if (nonce) {
      const nk = `${c.id}:${nonce}`;
      for (const [k, t] of this.nonces) if (this.now() - t > tol * 2) this.nonces.delete(k);
      if (this.nonces.has(nk)) throw new HttpError(409, 'replay', 'nonce already used');
      this.nonces.set(nk, this.now());
    }
  }

  private rateCheck(c: Connector): void {
    if (!c.rateLimit) return;
    const now = this.now();
    const win = c.rateLimit.windowSeconds * 1000;
    const l = (this.rate.get(c.id) ?? []).filter((t) => now - t < win);
    if (l.length >= c.rateLimit.maxRequests) throw new HttpError(429, 'rate_limited', 'rate limit exceeded');
    l.push(now);
    this.rate.set(c.id, l);
  }

  private pruneIdem(): void {
    const now = this.now();
    for (const [k, v] of this.idem) if (now - v.at > IDEM_MS && !v.pending) this.idem.delete(k);
    while (this.idem.size > IDEM_MAX) this.idem.delete(this.idem.keys().next().value as string);
  }

  // ---------------------------------------------------------------- call log

  private logFile(day: string): string {
    return path.join(this.d.logDir, `${day}.jsonl`);
  }

  writeLog(l: CallLog): void {
    try {
      fs.mkdirSync(this.d.logDir, { recursive: true, mode: 0o700 });
      appendPrivate(this.logFile(l.at.slice(0, 10)), JSON.stringify(l) + '\n');
      this.pruneLogs();
    } catch (e: any) {
      warn('webhook log', e?.message);
    }
  }

  private lastPrune = 0;
  private pruneLogs(): void {
    if (this.now() - this.lastPrune < 3600_000) return;
    this.lastPrune = this.now();
    const cutoff = new Date(this.now() - LOG_DAYS * 86400_000).toISOString().slice(0, 10);
    for (const f of fs.readdirSync(this.d.logDir)) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) < cutoff) fs.rmSync(path.join(this.d.logDir, f), { force: true });
  }

  logs(q: { id?: string; ok?: boolean; since?: number; limit?: number; search?: string }): { logs: CallLog[]; stats: { total: number; ok: number; p95Ms?: number } } {
    return readCallLogs(this.d.logDir, q, this.now());
  }

  // ---------------------------------------------------------------- admin API (dashboard cookie)

  /** `/api/connectors…` (the dashboard already checked the cookie; writes need ctx.csrfOk). */
  adminHandler = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx?: { cookie?: boolean; csrfOk?: boolean; remote?: string }): Promise<boolean> => {
    const p = url.pathname;
    if (p !== '/api/connectors' && !p.startsWith('/api/connectors/')) return false;
    if (!ctx?.cookie) return sendJson(res, 401, { error: 'unauthorized' });
    const method = req.method || 'GET';
    try {
      if (method !== 'GET' && !ctx.csrfOk) throw new HttpError(403, 'csrf', 'bad csrf token or cross-origin request');
      const base = this.d.baseUrl?.();
      if (p === '/api/connectors' && method === 'GET') return sendJson(res, 200, { connectors: this.d.store.list().map((c) => connectorView(c, base)) });
      if (p === '/api/connectors/logs' && method === 'GET') {
        const ok = url.searchParams.get('ok');
        const range = url.searchParams.get('range');
        const since = range === '24h' ? this.now() - 86400_000 : range === '7d' ? this.now() - 7 * 86400_000 : range === '30d' ? this.now() - 30 * 86400_000 : undefined;
        return sendJson(res, 200, this.logs({ id: url.searchParams.get('id') ?? undefined, ok: ok === null ? undefined : ok === '1' || ok === 'true', since, limit: Number(url.searchParams.get('limit')) || 200, search: url.searchParams.get('q') ?? undefined }));
      }
      if (p === '/api/connectors' && method === 'POST') {
        const body = JSON.parse((await readRaw(req, 64 * 1024)).toString('utf8') || '{}');
        const out = this.d.store.create(body, this.d.setSecret);
        audit('webhook.create', { id: out.connector.id, remote: ctx.remote });
        return sendJson(res, 200, { ok: true, connector: connectorView(out.connector, base), secret: out.secret, url: `${base ?? ''}/webhook/${out.connector.id}${out.connector.verify.mode === 'token' ? `/${out.secret}` : ''}` });
      }
      const m = /^\/api\/connectors\/(conn_[0-9a-f]{12})$/.exec(p);
      if (m && method === 'GET') {
        const c = this.d.store.get(m[1]);
        return c ? sendJson(res, 200, { connector: connectorView(c, base) }) : sendJson(res, 404, { error: 'unknown connector' });
      }
      if (m && (method === 'PUT' || method === 'PATCH')) {
        const body = JSON.parse((await readRaw(req, 64 * 1024)).toString('utf8') || '{}');
        const out = this.d.store.update(m[1], body, this.d.setSecret);
        audit('webhook.update', { id: m[1], rotated: !!out.secret, remote: ctx.remote });
        return sendJson(res, 200, { ok: true, connector: connectorView(out.connector, base), ...(out.secret ? { secret: out.secret } : {}) });
      }
      if (m && method === 'DELETE') {
        const ok = this.d.store.remove(m[1]);
        audit('webhook.remove', { id: m[1], remote: ctx.remote });
        return sendJson(res, ok ? 200 : 404, { ok });
      }
      return sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      if (e instanceof SyntaxError) return sendJson(res, 400, { ok: false, errorCode: 'bad_json' });
      return sendError(res, e);
    }
  };
}

/** Read the call log (newest first), shared by the HTTP API and `tgmux webhook logs`. */
export function readCallLogs(dir: string, q: { id?: string; ok?: boolean; since?: number; limit?: number; search?: string }, now = Date.now()): { logs: CallLog[]; stats: { total: number; ok: number; p95Ms?: number } } {
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().reverse();
  } catch {}
  const sinceDay = q.since ? new Date(q.since).toISOString().slice(0, 10) : undefined;
  const all: CallLog[] = [];
  for (const f of files) {
    if (sinceDay && f.slice(0, 10) < sinceDay) break;
    for (const line of readPrivateFile(path.join(dir, f)).split('\n').reverse()) {
      if (!line.trim()) continue;
      try {
        const l = JSON.parse(line) as CallLog;
        if (q.id && l.connectorId !== q.id) continue;
        if (q.ok !== undefined && l.ok !== q.ok) continue;
        if (q.since && Date.parse(l.at) < q.since) continue;
        if (q.search && !line.toLowerCase().includes(q.search.toLowerCase())) continue;
        all.push(l);
      } catch {}
    }
  }
  const ms = all.map((l) => l.ms).sort((a, b) => a - b);
  void now;
  return { logs: all.slice(0, Math.min(1000, q.limit ?? 200)), stats: { total: all.length, ok: all.filter((l) => l.ok).length, ...(ms.length ? { p95Ms: ms[Math.min(ms.length - 1, Math.floor(ms.length * 0.95))] } : {}) } };
}
