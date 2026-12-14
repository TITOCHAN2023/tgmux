/**
 * Roles (persona) per bot and per chat (botmux docs/zh/roles.md), as Markdown files:
 *
 *   $TGMUX_HOME/roles/<bot>/default.md           default role of the bot (/role team set)
 *   $TGMUX_HOME/roles/<bot>/<chatId>.md          this chat's role (/role set)
 *   $TGMUX_HOME/roles/<bot>/<scope>.meta.json    { mode: append|replace, inject: every|first }
 *   $TGMUX_HOME/roles/<bot>/cap.txt              capability tag (/role cap set)
 *   $TGMUX_HOME/roles/<bot>/.versions/<scope>.jsonl  every saved version (dashboard rollback)
 *   $TGMUX_HOME/roles/profiles/<name>.json       { bots: { <bot>: markdown } } (/role profile)
 *
 * The effective role reaches the CLI as a <role> block: on every message (inject "every",
 * default) or once in the system prompt / first-message preamble (inject "first").
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { t as tr } from '../i18n/index.js';

export const ROLE_MAX = 32 * 1024;
export const CAP_MAX = 120;
const PROFILE_RE = /^[A-Za-z0-9._-]{1,64}$/;

export type RoleMode = 'append' | 'replace';
export type InjectMode = 'every' | 'first';

export interface RoleVersion {
  version: number;
  text: string;
  mode: RoleMode;
  at: number;
  by?: string;
  deleted?: boolean;
}

export interface EffectiveRole {
  text: string;
  source: 'chat' | 'default' | 'append' | 'none';
  inject: InjectMode;
  truncated: boolean;
}

function atomicWrite(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function read(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function safeBot(bot: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(bot)) throw new Error(`bad bot name: ${bot}`);
  return bot;
}

export class RoleStore {
  private listeners: ((bot: string) => void)[] = [];

  constructor(readonly dir: string) {}

  private botDir(bot: string): string {
    return path.join(this.dir, safeBot(bot));
  }

  private scopeName(chatId?: number): string {
    return chatId === undefined ? 'default' : String(Math.trunc(chatId));
  }

  private file(bot: string, chatId?: number): string {
    return path.join(this.botDir(bot), `${this.scopeName(chatId)}.md`);
  }

  private metaFile(bot: string, chatId?: number): string {
    return path.join(this.botDir(bot), `${this.scopeName(chatId)}.meta.json`);
  }

  private versionsFile(bot: string, chatId?: number): string {
    return path.join(this.botDir(bot), '.versions', `${this.scopeName(chatId)}.jsonl`);
  }

  onCapChange(fn: (bot: string) => void): void {
    this.listeners.push(fn);
  }

  text(bot: string, chatId?: number): string | undefined {
    const t = read(this.file(bot, chatId));
    return t?.trim() ? t : undefined;
  }

  meta(bot: string, chatId?: number): { mode?: RoleMode; inject?: InjectMode } {
    try {
      const m = JSON.parse(read(this.metaFile(bot, chatId)) ?? '{}');
      return {
        ...(m.mode === 'append' || m.mode === 'replace' ? { mode: m.mode } : {}),
        ...(m.inject === 'every' || m.inject === 'first' ? { inject: m.inject } : {}),
      };
    } catch {
      return {};
    }
  }

  setMeta(bot: string, chatId: number | undefined, patch: { mode?: RoleMode; inject?: InjectMode | null }): void {
    const m: Record<string, unknown> = { ...this.meta(bot, chatId), ...patch };
    if (patch.inject === null) delete m.inject;
    atomicWrite(this.metaFile(bot, chatId), JSON.stringify(m) + '\n');
  }

  /** Save a role (chatId undefined = the bot's default). Empty text deletes. */
  set(bot: string, chatId: number | undefined, text: string, o: { mode?: RoleMode; by?: string } = {}): RoleVersion {
    const body = text.replace(/\s+$/, '');
    if (Buffer.byteLength(body) > ROLE_MAX) throw new Error(tr('chat.roles.tooLarge', { kib: ROLE_MAX / 1024 }));
    if (o.mode) this.setMeta(bot, chatId, { mode: o.mode });
    const mode = this.meta(bot, chatId).mode ?? 'replace';
    if (!body) {
      fs.rmSync(this.file(bot, chatId), { force: true });
    } else atomicWrite(this.file(bot, chatId), body + '\n');
    return this.addVersion(bot, chatId, { text: body, mode, by: o.by, deleted: !body });
  }

  delete(bot: string, chatId: number | undefined, by?: string): boolean {
    if (!this.text(bot, chatId)) return false;
    this.set(bot, chatId, '', { by });
    return true;
  }

  private addVersion(bot: string, chatId: number | undefined, v: Omit<RoleVersion, 'version' | 'at'>): RoleVersion {
    const list = this.versions(bot, chatId);
    const rec: RoleVersion = { version: (list[list.length - 1]?.version ?? 0) + 1, at: Date.now(), ...v };
    if (!rec.by) delete rec.by;
    if (!rec.deleted) delete rec.deleted;
    const file = this.versionsFile(bot, chatId);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // Keep the last 50 versions.
    const keep = [...list, rec].slice(-50);
    atomicWrite(file, keep.map((x) => JSON.stringify(x)).join('\n') + '\n');
    return rec;
  }

  versions(bot: string, chatId?: number): RoleVersion[] {
    const raw = read(this.versionsFile(bot, chatId));
    if (!raw) return [];
    const out: RoleVersion[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {}
    }
    return out;
  }

  rollback(bot: string, chatId: number | undefined, version: number, by?: string): RoleVersion {
    const v = this.versions(bot, chatId).find((x) => x.version === version);
    if (!v) throw new Error(tr('chat.roles.noVersion', { v: version }));
    return this.set(bot, chatId, v.deleted ? '' : v.text, { mode: v.mode, by });
  }

  /** Every chat that has its own role file, per bot. */
  scopes(): { bot: string; chatId?: number }[] {
    const out: { bot: string; chatId?: number }[] = [];
    let bots: string[] = [];
    try {
      bots = fs.readdirSync(this.dir).filter((b) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(b));
    } catch {
      return out;
    }
    for (const bot of bots) {
      const seen = new Set<string>();
      for (const f of fs.readdirSync(path.join(this.dir, bot))) {
        const m = /^(default|-?\d+)\.(md|meta\.json)$/.exec(f);
        if (m) seen.add(m[1]);
      }
      try {
        for (const f of fs.readdirSync(path.join(this.dir, bot, '.versions'))) {
          const m = /^(default|-?\d+)\.jsonl$/.exec(f);
          if (m) seen.add(m[1]);
        }
      } catch {}
      for (const s of seen) out.push(s === 'default' ? { bot } : { bot, chatId: Number(s) });
    }
    return out;
  }

  /** What the CLI gets in this chat. */
  effective(bot: string, chatId?: number): EffectiveRole {
    const def = this.text(bot);
    const own = chatId !== undefined ? this.text(bot, chatId) : undefined;
    const m = chatId !== undefined ? this.meta(bot, chatId) : {};
    const inject = m.inject ?? this.meta(bot).inject ?? 'every';
    let text = '';
    let source: EffectiveRole['source'] = 'none';
    if (own && m.mode === 'append' && def) {
      text = `${def.trim()}\n\n${own.trim()}`;
      source = 'append';
    } else if (own) {
      text = own.trim();
      source = 'chat';
    } else if (def) {
      text = def.trim();
      source = 'default';
    }
    let truncated = false;
    if (Buffer.byteLength(text) > ROLE_MAX) {
      text = Buffer.from(text).subarray(0, ROLE_MAX).toString('utf8').replace(/�$/, '');
      truncated = true;
    }
    return { text, source, inject, truncated };
  }

  // ---- capability tag

  cap(bot: string): string | undefined {
    return read(path.join(this.botDir(bot), 'cap.txt'))?.trim() || undefined;
  }

  setCap(bot: string, text: string | undefined): void {
    const f = path.join(this.botDir(bot), 'cap.txt');
    const t = (text ?? '').replace(/\s+/g, ' ').trim();
    if (t.length > CAP_MAX) throw new Error(tr('chat.roles.capTooLong', { n: CAP_MAX }));
    if (t) atomicWrite(f, t + '\n');
    else fs.rmSync(f, { force: true });
    for (const fn of this.listeners) fn(bot);
  }

  // ---- profiles

  private profileFile(name: string): string {
    if (!PROFILE_RE.test(name)) throw new Error(tr('chat.roles.badProfile'));
    return path.join(this.dir, 'profiles', `${name}.json`);
  }

  profile(name: string): Record<string, string> | undefined {
    const raw = read(this.profileFile(name));
    if (!raw) return undefined;
    try {
      const p = JSON.parse(raw);
      return p && typeof p.bots === 'object' ? p.bots : {};
    } catch {
      return undefined;
    }
  }

  profiles(): string[] {
    try {
      return fs
        .readdirSync(path.join(this.dir, 'profiles'))
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.slice(0, -5))
        .sort();
    } catch {
      return [];
    }
  }

  setProfileEntry(name: string, bot: string, text: string | undefined): void {
    const bots = this.profile(name) ?? {};
    if (text?.trim()) {
      if (Buffer.byteLength(text) > ROLE_MAX) throw new Error(tr('chat.roles.tooLarge', { kib: ROLE_MAX / 1024 }));
      bots[bot] = text.trim();
    } else delete bots[bot];
    if (!Object.keys(bots).length) fs.rmSync(this.profileFile(name), { force: true });
    else atomicWrite(this.profileFile(name), JSON.stringify({ bots }, null, 1) + '\n');
  }
}

/** The <role> block for the CLI (envelope or system prompt). */
export function roleBlock(text: string): string {
  return text ? `<role>\n${text}\n</role>` : '';
}
