/**
 * Host and daemon health (dashboard 監控 page, botmux #/monitoring) plus an optional
 * host-overload DM to admins.
 *
 * Config (all optional, editable live from the dashboard):
 *   "monitor": { "memPercent": 90, "loadPerCpu": 2, "notifyAdmins": false }
 */
import fs from 'node:fs';
import os from 'node:os';
import { tmux } from './runners/tmux.js';
import { t } from './i18n/index.js';

export interface MonitorConfig {
  memPercent?: number;
  loadPerCpu?: number;
  notifyAdmins?: boolean;
}

export interface SessionCounts {
  active: number;
  busy: number;
  idle: number;
  stopped: number;
  needsYou: number;
}

export interface MonitorSnapshot {
  at: number;
  host: {
    hostname: string;
    platform: string;
    cpus: number;
    load: [number, number, number];
    memTotal: number;
    /** Available memory (Linux MemAvailable; else os.freemem). */
    memAvailable: number;
    memUsedPercent: number;
    uptimeS: number;
  };
  daemon: {
    pid: number;
    node: string;
    uptimeS: number;
    rss: number;
    heapUsed: number;
  };
  sessions: SessionCounts;
  /** tmux sessions on tgmux's socket (CLI panes + host terminals); null when tmux is unavailable. */
  tmux: number | null;
  thresholds: { memPercent: number; loadPerCpu: number };
  /** Reasons the host counts as overloaded right now (empty = fine). */
  overload: string[];
}

function memAvailable(): number {
  try {
    const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    if (m) return Number(m[1]) * 1024;
  } catch {
    // not Linux
  }
  return os.freemem();
}

async function tmuxCount(): Promise<number | null> {
  try {
    const out = await tmux(['list-sessions', '-F', '#{session_name}']);
    return out.split('\n').filter(Boolean).length;
  } catch (e: any) {
    // "no server running" = zero sessions; a missing binary = unknown.
    return /no server running|error connecting|No such file/i.test(String(e?.message)) && e?.code !== 'ENOENT' ? 0 : null;
  }
}

export function thresholds(cfg?: MonitorConfig): { memPercent: number; loadPerCpu: number } {
  const mem = Number(cfg?.memPercent);
  const load = Number(cfg?.loadPerCpu);
  return { memPercent: mem >= 50 && mem <= 100 ? mem : 90, loadPerCpu: load > 0 ? load : 2 };
}

/** Pure overload rule (tests). */
export function overloadReasons(s: Pick<MonitorSnapshot, 'host'>, th: { memPercent: number; loadPerCpu: number }): string[] {
  const out: string[] = [];
  if (s.host.memUsedPercent >= th.memPercent) out.push(t('core.monitor.mem', { pct: s.host.memUsedPercent.toFixed(0), limit: th.memPercent }));
  const perCpu = s.host.load[0] / Math.max(1, s.host.cpus);
  if (perCpu >= th.loadPerCpu) out.push(t('core.monitor.load', { load: s.host.load[0].toFixed(2), cpus: s.host.cpus, limit: th.loadPerCpu }));
  return out;
}

export async function snapshot(sessions: SessionCounts, cfg?: MonitorConfig): Promise<MonitorSnapshot> {
  const total = os.totalmem();
  const avail = memAvailable();
  const mu = process.memoryUsage();
  const la = os.loadavg() as [number, number, number];
  const th = thresholds(cfg);
  const host = {
    hostname: os.hostname(),
    platform: `${os.platform()} ${os.release()}`,
    cpus: os.cpus().length,
    load: la,
    memTotal: total,
    memAvailable: avail,
    memUsedPercent: total ? ((total - avail) / total) * 100 : 0,
    uptimeS: Math.round(os.uptime()),
  };
  return {
    at: Date.now(),
    host,
    daemon: { pid: process.pid, node: process.version, uptimeS: Math.round(process.uptime()), rss: mu.rss, heapUsed: mu.heapUsed },
    sessions,
    tmux: await tmuxCount(),
    thresholds: th,
    overload: overloadReasons({ host }, th),
  };
}

/**
 * Periodic overload check: DMs admins once when the host becomes overloaded and again
 * only after it recovered (or `cooldownMs` passed), so a busy host does not spam.
 */
export class OverloadWatcher {
  private timer?: NodeJS.Timeout;
  private lastAlert = 0;
  private alerting = false;

  constructor(
    private o: {
      cfg: () => MonitorConfig | undefined;
      counts: () => SessionCounts;
      notify: (text: string) => Promise<void>;
      intervalMs?: number;
      cooldownMs?: number;
    },
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.tick().catch(() => {}), this.o.intervalMs ?? 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  async tick(now = Date.now()): Promise<boolean> {
    const cfg = this.o.cfg();
    if (!cfg?.notifyAdmins) return false;
    const s = await snapshot(this.o.counts(), cfg);
    if (!s.overload.length) {
      this.alerting = false;
      return false;
    }
    if (this.alerting && now - this.lastAlert < (this.o.cooldownMs ?? 30 * 60_000)) return false;
    this.alerting = true;
    this.lastAlert = now;
    await this.o.notify(t('core.monitor.alert', { host: s.host.hostname, reasons: s.overload.join('\n'), active: s.sessions.active, busy: s.sessions.busy }));
    return true;
  }
}

/** One minute of host and session load, for the trend charts. */
export interface MonitorPoint {
  at: number;
  /** Memory used, percent. */
  mem: number;
  /** 1-minute load per CPU. */
  load: number;
  busy: number;
  active: number;
}

/** The last 24 hours, one point a minute, kept across restarts in `file`. */
export class MonitorHistory {
  private points: MonitorPoint[] = [];
  private timer?: NodeJS.Timeout;

  constructor(
    private o: { file: string; counts: () => SessionCounts; keepMs?: number },
  ) {
    try {
      const raw = JSON.parse(fs.readFileSync(o.file, 'utf8'));
      if (Array.isArray(raw)) this.points = raw.filter((p) => p && typeof p.at === 'number');
    } catch {
      // none yet
    }
  }

  start(): void {
    this.sample();
    let n = 0;
    this.timer = setInterval(() => {
      this.sample();
      if (++n % 10 === 0) this.save();
    }, 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.save();
  }

  sample(at = Date.now()): void {
    const total = os.totalmem();
    const c = this.o.counts();
    this.points.push({ at, mem: total ? Math.round(((total - memAvailable()) / total) * 1000) / 10 : 0, load: Math.round((os.loadavg()[0] / Math.max(1, os.cpus().length)) * 100) / 100, busy: c.busy, active: c.active });
    const from = at - (this.o.keepMs ?? 24 * 3600_000);
    this.points = this.points.filter((p) => p.at >= from && p.at <= at);
  }

  list(since = 0): MonitorPoint[] {
    return this.points.filter((p) => p.at >= since);
  }

  private save(): void {
    try {
      fs.writeFileSync(`${this.o.file}.tmp`, JSON.stringify(this.points), { mode: 0o600 });
      fs.renameSync(`${this.o.file}.tmp`, this.o.file);
    } catch {
      // charts only: never in the way of the daemon
    }
  }
}
