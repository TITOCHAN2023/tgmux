import type { RunnerOptions } from './types.js';
import type { TuiProfile } from './tui.js';
import { extraPatterns, genericScraper } from '../tui-scrape.js';

/**
 * More TUI CLIs (botmux adapter breadth). Each runs in tmux with screen scraping and quiet-screen
 * idle detection, like the generic profile, plus the CLI's own flags for model / resume.
 * Verified status (see docs/integrations-api.md §adapters):
 *   grok        ran here (interactive TUI in tmux, one short turn)
 *   pi, codebuddy, kiro, qwen   untested (not installed here); flags follow their --help as documented upstream
 */

const opt = (o: RunnerOptions, k: string) => o.agentOptions[k];
const args = (o: RunnerOptions) => (Array.isArray(o.agentOptions.args) ? o.agentOptions.args.map(String) : []);
const model = (o: RunnerOptions, flag = '--model') => (opt(o, 'model') ? [flag, String(opt(o, 'model'))] : []);
const scrape = (o: RunnerOptions) => genericScraper(extraPatterns(o.agentOptions));
const TRUST = /trust (this|the) (folder|files|directory|workspace)|Do you trust/i;

/** xAI Grok Build TUI (`grok`). */
export function grokProfile(): TuiProfile {
  return {
    argv: (o) => [
      ...o.command,
      '--no-alt-screen',
      ...model(o, '-m'),
      ...(opt(o, 'effort') ? ['--reasoning-effort', String(opt(o, 'effort'))] : []),
      ...(opt(o, 'permissionMode') ? ['--permission-mode', String(opt(o, 'permissionMode'))] : []),
      ...(o.resumeId ? ['--resume', o.resumeId] : []),
      ...args(o),
    ],
    input: 'bracketed',
    trustPattern: TRUST,
    preamble: true,
    scrape,
  };
}

/** pi coding agent (`pi`). Untested here. */
export function piProfile(): TuiProfile {
  return {
    argv: (o) => [...o.command, ...model(o), ...(o.resumeId ? ['--session', o.resumeId] : []), ...args(o)],
    env: { PI_PROGRAM_STATUS: '1' },
    input: 'bracketed',
    osc7501: true,
    preamble: true,
    scrape,
  };
}

/** Tencent CodeBuddy Code (`codebuddy`). Untested here. */
export function codebuddyProfile(): TuiProfile {
  return {
    argv: (o) => [...o.command, ...model(o), ...(o.resumeId ? ['--resume', o.resumeId] : []), ...args(o)],
    input: 'bracketed',
    trustPattern: TRUST,
    busyPattern: /esc to interrupt/i,
    preamble: true,
    scrape,
  };
}

/** AWS Kiro CLI (`kiro-cli chat`). Untested here. */
export function kiroProfile(): TuiProfile {
  return {
    argv: (o) => [...o.command, ...(o.command.includes('chat') ? [] : ['chat']), ...model(o), ...(o.resumeId ? ['--resume'] : []), ...args(o)],
    input: 'plain',
    trustPattern: TRUST,
    preamble: true,
    scrape,
  };
}

/** Qwen Code (`qwen`). Untested here. */
export function qwenProfile(): TuiProfile {
  return {
    argv: (o) => [...o.command, ...model(o, '-m'), ...(opt(o, 'yolo') ? ['--yolo'] : []), ...args(o)],
    input: 'bracketed',
    readyPattern: /Type your message/,
    busyPattern: /esc to cancel/i,
    trustPattern: TRUST,
    preamble: true,
    scrape,
  };
}

export const EXTRA_PROFILES: Record<string, () => TuiProfile> = {
  grok: grokProfile,
  pi: piProfile,
  codebuddy: codebuddyProfile,
  kiro: kiroProfile,
  qwen: qwenProfile,
};
