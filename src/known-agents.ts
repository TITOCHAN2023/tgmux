/**
 * The rest of the CLIs botmux supports. They are not in BUILTIN_AGENTS because most people have none of
 * them: loadConfig() adds the ones whose program is on PATH (and the ones the config picks as a default),
 * so `/agent` offers what this machine can run. An entry of the same name in `agents` wins.
 */
import type { AgentSpec } from './config.js';
import { CLI_DISPLAY_NAMES } from './adapters/cli/display-names.js';
import type { CliId } from './adapters/cli/types.js';
import { findExecutable } from './find-executable.js';
import { t } from './i18n/index.js';

interface Known {
  cli: CliId;
  command: string[];
  /** Observe mode's screen profile, for the CLIs that have one. */
  profile?: string;
}

/** Agent id → its adapter (driver "adapter"). */
const ADAPTERS: Record<string, Known> = {
  grok: { cli: 'grok', command: ['grok'], profile: 'grok' },
  pi: { cli: 'pi', command: ['pi'], profile: 'pi' },
  codebuddy: { cli: 'codebuddy', command: ['codebuddy'], profile: 'codebuddy' },
  kiro: { cli: 'kiro-cli', command: ['kiro-cli'], profile: 'kiro' },
  opencode2: { cli: 'opencode2', command: ['opencode2'] },
  mimocode: { cli: 'mimocode', command: ['mimo'] },
  'oh-my-pi': { cli: 'oh-my-pi', command: ['omp'] },
  hermes: { cli: 'hermes', command: ['hermes'] },
  reasonix: { cli: 'reasonix', command: ['reasonix'] },
  seed: { cli: 'seed', command: ['seed'] },
  relay: { cli: 'relay', command: ['relay'] },
  genius: { cli: 'genius', command: ['genius'] },
  aiden: { cli: 'aiden', command: ['aiden'] },
  coco: { cli: 'coco', command: ['coco'] },
  traex: { cli: 'traex', command: ['traex'] },
  mtr: { cli: 'mtr', command: ['mtr'] },
  codem: { cli: 'codem', command: ['codem'] },
  ebsd: { cli: 'ebsd', command: ['ebsd'] },
  nca: { cli: 'nca', command: ['nca'] },
  zcode: { cli: 'zcode', command: ['zcode'] },
  doubao: { cli: 'doubao', command: ['doubao'] },
  'dsh-tui': { cli: 'dsh-tui', command: ['dsh-tui'] },
};

/** Agent id → an ACP server over stdio (driver "acp"), started with the flags botmux's runners use. */
const ACP: Record<string, Known> = {
  atomcode: { cli: 'atomcode', command: ['atomcode', '--no-telemetry', 'acp'] },
  minimax: { cli: 'minimax', command: ['mcode', 'acp'] },
  onlyloops: { cli: 'onlyloops', command: ['onlyloops', 'acp'] },
  'doubao-acp': { cli: 'doubao', command: ['doubao', 'acp', 'serve'] },
};

function spec(k: Known, driver: 'adapter' | 'acp'): AgentSpec {
  const s: AgentSpec =
    driver === 'adapter' ? { driver, cli: k.cli, command: [...k.command], ...(k.profile ? { options: { profile: k.profile } } : {}) } : { driver, command: [...k.command] };
  // Read at display time: the active locale may change.
  return Object.defineProperty(s, 'description', {
    enumerable: true,
    configurable: true,
    get: () => t(driver === 'adapter' ? 'core.config.agent.known.adapter' : 'core.config.agent.known.acp', { name: CLI_DISPLAY_NAMES[k.cli] }),
  });
}

export const KNOWN_AGENT_IDS: readonly string[] = [...Object.keys(ADAPTERS), ...Object.keys(ACP)];

/** The known agents to offer: installed here, or named in `wanted`. */
export function knownAgents(wanted: ReadonlySet<string> = new Set(), envPath = process.env.PATH || ''): Record<string, AgentSpec> {
  const out: Record<string, AgentSpec> = {};
  for (const [table, driver] of [[ADAPTERS, 'adapter'], [ACP, 'acp']] as const) {
    for (const [id, k] of Object.entries(table)) if (wanted.has(id) || findExecutable(k.command[0], envPath)) out[id] = spec(k, driver);
  }
  return out;
}
