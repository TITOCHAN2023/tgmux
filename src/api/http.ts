import type http from 'node:http';

/**
 * Integration HTTP handlers are plain functions mounted by the dashboard server (and the
 * core-only server). They return true when they handled the request.
 *
 * `ctx.cookie` is set when the dashboard already verified a browser login; `ctx.csrfOk` when a
 * state-changing request also passed the dashboard's same-origin + CSRF checks.
 */
export interface ApiCtx {
  cookie?: boolean;
  csrfOk?: boolean;
  /** Remote address, for logs. */
  remote?: string;
}

export type ApiHandler = (req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx?: ApiCtx) => boolean | Promise<boolean>;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message ?? code);
  }
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown): true {
  if (!res.headersSent) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
  }
  res.end(JSON.stringify(body));
  return true;
}

export function sendError(res: http.ServerResponse, e: unknown): true {
  if (e instanceof HttpError) return sendJson(res, e.status, { ok: false, errorCode: e.code, error: e.message, ...(e.extra ?? {}) });
  return sendJson(res, 500, { ok: false, errorCode: 'internal_error', error: 'internal error' });
}

/** Raw body bytes, at most `limit`; 413 above. */
export function readRaw(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > limit) {
      req.resume();
      return reject(new HttpError(413, 'body_too_large', `body larger than ${limit} bytes`));
    }
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'body_too_large', `body larger than ${limit} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function readJson(req: http.IncomingMessage, limit: number): Promise<unknown> {
  const raw = await readRaw(req, limit);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_json', 'request body is not valid JSON');
  }
}

/** `Authorization: Bearer <token>` value, if any. */
export function bearerOf(req: http.IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  const m = typeof h === 'string' ? /^Bearer\s+(\S+)\s*$/i.exec(h) : null;
  return m?.[1];
}

export function header(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}
