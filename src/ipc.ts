import fs from 'node:fs';
import net from 'node:net';
import { warn } from './log.js';
import type { AskRequest } from './runners/types.js';
import type { ScheduleIpcReq } from './schedule/commands.js';

export type IpcRequest =
  | { op: 'send'; session: string; secret: string; text?: string; files?: string[] }
  | { op: 'hook'; session: string; secret: string; event: string; payload: Record<string, unknown> }
  | { op: 'history'; session: string; secret: string; scope?: 'session' | 'topic' | 'chat'; limit?: number; since?: number; until?: number; query?: string }
  | { op: 'ask'; session: string; secret: string; agent?: string; questions: AskRequest['questions']; timeoutMs?: number }
  | { op: 'status' }
  // ---- automation / multi-bot
  | ScheduleIpcReq
  | { op: 'bots'; session: string; secret: string }
  | { op: 'handoff'; session: string; secret: string; bot: string; text: string };

export type IpcHandler = (req: IpcRequest) => Promise<unknown>;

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
      if (nl < 0) return;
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
  server.listen(sockPath, () => fs.chmodSync(sockPath, 0o600));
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
