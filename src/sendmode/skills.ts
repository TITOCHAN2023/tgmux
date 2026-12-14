/**
 * tgmux's built-in skills (botmux src/skills/definitions.ts, rewritten for Telegram).
 *
 * Claude Code loads them as a plugin passed per process with `--plugin-dir` (botmux CLAUDE_PLUGIN_DIR):
 * nothing is written to ~/.claude, so a standalone `claude` never sees them. Other CLIs read the
 * same text with `tgmux skill show <name>` (botmux `botmux skill show`), pointed to by the routing block.
 */
import fs from 'node:fs';
import path from 'node:path';
import { currentLocale, type Locale, t } from '../i18n/index.js';
import { SENTINEL } from './prompts.js';

export interface Skill {
  name: string;
  description: string;
  body: string;
}

type SkillId = 'send' | 'history' | 'schedule' | 'bots';

/** A skill whose description and body are read in the current locale (or a pinned one). */
function skill(id: SkillId, locale?: Locale): Skill {
  return {
    name: `tgmux-${id}`,
    get description() {
      return t(`prompts.skills.${id}.description`, undefined, locale);
    },
    get body() {
      return t(`prompts.skills.${id}.body`, { sentinel: SENTINEL }, locale);
    },
  };
}

const IDS: SkillId[] = ['send', 'history', 'schedule', 'bots'];

/** The built-in skills; description / body follow the locale in effect when they are read. */
export const SKILLS: Skill[] = IDS.map((id) => skill(id));

/** The built-in skills pinned to one locale. */
export function skillsFor(locale: Locale): Skill[] {
  return IDS.map((id) => skill(id, locale));
}

export function skillByName(name: string): Skill | undefined {
  return SKILLS.find((s) => s.name === name || s.name === `tgmux-${name}`);
}

// ---- integrations (src/skills/prompts.ts): dashboard / `tgmux prompt` overrides of a skill body
let bodyOverride: (name: string) => string | undefined = () => undefined;
export function setSkillBodyOverride(fn: (name: string) => string | undefined): void {
  bodyOverride = fn;
}

export function skillMarkdown(s: Skill): string {
  return `---\nname: ${s.name}\ndescription: ${JSON.stringify(s.description)}\n---\n\n${bodyOverride(s.name) ?? s.body}`;
}

export const PLUGIN_NAME = 'tgmux';

function writeIfChanged(file: string, content: string): void {
  try {
    if (fs.readFileSync(file, 'utf8') === content) return;
  } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Write the Claude Code plugin (shared by all sessions of this TGMUX_HOME and locale):
 *   <dir>/.claude-plugin/plugin.json
 *   <dir>/skills/<name>/SKILL.md
 * The skills are written in `locale` (default: the current one); zh-TW uses `dir` itself, other
 * locales a sibling `<dir>.<locale>` so chats in different languages never share SKILL.md files.
 * Only tgmux's own directory is touched; returns the dir for `--plugin-dir`.
 */
export function ensureClaudePlugin(dir: string, locale: Locale = currentLocale()): string {
  const out = locale === 'zh-TW' ? dir : `${dir}.${locale}`;
  const skills = skillsFor(locale);
  writeIfChanged(
    path.join(out, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: PLUGIN_NAME, version: '1.0.0', description: 'tgmux built-in skills (Telegram bridge)' }, null, 2) + '\n',
  );
  for (const s of skills) writeIfChanged(path.join(out, 'skills', s.name, 'SKILL.md'), skillMarkdown(s));
  // Drop skills a newer tgmux no longer ships.
  const skillsDir = path.join(out, 'skills');
  for (const name of fs.readdirSync(skillsDir)) {
    if (!skills.some((s) => s.name === name)) fs.rmSync(path.join(skillsDir, name), { recursive: true, force: true });
  }
  return out;
}
