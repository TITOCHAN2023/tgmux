// tgmux: stub of botmux (MIT) src/utils/file-lock.ts: only the names the ported adapters import; the botmux
// feature behind it has no tgmux counterpart. See THIRD_PARTY_NOTICES.md.
/** botmux's cross-process advisory lock. tgmux has one writer per file (its daemon): run fn directly. */
export interface FileLockOptions { [k: string]: unknown }
export function withFileLockSync<T>(_targetPath: string, fn: () => T, _opts: FileLockOptions = {}): T { return fn(); }
