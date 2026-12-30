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

/** What tgmux itself shows a sandboxed session: files of its own home, which `ro` / `rw` of the config cannot open. */
export interface SandboxOwn {
  ro?: string[];
  /** Attachments of the session's chat. */
  attachments?: string;
}

/** Add tgmux's own read-only paths to a sandbox setting (no sandbox stays no sandbox). */
export function sessionSandbox(sb: boolean | SandboxSpec | undefined, own: SandboxOwn): undefined | (SandboxSpec & { own: SandboxOwn }) {
  if (!sb) return undefined;
  return { ...(sb === true ? {} : sb), own };
}
