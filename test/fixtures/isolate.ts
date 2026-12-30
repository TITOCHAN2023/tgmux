/**
 * Preloaded for every test file (package.json "test"). node --test runs files in parallel, and other
 * checkouts may run the suite at the same time: any tmux a test starts without picking its own
 * server goes to a per-process one (never the default `tgmux` server of a live daemon), removed
 * when the file's process exits. Files that need a known name set TGMUX_TMUX_SOCKET themselves.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Run from inside a tgmux session: the CLI under test must not take itself for that session.
for (const k of ['TGMUX_SESSION', 'TGMUX_SECRET', 'TGMUX_TURN_FILE', 'TGMUX_TURN_TOKEN']) delete process.env[k];

if (!process.env.TGMUX_TMUX_SOCKET) {
  const sock = `tgmux-test-${process.pid}`;
  process.env.TGMUX_TMUX_SOCKET = sock;
  process.on('exit', () => {
    if (process.env.TGMUX_TMUX_SOCKET !== sock) return;
    spawnSync('tmux', ['-L', sock, 'kill-server'], { stdio: 'ignore' });
    fs.rmSync(path.join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid?.()}`, sock), { force: true });
  });
}
