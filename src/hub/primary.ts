import crypto from 'node:crypto';
import path from 'node:path';
import { readNoFollow, writePrivateFileAtomic } from '../secure-fs.js';

/**
 * Primary / standby daemons (config hub.primary), the Telegram take on botmux's
 * BOTMUX_COORDINATION_MODE=primary. Telegram allows one getUpdates poller per bot token, so
 * the unit of coordination is simple: whoever holds the hub lease for the bot polls.
 *
 *   start → acquire the lease (POST /v1/lease)  → held:  become primary, renew every ttl/3
 *                                               → taken: standby, retry every ttl/3
 *   renewal refused (someone else holds it)     → onLost (the daemon exits; systemd restarts it as a standby)
 *   hub unreachable                            → go on polling: a standby needs the hub to take over. If one that
 *                                                can reach it did, Telegram answers 409 (conflict()) → onLost
 *                                                (stopWithoutHub: onLost after ttl − ttl/3 instead)
 *   graceful stop                               → release, so a standby takes over at once
 *
 * What does not move: sessions, tmux panes and state.json are local to each machine, so a
 * standby that takes over starts with no running sessions (history is on the hub and stays).
 */
export interface LeaseClient {
  lease(name: string, holder: string, ttlSeconds: number): Promise<{ held: boolean; lease: { holder: string; expiresAt: number; epoch: number } }>;
  releaseLease(name: string, holder: string): Promise<boolean>;
}

export interface PrimaryOpts {
  hub: LeaseClient;
  /** Lease name: the bot id. */
  name: string;
  /** Stable label of this daemon (same across restarts, so a quick restart keeps the lease). */
  holder: string;
  ttlSeconds: number;
  onLost: (why: string) => void;
  /** Give up once the hub was unreachable for most of a lease, without waiting for a conflict. */
  stopWithoutHub?: boolean;
  log: (msg: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Stop waiting (shutdown while standby). */
  signal?: AbortSignal;
}

export interface PrimaryHandle {
  epoch: number;
  /** Telegram says that someone else polls the bot: ours only while the lease is confirmed. */
  conflict(): void;
  stop(): Promise<void>;
}

export const cleanHolder = (s: string) => s.replace(/[^\w.@:-]/g, '-').slice(0, 128);

/**
 * Machine label plus an id kept in this TGMUX_HOME: two machines with the same host name (cloned images,
 * containers) are two holders, and a restart is still the same one.
 */
export function defaultHolder(home: string, machine: string): string {
  const file = path.join(home, 'hub-holder');
  let id = readNoFollow(file).trim();
  if (!/^[0-9a-f]{8}$/.test(id)) {
    id = crypto.randomBytes(4).toString('hex');
    writePrivateFileAtomic(file, id + '\n');
  }
  return `${cleanHolder(machine).slice(0, 110)}:${id}`;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.());

/** Resolves once this daemon is primary (or rejects when `signal` aborts). */
export async function becomePrimary(o: PrimaryOpts): Promise<PrimaryHandle> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? defaultSleep;
  const ttl = Math.max(5, Math.min(600, Math.floor(o.ttlSeconds)));
  const every = Math.max(1000, Math.floor((ttl * 1000) / 3));
  let lastHolder = '';
  let epoch = 0;
  for (;;) {
    if (o.signal?.aborted) throw new Error('stopped while standby');
    try {
      const r = await o.hub.lease(o.name, o.holder, ttl);
      if (r.held) {
        epoch = r.lease.epoch;
        break;
      }
      if (r.lease.holder !== lastHolder) {
        lastHolder = r.lease.holder;
        o.log(`telegram: standby (bot ${o.name} is polled by ${r.lease.holder}; taking over when its lease expires)`);
      }
    } catch (e: any) {
      if (lastHolder !== '?') o.log(`telegram: standby, hub unreachable (${e?.message || e}); retrying`);
      lastHolder = '?';
    }
    await sleep(every);
  }
  o.log(`hub lease: primary for bot ${o.name} (holder ${o.holder}, epoch ${epoch})`);

  let lastOk = now();
  let away = false;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const lost = (why: string) => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    o.onLost(why);
  };
  const renew = async () => {
    if (stopped) return;
    try {
      const r = await o.hub.lease(o.name, o.holder, ttl);
      if (!r.held) return lost(`lease taken by ${r.lease.holder}`);
      lastOk = now();
      if (away) o.log(`hub lease: hub reachable again, still primary for bot ${o.name}`);
      away = false;
    } catch (e: any) {
      // The lease is ours until lastOk + ttl; give up polling a third of a ttl before that.
      if (now() - lastOk > ttl * 1000 - every && !o.stopWithoutHub) {
        if (!away) o.log(`hub lease: hub unreachable (${e?.message || e}); bot ${o.name} goes on without it`);
        away = true;
      } else if (now() - lastOk > ttl * 1000 - every) return lost(`hub unreachable for ${Math.round((now() - lastOk) / 1000)} s (${e?.message || e})`);
    }
    if (!stopped) {
      timer = setTimeout(() => void renew(), every);
      timer.unref?.();
    }
  };
  timer = setTimeout(() => void renew(), every);
  timer.unref?.();
  return {
    epoch,
    conflict() {
      if (now() - lastOk > ttl * 1000) lost('another daemon polls this bot, and the lease ran out while the hub was unreachable');
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearTimeout(timer);
      await o.hub.releaseLease(o.name, o.holder).catch(() => {});
    },
  };
}
