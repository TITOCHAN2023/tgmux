import crypto from 'node:crypto';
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
  /** Stable id (dashboard); generated when absent. */
  id?: string;
  event: EventName;
  /** Command line (split without a shell) or argv. */
  command?: string | string[];
  /** HTTP hook instead of a command: the JSON payload is POSTed here (no redirects). */
  url?: string;
  /** false = kept in the file but not run. */
  enabled?: boolean;
  timeoutMs?: number;
  mode?: 'async' | 'sync';
  onError?: 'allow' | 'deny';
  /** All conditions must match; an array means any of. Alias: `match`. */
  filter?: { bot?: string | string[]; chatId?: number | number[]; senderId?: number | number[] };
  match?: HookSpec['filter'];
  redact?: { fullContentEvents?: string[] };
}

export interface LoadedHook {
  id: string;
  kind: 'command' | 'http';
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
    let argv: string[] = [];
    const kind = spec.url ? 'http' : 'command';
    if (kind === 'http') {
      if (!/^https?:\/\/[^\s]+$/.test(String(spec.url))) {
        warn(`hooks: ${where}: url must be http(s); ignored`);
        continue;
      }
    } else {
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
    const id = typeof spec.id === 'string' && /^[\w-]{1,40}$/.test(spec.id) ? spec.id : `h${crypto.createHash('sha256').update(`${i}|${ev}|${spec.url ?? argv.join(' ')}`).digest('hex').slice(0, 8)}`;
    out.push({ id, kind, spec, argv, timeoutMs, sync });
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
  private lastRuns = new Map<string, HookRun>();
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
    const hooks = this.reload().filter((h) => !h.sync && h.spec.enabled !== false && h.spec.event === name);
    if (!hooks.length) return;
    if (name === 'session.idle' && this.dedupIdle(p)) return;
    for (const h of hooks) {
      if (!hookMatches(h.spec, p as any)) continue;
      if (this.running >= MAX_ASYNC) {
        warn(`hooks: too many hooks running; ${name} → ${label(h)} skipped`);
        continue;
      }
      const full = h.spec.redact?.fullContentEvents?.includes(name);
      const body = JSON.stringify(full ? p : truncatePayload(p as any));
      this.running++;
      void this.run(h, body, name)
        .then((r) => {
          if (r.spawnError) warn(`hooks: ${name} → ${label(h)}: ${r.spawnError}`);
          else if (r.timedOut) warn(`hooks: ${name} → ${label(h)}: timed out after ${h.timeoutMs} ms`);
          else if (r.code !== 0) warn(`hooks: ${name} → ${label(h)}: ${h.kind === 'http' ? 'HTTP' : 'exit'} ${r.code ?? r.signal}${r.stderr ? `: ${r.stderr.trim().slice(0, 200)}` : ''}`);
        })
        .finally(() => this.running--);
    }
  }

  /** Run one hook (command or HTTP POST) and remember its last result. */
  async run(h: LoadedHook, body: string, name: string): Promise<RunResult> {
    const r = h.kind === 'http' ? await postHook(String(h.spec.url), body, name, h.timeoutMs) : await runCommand(h.argv, { stdin: body, env: hookEnv(name), timeoutMs: h.timeoutMs });
    const ok = !r.spawnError && !r.timedOut && r.code === 0;
    this.lastRuns.set(h.id, { at: this.now(), ok, ms: r.ms, ...(ok ? {} : { error: (r.spawnError ?? (r.timedOut ? 'timeout' : `${h.kind === 'http' ? 'HTTP' : 'exit'} ${r.code ?? r.signal}`)).slice(0, 200) }) });
    this.onRun?.(h.spec, r);
    return r;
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
    const hooks = this.reload().filter((h) => h.sync && h.spec.enabled !== false && h.spec.event === name && hookMatches(h.spec, p as any));
    for (const h of hooks) {
      const r = await this.run(h, JSON.stringify(p), name);
      const d = decisionOf(r);
      if (!d) {
        const why = r.spawnError ?? (r.timedOut ? `timed out after ${h.timeoutMs} ms` : `crashed (${r.signal})`);
        warn(`hooks: sync ${name} → ${label(h)}: ${why}; onError=${h.spec.onError ?? 'allow'}`);
        if (h.spec.onError === 'deny') return { allow: false, reason: 'permission check failed' };
        continue;
      }
      if (!d.allow) {
        log(`hooks: ${name} denied by ${label(h)}${d.reason ? `: ${d.reason}` : ''}`);
        return d;
      }
    }
    return { allow: true };
  }

