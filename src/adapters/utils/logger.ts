// tgmux: stub of botmux (MIT) src/utils/logger.ts: only the names the ported adapters import; the botmux
// feature behind it has no tgmux counterpart. See THIRD_PARTY_NOTICES.md.
import { log, warn } from '../../log.js';
/** botmux's logger, routed to tgmux's log. */
export const logger = {
  info: (...a: unknown[]) => log(...a),
  warn: (...a: unknown[]) => warn(...a),
  error: (...a: unknown[]) => warn(...a),
  debug: (..._a: unknown[]) => {},
};
