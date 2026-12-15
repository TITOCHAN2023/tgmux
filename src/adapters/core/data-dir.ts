// tgmux: stub of botmux (MIT) src/core/data-dir.ts. See THIRD_PARTY_NOTICES.md.
// botmux's durable data dir (`~/.botmux/data`, SESSION_DATA_DIR, breadcrumb) maps onto tgmux's own
// home: `$TGMUX_HOME` (default `~/.tgmux`). Kept dependency-free (the statusline client loads it).
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface ResolveBotmuxDataDirOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export function resolveBotmuxDataDir(options: ResolveBotmuxDataDirOptions = {}): string {
  const env = options.env ?? process.env;
  const home = env.TGMUX_HOME?.trim();
  return home ? resolve(home) : join(options.homeDir ?? env.HOME ?? homedir(), '.tgmux');
}
