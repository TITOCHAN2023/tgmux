/**
 * Plugin manifest (subset of botmux plugins.md, adapted to tgmux).
 *
 * A plugin is a package directory: `package.json` (npm metadata + a `tgmux` field; a `botmux`
 * field is read as a fallback) and a content root, `dist/` when present, else the package root.
 * Capabilities are found by fixed paths under the content root; scanning never runs plugin code:
 *
 *   skills/<name>/SKILL.md     agent skills (Claude: per-session --plugin-dir)
 *   mcp/index.json             one MCP server (Claude: per-session --mcp-config)
 *   commands/index.json        Telegram slash commands, answered by the host service
 *   service/index.json         a long-running host service (or `tgmux.service` in package.json)
 */
import fs from 'node:fs';
import path from 'node:path';
import { t as tr } from '../i18n/index.js';

export const PLUGIN_ID_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
/** Telegram command names (lower-case letters and underscores, as tgmux's command parser reads them), 1-32 chars. */
export const COMMAND_RE = /^\/[a-z][a-z_]{0,31}$/;
const SKILL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * Names a plugin may not take: tgmux's own commands and the common CLI passthroughs.
 * The daemon also refuses, at dispatch time, any name another handler already owns.
 */
export const RESERVED_COMMANDS = new Set([
  'start', 'help', 'new', 'stop', 'status', 'cd', 'mode', 'cli', 'agent', 'attach', 'term', 'close', 'screenshot', 'shot',
  'display', 'sessions', 'resume', 'retry', 'rename', 'restart', 'fork', 'forklist', 'cot', 'usage', 'admin', 'pair',
  'schedule', 'bots', 'peers', 'workflow', 'context_sharing', 'budget', 'introduce', 'adopt', 'detach', 'tts', 'skills', 'g', 't',
  'tw', 'reply_mode', 'dash', 'decisions', 'plugins', 'compact', 'clear', 'model', 'effort', 'cost', 'init', 'review',
  'memory', 'config', 'login', 'logout', 'grant', 'revoke', 'mention_mode', 'oncall', 'role', 'repo', 'project',
  'whiteboard', 'feedback', 'relay', 'quote', 'idlecompact', 'modelpin', 'models', 'botconfig',
]);

export interface ServiceSpec {
  mode: 'manual' | 'auto';
  /** Executable plus args; `./x` is relative to the content root. */
  command: string[];
  cwd?: string;
  env: Record<string, string>;
  /** Fixed loopback port (required for slash commands); passed to the service as PORT. */
  port?: number;
  /** Restart after an unexpected exit, with backoff (default true). */
  autorestart: boolean;
  /** SIGTERM → SIGKILL grace (default 5000 ms). */
  killTimeoutMs: number;
}

export type McpSpec =
  | { transport: 'stdio'; command: string[]; env: Record<string, string> }
  | { transport: 'http'; url: string; headers: Record<string, string> };

export interface CommandSpec {
  name: string;
  description?: string;
}

export interface PluginManifest {
  id: string;
  /** npm package name. */
  packageName: string;
  version: string;
  displayName?: string;
  description?: string;
  /** Plugin ids that must be installed and enabled in the same scope. */
  dependencies: string[];
  /** Package directory (with package.json). */
  dir: string;
  /** Content root: `dir/dist` or `dir`. */
  root: string;
  skills: { name: string; description?: string; dir: string }[];
  mcp?: McpSpec;
  commands?: { endpoint: string; commands: CommandSpec[] };
  service?: ServiceSpec;
}

export class ManifestError extends Error {}

function readJson(file: string, what: string): any {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    throw new ManifestError(tr('integrations.manifest.unreadable', { what, file: path.basename(file) }));
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new ManifestError(tr('integrations.manifest.badJson', { what, file: path.basename(file) }));
  }
}

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function envMap(v: unknown, where: string): Record<string, string> {
  if (v === undefined) return {};
  if (!obj(v)) throw new ManifestError(tr('integrations.manifest.envObject', { where }));
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (!ENV_KEY_RE.test(k)) throw new ManifestError(tr('integrations.manifest.envName', { where, name: k }));
    if (/^(TGMUX_|BOTMUX_)/.test(k)) throw new ManifestError(tr('integrations.manifest.envReserved', { where, name: k }));
    if (typeof val !== 'string') throw new ManifestError(tr('integrations.manifest.envString', { where, name: k }));
    out[k] = val;
  }
  return out;
}

