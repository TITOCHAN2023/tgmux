// Imported first by integ tests: point TGMUX_HOME at a temp dir before src/config.ts resolves paths
// (so nothing touches a real ~/.tgmux, e.g. Telegram attachment downloads).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TGMUX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-integ-home-'));
