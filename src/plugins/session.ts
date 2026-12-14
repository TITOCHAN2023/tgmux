/**
 * Per-session plugin materialisation. Everything is per process: nothing is written to the CLI's
 * global config (~/.claude, ~/.codex).
 *
 *  - Claude: one `--plugin-dir` per plugin with skills (a generated Claude Code plugin under
 *    plugins/cc/<id>/), and `--mcp-config <run>/plugins/<session>.mcp.json` with the plugins' MCP servers.
 *  - Other CLIs: the system prompt lists the plugin skills; `tgmux plugin skill <id>/<name>` prints one.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { PluginManifest } from './manifest.js';
import type { PluginRegistry } from './registry.js';
import type { SessionExtension } from '../extension.js';
import { t as tr } from '../i18n/index.js';

function writeIfChanged(file: string, content: string): void {
  try {
    if (fs.readFileSync(file, 'utf8') === content) return;
  } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function copyFiles(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) copyFiles(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

/** plugins/cc/<id>: `.claude-plugin/plugin.json` + `skills/` (re-generated when the plugin changes). */
export function claudePluginDir(reg: PluginRegistry, m: PluginManifest): string {
  const dir = path.join(reg.dir, 'cc', m.id);
  const stamp = JSON.stringify({ v: m.version, skills: m.skills.map((s) => [s.name, fs.statSync(path.join(s.dir, 'SKILL.md')).mtimeMs]) });
  const stampFile = path.join(dir, '.tgmux-stamp');
  try {
    if (fs.readFileSync(stampFile, 'utf8') === stamp) return dir;
  } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
  writeIfChanged(
    path.join(dir, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: `tgmux-${m.id}`, version: m.version, description: m.description ?? `tgmux plugin ${m.id}` }, null, 2) + '\n',
  );
  for (const s of m.skills) copyFiles(s.dir, path.join(dir, 'skills', s.name));
  writeIfChanged(stampFile, stamp);
  return dir;
}

/** Host variables every plugin process gets (MCP servers, host services). */
export function pluginHostEnv(reg: PluginRegistry, m: PluginManifest): Record<string, string> {
  return { TGMUX_PLUGIN_ID: m.id, TGMUX_PLUGIN_DIR: m.root, TGMUX_PLUGIN_HOME: reg.homeDir(m.id) };
}

/** Claude `--mcp-config` JSON for these plugins (one server per plugin, named by its id). */
export function mcpConfig(reg: PluginRegistry, plugins: PluginManifest[]): { mcpServers: Record<string, unknown> } | undefined {
  const servers: Record<string, unknown> = {};
  for (const m of plugins) {
    if (!m.mcp) continue;
    if (m.mcp.transport === 'stdio') {
      const [command, ...args] = m.mcp.command;
      servers[m.id] = { type: 'stdio', command, args, env: { ...m.mcp.env, ...pluginHostEnv(reg, m) } };
    } else servers[m.id] = { type: 'http', url: m.mcp.url, headers: m.mcp.headers };
  }
  return Object.keys(servers).length ? { mcpServers: servers } : undefined;
}

export function sessionExtension(reg: PluginRegistry, o: { runDir: string; sessionId: string; bot: string; claude: boolean }): SessionExtension | undefined {
  const plugins = reg.effective(o.bot);
  if (!plugins.length) return undefined;
  const ro = new Set<string>();
  for (const m of plugins) {
    ro.add(m.root);
    ro.add(reg.homeDir(m.id));
  }
  if (o.claude) {
    const claudeArgs: string[] = [];
    for (const m of plugins) {
      if (!m.skills.length) continue;
      const dir = claudePluginDir(reg, m);
      ro.add(dir);
      claudeArgs.push('--plugin-dir', dir);
    }
    const mcp = mcpConfig(reg, plugins);
    if (mcp) {
      const file = path.join(o.runDir, 'plugins', `${o.sessionId}.mcp.json`);
      writeIfChanged(file, JSON.stringify(mcp, null, 2) + '\n');
      claudeArgs.push('--mcp-config', file);
    }
    return claudeArgs.length ? { claudeArgs, sandboxRo: [...ro] } : undefined;
  }
  const skills = plugins.flatMap((m) => m.skills.map((s) => s.description ? tr('integrations.plugin.skillItem', { ref: `${m.id}/${s.name}`, description: s.description }) : `- ${m.id}/${s.name}`));
  if (!skills.length) return undefined;
  return {
    systemExtra: `Plugin skills (read one with \`tgmux plugin skill <plugin>/<skill>\` before using it):\n${skills.join('\n')}`,
    sandboxRo: [...ro],
  };
}

/** `tgmux plugin skill <id>/<name>`: the SKILL.md text of an enabled plugin skill. */
export function pluginSkillText(reg: PluginRegistry, ref: string, bot?: string): string | undefined {
  const [id, name] = ref.split('/');
  const pool = bot ? reg.effective(bot) : reg.list().map((r) => reg.manifest(r.id)).filter((m): m is PluginManifest => !!m);
  const m = pool.find((p) => p.id === id);
  const s = m?.skills.find((x) => x.name === name);
  return s ? fs.readFileSync(path.join(s.dir, 'SKILL.md'), 'utf8') : undefined;
}