/** `./x` and bare relative paths resolve inside the content root; `..` escapes are refused. */
export function resolveInRoot(root: string, p: string, where: string): string {
  if (path.isAbsolute(p)) return p;
  const abs = path.resolve(root, p);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new ManifestError(tr('integrations.manifest.pathEscape', { where, path: p }));
  return abs;
}

/** argv: the first element is resolved only when it looks like a path (`./server.js`), not a bare program (`node`). */
function argv(v: unknown, root: string, where: string): string[] {
  if (!Array.isArray(v) || !v.length || v.some((x) => typeof x !== 'string' || !x)) throw new ManifestError(tr('integrations.manifest.command', { where }));
  return (v as string[]).map((a) => (a.startsWith('./') || a.startsWith('../') ? resolveInRoot(root, a, where) : a));
}

function parseService(raw: unknown, root: string): ServiceSpec {
  if (!obj(raw)) throw new ManifestError(tr('integrations.manifest.serviceObject'));
  const mode = raw.mode ?? 'manual';
  if (mode !== 'manual' && mode !== 'auto') throw new ManifestError(tr('integrations.manifest.serviceMode'));
  // botmux's `pm2.script` shape is accepted: script + args → node script args.
  const pm2 = obj(raw.pm2) ? raw.pm2 : undefined;
  const command = raw.command ?? (pm2?.script || raw.script ? ['node', String(pm2?.script ?? raw.script), ...((pm2?.args ?? raw.args ?? []) as string[])] : undefined);
  const port = raw.port;
  if (port !== undefined && (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535)) throw new ManifestError(tr('integrations.manifest.servicePort'));
  const kill = raw.killTimeoutMs ?? pm2?.killTimeoutMs;
  return {
    mode,
    command: argv(command, root, 'service'),
    ...(typeof (raw.cwd ?? pm2?.cwd) === 'string' ? { cwd: resolveInRoot(root, String(raw.cwd ?? pm2?.cwd), 'service.cwd') } : {}),
    env: envMap(raw.env ?? pm2?.env, 'service'),
    ...(port !== undefined ? { port: port as number } : {}),
    autorestart: (raw.autorestart ?? pm2?.autorestart) !== false,
    killTimeoutMs: Number.isInteger(kill) && (kill as number) > 0 && (kill as number) <= 60_000 ? (kill as number) : 5000,
  };
}