  // ---------------------------------------------------------------- admin (dashboard /api/hooks)

  /** Where writes go; undefined when hooks come from TGMUX_HOOKS_JSON (read-only). */
  writableFile(): string | undefined {
    const env = this.src.env ?? process.env;
    if (env.TGMUX_HOOKS_JSON?.trim()) return undefined;
    return env.TGMUX_HOOKS_FILE?.trim() || this.src.file;
  }

  view(): { hooks: { id: string; event: string; kind: 'command' | 'http'; target: string; enabled: boolean; mode: string; lastRun?: HookRun }[]; events: string[]; writable: boolean } {
    return {
      hooks: this.reload().map((h) => ({ id: h.id, event: h.spec.event, kind: h.kind, target: label(h), enabled: h.spec.enabled !== false, mode: h.sync ? 'sync' : 'async', ...(this.lastRuns.get(h.id) ? { lastRun: this.lastRuns.get(h.id) } : {}) })),
      events: [...EVENT_NAMES],
      writable: !!this.writableFile(),
    };
  }

  /** Rewrite the hooks file through `fn` (ids are made explicit so they stay stable). */
  edit(fn: (specs: HookSpec[]) => HookSpec[]): void {
    const file = this.writableFile();
    if (!file) throw new Error('hooks come from TGMUX_HOOKS_JSON and cannot be edited here');
    const cur = this.reload().map((h) => ({ ...h.spec, id: h.id }));
    const next = fn(cur);
    parseHooks(next, 'new hooks'); // validates (bad entries are dropped with a warning)
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    this.fileMtime = -1;
    this.loadedFrom = '';
    this.reload();
  }

  async test(id: string): Promise<{ ok: boolean; ms?: number; error?: string }> {
    const h = this.reload().find((x) => x.id === id);
    if (!h) throw new Error('no such hook');
    const payload = { event: h.spec.event, emittedAt: new Date().toISOString(), test: true, content: 'tgmux hook test' };
    const r = await this.run(h, JSON.stringify(payload), h.spec.event);
    const run = this.lastRuns.get(h.id)!;
    return { ok: run.ok, ms: r.ms, ...(run.error ? { error: run.error } : {}) };
  }
}

export interface HookRun {
  at: number;
  ok: boolean;
  ms: number;
  error?: string;
}

function label(h: LoadedHook): string {
  return h.kind === 'http' ? String(h.spec.url).replace(/([?&](?:token|key|secret|sig)[^=]*=)[^&]+/gi, '$1***') : h.argv.join(' ');
}

/** HTTP hook: POST the JSON payload; 2xx = exit 0 (the body is the "stdout" for gate decisions). */
export async function postHook(url: string, body: string, event: string, timeoutMs: number): Promise<RunResult> {
  const t0 = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-tgmux-hook-event': event, 'user-agent': 'tgmux-hook' }, body, signal: ac.signal, redirect: 'manual' });
    const text = (await res.text()).slice(0, 64 * 1024);
    const ok = res.status >= 200 && res.status < 300;
    return { code: ok ? 0 : res.status, signal: null, stdout: text, stderr: ok ? '' : text.slice(0, 300), timedOut: false, ms: Date.now() - t0 };
  } catch (e: any) {
    const timedOut = ac.signal.aborted;
    return { code: null, signal: null, stdout: '', stderr: '', timedOut, ...(timedOut ? {} : { spawnError: String(e?.cause?.code ?? e?.message ?? e) }), ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}
