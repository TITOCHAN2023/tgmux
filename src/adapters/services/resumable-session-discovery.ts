// tgmux: stub of botmux (MIT) src/services/resumable-session-discovery.ts: only the names the ported adapters import; the botmux
// feature behind it has no tgmux counterpart. See THIRD_PARTY_NOTICES.md.
import type { ResumableSession } from '../cli/types.js';
/** botmux's /import picker; tgmux lists sessions from its own store. */
export async function discoverClaudeFamilySessions(_dataDir: string, _limit: number, _exclude?: ReadonlySet<string>, _opts?: Record<string, unknown>): Promise<ResumableSession[]> { return []; }
/** botmux's /import picker over Codex rollouts; tgmux lists sessions from its own store. */
export async function discoverRolloutSessions(_sessionsRoot: string, _limit: number, _exclude?: ReadonlySet<string>, _opts?: { loadSessionDetails?: (ids: readonly string[]) => unknown; [key: string]: unknown }): Promise<ResumableSession[]> { return []; }
/** botmux's /import picker over Antigravity history; tgmux lists sessions from its own store. */
export async function discoverAntigravitySessions(_historyPath: string, _limit: number, _exclude?: ReadonlySet<string>): Promise<ResumableSession[]> { return []; }
/** botmux: a prompt botmux itself injected (not typed by the user). tgmux: its instructions / reminder envelopes. */
export function isBotmuxInjectedPrompt(text: string): boolean {
  return /^\s*<tgmux_(instructions|reminder)\b/.test(text);
}
