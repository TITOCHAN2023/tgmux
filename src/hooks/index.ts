import fs from 'node:fs';
import path from 'node:path';
import { EVENT_NAMES, GATE_EVENTS, type EventBus, type EventName, type EventPayload, type GateDecision, type GateEvent } from '../events.js';
import { log, warn } from '../log.js';
import { hookEnv, runCommand, splitCommand, type RunResult } from './exec.js';

/**
 * Lifecycle hooks (botmux docs: hooks.md): run your own command when something happens.
 *
 * Config (first one found wins): env TGMUX_HOOKS_JSON (a JSON array), env TGMUX_HOOKS_FILE,
 * `$TGMUX_HOME/hooks.json`, then `hooks` in config.json. The file is re-read when it changes.
 *
 *   [{ "event": "turn.finished", "command": "/abs/path/notify.sh --flag",
 *      "timeoutMs": 5000, "mode": "async" | "sync", "onError": "allow" | "deny",
 *      "filter": { "bot": "main", "chatId": -100123, "senderId": 42 },
 *      "redact": { "fullContentEvents": ["turn.finished"] } }]
 *
 * The payload is JSON on stdin; env has only PATH/HOME/LANG… plus TGMUX_HOOK_EVENT. No shell.
 * `mode: "sync"` (prompt.submit, chat.bot_added only) is a gate: stdout `{"decision":"deny","reason":"…"}`
 * (or `{"allow":false}`), else exit code 0 = allow, non-zero = deny with stderr as the reason.
 */

export interface HookSpec {
  event: EventName;
  /** Command line (split without a shell) or argv. */
  command: string | string[];
  timeoutMs?: number;
  mode?: 'async' | 'sync';
  onError?: 'allow' | 'deny';
  /** All conditions must match; an array means any of. Alias: `match`. */
  filter?: { bot?: string | string[]; chatId?: number | number[]; senderId?: number | number[] };
  match?: HookSpec['filter'];
  redact?: { fullContentEvents?: string[] };
}

interface LoadedHook {
  spec: HookSpec;
  argv: string[];
  timeoutMs: number;
  sync: boolean;
}

export const DEFAULT_TIMEOUT_MS = 5000;
export const TRUNCATE_AT = 600;
const LONG_FIELDS = ['content', 'message', 'description', 'output', 'error', 'text'];
const MAX_ASYNC = 32;
const IDLE_DEDUP_MS = 10_000;

/** Botmux spellings accepted in hook configs. */
const ALIASES: Record<string, EventName> = { 'message.new': 'topic.new' };

export interface HooksSource {
  /** Default hooks file ($TGMUX_HOME/hooks.json). */
  file: string;
  /** `hooks` from config.json (last fallback). */
  inline?: unknown;
  env?: NodeJS.ProcessEnv;
}

