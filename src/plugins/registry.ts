/**
 * Installed plugins and where they are enabled ($TGMUX_HOME/plugins/registry.json).
 *
 *   plugins/installed/<id>/   the package (a copy, or a symlink for `--link`)
 *   plugins/home/<id>/        the plugin's private dir: logs, config.json (removed with the plugin)
 *   plugins/cc/<id>/          generated Claude Code plugin dir (skills) for --plugin-dir
 *
 * Scopes (botmux): enabled for every bot (`enabled`), and/or for listed bots (`bots`); a session
 * gets the union for its bot. Dependencies must be enabled in the same scope.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { audit } from '../audit.js';
import { writePrivateFileAtomic } from '../secure-fs.js';
import { ManifestError, PLUGIN_ID_RE, readManifest, type PluginManifest } from './manifest.js';
import { t as tr } from '../i18n/index.js';

export interface PluginRec {
  id: string;
  packageName: string;
  version: string;
  /** What was installed: a path, a tarball, or an npm spec. */
  source: string;
  linked?: boolean;
  installedAt: number;
  updatedAt?: number;
  /** Machine default: every bot. */
  enabled: boolean;
  /** Extra per-bot scopes. */
  bots: string[];
}

interface RegistryFile {
  v: 1;
  plugins: Record<string, PluginRec>;
}

export class PluginError extends Error {}

/** Copy a tree, never following symlinks (they are skipped) and skipping VCS / dependency dirs at the top. */
function copyTree(src: string, dest: string, top = true): void {
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (top && (e.name === '.git' || e.name === 'node_modules')) continue;
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) copyTree(s, d, false);
    else if (e.isFile()) {
      fs.copyFileSync(s, d);
      fs.chmodSync(d, fs.statSync(s).mode & 0o755);
    }
  }
}

export class PluginRegistry {
  readonly dir: string;
  private file: string;
  private cache?: { mtime: number; data: RegistryFile };
  private manifests = new Map<string, { stamp: string; m: PluginManifest }>();

  constructor(home: string) {
    this.dir = path.join(home, 'plugins');
    this.file = path.join(this.dir, 'registry.json');
  }

  installedDir(id: string): string {
    return path.join(this.dir, 'installed', id);
  }

  homeDir(id: string): string {
    return path.join(this.dir, 'home', id);
  }

