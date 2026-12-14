import type { HubState } from './state.js';

/**
 * Named leases for primary / standby daemons (hub.primary in config). A daemon holds the
 * lease of its bot while it polls Telegram; standbys poll the lease and take over once it
 * has expired. `epoch` goes up every time the holder changes (a fencing number for logs).
 *
 * Leases live in the hub state (src/hub/state.ts), so they are consistent across hub
 * processes on one data directory.
 */
export interface Lease {
  name: string;
  holder: string;
  expiresAt: number;
  acquiredAt: number;
  epoch: number;
  tokenId: string;
}

export type LeaseResult = { held: true; lease: Lease } | { held: false; lease: Lease };

interface Doc {
  v: 1;
  leases: Record<string, Lease>;
}

export const LEASE_MIN_TTL_MS = 5_000;
export const LEASE_MAX_TTL_MS = 10 * 60_000;
const FORGET_MS = 7 * 86400_000;

export class LeaseStore {
  constructor(
    private state: HubState,
    private now: () => number = Date.now,
  ) {}

  private init = (): Doc => ({ v: 1, leases: {} });

  /** Acquire or renew `name` for `holder`. Fails while someone else holds an unexpired lease. */
  acquire(name: string, holder: string, ttlMs: number, tokenId: string): LeaseResult {
    const ttl = Math.min(LEASE_MAX_TTL_MS, Math.max(LEASE_MIN_TTL_MS, Math.floor(ttlMs)));
    const now = this.now();
    return this.state.update(
      'leases',
      this.init,
      (d) => {
        d.leases ??= {};
        for (const [k, l] of Object.entries(d.leases)) if (now - l.expiresAt > FORGET_MS) delete d.leases[k];
        const cur = d.leases[name];
        if (cur && cur.holder !== holder && cur.expiresAt > now) return { held: false as const, lease: { ...cur } };
        const same = cur && cur.holder === holder && cur.expiresAt > now;
        const lease: Lease = {
          name,
          holder,
          tokenId,
          expiresAt: now + ttl,
          acquiredAt: same ? cur.acquiredAt : now,
          epoch: same ? cur.epoch : (cur?.epoch ?? 0) + 1,
        };
        d.leases[name] = lease;
        return { held: true as const, lease: { ...lease } };
      },
      { durable: true },
    );
  }

  /** Give the lease up (graceful shutdown) so a standby takes over at once. */
  release(name: string, holder: string): boolean {
    return this.state.update(
      'leases',
      this.init,
      (d) => {
        const cur = d.leases?.[name];
        if (!cur || cur.holder !== holder) return false;
        cur.expiresAt = Math.min(cur.expiresAt, this.now());
        return true;
      },
      { durable: true },
    );
  }

  list(): Lease[] {
    return Object.values(this.state.read('leases', this.init).leases ?? {});
  }
}
