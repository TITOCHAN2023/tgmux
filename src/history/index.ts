import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { warn } from '../log.js';
import { readNoFollow, readPrivateFile, writePrivateFileAtomic } from '../secure-fs.js';
import { HubClient, tlsFetch, type HubTlsFiles } from './hub-client.js';
import { LocalHistory, type Retention } from './local.js';
import { tail, type HistoryBackend, type HistoryEvent, type HistoryQuery } from './types.js';

export * from './types.js';
export { LocalHistory } from './local.js';
export { HubClient, tlsFetch } from './hub-client.js';

export interface HistoryConfig extends Retention {
  /** Default true. */
  enabled?: boolean;
}

/** After a failed read, history comes from the local copy for this long. */
const HUB_READ_PAUSE_MS = 30_000;

/** Two answers to one query as one: the newest revision of each message, the last `limit` in time order. */
export function mergeEvents(a: HistoryEvent[], b: HistoryEvent[], limit: number | undefined): HistoryEvent[] {
  const latest = new Map<string, HistoryEvent>();
  for (const e of [...a, ...b]) {
    const p = latest.get(e.key);
    if (!p || p.rev < e.rev) latest.set(e.key, e);
  }
  return tail([...latest.values()], limit);
}

/**
 * The daemon's history service: always writes locally; when a hub is configured
 * it also pushes there (spooled) and reads from the hub, falling back to the local
 * copy when the hub is unreachable.
 */
export class HistoryService implements HistoryBackend {
  private pruneTimer?: NodeJS.Timeout;

  constructor(
    readonly local: LocalHistory,
    readonly hub?: HubClient,
    private retention: Retention = {},
  ) {
    if (retention.retentionDays || retention.maxPerChat) {
      this.prune();
      this.pruneTimer = setInterval(() => this.prune(), 24 * 3600_000);
      this.pruneTimer.unref?.();
    }
    void hub?.flush();
  }

  private prune(): void {
    try {
      const { removed } = this.local.prune(this.retention);
      if (removed) warn(`history: pruned ${removed} old messages`);
    } catch (e: any) {
      warn('history prune failed', e?.message);
    }
  }

  async append(events: HistoryEvent[]): Promise<{ accepted: number; duplicates: number }> {
    const r = this.local.appendSync(events);
    this.hub?.enqueue(events);
    return r;
  }

  /** Fire-and-forget recording; never throws into the message path. */
  record(e: HistoryEvent): void {
    try {
      this.local.appendSync([e]);
      this.hub?.enqueue([e]);
    } catch (err: any) {
      warn('history record failed', err?.message);
    }
  }

  private hubReadsFrom = 0;
  private moved?: Record<string, number>;

  private get movedFile(): string {
    return path.join(this.local.dir, '.moved.json');
  }

  /** A group became a supergroup and got a new id: reads of the new chat include the old one. */
  chatMoved(from: number, to: number): void {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from === to || this.movedFrom(to) === from) return;
    this.moved = { ...this.moved, [to]: from };
    writePrivateFileAtomic(this.movedFile, JSON.stringify(this.moved));
  }

  private movedFrom(chatId: number): number | undefined {
    if (!this.moved) {
      try {
        this.moved = JSON.parse(readNoFollow(this.movedFile) || '{}') as Record<string, number>;
      } catch {
        this.moved = {};
      }
    }
    return this.moved[chatId];
  }

  async query(q: HistoryQuery): Promise<HistoryEvent[]> {
    const old = q.chatId !== undefined ? this.movedFrom(q.chatId) : undefined;
    if (old === undefined) return this.queryOne(q);
    const [now, before] = await Promise.all([this.queryOne(q), this.queryOne({ ...q, chatId: old })]);
    return tail([...before, ...now], q.limit);
  }

  private async queryOne(q: HistoryQuery): Promise<HistoryEvent[]> {
    if (this.hub && Date.now() >= this.hubReadsFrom) {
      try {
        const remote = await this.hub.query(q);
        // The hub does not have everything yet (or refused some): add what this machine recorded itself.
        return this.hub.pending() || this.hub.hasRejected ? mergeEvents(remote, this.local.querySync(q), q.limit) : remote;
      } catch (e: any) {
        // Do not make every reader wait for the same timeout while the hub is down.
        this.hubReadsFrom = Date.now() + HUB_READ_PAUSE_MS;
        warn(`hub read failed, using local history for ${HUB_READ_PAUSE_MS / 1000} s:`, e?.message);
      }
    }
    return this.local.query(q);
  }

  async close(): Promise<void> {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    await this.local.close();
    await this.hub?.close();
  }
}

