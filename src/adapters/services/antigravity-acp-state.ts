// tgmux: stub of botmux (MIT) src/services/antigravity-acp-state.ts: only the names the ported adapters import; the
// botmux ACP transport behind it is not ported (tgmux has its own ACP driver). See THIRD_PARTY_NOTICES.md.
import { homedir } from 'node:os';
import { join } from 'node:path';

const SAFE_ID = /^[A-Za-z0-9_-]+$/;

/** Native terminal TUI accepts the same RELATIVE name via `--app_data_dir`. tgmux: its own subdirectory. */
export function antigravityTerminalStateName(sessionId: string): string {
  if (!SAFE_ID.test(sessionId)) throw new Error('Invalid Antigravity topic identity');
  return `antigravity-cli/tgmux-terminal/${sessionId}`;
}

export function antigravityTerminalStateDir(sessionId: string, home = homedir()): string {
  return join(home, '.gemini', antigravityTerminalStateName(sessionId));
}
