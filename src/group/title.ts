import { driverKind } from '../config.js';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type { AgentSpec } from '../config.js';
import { scrubEnv } from '../env.js';
import { t } from '../i18n/index.js';
import type { GroupConfig } from './types.js';

export const DEFAULT_TITLE_LEN = 20;
const DEFAULT_TIMEOUT_MS = 45_000;

/** 「新會話 MM/DD HH:mm」 in the given IANA time zone. */
export function placeholderTitle(now: Date = new Date(), timeZone?: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(now);
  const p = (type: string) => parts.find((x) => x.type === type)?.value ?? '00';
  return t('automation.group.title.placeholder', { month: p('month'), day: p('day'), hour: p('hour') === '24' ? '00' : p('hour'), minute: p('minute') });
}

/** First `n` characters (code points) of the first meaningful line, whitespace collapsed. */
export function truncateTitle(text: string, n = DEFAULT_TITLE_LEN): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return Array.from(flat).slice(0, n).join('').trim();
}

export function buildTitlePrompt(text: string, maxLen: number): string {
  const excerpt = text.replace(/\s+/g, ' ').trim().slice(0, 500);
  return t('automation.group.title.prompt', { max: maxLen, excerpt });
}

/** Pick the answer line out of one-shot CLI stdout (some CLIs print progress lines first). */
export function sanitizeTitleOutput(stdout: string, maxLen: number): string | null {
  const all = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const junk = (l: string) => !/[\p{L}\p{N}]/u.test(l) || /^[-=—_\s]+$/.test(l) || /^\d[\d,.\s]*$/.test(l) || /^hook:/i.test(l);
  const strict = all.filter((l) => !junk(l) && !/^\[.*\]/.test(l) && !/^(tokens used|thinking|codex$|user$)/i.test(l));
  const lenient = all.filter((l) => !junk(l));
  const raw = strict.length ? strict[strict.length - 1] : lenient.length ? lenient[lenient.length - 1].replace(/^\[[^\]]*\]\s*/, '') : '';
  const cleaned = raw
    .replace(/^(標題|标题|title)\s*[:：]\s*/i, '')
    .replace(/^["'“”‘’「『`#*\s]+/, '')
    .replace(/["'“”‘’」』`。.!！?？\s]+$/, '')
    .trim();
  if (!cleaned) return null;
  return Array.from(cleaned).slice(0, Math.max(maxLen * 2, 16)).join('') || null;
}

/**
 * One-shot argv for an agent (prompt appended last). Claude: haiku, no tools, no MCP, no session
 * file. Undefined when the CLI has no known print mode.
 */
export function oneShotCommand(spec: AgentSpec | undefined): string[] | undefined {
  if (!spec) return undefined;
  const bin = spec.command[0];
  const base = path.basename(bin);
  if (driverKind(spec) === 'claude-tmux' || spec.driver === 'claude-stream' || base === 'claude') {
    return [bin, '-p', '--model', 'haiku', '--permission-mode', 'dontAsk', '--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands', '--tools', '', '--'];
  }
  if (driverKind(spec) === 'codex-tmux' || spec.driver === 'codex-app' || base === 'codex') return [bin, 'exec', '--skip-git-repo-check'];
  if (base === 'agy') return [bin, '-p'];
  if (base === 'opencode') return [bin, 'run'];
  if (base === 'gemini') return [bin, '-p'];
  return undefined;
}

export type ExecFn = (argv: string[], opts: { timeoutMs: number; env: NodeJS.ProcessEnv; cwd: string }) => Promise<string>;

/** execFile with a closed stdin (codex-like CLIs block on an open pipe), a timeout and a scrubbed env. */
export const execOneShot: ExecFn = (argv, opts) =>
  new Promise((resolve, reject) => {
    const child = execFile(argv[0], argv.slice(1), { timeout: opts.timeoutMs, maxBuffer: 1024 * 1024, cwd: opts.cwd, env: opts.env }, (err, out, errOut) => {
      if (err) {
        const tail = String(errOut || out || '').trim().split('\n').slice(-1)[0]?.slice(0, 200) ?? '';
        return reject(new Error(`${err.message.split('\n')[0]}${tail ? ` | ${tail}` : ''}`));
      }
      resolve(String(out ?? ''));
    });
    child.stdin?.end();
  });

export interface TitlerPlan {
  argv?: string[];
  /** Why there is no AI title (disabled, sandboxed, unknown CLI). */
  reason?: string;
  timeoutMs: number;
  maxLen: number;
}

/** Decide how (and whether) to auto-title for an agent. */
export function planTitler(cfg: GroupConfig | undefined, spec: AgentSpec | undefined, sandboxed = !!spec?.sandbox): TitlerPlan {
  const at = cfg?.autoTitle ?? {};
  const maxLen = Number.isInteger(at.maxLen) && at.maxLen! > 0 ? at.maxLen! : DEFAULT_TITLE_LEN;
  const timeoutMs = Number.isFinite(at.timeoutMs) && at.timeoutMs! > 0 ? at.timeoutMs! : DEFAULT_TIMEOUT_MS;
  if (at.enabled === false) return { reason: 'disabled', timeoutMs, maxLen };
  // A host-side call would escape the agent's file sandbox.
  if (sandboxed) return { reason: 'sandboxed', timeoutMs, maxLen };
  const argv = at.command?.length ? [...at.command] : oneShotCommand(spec);
  if (!argv) return { reason: 'unsupported', timeoutMs, maxLen };
  return { argv, timeoutMs, maxLen };
}

/**
 * Generate a short title. Resolves null when no AI title is possible (disabled / sandboxed /
 * unsupported) or the output had no usable line; rejects when the CLI call failed.
 */
export async function generateTitle(text: string, plan: TitlerPlan, exec: ExecFn = execOneShot): Promise<string | null> {
  if (!plan.argv) return null;
  const env = scrubEnv(process.env);
  const out = await exec([...plan.argv, buildTitlePrompt(text, plan.maxLen)], { timeoutMs: plan.timeoutMs, env, cwd: os.tmpdir() });
  return sanitizeTitleOutput(out, plan.maxLen);
}