function parseMcp(raw: unknown, root: string): McpSpec {
  if (!obj(raw)) throw new ManifestError(tr('integrations.manifest.mcpObject'));
  if (raw.transport === 'stdio' || (raw.transport === undefined && raw.command)) return { transport: 'stdio', command: argv(raw.command, root, 'mcp'), env: envMap(raw.env, 'mcp') };
  if (raw.transport === 'streamable-http' || raw.transport === 'http') {
    if (typeof raw.url !== 'string' || !/^https?:\/\//.test(raw.url)) throw new ManifestError(tr('integrations.manifest.mcpUrl'));
    const headers: Record<string, string> = {};
    if (raw.headers !== undefined) {
      if (!obj(raw.headers)) throw new ManifestError(tr('integrations.manifest.mcpHeaders'));
      for (const [k, v] of Object.entries(raw.headers)) if (typeof v === 'string') headers[k] = v;
    }
    return { transport: 'http', url: raw.url, headers };
  }
  throw new ManifestError(tr('integrations.manifest.mcpTransport'));
}

function parseCommands(raw: unknown): { endpoint: string; commands: CommandSpec[] } {
  if (!obj(raw)) throw new ManifestError(tr('integrations.manifest.commandsObject'));
  const endpoint = raw.endpoint ?? '/tgmux/commands/v1';
  if (typeof endpoint !== 'string' || !endpoint.startsWith('/') || endpoint.includes('..') || endpoint.startsWith('//')) throw new ManifestError(tr('integrations.manifest.commandsEndpoint'));
  const list = raw.commands;
  if (!Array.isArray(list) || list.length < 1 || list.length > 16) throw new ManifestError(tr('integrations.manifest.commandsCount'));
  const seen = new Set<string>();
  const commands = list.map((c: any) => {
    const name = String(c?.name ?? '');
    if (!COMMAND_RE.test(name)) throw new ManifestError(tr('integrations.manifest.commandName', { name }));
    if (RESERVED_COMMANDS.has(name.slice(1))) throw new ManifestError(tr('integrations.manifest.commandReserved', { name }));
    if (seen.has(name)) throw new ManifestError(tr('integrations.manifest.commandDup', { name }));
    seen.add(name);
    const description = c?.description === undefined ? undefined : String(c.description);
    if (description && description.length > 120) throw new ManifestError(tr('integrations.manifest.commandDesc', { name }));
    return { name, ...(description ? { description } : {}) };
  });
  return { endpoint, commands };
}

function skillMeta(file: string): { name?: string; description?: string } {
  const t = fs.readFileSync(file, 'utf8');
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(t)?.[1] ?? '';
  const get = (k: string) => new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(fm)?.[1]?.trim().replace(/^["']|["']$/g, '');
  return { name: get('name'), description: get('description') };
}

/** Read and validate the plugin in `dir`. Never executes anything. */
export function readManifest(dir: string): PluginManifest {
  const pkg = readJson(path.join(dir, 'package.json'), dir);
  if (!obj(pkg)) throw new ManifestError(tr('integrations.manifest.pkgObject'));
  const m = obj(pkg.tgmux) ? pkg.tgmux : obj(pkg.botmux) ? pkg.botmux : undefined;
  if (!m) throw new ManifestError(tr('integrations.manifest.pkgNoTgmux'));
  const keywords = Array.isArray(pkg.keywords) ? pkg.keywords : [];
  if (!keywords.includes('tgmux-plugin') && !keywords.includes('botmux-plugin')) throw new ManifestError(tr('integrations.manifest.pkgKeywords'));
  const id = String(m.id ?? '');
  if (!PLUGIN_ID_RE.test(id)) throw new ManifestError(tr('integrations.manifest.badId', { id }));
  const version = String(pkg.version ?? '');
  if (!SEMVER_RE.test(version)) throw new ManifestError(tr('integrations.manifest.badVersion', { version }));
  const deps = obj(m.dependencies) && Array.isArray(m.dependencies.plugins) ? m.dependencies.plugins : [];
  for (const d of deps) if (typeof d !== 'string' || !PLUGIN_ID_RE.test(d) || d === id) throw new ManifestError(tr('integrations.manifest.badDep', { id: String(d) }));

  const real = fs.realpathSync(dir);
  const root = fs.existsSync(path.join(real, 'dist')) && fs.statSync(path.join(real, 'dist')).isDirectory() ? path.join(real, 'dist') : real;

  const skills: PluginManifest['skills'] = [];
  const skillsDir = path.join(root, 'skills');
  if (fs.existsSync(skillsDir)) {
    for (const e of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const f = path.join(skillsDir, e.name, 'SKILL.md');
      if (!fs.existsSync(f)) continue;
      if (!SKILL_RE.test(e.name)) throw new ManifestError(tr('integrations.manifest.badSkill', { name: e.name }));
      const meta = skillMeta(f);
      skills.push({ name: e.name, ...(meta.description ? { description: meta.description } : {}), dir: path.join(skillsDir, e.name) });
    }
  }

  const mcpFile = path.join(root, 'mcp', 'index.json');
  const mcp = fs.existsSync(mcpFile) ? parseMcp(readJson(mcpFile, 'mcp'), root) : undefined;

  const svcFile = path.join(root, 'service', 'index.json');
  const svcRaw = obj(m.service) && (m.service.command || m.service.script || m.service.pm2) ? m.service : fs.existsSync(svcFile) ? { ...readJson(svcFile, 'service'), ...(obj(m.service) && m.service.mode ? { mode: m.service.mode } : {}) } : undefined;
  if (obj(m.service) && !svcRaw) throw new ManifestError(tr('integrations.manifest.serviceMissing'));
  const service = svcRaw ? parseService(svcRaw, root) : undefined;

  const cmdFile = path.join(root, 'commands', 'index.json');
  const commands = fs.existsSync(cmdFile) ? parseCommands(readJson(cmdFile, 'commands')) : undefined;
  if (commands && !service?.port) throw new ManifestError(tr('integrations.manifest.commandsNeedPort'));

  return {
    id,
    packageName: String(pkg.name ?? id),
    version,
    ...(typeof m.displayName === 'string' ? { displayName: m.displayName.slice(0, 80) } : {}),
    ...(typeof pkg.description === 'string' ? { description: pkg.description.slice(0, 300) } : {}),
    dependencies: deps as string[],
    dir: real,
    root,
    skills,
    ...(mcp ? { mcp } : {}),
    ...(commands ? { commands } : {}),
    ...(service ? { service } : {}),
  };
}

/** Short capability list for listings. */
export function capabilities(m: PluginManifest): string[] {
  return [
    ...(m.skills.length ? [`skills(${m.skills.length})`] : []),
    ...(m.mcp ? ['mcp'] : []),
    ...(m.commands ? [`commands(${m.commands.commands.length})`] : []),
    ...(m.service ? [`service(${m.service.mode})`] : []),
  ];
}
