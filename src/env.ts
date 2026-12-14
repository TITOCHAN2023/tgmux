/** Strip variables a child CLI must never inherit (our bot token, a parent bridge's credentials). */
export function scrubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (/^(TGMUX_|BOTMUX_)/.test(k)) continue;
    if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) continue;
    out[k] = v;
  }
  return out;
}

/** `tmux -e` flags for the variables a pane needs to call back into tgmux. */
export function tmuxEnvFlags(env: NodeJS.ProcessEnv, extra: Record<string, string> = {}): string[] {
  const out: string[] = [];
  // TGMUX_SECRET only reaches the pane when `ipc.secretInEnv` put it into env; OPENCODE_CONFIG_CONTENT loads tgmux's ask plugin.
  for (const k of ['TGMUX_SESSION', 'TGMUX_SECRET', 'TGMUX_TURN_FILE', 'TGMUX_SOCK', 'TGMUX_HOME', 'PATH', 'OPENCODE_CONFIG_CONTENT', 'CLAUDE_ENV_FILE', 'TGMUX_REPLY_MODE']) {
    const v = env[k];
    if (v !== undefined) out.push('-e', `${k}=${v}`);
  }
  // ---- extensions (src/extension.ts): per-session variables a session extender added (e.g. ANTHROPIC_BASE_URL)
  for (const k of (env.TGMUX_PANE_ENV ?? '').split(',')) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || /^(TGMUX_|BOTMUX_)/.test(k) || out.includes(`${k}=${env[k]}`)) continue;
    const v = env[k];
    if (v !== undefined) out.push('-e', `${k}=${v}`);
  }
  for (const [k, v] of Object.entries(extra)) out.push('-e', `${k}=${v}`);
  return out;
}
