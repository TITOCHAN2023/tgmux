// Ported from botmux (MIT), src/services/statusline-command.ts: only the Bun thread-limit env the
// statusline hook command references. See THIRD_PARTY_NOTICES.md.
/**
 * statusline 命令前缀里注入的 Bun/JSC 线程限制（见 hook-command.ts statuslineHookCommand）。
 * 转发给用户自己的 statusline 命令前要删掉——那是用户的进程，不该被我们限线程。
 */
export const STATUSLINE_BUN_THREAD_ENV: Readonly<Record<string, string>> = {
  BUN_JSC_numberOfGCMarkers: '1',
  BUN_JSC_useConcurrentJIT: 'false',
};
