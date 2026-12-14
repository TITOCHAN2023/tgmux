/**
 * Token-bucket rate limiter keyed by a string (hub token id, or client IP for failed
 * logins). `perMinute` tokens refill continuously; `burst` is the bucket size. When a
 * request is refused, `retryAfter` says how many whole seconds until one token is back
 * (sent as the HTTP Retry-After header with a 429).
 */
export interface RateLimitOpts {
  perMinute: number;
  burst?: number;
  now?: () => number;
  /** Buckets idle this long are forgotten (memory bound). Default 10 min. */
  idleMs?: number;
  /** At most this many buckets are kept (oldest dropped). Default 10000. */
  maxKeys?: number;
}

interface Bucket {
  tokens: number;
  at: number;
}

export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  private rate: number;
  private burst: number;
  private now: () => number;
  private lastSweep = 0;

  constructor(private o: RateLimitOpts) {
    if (!(o.perMinute > 0)) throw new Error('rate limit must be > 0 per minute');
    this.rate = o.perMinute / 60_000;
    this.burst = Math.max(1, Math.floor(o.burst ?? Math.max(10, o.perMinute / 6)));
    this.now = o.now ?? Date.now;
  }

  /** Take `cost` tokens for `key`. */
  take(key: string, cost = 1): { ok: true } | { ok: false; retryAfter: number } {
    cost = Math.min(cost, this.burst); // an expensive call must still be possible with a full bucket
    const now = this.now();
    this.sweep(now);
    const b = this.buckets.get(key) ?? { tokens: this.burst, at: now };
    b.tokens = Math.min(this.burst, b.tokens + (now - b.at) * this.rate);
    b.at = now;
    this.buckets.delete(key); // re-insert: Map order = recency
    this.buckets.set(key, b);
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return { ok: true };
    }
    return { ok: false, retryAfter: Math.max(1, Math.ceil((cost - b.tokens) / this.rate / 1000)) };
  }

  private sweep(now: number): void {
    const idle = this.o.idleMs ?? 10 * 60_000;
    if (now - this.lastSweep < 60_000 && this.buckets.size <= (this.o.maxKeys ?? 10_000)) return;
    this.lastSweep = now;
    for (const [k, b] of this.buckets) if (now - b.at > idle) this.buckets.delete(k);
    const max = this.o.maxKeys ?? 10_000;
    while (this.buckets.size > max) this.buckets.delete(this.buckets.keys().next().value!);
  }
}