  private read(): RegistryFile {
    let mtime = 0;
    try {
      mtime = fs.statSync(this.file).mtimeMs;
    } catch {
      return { v: 1, plugins: {} };
    }
    if (this.cache && this.cache.mtime === mtime) return structuredClone(this.cache.data);
    let data: RegistryFile = { v: 1, plugins: {} };
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && typeof raw.plugins === 'object') data = { v: 1, plugins: raw.plugins };
    } catch {}
    for (const [id, r] of Object.entries(data.plugins)) {
      if (!PLUGIN_ID_RE.test(id) || !r || r.id !== id) delete data.plugins[id];
      else r.bots = Array.isArray(r.bots) ? r.bots.filter((b) => typeof b === 'string') : [];
    }
    this.cache = { mtime, data };
    return structuredClone(data);
  }

  private write(data: RegistryFile): void {
    writePrivateFileAtomic(this.file, JSON.stringify(data, null, 2) + '\n');
    this.cache = undefined;
  }

  list(): PluginRec[] {
    return Object.values(this.read().plugins).sort((a, b) => a.id.localeCompare(b.id));
  }

  get(id: string): PluginRec | undefined {
    return this.read().plugins[id];
  }

  /** The installed plugin's manifest (cached by package.json mtime); undefined when unreadable. */
  manifest(id: string): PluginManifest | undefined {
    const dir = this.installedDir(id);
    let stamp: string;
    try {
      const st = fs.statSync(path.join(dir, 'package.json'));
      stamp = `${st.mtimeMs}:${st.size}:${this.get(id)?.updatedAt ?? ''}`;
    } catch {
      return undefined;
    }
    const hit = this.manifests.get(id);
    if (hit && hit.stamp === stamp) return hit.m;
    try {
      const m = readManifest(dir);
      this.manifests.set(id, { stamp, m });
      return m;
    } catch {
      return undefined;
    }
  }

  /** Plugins enabled for a bot (machine default ∪ per bot), with their dependencies satisfied. */
  effective(bot: string): PluginManifest[] {
    const on = this.list().filter((r) => r.enabled || r.bots.includes(bot));
    const ids = new Set(on.map((r) => r.id));
    const out: PluginManifest[] = [];
    for (const r of on) {
      const m = this.manifest(r.id);
      if (!m) continue;
      if (m.dependencies.some((d) => !ids.has(d))) continue;
      out.push(m);
    }
    return out;
  }

  /** Enabled anywhere (machine default or some bot). */
  enabledAnywhere(): PluginManifest[] {
    return this.list()
      .filter((r) => r.enabled || r.bots.length)
      .map((r) => this.manifest(r.id))
      .filter((m): m is PluginManifest => !!m);
  }

  // ------------------------------------------------------------ install / remove

  /**
   * Install from a local directory (`link`: symlink it, for development), a .tgz / file: tarball, or
   * an npm spec (`npm pack --ignore-scripts`). Nothing from the package runs; the service is not started.
   * `running(id)` refuses to replace a plugin whose service is up.
   */
  install(source: string, o: { link?: boolean; running?: (id: string) => boolean } = {}): PluginRec {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-plugin-'));
    try {
      let pkgDir: string;
      const file = source.startsWith('file:') ? source.slice(5) : source;
      const local = path.resolve(file.replace(/^~(?=\/)/, os.homedir()));
      if (fs.existsSync(local) && fs.statSync(local).isDirectory()) pkgDir = local;
      else if (fs.existsSync(local) && /\.(tgz|tar\.gz)$/.test(local)) pkgDir = this.extract(local, tmp);
      else if (o.link) throw new PluginError(tr('integrations.plugin.linkLocal'));
      else if (/^[@a-z0-9][\w@./-]*$/i.test(source)) {
        // npm registry spec: fetch the tarball only, without lifecycle scripts.
        let out: string;
        try {
          out = execFileSync('npm', ['pack', source, '--ignore-scripts', '--json', '--pack-destination', tmp], { encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e: any) {
          throw new PluginError(tr('integrations.plugin.packFailed', { source, error: String(e?.stderr || e?.message || e).trim().split('\n').slice(-3).join(' ') }));
        }
        const name = JSON.parse(out)?.[0]?.filename;
        if (!name) throw new PluginError(tr('integrations.plugin.packNoTarball', { source }));
        pkgDir = this.extract(path.join(tmp, path.basename(name)), tmp);
      } else throw new PluginError(tr('integrations.plugin.sourceNotFound', { source }));

      let m: PluginManifest;
      try {
        m = readManifest(pkgDir);
      } catch (e: any) {
        throw new PluginError(e instanceof ManifestError ? tr('integrations.plugin.badManifest', { error: e.message }) : e?.message || String(e));
      }
      if (o.running?.(m.id)) throw new PluginError(tr('integrations.plugin.serviceRunning', { id: m.id }));

      const dest = this.installedDir(m.id);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      const staged = `${dest}.${crypto.randomBytes(4).toString('hex')}.new`;
      if (o.link) fs.symlinkSync(m.dir, staged, 'dir');
      else {
        fs.mkdirSync(staged, { mode: 0o700 });
        fs.copyFileSync(path.join(pkgDir, 'package.json'), path.join(staged, 'package.json'));
        if (m.root !== m.dir) copyTree(m.root, path.join(staged, 'dist'));
        else copyTree(pkgDir, staged);
        readManifest(staged); // the copy must still be complete (e.g. no entry was a symlink)
      }
      const old = `${dest}.${crypto.randomBytes(4).toString('hex')}.old`;
      const existed = fs.existsSync(dest) || isLink(dest);
      if (existed) fs.renameSync(dest, old);
      fs.renameSync(staged, dest);
      if (existed) fs.rmSync(old, { recursive: true, force: true });
      fs.mkdirSync(this.homeDir(m.id), { recursive: true, mode: 0o700 });

      const data = this.read();
      const prev = data.plugins[m.id];
      const now = Date.now();
      const rec: PluginRec = {
        id: m.id,
        packageName: m.packageName,
        version: m.version,
        source,
        ...(o.link ? { linked: true } : {}),
        installedAt: prev?.installedAt ?? now,
        ...(prev ? { updatedAt: now } : {}),
        enabled: prev?.enabled ?? false,
        bots: prev?.bots ?? [],
      };
      data.plugins[m.id] = rec;
      this.write(data);
      this.manifests.delete(m.id);
      audit('plugin.install', { id: m.id, version: m.version, linked: !!o.link });
      return rec;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  private extract(tgz: string, tmp: string): string {
    const out = path.join(tmp, 'x');
    fs.mkdirSync(out);
    try {
      execFileSync('tar', ['-xzf', tgz, '-C', out, '--no-same-owner', '--no-same-permissions'], { stdio: 'ignore', timeout: 60_000 });
    } catch {
      throw new PluginError(tr('integrations.plugin.untar', { file: path.basename(tgz) }));
    }
    // npm tarballs put everything under package/.
    if (fs.existsSync(path.join(out, 'package', 'package.json'))) return path.join(out, 'package');
    if (fs.existsSync(path.join(out, 'package.json'))) return out;
    throw new PluginError(tr('integrations.plugin.noPackageJson', { file: path.basename(tgz) }));
  }

  /** Uninstall: every scope must be off, nothing enabled may depend on it, and its service must be stopped. */
  remove(id: string, o: { running?: (id: string) => boolean } = {}): void {
    const data = this.read();
    const rec = data.plugins[id];
    if (!rec) throw new PluginError(tr('integrations.plugin.notInstalled', { id }));
    if (o.running?.(id)) throw new PluginError(tr('integrations.plugin.serviceRunning', { id }));
    const users = this.dependents(id, data);
    if (users.length) throw new PluginError(tr('integrations.plugin.dependents', { id, users: users.join(', ') }));
    delete data.plugins[id];
    this.write(data);
    fs.rmSync(this.installedDir(id), { recursive: true, force: true });
    fs.rmSync(this.homeDir(id), { recursive: true, force: true });
    fs.rmSync(path.join(this.dir, 'cc', id), { recursive: true, force: true });
    this.manifests.delete(id);
    audit('plugin.remove', { id });
  }

  private dependents(id: string, data: RegistryFile, scope?: { bot?: string }): string[] {
    const out: string[] = [];
    for (const r of Object.values(data.plugins)) {
      if (r.id === id) continue;
      const on = scope === undefined ? r.enabled || r.bots.length > 0 : scope.bot ? r.bots.includes(scope.bot) || r.enabled : r.enabled;
      if (!on) continue;
      if (this.manifest(r.id)?.dependencies.includes(id)) out.push(r.id);
    }
    return out;
  }

  // ------------------------------------------------------------ enable / disable

  /** `bot` undefined = machine default; 'all' = each of `allBots`. */
  setEnabled(id: string, on: boolean, bot: string | undefined, allBots: string[]): PluginRec {
    const data = this.read();
    const rec = data.plugins[id];
    if (!rec) throw new PluginError(tr('integrations.plugin.notInstalled', { id }));
    const m = this.manifest(id);
    if (!m) throw new PluginError(tr('integrations.plugin.corrupt', { id }));
    const bots = bot === 'all' ? allBots : bot ? [bot] : [];
    if (bot && bot !== 'all' && !allBots.includes(bot)) throw new PluginError(tr('integrations.plugin.noBot', { bot }));
    if (on) {
      for (const d of m.dependencies) {
        const dr = data.plugins[d];
        if (!dr) throw new PluginError(tr('integrations.plugin.depMissing', { id, dep: d }));
        const ok = bot ? dr.enabled || bots.every((b) => dr.bots.includes(b)) : dr.enabled;
        if (!ok) throw new PluginError(tr('integrations.plugin.depScope', { id, dep: d }));
      }
      if (bot) {
        if (rec.enabled) throw new PluginError(tr('integrations.plugin.enabledAll', { id }));
        rec.bots = [...new Set([...rec.bots, ...bots])];
      } else rec.enabled = true;
    } else {
      const users = bot ? bots.flatMap((b) => this.dependents(id, data, { bot: b })) : this.dependents(id, data, {});
      if (users.length) throw new PluginError(tr('integrations.plugin.dependents', { id, users: [...new Set(users)].join(', ') }));
      if (bot) rec.bots = rec.bots.filter((b) => !bots.includes(b));
      else rec.enabled = false;
    }
    this.write(data);
    audit(on ? 'plugin.enable' : 'plugin.disable', { id, scope: bot ?? 'machine' });
    return rec;
  }

  /** Private config of a plugin (plugins/home/<id>/config.json). */
  config(id: string): Record<string, unknown> {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(this.homeDir(id), 'config.json'), 'utf8'));
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  }
}

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
