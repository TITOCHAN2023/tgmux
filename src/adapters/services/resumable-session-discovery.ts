// tgmux: stub of botmux (MIT) src/services/resumable-session-discovery.ts: only the names the ported adapters import; the botmux
// feature behind it has no tgmux counterpart. See THIRD_PARTY_NOTICES.md.
import type { ResumableSession } from '../cli/types.js';
/** botmux's /import picker; tgmux lists sessions from its own store. */
export async function discoverClaudeFamilySessions(_dataDir: string, _limit: number, _exclude?: ReadonlySet<string>): Promise<ResumableSession[]> { return []; }
