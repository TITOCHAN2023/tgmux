import os from 'node:os';
import path from 'node:path';
import { warn } from '../log.js';
import { readPrivateFile } from '../secure-fs.js';
import { HubClient } from './hub-client.js';
import { LocalHistory, type Retention } from './local.js';
import type { HistoryBackend, HistoryEvent, HistoryQuery } from './types.js';

export * from './types.js';
export { LocalHistory } from './local.js';
export { HubClient } from './hub-client.js';

export interface HistoryConfig extends Retention {
  /** Default true. */
  enabled?: boolean;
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

  async query(q: HistoryQuery): Promise<HistoryEvent[]> {
    if (this.hub) {
      try {
        return await this.hub.query(q);
      } catch (e: any) {
        warn('hub read failed, using local history:', e?.message);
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

/** Hub bearer token: env TGMUX_HUB_TOKEN, then hub.tokenFile (must be 0600), then secret "hub-token". */
export function resolveHubToken(hub: { tokenFile?: string }, getSecret: (name: string) => string | undefined): string | undefined {
  const env = process.env.TGMUX_HUB_TOKEN?.trim();
  if (env) return env;
  if (hub.tokenFile) {
    const f = hub.tokenFile.startsWith('~/') ? path.join(os.homedir(), hub.tokenFile.slice(2)) : hub.tokenFile;
    return readPrivateFile(f).trim();
  }
  return getSecret('hub-token');
}

export function createHistory(opts: {
  home: string;
  cfg: HistoryConfig | undefined;
  hub?: { url: string; tokenFile?: string };
  getSecret: (name: string) => string | undefined;
}): HistoryService | undefined {
  if (opts.cfg?.enabled === false) return undefined;
  const local = new LocalHistory(path.join(opts.home, 'history'));
  let hub: HubClient | undefined;
  if (opts.hub?.url) {
    const token = resolveHubToken(opts.hub, opts.getSecret);
    if (!token) throw new Error('hub.url is set but no hub token (set hub.tokenFile, TGMUX_HUB_TOKEN, or `tgmux secret set hub-token`)');
    hub = new HubClient({ url: opts.hub.url, token, spool: path.join(opts.home, 'history', '.spool', 'hub.jsonl') });
  }
  const retention = { retentionDays: opts.cfg?.retentionDays ?? 180, maxPerChat: opts.cfg?.maxPerChat ?? 50_000 };
  return new HistoryService(local, hub, retention);
}
