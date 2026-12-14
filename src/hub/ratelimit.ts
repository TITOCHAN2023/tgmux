import { MemoryState, type HubState } from './state.js';

/**
 * Token-bucket rate limiter keyed by a string (hub token id, or client IP for failed
 * logins). `perMinute` tokens refill continuously; `burst` is the bucket size. When a
 * request is refused, `retryAfter` says how many whole seconds until one token is back
 * (sent as the HTTP Retry-After header with a 429).
 *
 * With a shared `state` (src/hub/state.ts FileState) the buckets live in one locked file,
 * so the budget holds across every hub process on the same data directory.
 */
export interface RateLimitOpts {
  perMinute: number;
  burst?: number;
  now?: () => number;
  /** Buckets idle this long are forgotten (memory bound). Default 10 min. */
  idleMs?: number;
  /** At most this many buckets are kept (oldest dropped). Default 10000. */
  maxKeys?: number;
  /** Where buckets live (default: this process only). */
  state?: HubState;
  /** Document name in `state` (default "ratelimit"). */
  name?: string;
}

interface Bucket {
  tokens: number;
  at: number;
}

interface Doc {
  v: 1;
  sweptAt: number;
  buckets: Record<string, Bucket>;
}

export interface BucketUsage {
  key: string;
  /** Tokens left now (after refill). */
  tokens: number;
  burst: number;
  perMinute: number;
  lastAt: number;
}

export class RateLimiter {
  private rate: number;
  readonly burst: number;
  private now: () => number;
  private state: HubState;
  private name: string;

  constructor(private o: RateLimitOpts) {
    if (!(o.perMinute > 0)) throw new Error('rate limit must be > 0 per minute');
    this.rate = o.perMinute / 60_000;
    this.burst = Math.max(1, Math.floor(o.burst ?? Math.max(10, o.perMinute / 6)));
    this.now = o.now ?? Date.now;
    this.state = o.state ?? new MemoryState();
    this.name = o.name ?? 'ratelimit';
  }

  get shared(): boolean {
    return this.state.shared;
  }

  private init = (): Doc => ({ v: 1, sweptAt: 0, buckets: {} });

  /** Take `cost` tokens for `key`. */
  take(key: string, cost = 1): { ok: true } | { ok: false; retryAfter: number } {
    cost = Math.min(cost, this.burst); // an expensive call must still be possible with a full bucket
    const now = this.now();
    return this.state.update(this.name, this.init, (d) => {
      if (!d.buckets || typeof d.buckets !== 'object') d.buckets = {};
      this.sweep(d, now);
      const b = d.buckets[key] ?? { tokens: this.burst, at: now };
      b.tokens = Math.min(this.burst, b.tokens + Math.max(0, now - b.at) * this.rate);
      b.at = now;
      delete d.buckets[key]; // re-insert: key order = recency
      d.buckets[key] = b;
      if (b.tokens >= cost) {
        b.tokens -= cost;
        return { ok: true as const };
      }
      return { ok: false as const, retryAfter: Math.max(1, Math.ceil((cost - b.tokens) / this.rate / 1000)) };
    });
  }

  /** Current fill of every known bucket (for the status page). */
  usage(): BucketUsage[] {
    const now = this.now();
    const d = this.state.read(this.name, this.init);
    return Object.entries(d.buckets ?? {}).map(([key, b]) => ({
      key,
      tokens: Math.floor(Math.min(this.burst, b.tokens + Math.max(0, now - b.at) * this.rate) * 10) / 10,
      burst: this.burst,
      perMinute: this.o.perMinute,
      lastAt: b.at,
    }));
  }

  private sweep(d: Doc, now: number): void {
    const max = this.o.maxKeys ?? 10_000;
    const keys = Object.keys(d.buckets);
    if (now - (d.sweptAt ?? 0) < 60_000 && keys.length <= max) return;
    d.sweptAt = now;
    const idle = this.o.idleMs ?? 10 * 60_000;
    for (const k of keys) if (now - d.buckets[k].at > idle) delete d.buckets[k];
    const left = Object.keys(d.buckets);
    for (let i = 0; i < left.length - max; i++) delete d.buckets[left[i]];
  }
}
