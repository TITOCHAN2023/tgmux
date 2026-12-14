/**
 * Antigravity reads PreToolUse hooks only from the user-global ~/.gemini/config/hooks.json
 * (`agy --settings` rejects a `hooks` key), so forwarding `ask_question` needs an entry there.
 * tgmux never writes it on its own: `tgmux agy-hook install` adds one named entry ("tgmux"),
 * `tgmux agy-hook uninstall` removes exactly that entry, and other entries (yours, botmux's)
 * are left alone. The command is guarded: outside a tgmux session, or with tgmux moved or
 * uninstalled, it prints nothing and agy shows its own picker.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { t } from '../i18n/index.js';

export const AGY_HOOK_NAME = 'tgmux';
/** agy kills a hook at this many seconds and fails the tool call; above the daemon's ask wait. */
const AGY_HOOK_TIMEOUT_S = 40 * 60;

export function agyHooksPath(home = os.homedir()): string {
  return path.join(home, '.gemini', 'config', 'hooks.json');
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** POSIX sh command for the hook. `exec` so agy's SIGKILL on cancel reaches the hook client itself. */
export function agyHookCommand(node: string, cli: string): string {
  return `if [ -n "\${TGMUX_SESSION:-}" ] && [ -x ${q(node)} ] && [ -f ${q(cli)} ]; then exec ${q(node)} ${q(cli)} hook ask-agy; fi; cat >/dev/null 2>&1 || :`;
}

function read(file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) return {};
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(t('core.runners.agyHooks.notObject', { file }));
  return parsed;
}

function write(file: string, data: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tgmux-${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Add or refresh the "tgmux" entry. Returns false when it was already up to date. */
export function installAgyHook(node: string, cli: string, file = agyHooksPath()): boolean {
  const cur = read(file);
  const prev = cur[AGY_HOOK_NAME] as Record<string, unknown> | undefined;
  const spec = {
    // Keep an explicit `"enabled": false` the user set on our entry.
    ...(prev && prev.enabled === false ? { enabled: false } : {}),
    PreToolUse: [{ matcher: 'ask_question', hooks: [{ type: 'command', command: agyHookCommand(node, cli), timeout: AGY_HOOK_TIMEOUT_S }] }],
  };
  if (JSON.stringify(prev) === JSON.stringify(spec)) return false;
  if (fs.existsSync(file) && !fs.existsSync(`${file}.tgmux-backup`)) fs.copyFileSync(file, `${file}.tgmux-backup`);
  write(file, { ...cur, [AGY_HOOK_NAME]: spec });
  return true;
}

/** Remove only the "tgmux" entry. Returns false when there was none. */
export function uninstallAgyHook(file = agyHooksPath()): boolean {
  if (!fs.existsSync(file)) return false;
  const cur = read(file);
  if (!(AGY_HOOK_NAME in cur)) return false;
  delete cur[AGY_HOOK_NAME];
  write(file, cur);
  // The install-time backup is redundant once the file is back to the same content.
  const backup = `${file}.tgmux-backup`;
  try {
    if (JSON.stringify(read(backup)) === JSON.stringify(cur)) fs.rmSync(backup);
  } catch {}
  return true;
}

export function agyHookInstalled(file = agyHooksPath()): boolean {
  try {
    return AGY_HOOK_NAME in read(file);
  } catch {
    return false;
  }
}
