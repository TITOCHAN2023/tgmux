import fs from 'node:fs';
import net from 'node:net';
import { warn } from './log.js';
import type { AskRequest } from './runners/types.js';
import type { ScheduleIpcReq } from './schedule/commands.js';
import type { WorkflowIpcReq } from './workflow/commands.js';

/** Session credentials: the long-lived secret, plus the per-turn token when the client has one (src/turn-cred.ts). */
export interface SessionCred {
  session: string;
  secret: string;
  turn?: string;
  /** tmux sessions: process token from the session's `session` file. */
  ptok?: string;
}

export type IpcRequest =
  /** `dm`: a Telegram user id (the session's caller or an admin) instead of the session's chat. */
  | ({
      op: 'send';
      text?: string;
      files?: string[];
      dm?: number | 'caller';
      /** sendmode (src/sendmode/): v2 = `tgmux send` with response kinds, mentions, buttons. */
      v?: 2;
      kind?: 'progress' | 'final' | 'auxiliary';
      mention?: string[];
      mentionBack?: boolean;
      noMention?: boolean;
      buttons?: string[];
    } & SessionCred)
  | ({ op: 'hook'; event: string; payload: Record<string, unknown> } & SessionCred)
  | ({ op: 'history'; scope?: 'session' | 'topic' | 'chat'; limit?: number; since?: number; until?: number; query?: string; replyTo?: number; messageId?: number } & SessionCred)
  | ({ op: 'ask'; agent?: string; questions: AskRequest['questions']; timeoutMs?: number } & SessionCred)
  /** Claude PermissionRequest hook: show allow / allow always / deny buttons, wait for the choice. */
  | ({ op: 'perm'; agent?: string; tool: string; input?: unknown; always?: boolean; timeoutMs?: number } & SessionCred)
  | { op: 'status'; host?: string }
  // ---- automation / multi-bot
  | (ScheduleIpcReq & { turn?: string })
  | ({ op: 'bots'; remote?: boolean } & SessionCred)
  | ({ op: 'handoff'; bot: string; text: string } & SessionCred)
  | ({ op: 'rename'; name: string } & SessionCred)
  /** Other sessions (src/peers/): `to` is a name or id, `id` a request. */
  | ({ op: 'peers'; action: 'list' | 'read' | 'ask' | 'task' | 'result'; to?: string; text?: string; id?: string; limit?: number; since?: number; query?: string } & SessionCred)
  // ---- workflows (src/workflow/)
  | (WorkflowIpcReq & { turn?: string });

export type IpcHandler = (req: IpcRequest) => Promise<unknown>;

const MAX_REQUEST = 64 * 1024 * 1024;

/** Newline-delimited JSON over a unix socket; one request per connection. */
export function serveIpc(sockPath: string, handler: IpcHandler): net.Server {
  // sun_path is ~108 bytes; longer paths silently bind somewhere else.
  if (Buffer.byteLength(sockPath) > 100) throw new Error(`socket path too long (${sockPath}); set TGMUX_SOCK to a shorter path`);
  if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);
  const server = net.createServer((conn) => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('data', async (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) {
        // One request is a line of JSON (a `tgmux send` body is at most a few MB): never buffer without end.
        if (buf.length > MAX_REQUEST) conn.destroy();
        return;
      }
      const line = buf.slice(0, nl);
      buf = '';
      let res: unknown;
      try {
        res = { ok: true, data: await handler(JSON.parse(line)) };
      } catch (e: any) {
        res = { ok: false, error: e?.message || String(e) };
      }
      conn.end(JSON.stringify(res) + '\n');
    });
    conn.on('error', (e) => warn('ipc conn', e.message));
  });
  // Created 0600 from the start (umask), not just chmod-ed after a window where others could connect.
  const mask = process.umask(0o177);
  try {
    server.listen(sockPath, () => fs.chmodSync(sockPath, 0o600));
  } finally {
    process.umask(mask);
  }
  server.on('error', (e) => warn('ipc server', e.message));
  return server;
}

export function callIpc(sockPath: string, req: IpcRequest, timeoutMs = 30_000): Promise<any> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(sockPath);
    let buf = '';
    const t = setTimeout(() => {
      conn.destroy();
      reject(new Error('tgmux daemon did not answer'));
    }, timeoutMs);
    conn.setEncoding('utf8');
    conn.on('connect', () => conn.write(JSON.stringify(req) + '\n'));
    conn.on('data', (c) => (buf += c));
    conn.on('end', () => {
      clearTimeout(t);
      try {
        const res = JSON.parse(buf);
        res.ok ? resolve(res.data) : reject(new Error(res.error));
      } catch {
        reject(new Error('bad reply from tgmux daemon'));
      }
    });
    conn.on('error', (e) => {
      clearTimeout(t);
      reject(new Error(`cannot reach tgmux daemon at ${sockPath}: ${e.message}`));
    });
  });
}