/** Parse and validate a hooks array; bad entries are dropped with a warning. */
export function parseHooks(raw: unknown, origin: string): LoadedHook[] {
  if (!Array.isArray(raw)) throw new Error(`${origin}: hooks must be a JSON array`);
  const out: LoadedHook[] = [];
  for (const [i, h] of raw.entries()) {
    const where = `${origin}[${i}]`;
    if (!h || typeof h !== 'object') {
      warn(`hooks: ${where} is not an object; ignored`);
      continue;
    }
    const spec = { ...(h as HookSpec) };
    const ev = ALIASES[spec.event] ?? spec.event;
    if (!EVENT_NAMES.includes(ev)) {
      warn(`hooks: ${where}: unknown event "${spec.event}"; ignored`);
      continue;
    }
    spec.event = ev;
    let argv: string[];
    try {
      argv = Array.isArray(spec.command) ? spec.command.map(String) : splitCommand(String(spec.command ?? ''));
    } catch (e: any) {
      warn(`hooks: ${where}: ${e.message}; ignored`);
      continue;
    }
    if (!argv.length || !argv[0]) {
      warn(`hooks: ${where}: empty command; ignored`);
      continue;
    }
    let sync = spec.mode === 'sync';
    if (sync && !GATE_EVENTS.includes(ev as GateEvent)) {
      warn(`hooks: ${where}: mode "sync" only works for ${GATE_EVENTS.join(', ')}; running "${ev}" as async`);
      sync = false;
    }
    const t = Number(spec.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let timeoutMs = Number.isFinite(t) && t >= 0 ? t : DEFAULT_TIMEOUT_MS;
    // A gate holds the message (and the chat) while it runs: at most a minute. Notifications: 10 minutes.
    const cap = sync ? 60_000 : 600_000;
    if (timeoutMs > cap) {
      warn(`hooks: ${where}: timeoutMs capped at ${cap}`);
      timeoutMs = cap;
    }
    if (timeoutMs === 0) warn(`hooks: ${where}: timeoutMs 0 means "time out at once", not "no limit"`);
    out.push({ spec, argv, timeoutMs, sync });
  }
  return out;
}

const asList = <T>(v: T | T[] | undefined): T[] | undefined => (v === undefined ? undefined : Array.isArray(v) ? v : [v]);

export function hookMatches(spec: HookSpec, p: Record<string, any>): boolean {
  const f = spec.filter ?? spec.match;
  if (!f) return true;
  const bots = asList(f.bot);
  if (bots && !bots.includes(p.bot)) return false;
  const chats = asList(f.chatId)?.map(Number);
  if (chats && !chats.includes(Number(p.chatId))) return false;
  const senders = asList(f.senderId)?.map(Number);
  const sender = p.sender?.id ?? p.senderId ?? p.operator?.id;
  if (senders && (sender === undefined || !senders.includes(Number(sender)))) return false;
  return true;
}

/** Long text fields are cut at 600 chars, with `<field>Length` and `<field>Truncated` next to them. */
export function truncatePayload(p: Record<string, unknown>, limit = TRUNCATE_AT): Record<string, unknown> {
  const out: Record<string, unknown> = { ...p };
  for (const k of LONG_FIELDS) {
    const v = out[k];
    if (typeof v !== 'string') continue;
    out[`${k}Length`] = v.length;
    out[`${k}Truncated`] = v.length > limit;
    if (v.length > limit) out[k] = v.slice(0, limit);
  }
  return out;
}

/** Decision of a sync hook's result; undefined = the hook itself failed (onError applies). */
export function decisionOf(r: RunResult): GateDecision | undefined {
  if (r.spawnError || r.timedOut) return undefined;
  const out = r.stdout.trim();
  if (out.startsWith('{') && out.endsWith('}')) {
    try {
      const j = JSON.parse(out);
      if (j && typeof j === 'object') {
        const reason = typeof j.reason === 'string' ? j.reason.slice(0, 300) : undefined;
        if (j.decision === 'allow' || j.allow === true) return { allow: true };
        if (j.decision === 'deny' || j.allow === false) return { allow: false, reason };
      }
    } catch {}
  }
  if (r.signal) return undefined; // crashed
  if (r.code === 0) return { allow: true };
  return { allow: false, reason: r.stderr.trim().slice(0, 300) || undefined };
}

export class HookEngine {
  private hooks: LoadedHook[] = [];
  private loadedFrom = '';
  private fileMtime = -1;
  private running = 0;
  private idleSeen = new Map<string, number>();
  private unsubs: (() => void)[] = [];
  /** Test hook: every finished hook run. */
  onRun?: (h: HookSpec, r: RunResult) => void;

  constructor(private src: HooksSource, private now: () => number = Date.now) {}

  /** Re-read the configuration if its source changed. */
  reload(): LoadedHook[] {
    const env = this.src.env ?? process.env;
    try {
      if (env.TGMUX_HOOKS_JSON?.trim()) {
        if (this.loadedFrom !== 'env:TGMUX_HOOKS_JSON') this.set(parseHooks(JSON.parse(env.TGMUX_HOOKS_JSON), 'TGMUX_HOOKS_JSON'), 'env:TGMUX_HOOKS_JSON');
        return this.hooks;
      }
      const file = env.TGMUX_HOOKS_FILE?.trim() || this.src.file;
      let st: fs.Stats | undefined;
      try {
        st = fs.statSync(file);
      } catch {}
      if (st) {
        if (this.loadedFrom !== file || st.mtimeMs !== this.fileMtime) {
          this.fileMtime = st.mtimeMs;
          this.set(parseHooks(JSON.parse(fs.readFileSync(file, 'utf8')), path.basename(file)), file);
        }
        return this.hooks;
      }
      if (this.src.inline !== undefined) {
        if (this.loadedFrom !== 'config.json') this.set(parseHooks(this.src.inline, 'config.json hooks'), 'config.json');
        return this.hooks;
      }
      if (this.loadedFrom) this.set([], '');
    } catch (e: any) {
      // A broken file disables every hook (like botmux); fixing it reloads.
      warn('hooks: failed to load hook config:', e?.message || e);
      this.set([], `error:${Date.now()}`);
    }
    return this.hooks;
  }

  private set(h: LoadedHook[], from: string): void {
    this.hooks = h;
    this.loadedFrom = from;
    if (from && !from.startsWith('error')) log(`hooks: ${h.length} hook(s) from ${from}`);
  }

  /** Subscribe to every event and register gates on the bus. */
  attach(bus: EventBus): () => void {
    this.reload();
    this.unsubs.push(bus.subscribe('*', (p, name) => this.notify(name, p)));
    for (const ev of GATE_EVENTS) this.unsubs.push(bus.addGate(ev, (p) => this.gate(ev, p)));
    return () => this.detach();
  }

  detach(): void {
    for (const u of this.unsubs.splice(0)) u();
  }

  private async notify(name: EventName, p: EventPayload): Promise<void> {
    const hooks = this.reload().filter((h) => !h.sync && h.spec.event === name);
    if (!hooks.length) return;
    if (name === 'session.idle' && this.dedupIdle(p)) return;
    for (const h of hooks) {
      if (!hookMatches(h.spec, p as any)) continue;
      if (this.running >= MAX_ASYNC) {
        warn(`hooks: too many hooks running; ${name} → ${h.argv[0]} skipped`);
        continue;
      }
      const full = h.spec.redact?.fullContentEvents?.includes(name);
      const body = JSON.stringify(full ? p : truncatePayload(p as any));
      this.running++;
      void runCommand(h.argv, { stdin: body, env: hookEnv(name), timeoutMs: h.timeoutMs })
        .then((r) => {
          if (r.spawnError) warn(`hooks: ${name} → ${h.argv[0]}: ${r.spawnError}`);
          else if (r.timedOut) warn(`hooks: ${name} → ${h.argv[0]}: timed out after ${h.timeoutMs} ms`);
          else if (r.code !== 0) warn(`hooks: ${name} → ${h.argv[0]}: exit ${r.code ?? r.signal}${r.stderr ? `: ${r.stderr.trim().slice(0, 200)}` : ''}`);
          this.onRun?.(h.spec, r);
        })
        .finally(() => this.running--);
    }
  }

  /** Same session + same state within 10 s: emitted once. */
  private dedupIdle(p: EventPayload): boolean {
    const k = `${(p as any).sessionId}:${(p as any).newState}`;
    const last = this.idleSeen.get(k);
    const now = this.now();
    if (last !== undefined && now - last < IDLE_DEDUP_MS) return true;
    this.idleSeen.set(k, now);
    if (this.idleSeen.size > 1000) for (const [key, t] of this.idleSeen) if (now - t > IDLE_DEDUP_MS) this.idleSeen.delete(key);
    return false;
  }

  /** Sync hooks of one gate event: all must allow; the first deny stops. Full payload (never truncated). */
  async gate(name: GateEvent, p: EventPayload): Promise<GateDecision> {
    const hooks = this.reload().filter((h) => h.sync && h.spec.event === name && hookMatches(h.spec, p as any));
    for (const h of hooks) {
      const r = await runCommand(h.argv, { stdin: JSON.stringify(p), env: hookEnv(name), timeoutMs: h.timeoutMs });
      this.onRun?.(h.spec, r);
      const d = decisionOf(r);
      if (!d) {
        const why = r.spawnError ?? (r.timedOut ? `timed out after ${h.timeoutMs} ms` : `crashed (${r.signal})`);
        warn(`hooks: sync ${name} → ${h.argv[0]}: ${why}; onError=${h.spec.onError ?? 'allow'}`);
        if (h.spec.onError === 'deny') return { allow: false, reason: 'permission check failed' };
        continue;
      }
      if (!d.allow) {
        log(`hooks: ${name} denied by ${h.argv[0]}${d.reason ? `: ${d.reason}` : ''}`);
        return d;
      }
    }
    return { allow: true };
  }
}
