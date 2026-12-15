// tgmux: stub of botmux (MIT) src/types.ts: only the names the ported adapters import; the botmux
// feature behind it has no tgmux counterpart. See THIRD_PARTY_NOTICES.md.
/** Codex App caller metadata (Lark listener provenance); opaque to tgmux. */
export interface TrustedCaller { [k: string]: unknown }
export interface CodexAppTurnInput { text: string; [k: string]: unknown }
