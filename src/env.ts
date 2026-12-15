/**
 * Session-identity markers Claude Code exports into every child it runs. Outside that session they
 * are stale, and CLAUDE_CODE_CHILD_SESSION turns off transcript persistence in a child claude.
 * Ported from botmux (MIT), src/utils/child-env.ts `CLAUDE_SESSION_MARKER_ENV_KEYS`. Only these are
 * stripped: login variables such as CLAUDE_CODE_OAUTH_TOKEN must reach the CLI.
 */
export const CLAUDE_SESSION_MARKER_ENV_KEYS = [
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_PID',
] as const;
const CLAUDE_MARKERS = new Set<string>(CLAUDE_SESSION_MARKER_ENV_KEYS);

/** Login variables of the CLIs (botmux src/services/cli-credential-source.ts), always handed to a pane. */
export const CLI_LOGIN_ENV_KEYS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'GEMINI_API_KEY'] as const;

/** Strip variables a child CLI must never inherit (our bot token, a parent bridge's credentials, Claude session markers). */
export function scrubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (/^(TGMUX_|BOTMUX_)/.test(k)) continue;
    if (CLAUDE_MARKERS.has(k)) continue;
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
  // CLI login variables: a tmux server started before they were set would not pass them on.
  for (const k of CLI_LOGIN_ENV_KEYS) {
    const v = env[k];
    if (v !== undefined && !out.includes(`${k}=${v}`)) out.push('-e', `${k}=${v}`);
  }
  for (const [k, v] of Object.entries(extra)) out.push('-e', `${k}=${v}`);
  return out;
}
