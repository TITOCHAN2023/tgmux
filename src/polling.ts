/**
 * Long polling that survives another poller. grammY ends bot.start() on a 409 (someone else polls this
 * token: a second machine, a standby that just took over, an old process still stopping), and a daemon
 * that gave up there kept running, and kept its hub lease, without ever hearing a message again.
 */
export interface PollingOpts {
  /** One polling run: resolves when stopped on purpose, rejects when polling ended with an error. */
  start: () => Promise<void>;
  warn: (msg: string) => void;
  /** Another process polls the same bot (409). */
  onConflict?: () => void;
  /** Label for the log, e.g. ` (main)`. */
  label?: string;
  /** Waits between attempts; the last one repeats. */
  delaysMs?: number[];
  /** A run at least this long was healthy: the next failure starts from the first wait again. */
  healthyMs?: number;
}

const DELAYS_MS = [3_000, 5_000, 10_000, 30_000];

export function keepPolling(o: PollingOpts): { stop(): void; done: Promise<void> } {
  const delays = o.delaysMs ?? DELAYS_MS;
  let stopped = false;
  let wake: (() => void) | undefined;
  const run = async () => {
    for (let n = 0; !stopped; ) {
      const since = Date.now();
      try {
        await o.start();
        return;
      } catch (e: any) {
        if (stopped) return;
        const why = e?.description ?? e?.message ?? e;
        // A refused token does not come back by itself: a new one needs a restart anyway.
        if (e?.error_code === 401) return o.warn(`telegram${o.label ?? ''}: polling stopped: ${why}`);
        if (e?.error_code === 409) o.onConflict?.();
        if (stopped) return;
        if (Date.now() - since >= (o.healthyMs ?? 60_000)) n = 0;
        const wait = delays[Math.min(n++, delays.length - 1)];
        o.warn(`telegram${o.label ?? ''}: polling failed: ${why}; trying again in ${Math.round(wait / 1000)} s`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, wait).unref?.();
        });
      }
    }
  };
  return {
    done: run(),
    stop() {
      stopped = true;
      wake?.();
    },
  };
}
