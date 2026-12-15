// tgmux: stub of botmux (MIT) src/skills/injection-mode.ts: only the names the ported adapters import; the botmux
// feature behind it has no tgmux counterpart. See THIRD_PARTY_NOTICES.md.
/** tgmux passes its own skills plugin dir (skillPluginDir); botmux's built-in Lark skills are never offered. */
export function builtinSkillsOffered(..._a: unknown[]): boolean { return false; }
/** botmux's built-in skill block for CLIs that take an injected session context; tgmux sends its own instructions. */
export function builtinSkillBlockForInjectsSessionContext(..._a: unknown[]): string | undefined { return undefined; }
/** botmux's native-gateway ask hint; tgmux sends its own instructions. */
export function nativeGatewayAskHintBlock(..._a: unknown[]): string | undefined { return undefined; }
