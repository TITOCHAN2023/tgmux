/** tgmux glue: the botmux CLI adapters ported so far (src/adapters/cli/registry.ts createCliAdapterSync). */
export const TGMUX_CLI_ADAPTERS: readonly string[] = ['claude-code', 'codex', 'antigravity', 'opencode', 'opencode2'];

export function hasCliAdapter(cli: string): boolean {
  return TGMUX_CLI_ADAPTERS.includes(cli);
}
