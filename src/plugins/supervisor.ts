/**
 * Host services (botmux plugin-supervisor): long-running helper processes of enabled plugins,
 * children of the daemon.
 *
 *  - Env is built from an allow-list (PATH, HOME, locale, TZ, TMPDIR …) plus the manifest's env and
 *    host variables that the manifest cannot override: TGMUX_PLUGIN_ID / _DIR / _HOME / _TOKEN, PORT.
 *    Nothing else of the daemon (bot tokens, TGMUX_*, API keys) reaches the service.
 *  - stdout / stderr go to plugins/home/<id>/logs/{out,err}.log (rotated at 5 MB).
 *  - Unexpected exits restart with exponential backoff (1 s … 60 s); the counter resets after
 *    a minute of uptime, and 20 quick crashes in a row stop the retries (state `failed`).
 *  - Stop = SIGTERM to the process group, SIGKILL after killTimeoutMs.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { log, warn } from '../log.js';
import type { PluginManifest } from './manifest.js';
import { t as tr } from '../i18n/index.js';

export type ServiceState = 'stopped' | 'starting' | 'running' | 'backoff' | 'failed' | 'exited';

export interface ServiceStatus {
  id: string;
  state: ServiceState;
  pid?: number;
  startedAt?: number;
  restarts: number;
  lastExit?: { code: number | null; signal: string | null; at: number };
  port?: number;
  mode: 'manual' | 'auto';
  nextRetryAt?: number;
}

const ENV_ALLOW = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TMPDIR|TEMP|TMP|TERM|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR)$/;
const MAX_LOG = 5 * 1024 * 1024;
const MAX_QUICK_CRASHES = 20;

export function scrubbedServiceEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && ENV_ALLOW.test(k)) out[k] = v;
  return out;
}

interface Slot {
  m: PluginManifest;
  child?: ChildProcess;
  state: ServiceState;
  startedAt?: number;
  restarts: number;
  quickCrashes: number;
  lastExit?: ServiceStatus['lastExit'];
  timer?: NodeJS.Timeout;
  nextRetryAt?: number;
  stopping?: Promise<void>;
  wanted: boolean;
}

export class ServiceSupervisor {
  private slots = new Map<string, Slot>();
  private tokens = new Map<string, string>();

  constructor(
    private o: {
      /** plugins/home/<id> */
      homeDir: (id: string) => string;
      /** Extra host variables (e.g. TGMUX_BIN). */
      hostEnv?: Record<string, string>;
      baseEnv?: NodeJS.ProcessEnv;
      /** Backoff base and cap (tests). */
      backoffMs?: number;
      maxBackoffMs?: number;
    },
  ) {}

  /** Loopback bearer token of a plugin (slash-command requests carry it; the service gets it as TGMUX_PLUGIN_TOKEN). */
  token(id: string): string {
    let t = this.tokens.get(id);
    if (!t) this.tokens.set(id, (t = crypto.randomBytes(32).toString('base64url')));
    return t;
  }

  running(id: string): boolean {
    const s = this.slots.get(id);
    return !!s && (s.state === 'running' || s.state === 'starting' || s.state === 'backoff');
  }

  status(): ServiceStatus[] {
    return [...this.slots.entries()].map(([id, s]) => this.statusOf(id, s));
  }

  statusOf(id: string, s = this.slots.get(id)): ServiceStatus {
    if (!s) return { id, state: 'stopped', restarts: 0, mode: 'manual' };
    return {
      id,
      state: s.state,
      ...(s.child?.pid && s.state === 'running' ? { pid: s.child.pid } : {}),
      ...(s.startedAt && s.state === 'running' ? { startedAt: s.startedAt } : {}),
      restarts: s.restarts,
      ...(s.lastExit ? { lastExit: s.lastExit } : {}),
      ...(s.m.service?.port ? { port: s.m.service.port } : {}),
      mode: s.m.service?.mode ?? 'manual',
      ...(s.state === 'backoff' && s.nextRetryAt ? { nextRetryAt: s.nextRetryAt } : {}),
    };
  }

  logFiles(id: string): { out: string; err: string } {
    const dir = path.join(this.o.homeDir(id), 'logs');
    return { out: path.join(dir, 'out.log'), err: path.join(dir, 'err.log') };
  }

  /** Last `n` lines of the service's logs. */
  tail(id: string, n = 100): { out: string[]; err: string[] } {
    const read = (f: string) => {
      try {
        const st = fs.statSync(f);
        const fd = fs.openSync(f, 'r');
        try {
          const len = Math.min(st.size, 256 * 1024);
          const buf = Buffer.alloc(len);
          fs.readSync(fd, buf, 0, len, st.size - len);
          return buf.toString('utf8').split('\n').filter(Boolean).slice(-n);
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return [];
      }
    };
    const f = this.logFiles(id);
    return { out: read(f.out), err: read(f.err) };
  }

  start(m: PluginManifest): ServiceStatus {
    if (!m.service) throw new Error(tr('integrations.plugin.noService', { id: m.id }));
    const cur = this.slots.get(m.id);
    if (cur && this.running(m.id)) return this.statusOf(m.id);
    const slot: Slot = { m, state: 'starting', restarts: cur?.restarts ?? 0, quickCrashes: 0, wanted: true };
    this.slots.set(m.id, slot);
    this.spawn(slot);
    return this.statusOf(m.id);
  }

  private env(m: PluginManifest): Record<string, string> {
    return {
      ...scrubbedServiceEnv(this.o.baseEnv),
      ...m.service!.env,
      ...(this.o.hostEnv ?? {}),
      TGMUX_PLUGIN_ID: m.id,
      TGMUX_PLUGIN_DIR: m.root,
      TGMUX_PLUGIN_HOME: this.o.homeDir(m.id),
      TGMUX_PLUGIN_TOKEN: this.token(m.id),
      ...(m.service!.port ? { PORT: String(m.service!.port) } : {}),
    };
  }

  private openLog(file: string): number {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      if (fs.statSync(file).size > MAX_LOG) fs.renameSync(file, `${file}.1`);
    } catch {}
    return fs.openSync(file, 'a', 0o600);
  }

  private spawn(slot: Slot): void {
    const m = slot.m;
    const svc = m.service!;
    const files = this.logFiles(m.id);
    let out: number | undefined;
    let err: number | undefined;
    try {
      out = this.openLog(files.out);
      err = this.openLog(files.err);
      const [bin, ...args] = svc.command;
      const child = spawn(bin, args, { cwd: svc.cwd ?? m.root, env: this.env(m), stdio: ['ignore', out, err], detached: true });
      slot.child = child;
      slot.state = 'running';
      slot.startedAt = Date.now();
      child.on('error', (e) => {
        warn(`plugin ${m.id}: service spawn`, e.message);
        try {
          fs.appendFileSync(files.err, `[tgmux] spawn error: ${e.message}\n`);
        } catch {}
      });
      child.on('exit', (code, signal) => this.onExit(slot, child, code, signal));
      log(`plugin ${m.id}: service started (pid ${child.pid})`);
    } catch (e: any) {
      warn(`plugin ${m.id}: service start`, e?.message);
      slot.lastExit = { code: null, signal: null, at: Date.now() };
      this.scheduleRestart(slot);
    } finally {
      if (out !== undefined) fs.closeSync(out);
      if (err !== undefined) fs.closeSync(err);
    }
  }

  private onExit(slot: Slot, child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (slot.child !== child) return;
    slot.child = undefined;
    slot.lastExit = { code, signal, at: Date.now() };
    if (!slot.wanted) {
      slot.state = 'stopped';
      return;
    }
    log(`plugin ${slot.m.id}: service exited (code ${code}, signal ${signal})`);
    const upFor = Date.now() - (slot.startedAt ?? 0);
    if (upFor > 60_000) slot.quickCrashes = 0;
    if (!slot.m.service!.autorestart) {
      slot.state = 'exited';
      return;
    }
    this.scheduleRestart(slot);
  }

  private scheduleRestart(slot: Slot): void {
    slot.quickCrashes++;
    if (slot.quickCrashes > MAX_QUICK_CRASHES) {
      slot.state = 'failed';
      warn(`plugin ${slot.m.id}: service keeps crashing; giving up (tgmux plugin service start ${slot.m.id} to retry)`);
      return;
    }
    const base = this.o.backoffMs ?? 1000;
    const delay = Math.min(this.o.maxBackoffMs ?? 60_000, base * 2 ** Math.min(slot.quickCrashes - 1, 10));
    slot.state = 'backoff';
    slot.nextRetryAt = Date.now() + delay;
    slot.timer = setTimeout(() => {
      slot.timer = undefined;
      if (!slot.wanted || this.slots.get(slot.m.id) !== slot) return;
      slot.restarts++;
      this.spawn(slot);
    }, delay);
    slot.timer.unref?.();
  }

  async stop(id: string): Promise<ServiceStatus> {
    const slot = this.slots.get(id);
    if (!slot) return this.statusOf(id);
    slot.wanted = false;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = undefined;
    const child = slot.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      slot.state = 'stopped';
      return this.statusOf(id);
    }
    slot.stopping ??= new Promise<void>((resolve) => {
      const kill = (sig: NodeJS.Signals) => {
        try {
          process.kill(-child.pid!, sig);
        } catch {
          try {
            child.kill(sig);
          } catch {}
        }
      };
      const t = setTimeout(() => kill('SIGKILL'), slot.m.service!.killTimeoutMs);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      kill('SIGTERM');
    }).finally(() => {
      slot.stopping = undefined;
    });
    await slot.stopping;
    slot.state = 'stopped';
    log(`plugin ${id}: service stopped`);
    return this.statusOf(id);
  }

  async restart(m: PluginManifest): Promise<ServiceStatus> {
    await this.stop(m.id);
    const s = this.slots.get(m.id);
    if (s) s.restarts++;
    return this.start(m);
  }

  /** Start the `auto` services of these plugins; stop services whose plugin is no longer enabled anywhere. */
  async reconcile(enabled: PluginManifest[]): Promise<void> {
    const ids = new Set(enabled.map((m) => m.id));
    for (const [id, s] of this.slots) if (!ids.has(id) && this.running(id)) await this.stop(id).catch(() => {});
    for (const m of enabled) if (m.service?.mode === 'auto' && !this.running(m.id) && this.slots.get(m.id)?.state !== 'failed') this.start(m);
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.slots.keys()].map((id) => this.stop(id).catch(() => {})));
  }
}
