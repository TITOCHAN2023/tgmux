import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSpec } from '../config.js';
import { UserError, type RunnerLaunchOptions } from '../manager.js';
import { AdoptRunner } from '../runners/adopt.js';
import type { Runner, RunnerEvents } from '../runners/types.js';
import { promptOverride } from '../skills/prompts.js';
import { t as tr } from '../i18n/index.js';

/**
 * Wraps Manager.runnerFactory (no manager.ts changes) for launch-time integrations:
 *   - per-agent `env` and `wrapper` (agents.<id>.env / .wrapper in config.json),
 *   - `options.env` of trigger-API sessions,
 *   - the system prompt override ($TGMUX_HOME/prompts/system.md, system.append.md),
 *   - resource guards (resources.minFreeMemoryMB, resources.maxLiveRunners),
 *   - /adopt: sessions bridged to an existing tmux pane get an AdoptRunner.
 */

export interface ResourceLimits {
  /** Refuse to start a CLI when less memory than this is available. 0/absent = off. */
  minFreeMemoryMB?: number;
  /** At most this many CLI processes started by this daemon at once. 0/absent = off. */
  maxLiveRunners?: number;
}

export interface WrapDeps {
  home: string;
  resources?: ResourceLimits;
  /** sessionId -> pane target, for adopted sessions. */
  adoptedPane: (sessionId: string) => string | undefined;
  freeMem?: () => number;
}

type Factory = (spec: AgentSpec, opts: RunnerLaunchOptions, ev: RunnerEvents) => Runner;

/** `env K=V … <wrapper…> <command…>`: works for spawned and tmux-launched CLIs alike. */
export function applyEnvAndWrapper(command: string[], env: Record<string, string> | undefined, wrapper: string[] | undefined): string[] {
  const pre: string[] = [];
  const pairs = Object.entries(env ?? {}).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
  if (pairs.length) pre.push('env', ...pairs.map(([k, v]) => `${k}=${v}`));
  if (wrapper?.length) pre.push(...wrapper);
  return pre.length ? [...pre, ...command] : command;
}

export class RunnerWrap {
  private sessionEnv = new Map<string, Record<string, string>>();
  private live = new Set<Runner>();

  constructor(private d: WrapDeps) {}

  setSessionEnv(sessionId: string, env: Record<string, string>): void {
    this.sessionEnv.set(sessionId, env);
  }

  liveCount(): number {
    for (const r of this.live) if (!r.alive()) this.live.delete(r);
    return this.live.size;
  }

  wrap(inner: Factory): Factory {
    return (spec, opts, ev) => {
      const sid = String(opts.env.TGMUX_SESSION ?? '');
      const pane = sid ? this.d.adoptedPane(sid) : undefined;
      if (pane) return new AdoptRunner(pane, ev);

      const lim = this.d.resources ?? {};
      if (lim.maxLiveRunners && lim.maxLiveRunners > 0 && this.liveCount() >= lim.maxLiveRunners) {
        throw new UserError(tr('integrations.runner.tooManyRunners', { max: lim.maxLiveRunners }));
      }
      if (lim.minFreeMemoryMB && lim.minFreeMemoryMB > 0) {
        const freeMB = Math.floor((this.d.freeMem ?? os.freemem)() / 1024 / 1024);
        if (freeMB < lim.minFreeMemoryMB) throw new UserError(tr('integrations.runner.lowMemory', { free: freeMB, min: lim.minFreeMemoryMB }));
      }

      const ext = spec as AgentSpec & { env?: Record<string, string>; wrapper?: string[] };
      const env = { ...(ext.env ?? {}), ...(this.sessionEnv.get(sid) ?? {}) };
      const o: RunnerLaunchOptions = { ...opts, env: { ...opts.env, ...env }, command: applyEnvAndWrapper(opts.command, env, ext.wrapper) };
      const sp = promptOverride(this.d.home, opts.systemPrompt);
      if (sp !== undefined) o.systemPrompt = sp;
      const r = inner(spec, o, ev);
      this.live.add(r);
      return r;
    };
  }
}

/** Adopted panes, persisted so a daemon restart re-attaches ($TGMUX_HOME/api/adopted.json). */
export class AdoptRegistry {
  private file: string;
  private m: Record<string, { pane: string; at: number; cli?: string }>;

  constructor(home: string) {
    this.file = path.join(home, 'api', 'adopted.json');
    try {
      this.m = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      this.m = {};
    }
  }

  get(sessionId: string): string | undefined {
    return this.m[sessionId]?.pane;
  }

  set(sessionId: string, pane: string, cli?: string): void {
    this.m[sessionId] = { pane, at: Date.now(), cli };
    this.save();
  }

  delete(sessionId: string): boolean {
    if (!this.m[sessionId]) return false;
    delete this.m[sessionId];
    this.save();
    return true;
  }

  all(): Record<string, { pane: string; at: number; cli?: string }> {
    return { ...this.m };
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.m, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
