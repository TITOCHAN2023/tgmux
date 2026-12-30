/**
 * Host terminal (botmux #/terminal), behind the lock in shell-gate.ts: login shells in tmux sessions named
 * `tgmux-host-<id>` on tgmux's own tmux socket. The web terminal (termhub + /ws/host/<name>)
 * shows and drives them. Closing a tab kills the shell and whatever runs in it.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { paths } from '../config.js';
import { ROOT } from '../service.js';
import { tmux } from '../runners/tmux.js';
import { t } from '../i18n/index.js';

export const HOST_PREFIX = 'tgmux-host-';
const NAME_RE = /^tgmux-host-[0-9a-z]{1,12}$/;
/** Guard against runaway tab creation. */
export const MAX_HOST_TERMINALS = 8;

export interface HostTerminal {
  name: string;
  createdAt: number;
  attached: boolean;
}

/** Login shell with tgmux's bin dir at the end of PATH; profiles set PATH anew, so it is added after them. */
export function loginShell(shell: string, bin = path.join(ROOT, 'bin')): string[] {
  if (!/\/(ba|z|k|mk|da)?sh$/.test(shell)) return [shell, '-l'];
  return [shell, '-l', '-c', `PATH="$PATH:"'${bin.replace(/'/g, `'\\''`)}'; export PATH; exec '${shell}' -i`];
}

export class HostTerminals {
  private known = new Set<string>();

  constructor(private run: (args: string[]) => Promise<string> = tmux) {}

  /** Live check used by every WebSocket access test (cached list refreshed by list()). */
  has(name: string): boolean {
    return NAME_RE.test(name) && this.known.has(name);
  }

  async list(): Promise<HostTerminal[]> {
    let out = '';
    try {
      out = await this.run(['list-sessions', '-F', '#{session_name} #{session_created} #{session_attached}']);
    } catch {
      out = ''; // no tmux server yet
    }
    const rows: HostTerminal[] = [];
    for (const line of out.split('\n')) {
      const [name, created, attached] = line.trim().split(' ');
      if (name && NAME_RE.test(name)) rows.push({ name, createdAt: Number(created) * 1000, attached: attached !== '0' });
    }
    this.known = new Set(rows.map((r) => r.name));
    return rows;
  }

  /** `cols`: width that fits the browser. */
  async create(cols = 160): Promise<HostTerminal> {
    const rows = await this.list();
    if (rows.length >= MAX_HOST_TERMINALS) throw new Error(t('dashboard.hostTerm.max', { n: MAX_HOST_TERMINALS }));
    const name = HOST_PREFIX + crypto.randomBytes(4).toString('hex');
    const shell = process.env.SHELL && /^\/[\w./-]+$/.test(process.env.SHELL) ? process.env.SHELL : fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
    const width = Number.isInteger(cols) ? Math.max(40, Math.min(240, cols)) : 160;
    await this.run(['new-session', '-d', '-s', name, '-x', String(width), '-y', '45', '-c', os.homedir(),
      // `tgmux …` typed here acts on this installation.
      '-e', `TGMUX_HOME=${paths.home}`, ...loginShell(shell)]);
    this.known.add(name);
    return { name, createdAt: Date.now(), attached: false };
  }

  async kill(name: string): Promise<boolean> {
    if (!NAME_RE.test(name)) return false;
    await this.list();
    if (!this.known.has(name)) return false;
    await this.run(['kill-session', '-t', `=${name}`]);
    this.known.delete(name);
    return true;
  }
}
