import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writePrivateFileAtomic } from '../secure-fs.js';

/**
 * Custom skills (botmux: skill-cli.md): a skill is a directory with a SKILL.md. `tgmux skills add`
 * copies it into each CLI's user skill directory so every session (tgmux-started or not) sees it:
 *   claude → ~/.claude/skills/<name>/   codex → ~/.codex/skills/<name>/   agents → ~/.agents/skills/<name>/
 * Installs are tracked in $TGMUX_HOME/skills.json (source, targets) for `update` and `rm`.
 */

export const SKILL_TARGETS = ['claude', 'codex', 'agents'] as const;
export type SkillTarget = (typeof SKILL_TARGETS)[number];

export interface SkillRec {
  name: string;
  source: string;
  targets: SkillTarget[];
  description?: string;
  installedAt: string;
  updatedAt?: string;
  /** false = removed from the CLIs' skill dirs, kept under $TGMUX_HOME/skills-disabled/. */
  enabled?: boolean;
}

export function targetDir(t: SkillTarget, home = os.homedir()): string {
  return t === 'claude' ? path.join(home, '.claude', 'skills') : t === 'codex' ? path.join(home, '.codex', 'skills') : path.join(home, '.agents', 'skills');
}

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/** name / description from SKILL.md front matter. */
export function readSkillMeta(dir: string): { name?: string; description?: string } {
  const f = path.join(dir, 'SKILL.md');
  if (!fs.existsSync(f)) throw new Error(`${dir} has no SKILL.md`);
  const t = fs.readFileSync(f, 'utf8');
  const fm = /^---\n([\s\S]*?)\n---/.exec(t)?.[1] ?? '';
  const get = (k: string) => new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(fm)?.[1]?.trim().replace(/^["']|["']$/g, '');
  return { name: get('name'), description: get('description') };
}

function copyDir(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === '.git') continue;
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isSymbolicLink()) continue; // never follow links out of the skill
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

const isGit = (src: string) => /^(https?:\/\/|git@|ssh:\/\/)/.test(src) || src.endsWith('.git');

export class SkillManager {
  private file: string;
  private parked: string;

  constructor(
    home: string,
    private userHome = os.homedir(),
    private git: (args: string[]) => void = (args) => void execFileSync('git', args, { stdio: 'ignore', timeout: 120_000 }),
  ) {
    this.file = path.join(home, 'skills.json');
    this.parked = path.join(home, 'skills-disabled');
  }

  /** Disable (move out of every CLI's skill dir) or enable (copy back) an installed skill. */
  toggle(name: string, enabled: boolean): SkillRec {
    const skills = this.list();
    const rec = skills.find((s) => s.name === name);
    if (!rec) throw new Error(`no skill named ${name}`);
    if ((rec.enabled !== false) === enabled) return rec;
    const park = path.join(this.parked, name);
    if (!enabled) {
      const live = rec.targets.map((t) => path.join(targetDir(t, this.userHome), name)).find((d) => fs.existsSync(path.join(d, 'SKILL.md')));
      if (!live) throw new Error(`${name}: installed copy not found`);
      fs.rmSync(park, { recursive: true, force: true });
      copyDir(live, park);
      for (const t of rec.targets) fs.rmSync(path.join(targetDir(t, this.userHome), name), { recursive: true, force: true });
    } else {
      if (!fs.existsSync(park)) throw new Error(`${name}: parked copy not found; reinstall it`);
      for (const t of rec.targets) copyDir(park, path.join(targetDir(t, this.userHome), name));
      fs.rmSync(park, { recursive: true, force: true });
    }
    rec.enabled = enabled;
    this.save(skills);
    return rec;
  }

  list(): SkillRec[] {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8')).skills ?? [];
    } catch {
      return [];
    }
  }

  private save(skills: SkillRec[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    // Atomic: list() reads a torn file as "no skills", and the next save would wipe the registry.
    writePrivateFileAtomic(this.file, JSON.stringify({ skills }, null, 2) + '\n');
  }

  /** Install from a directory or a git URL (`#subdir` picks a directory inside the repository). */
  add(source: string, o: { targets?: SkillTarget[]; name?: string; force?: boolean } = {}): SkillRec {
    const targets = o.targets?.length ? o.targets : (['claude'] as SkillTarget[]);
    let dir = source;
    let tmp: string | undefined;
    try {
      if (isGit(source)) {
        const [url, sub] = source.split('#');
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-skill-'));
        this.git(['clone', '--depth', '1', url, tmp]);
        dir = sub ? path.join(tmp, sub) : tmp;
      } else dir = path.resolve(source.replace(/^~(?=\/|$)/, os.homedir()));
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`not a directory: ${dir}`);
      const meta = readSkillMeta(dir);
      const name = o.name ?? meta.name ?? path.basename(dir);
      if (!NAME_RE.test(name)) throw new Error(`bad skill name: ${name}`);
      const skills = this.list();
      const prev = skills.find((s) => s.name === name);
      for (const t of targets) {
        const dest = path.join(targetDir(t, this.userHome), name);
        if (fs.existsSync(dest) && !prev && !o.force) throw new Error(`${dest} already exists (not installed by tgmux); use --force to replace it`);
        fs.rmSync(dest, { recursive: true, force: true });
        copyDir(dir, dest);
      }
      const now = new Date().toISOString();
      const rec: SkillRec = { name, source: isGit(source) ? source : dir, targets: [...new Set([...(prev?.targets ?? []), ...targets])], description: meta.description, installedAt: prev?.installedAt ?? now, ...(prev ? { updatedAt: now } : {}) };
      this.save([...skills.filter((s) => s.name !== name), rec]);
      return rec;
    } finally {
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  update(name: string): SkillRec {
    const rec = this.list().find((s) => s.name === name);
    if (!rec) throw new Error(`no skill named ${name}`);
    if (rec.enabled === false) throw new Error(`${name} is disabled; enable it first`);
    return this.add(rec.source, { targets: rec.targets, name });
  }

  remove(name: string): boolean {
    const skills = this.list();
    const rec = skills.find((s) => s.name === name);
    if (!rec) return false;
    for (const t of rec.targets) fs.rmSync(path.join(targetDir(t, this.userHome), name), { recursive: true, force: true });
    fs.rmSync(path.join(this.parked, name), { recursive: true, force: true });
    this.save(skills.filter((s) => s.name !== name));
    return true;
  }

  /** SKILL.md text of an installed skill. */
  show(name: string): string {
    const rec = this.list().find((s) => s.name === name);
    if (!rec) throw new Error(`no skill named ${name}`);
    return fs.readFileSync(path.join(targetDir(rec.targets[0], this.userHome), name, 'SKILL.md'), 'utf8');
  }
}
