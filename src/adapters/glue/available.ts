/** tgmux glue: the botmux CLI adapters ported so far (src/adapters/cli/registry.ts createCliAdapterSync). */
export const TGMUX_CLI_ADAPTERS: readonly string[] = [
  'claude-code',
  'codex',
  'antigravity',
  'opencode',
  'opencode2',
  'cursor',
  'kimi',
  'copilot',
  'grok',
  'kiro-cli',
  'reasonix',
  'pi',
  'oh-my-pi',
  'codebuddy',
  'hermes',
  'mimocode',
  'seed',
  'relay',
  'aiden',
  'coco',
  'genius',
  'mtr',
  'traex',
  'ebsd',
  'codem',
  'dsh-tui',
  'zcode',
  'doubao',
  'nca',
];

export function hasCliAdapter(cli: string): boolean {
  return TGMUX_CLI_ADAPTERS.includes(cli);
}
