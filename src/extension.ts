/**
 * Per-session launch extensions (plugins, model proxy, decisions): a function the Manager calls
 * each time it builds a session's runner options. Everything it adds is per process.
 */
import type { AgentSpec, SandboxSpec } from './config.js';
import type { SessionRec } from './store.js';

export interface SessionExtension {
  /** Added to the CLI's env (tmux panes get them through TGMUX_PANE_ENV, see src/env.ts). */
  env?: Record<string, string>;
  /** Claude Code flags (ignored for other CLIs). */
  claudeArgs?: string[];
  /** Appended to the system prompt. */
  systemExtra?: string;
  /** Paths a sandboxed session must be able to read. */
  sandboxRo?: string[];
}

export type SessionExtender = (ctx: { rec: SessionRec; bot: string; agent: string; spec: AgentSpec | undefined; claude: boolean }) => SessionExtension | undefined;

/** Add read-only paths to a sandbox setting (no sandbox stays no sandbox). */
export function withSandboxRo<T extends boolean | SandboxSpec | undefined>(sb: T, ro: string[]): T | SandboxSpec {
  if (!sb || !ro.length) return sb;
  const spec: SandboxSpec = sb === true ? {} : { ...(sb as SandboxSpec) };
  return { ...spec, ro: [...(spec.ro ?? []), ...ro] };
}