const expand = (f: string) => (f.startsWith('~/') ? path.join(os.homedir(), f.slice(2)) : f);

/** Hub bearer token: env TGMUX_HUB_TOKEN, then hub.tokenFile (must be 0600), then secret "hub-token". */
export function resolveHubToken(hub: { tokenFile?: string }, getSecret: (name: string) => string | undefined): string | undefined {
  const env = process.env.TGMUX_HUB_TOKEN?.trim();
  if (env) return env;
  if (hub.tokenFile) return readPrivateFile(expand(hub.tokenFile)).trim();
  return getSecret('hub-token');
}

/**
 * Credential hot reload on the node side: the token is resolved again when the token file
 * changes (or every 30 s for the secret store), so `tgmux hub token create` + replacing
 * hub.tokenFile rotates it without a daemon restart. A broken file keeps the last good token.
 */
export function hubTokenGetter(hub: { tokenFile?: string }, getSecret: (name: string) => string | undefined, first: string): () => string {
  let cur = first;
  let sig = '';
  let at = Date.now();
  return () => {
    try {
      if (process.env.TGMUX_HUB_TOKEN?.trim()) return (cur = process.env.TGMUX_HUB_TOKEN.trim());
      if (hub.tokenFile) {
        const st = fs.statSync(expand(hub.tokenFile));
        const s = `${st.ino}:${st.size}:${st.mtimeMs}`;
        if (s !== sig) {
          const v = readPrivateFile(expand(hub.tokenFile)).trim();
          if (v) cur = v;
          sig = s;
        }
      } else if (Date.now() - at > 30_000) {
        at = Date.now();
        cur = getSecret('hub-token') || cur;
      }
    } catch (e: any) {
      warn('hub token reload failed, keeping the previous one:', e?.message);
    }
    return cur;
  };
}

export function hubTlsFiles(t: HubTlsFiles | undefined): HubTlsFiles | undefined {
  if (!t || (!t.ca && !t.cert && !t.key)) return undefined;
  if (!!t.cert !== !!t.key) throw new Error('hub.tls.cert and hub.tls.key go together');
  return { ...(t.ca ? { ca: expand(t.ca) } : {}), ...(t.cert ? { cert: expand(t.cert) } : {}), ...(t.key ? { key: expand(t.key) } : {}) };
}

export function createHistory(opts: {
  home: string;
  cfg: HistoryConfig | undefined;
  hub?: { url: string; tokenFile?: string; tls?: HubTlsFiles };
  getSecret: (name: string) => string | undefined;
}): HistoryService | undefined {
  if (opts.cfg?.enabled === false) return undefined;
  const local = new LocalHistory(path.join(opts.home, 'history'));
  let hub: HubClient | undefined;
  if (opts.hub?.url) {
    const token = resolveHubToken(opts.hub, opts.getSecret);
    if (!token) throw new Error('hub.url is set but no hub token (set hub.tokenFile, TGMUX_HUB_TOKEN, or `tgmux secret set hub-token`)');
    const tls = hubTlsFiles(opts.hub.tls);
    hub = new HubClient({
      url: opts.hub.url,
      token: hubTokenGetter(opts.hub, opts.getSecret, token),
      spool: path.join(opts.home, 'history', '.spool', 'hub.jsonl'),
      ...(tls ? { fetchImpl: tlsFetch(tls) } : {}),
    });
  }
  const retention = { retentionDays: opts.cfg?.retentionDays ?? 180, maxPerChat: opts.cfg?.maxPerChat ?? 50_000 };
  return new HistoryService(local, hub, retention);
}
