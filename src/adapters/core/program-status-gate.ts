// Ported from botmux (MIT), src/core/program-status-gate.ts: the OSC 7501 launch gate and spawnEnv helpers
// (Lines 1-160 of the original, minus the worker/bridge-only parts). See THIRD_PARTY_NOTICES.md.
import type { CliAdapter } from '../cli/types.js';

/** `traecli 0.212.1\ninstallation: internal` → `0.212.1`. */
export function parseTraexVersion(raw: string): string | undefined {
  return /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\b/.exec(raw)?.[1];
}

/** Semver precedence for the x.y.z[-pre] shapes traecli prints: numeric core
 *  first; at an equal core a pre-release sorts before the release. */
export function compareTraexVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core, pre] = v.split('-', 2) as [string, string | undefined];
    return { core: core.split('.').map(Number), pre };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return x.pre < y.pre ? -1 : 1;
}

export const ANTIGRAVITY_OSC7501_ENV_KEY = 'AGY_CLI_OSC7501';
export const ANTIGRAVITY_OSC7501_MESSAGES_ENV_KEY = 'AGY_CLI_OSC7501_MESSAGES';

const ANTIGRAVITY_OSC7501_ENV_KEYS: ReadonlySet<string> = new Set([
  ANTIGRAVITY_OSC7501_ENV_KEY,
  ANTIGRAVITY_OSC7501_MESSAGES_ENV_KEY,
]);

/** What the worker knows about this launch when it decides whether to parse
 *  OSC 7501 reports. */
export interface ProgramStatusLaunch {
  /** The daemon's probed `--version` output for the installed CLI (raw:
   *  `0.167.0`, `0.214.1\ninstallation: internal`, `unknown`). */
  cliVersion?: string;
  /** An adopted pane runs whatever process the user started; its version is
   *  not the probed install. */
  adoptMode?: boolean;
  /** A `--remote` viewer of an App Server thread: input and turn boundaries
   *  come from the JSON-RPC engine, not from this TUI. */
  remoteViewer?: boolean;
  /** Effective launch environment (host/inherited env merged with per-bot env),
   *  consulted for explicit CLI opt-outs such as `AGY_CLI_OSC7501=off`. */
  env?: Readonly<Record<string, string | undefined>>;
}

/** Whether the effective environment explicitly opts this CLI out of OSC 7501.
 *  Verified on `agy 1.5.18`: `AGY_CLI_OSC7501=off` (case-insensitive) silences
 *  both the startup probe and all OSC 7501 status reports. */
export function programStatusDisabledByEnv(
  adapterId: string | undefined,
  env?: Readonly<Record<string, string | undefined>>,
): boolean {
  if (adapterId !== 'antigravity') return false;
  return env?.[ANTIGRAVITY_OSC7501_ENV_KEY]?.trim().toLowerCase() === 'off';
}

/** `true` when `raw` names a release at or above `min`. Unknown, unparsable
 *  and pre-releases of `min` itself count as below. */
export function cliVersionAtLeast(raw: string | undefined, min: string): boolean {
  // Both CLIs print `<name> x.y.z[-pre]`; the shared parser takes the first
  // such token (Codex-fork appends an `installation:` line).
  const version = raw ? parseTraexVersion(raw) : undefined;
  return version !== undefined && compareTraexVersions(version, min) >= 0;
}

/** Whether this launch mounts the OSC 7501 parser. Adapters without a
 *  verified minimum version keep their unconditional declaration; a gated one
 *  needs a probed version at or above it on a CLI this worker launched. */
export function programStatusEnabledForLaunch(
  adapter: (Pick<CliAdapter, 'supportsProgramStatus' | 'programStatusMinVersion'> & { readonly id?: string }) | null | undefined,
  launch: ProgramStatusLaunch,
): boolean {
  if (adapter?.supportsProgramStatus !== true) return false;
  if (programStatusDisabledByEnv(adapter.id, launch.env)) return false;
  const min = adapter.programStatusMinVersion;
  if (min === undefined) return true;
  if (launch.adoptMode || launch.remoteViewer) return false;
  return cliVersionAtLeast(launch.cliVersion, min);
}

/** Apply `adapter.spawnEnv` onto `childEnv` and return the keys the caller
 *  should protect from a downstream `envUnset` removal.
 *  For Antigravity's OSC 7501 vars, skip injection when OSC 7501 is disabled
 *  for this launch (old/unknown version, adopt, or explicit `off`) and preserve
 *  any explicit value already set in `botEnv` (even empty, which `injectEnv`
 *  would apply after `childEnv`) or any non-empty value already in `childEnv`;
 *  the returned keys are exactly the OSC 7501 defaults injected this call.
 *  All other adapters keep direct `Object.assign` semantics and return no keys,
 *  so their spawnEnv defaults remain subject to the configured `envUnset`. */
export function applyAdapterSpawnEnv(
  childEnv: NodeJS.ProcessEnv,
  adapter: Pick<CliAdapter, 'id' | 'spawnEnv'>,
  opts: {
    programStatusEnabled?: boolean;
    botEnv?: Readonly<Record<string, string | undefined>>;
  } = {},
): string[] {
  if (!adapter.spawnEnv) return [];
  if (adapter.id !== 'antigravity') {
    Object.assign(childEnv, adapter.spawnEnv);
    // Return no applied keys: the envUnset filter below exists solely to protect
    // Antigravity's OSC 7501 defaults (injected only when the protocol is on).
    // Other adapters' spawnEnv defaults must stay removable by a configured
    // `envUnset` on pty / strict / herdr, exactly as the pre-OSC-7501 direct
    // Object.assign wiring behaved. Returning these keys would silently exempt
    // them from the user's removal list (a cross-CLI config regression).
    return [];
  }
  const applied: string[] = [];
  for (const [key, value] of Object.entries(adapter.spawnEnv)) {
    if (ANTIGRAVITY_OSC7501_ENV_KEYS.has(key)) {
      if (opts.programStatusEnabled === false) continue;
      if (opts.botEnv?.[key] !== undefined || childEnv[key]?.trim()) continue;
    }
    childEnv[key] = value;
    applied.push(key);
  }
  return applied;
}

/** Drop adapter-injected keys from `envUnset` before passing to backends whose
 *  spawn path runs `applySessionEnvUnset(env, unsetEnv)` after `childEnv`
 *  assembly (`ptyChildEnv`, `strictPaneEnvArgs`, `herdr`). This ensures e.g.
 *  `envUnset: ['AGY_CLI_OSC7501']` removes an inherited host `off` without
 *  subsequently deleting the adapter-injected `on` default. */
export function filterAppliedAdapterEnvUnset(
  envUnset: readonly string[] | undefined,
  appliedKeys: readonly string[],
): string[] | undefined {
  if (!envUnset?.length || !appliedKeys.length) return envUnset ? [...envUnset] : undefined;
  const applied = new Set(appliedKeys);
  const filtered = envUnset.filter(key => !applied.has(key));
  return filtered.length ? filtered : undefined;
}
