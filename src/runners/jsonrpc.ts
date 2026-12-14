import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import type WebSocket from 'ws';

/** A bidirectional line/message channel. */
export interface RpcTransport {
  send(line: string): void;
  onMessage(cb: (line: string) => void): void;
  onClose(cb: () => void): void;
  writable(): boolean;
  /** Drop the connection (the peer keeps running). */
  close?(): void;
}

export function stdioTransport(proc: ChildProcessWithoutNullStreams): RpcTransport {
  // The agent may exit while we write (EPIPE); the exit handler reports it, so swallow the stream error.
  proc.stdin.on('error', () => {});
  return {
    send: (l) => proc.stdin.write(l + '\n'),
    onMessage: (cb) => void readline.createInterface({ input: proc.stdout }).on('line', cb),
    onClose: (cb) => void proc.on('exit', cb),
    writable: () => proc.stdin.writable,
  };
}

export function wsTransport(ws: WebSocket): RpcTransport {
  return {
    send: (l) => ws.send(l),
    onMessage: (cb) => void ws.on('message', (d) => cb(d.toString())),
    onClose: (cb) => void ws.on('close', cb),
    writable: () => ws.readyState === 1,
    close: () => ws.terminate(),
  };
}

export interface RpcHandlers {
  /** Notification from the agent. */
  notify(method: string, params: any): void;
  /** Request from the agent; resolve with the result. */
  request(method: string, params: any, id: number | string): Promise<unknown> | unknown;
}

/**
 * Minimal line-delimited JSON-RPC peer over a child's stdio.
 * `jsonrpcField` is true for ACP (strict JSON-RPC 2.0) and false for Codex app-server.
 */
export class RpcPeer {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  constructor(
    private t: RpcTransport,
    private h: RpcHandlers,
    private jsonrpcField: boolean,
  ) {
    t.onMessage((l) => this.onLine(l));
    t.onClose(() => {
      for (const p of this.pending.values()) p.reject(new Error('agent connection closed'));
      this.pending.clear();
    });
  }

  private write(msg: Record<string, unknown>): void {
    if (this.jsonrpcField) msg = { jsonrpc: '2.0', ...msg };
    if (!this.t.writable()) throw new Error('agent is not running');
    this.t.send(JSON.stringify(msg));
  }

  call<T = any>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.write({ id, method, params });
      } catch (e: any) {
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  /** Drop the connection (e.g. a socket to an app-server that outlives the daemon). */
  close(): void {
    this.t.close?.();
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, ...(params === undefined ? {} : { params }) });
  }

  private onLine(line: string): void {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (process.env.TGMUX_DEBUG) console.error('[rpc]', line.slice(0, 300));
    if (m.method !== undefined && m.id !== undefined) {
      Promise.resolve()
        .then(() => this.h.request(m.method, m.params, m.id))
        .then(
          (result) => this.write({ id: m.id, result: result ?? null }),
          (e) => this.write({ id: m.id, error: { code: -32603, message: e?.message || String(e) } }),
        );
      return;
    }
    if (m.method !== undefined) {
      this.h.notify(m.method, m.params);
      return;
    }
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message || JSON.stringify(m.error)));
    else p.resolve(m.result);
  }
}
