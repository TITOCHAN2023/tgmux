import path from 'node:path';
import { readNoFollow, writePrivateFileAtomic } from '../secure-fs.js';

/**
 * Cross-machine bot roster kept by the hub. Every daemon with a hub registers its bots
 * (POST /v1/bots, a heartbeat every few minutes); `tgmux bots` on any daemon then also
 * lists the bots that run elsewhere (GET /v1/bots).
 *
 * Entries are self-reported (name, agent, capabilities): good for finding a peer, not a
 * credential. A token can only replace the entries it registered itself, and only for
 * bots its scope covers.
 */

export interface RosterBot {
  /** Bot id as used in history records (the Telegram bot user id; "console" in console mode). */
  id: string;
  /** Config name on its daemon. */
  name: string;
  username?: string;
  agent?: string;
  capabilities?: string[];
  description?: string;
}

export interface RosterEntry extends RosterBot {
  /** Machine / daemon label (config hub.machineName, default the host name). */
  machine: string;
  seenAt: number;
  tokenId: string;
}

export const ROSTER_ONLINE_MS = 30 * 60_000;
const ROSTER_FORGET_MS = 7 * 86400_000;
const MAX_ENTRIES = 2000;

const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);

/** Validate one bot of a registration; throws a short message. */
export function cleanRosterBot(b: any): RosterBot {
  if (!b || typeof b !== 'object') throw new Error('bot must be an object');
  const id = str(b.id, 64);
  if (!id || !/^[\w.-]{1,64}$/.test(id)) throw new Error('bad bot id');
  const name = str(b.name, 32);
  if (!name || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) throw new Error('bad bot name');
  const caps = Array.isArray(b.capabilities) ? b.capabilities.map((c: unknown) => str(c, 40)).filter(Boolean).slice(0, 20) : undefined;
  return {
    id,
    name,
    ...(str(b.username, 64) ? { username: str(b.username, 64)!.replace(/^@/, '') } : {}),
    ...(str(b.agent, 64) ? { agent: str(b.agent, 64) } : {}),
    ...(caps?.length ? { capabilities: caps as string[] } : {}),
    ...(str(b.description, 300) ? { description: str(b.description, 300) } : {}),
  };
}

export class Roster {
  readonly file: string;
  private entries: RosterEntry[] = [];

  constructor(dir: string, private now: () => number = Date.now) {
    this.file = path.join(dir, 'bots.json');
    try {
      const raw = readNoFollow(this.file);
      if (raw.trim()) {
        const d = JSON.parse(raw);
        if (Array.isArray(d?.bots)) this.entries = d.bots;
      }
    } catch {
      this.entries = [];
    }
  }

  private save(): void {
    writePrivateFileAtomic(this.file, JSON.stringify({ version: 1, bots: this.entries }, null, 1));
  }

  /** Replace what `tokenId` registered for `machine` with `bots`. */
  register(tokenId: string, machine: string, bots: RosterBot[]): number {
    const now = this.now();
    this.entries = this.entries.filter((e) => !(e.tokenId === tokenId && e.machine === machine) && now - e.seenAt < ROSTER_FORGET_MS);
    for (const b of bots) this.entries.push({ ...b, machine, seenAt: now, tokenId });
    if (this.entries.length > MAX_ENTRIES) this.entries.sort((a, b) => b.seenAt - a.seenAt).splice(MAX_ENTRIES);
    this.save();
    return bots.length;
  }

  /** Entries visible to a reader (filter by bot id), with an online flag; no token ids. */
  list(visible: (botId: string) => boolean): (Omit<RosterEntry, 'tokenId'> & { online: boolean })[] {
    const now = this.now();
    return this.entries
      .filter((e) => visible(e.id) && now - e.seenAt < ROSTER_FORGET_MS)
      .map(({ tokenId: _t, ...e }) => ({ ...e, online: now - e.seenAt < ROSTER_ONLINE_MS }))
      .sort((a, b) => a.machine.localeCompare(b.machine) || a.name.localeCompare(b.name));
  }
}
