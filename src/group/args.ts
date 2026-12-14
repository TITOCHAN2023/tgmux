import { t } from '../i18n/index.js';
import type { GroupBackendKind, GroupCreationDefaults, PrivateReplyMode } from './types.js';

/** Parsed `/g` (and `/t`, `/tw`) arguments. */
export interface GroupArgs {
  /** First non-empty line after the options: the group / topic name (or the start of the task). */
  name: string;
  /** Everything left after removing the options (multi-line); the task when `autoStart`. */
  body: string;
  agents: string[];
  autoStart: boolean;
  dir?: string;
  branch?: string;
  backend?: GroupBackendKind;
  color?: string;
  /** Topic color / icon, or a title prefix. */
  tag?: string;
  /** name | off | image path (real groups) | emoji (topics). */
  avatar?: string;
  /** Pin a project card in the new space. */
  card?: boolean;
  /** /role profile applied to the bots of the new space. */
  roleProfile?: string;
}

type Key = 'agents' | 'start' | 'dir' | 'branch' | 'backend' | 'color' | 'tag' | 'avatar' | 'card' | 'roleProfile';

type Flag =
  | { kind: 'value'; key: Key; apply(bag: Bag, v: string): void }
  | { kind: 'switch'; key: Key; apply(bag: Bag): void };

interface Bag {
  agents: string[];
  autoStart: boolean;
  dir?: string;
  branch?: string;
  backend?: GroupBackendKind;
  color?: string;
  tag?: string;
  avatar?: string;
  card?: boolean;
  roleProfile?: string;
}

/** `--space` values: topic, group (request_chat picker), real (MTProto account). */
const SPACES: Record<string, GroupBackendKind> = { topic: 'topic', group: 'request_chat', request_chat: 'request_chat', picker: 'request_chat', real: 'mtproto', mtproto: 'mtproto' };

const FLAGS: Record<string, Flag> = {
  agents: {
    kind: 'value',
    key: 'agents',
    apply(bag, v) {
      const refs = v.split(',').map((x) => x.trim());
      if (refs.some((x) => !x)) throw new Error(t('automation.group.args.agentsComma'));
      bag.agents = refs;
    },
  },
  'no-agents': { kind: 'switch', key: 'agents', apply: (bag) => void (bag.agents = []) },
  start: { kind: 'switch', key: 'start', apply: (bag) => void (bag.autoStart = true) },
  'no-start': { kind: 'switch', key: 'start', apply: (bag) => void (bag.autoStart = false) },
  dir: { kind: 'value', key: 'dir', apply: (bag, v) => void (bag.dir = v) },
  branch: { kind: 'value', key: 'branch', apply: (bag, v) => void (bag.branch = v) },
  topic: { kind: 'switch', key: 'backend', apply: (bag) => void (bag.backend = 'topic') },
  real: { kind: 'switch', key: 'backend', apply: (bag) => void (bag.backend = 'mtproto') },
  color: { kind: 'value', key: 'color', apply: (bag, v) => void (bag.color = v) },
  space: {
    kind: 'value',
    key: 'backend',
    apply(bag, v) {
      const b = SPACES[v.toLowerCase()];
      if (!b) throw new Error(t('automation.group.args.badSpace'));
      bag.backend = b;
    },
  },
  tag: {
    kind: 'value',
    key: 'tag',
    apply(bag, v) {
      if (Array.from(v).length > 60) throw new Error(t('automation.group.args.tagLong'));
      bag.tag = v;
    },
  },
  'no-tag': { kind: 'switch', key: 'tag', apply: (bag) => void (bag.tag = undefined) },
  avatar: { kind: 'value', key: 'avatar', apply: (bag, v) => void (bag.avatar = v) },
  card: { kind: 'switch', key: 'card', apply: (bag) => void (bag.card = true) },
  'no-card': { kind: 'switch', key: 'card', apply: (bag) => void (bag.card = false) },
  'role-profile': {
    kind: 'value',
    key: 'roleProfile',
    apply(bag, v) {
      if (!PROFILE_RE.test(v)) throw new Error(t('automation.group.args.badProfile'));
      bag.roleProfile = v;
    },
  },
};

/** Same rule as src/roles/store.ts profile names. */
const PROFILE_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Parse `/g` arguments (botmux's contract):
 *  - options are read from the first non-empty line only; later lines are task text, verbatim;
 *  - `--flag value` and `--flag=value` (quotes allowed); missing values and duplicates are errors;
 *  - unknown `--xxx` stays in the name; a bare `--` ends the options (the rest is name / task).
 */
export function parseGroupArgs(raw: string, defaults: GroupCreationDefaults = {}): GroupArgs {
  const bag: Bag = {
    agents: [...(defaults.agents ?? [])],
    autoStart: defaults.autoStart === true,
    dir: defaults.dir,
    tag: defaults.tag,
    avatar: defaults.avatar,
    card: defaults.card,
    roleProfile: defaults.roleProfile,
  };
  const first = raw.search(/\S/);
  const nl = first < 0 ? -1 : raw.indexOf('\n', first);
  const line = nl < 0 ? raw : raw.slice(0, nl);
  const tail = nl < 0 ? '' : raw.slice(nl);

  const seen = new Set<Key>();
  const cut: [number, number][] = [];
  const scanner = /(^|\s)--([\w-]*)/g;
  const boundary = (ch: string) => ch === '' || /\s/.test(ch);
  let m: RegExpExecArray | null;
  while ((m = scanner.exec(line)) !== null) {
    const name = m[2];
    const start = m.index + m[1].length;
    const nameEnd = scanner.lastIndex;
    const next = line.charAt(nameEnd);
    if (name === '') {
      if (!boundary(next)) continue;
      cut.push([start, nameEnd]);
      break;
    }
    const f = FLAGS[name];
    if (!f || !(boundary(next) || next === '=')) continue;
    if (seen.has(f.key)) throw new Error(t('automation.group.args.duplicate', { name }));
    seen.add(f.key);
    if (f.kind === 'switch') {
      if (next === '=') throw new Error(t('automation.group.args.noValue', { name }));
      f.apply(bag);
      cut.push([start, nameEnd]);
      continue;
    }
    let rawValue: string;
    let end: number;
    if (next === '=') {
      rawValue = line.slice(nameEnd + 1).match(/^("[^"]*"|'[^']*'|\S*)/)?.[1] ?? '';
      end = nameEnd + 1 + rawValue.length;
    } else {
      const vm = line.slice(nameEnd).match(/^([ \t]+)("[^"]*"|'[^']*'|(?!--)\S+)/);
      if (!vm) throw new Error(t('automation.group.args.missingValue', { name }));
      rawValue = vm[2];
      end = nameEnd + vm[0].length;
    }
    if (!boundary(line.charAt(end))) throw new Error(t('automation.group.args.badValue', { name }));
    let value = rawValue;
    if (value.startsWith('"') || value.startsWith("'")) {
      if (value.length < 2 || value.at(-1) !== value[0]) throw new Error(t('automation.group.args.unclosedQuote', { name }));
      value = value.slice(1, -1);
    }
    if (!value.trim()) throw new Error(t('automation.group.args.missingValue', { name }));
    f.apply(bag, value.trim());
    cut.push([start, end]);
    scanner.lastIndex = end;
  }
  let body = '';
  let cursor = 0;
  for (const [s, e] of cut.sort((a, b) => a[0] - b[0])) {
    body += line.slice(cursor, s);
    cursor = e;
  }
  body += line.slice(cursor);
  // Only the options line is tidied; task lines stay verbatim.
  body = `${body.replace(/[ \t]{2,}/g, ' ').trim()}${tail}`.trim();
  const name = body.split(/\r?\n/).map((x) => x.trim()).find(Boolean) ?? '';
  return {
    name,
    body,
    agents: [...new Set(bag.agents.map((a) => a.trim()).filter(Boolean))],
    autoStart: bag.autoStart,
    ...(bag.dir ? { dir: bag.dir } : {}),
    ...(bag.branch ? { branch: bag.branch } : {}),
    ...(bag.backend ? { backend: bag.backend } : {}),
    ...(bag.color ? { color: bag.color } : {}),
    ...(bag.tag ? { tag: bag.tag } : {}),
    ...(bag.avatar && bag.avatar.toLowerCase() !== 'off' ? { avatar: bag.avatar } : {}),
    ...(bag.card ? { card: true } : {}),
    ...(bag.roleProfile ? { roleProfile: bag.roleProfile } : {}),
  };
}

/** Validate `bots[].groupCreation` from config.json. */
export function parseGroupCreationDefaults(v: unknown): GroupCreationDefaults {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error(t('automation.group.cfg.notObject'));
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!['agents', 'autoStart', 'dir', 'backend', 'privateReplyMode', 'tag', 'avatar', 'card', 'roleProfile'].includes(k)) throw new Error(t('automation.group.cfg.unknownField', { field: k }));
  }
  const out: GroupCreationDefaults = {};
  if (o.agents !== undefined) {
    if (!Array.isArray(o.agents) || o.agents.some((x) => typeof x !== 'string' || !x.trim())) throw new Error(t('automation.group.cfg.agents'));
    out.agents = [...new Set((o.agents as string[]).map((x) => x.trim()))];
  }
  if (o.autoStart !== undefined) {
    if (typeof o.autoStart !== 'boolean') throw new Error(t('automation.group.cfg.autoStart'));
    out.autoStart = o.autoStart;
  }
  if (o.dir !== undefined) {
    if (typeof o.dir !== 'string' || !o.dir.trim()) throw new Error(t('automation.group.cfg.dir'));
    out.dir = o.dir.trim();
  }
  if (o.backend !== undefined) {
    if (!['topic', 'request_chat', 'mtproto', 'auto'].includes(o.backend as string)) throw new Error(t('automation.group.cfg.backend'));
    out.backend = o.backend as GroupCreationDefaults['backend'];
  }
  for (const k of ['tag', 'avatar', 'roleProfile'] as const) {
    if (o[k] === undefined) continue;
    if (typeof o[k] !== 'string' || !(o[k] as string).trim()) throw new Error(t('automation.group.cfg.string', { field: k }));
    out[k] = (o[k] as string).trim();
  }
  if (out.roleProfile && !PROFILE_RE.test(out.roleProfile)) throw new Error(t('automation.group.args.badProfile'));
  if (o.card !== undefined) {
    if (typeof o.card !== 'boolean') throw new Error(t('automation.group.cfg.card'));
    out.card = o.card;
  }
  if (o.privateReplyMode !== undefined) {
    if (!isReplyMode(o.privateReplyMode)) throw new Error(t('automation.group.cfg.replyMode'));
    out.privateReplyMode = o.privateReplyMode;
  }
  return out;
}

export function isReplyMode(v: unknown): v is PrivateReplyMode {
  return v === 'chat' || v === 'topic' || v === 'group';
}

/** Telegram's allowed forum topic icon colors. */
export const TOPIC_COLORS: Record<string, number> = {
  blue: 0x6fb9f0,
  yellow: 0xffd67e,
  purple: 0xcb86db,
  green: 0x8eee98,
  pink: 0xff93b2,
  red: 0xfb6f5f,
};
const COLOR_VALUES = Object.values(TOPIC_COLORS);

/** The color a `--tag` names (blue, #6fb9f0, ...), or undefined when the tag is not a color. */
export function tagColor(tag: string | undefined): number | undefined {
  if (!tag) return undefined;
  const s = tag.trim().toLowerCase();
  if (TOPIC_COLORS[s] !== undefined) return TOPIC_COLORS[s];
  const n = Number(s.startsWith('#') ? `0x${s.slice(1)}` : NaN);
  return COLOR_VALUES.includes(n) ? n : undefined;
}

/** Leading emoji test (a tag / avatar that is an emoji maps to a topic icon). */
export function isEmoji(s: string | undefined): boolean {
  return !!s && /^\p{Extended_Pictographic}/u.test(s.trim()) && Array.from(s.trim()).length <= 4;
}

/**
 * Title prefix of a tag: "[tag] ", or "🔥 " for an emoji. Topics (`colorIsIcon`) take a color tag as
 * the icon color instead, so it is no prefix there.
 */
export function tagPrefix(tag: string | undefined, colorIsIcon = true): string {
  if (!tag || (colorIsIcon && tagColor(tag) !== undefined)) return '';
  return isEmoji(tag) ? `${tag.trim()} ` : `[${tag.trim()}] `;
}

/** Resolve a color option (name, number, "auto") to one of Telegram's values; `seed` picks the auto color. */
export function topicColor(v: number | string | undefined, seed: number): number {
  if (typeof v === 'number') {
    if (!COLOR_VALUES.includes(v)) throw new Error(t('automation.group.args.badColor', { colors: Object.keys(TOPIC_COLORS).join(t('automation.group.listSep')) }));
    return v;
  }
  const s = (v ?? 'auto').trim().toLowerCase();
  if (!s || s === 'auto') return COLOR_VALUES[Math.abs(seed) % COLOR_VALUES.length];
  if (TOPIC_COLORS[s] !== undefined) return TOPIC_COLORS[s];
  const n = Number(s.startsWith('#') ? `0x${s.slice(1)}` : s);
  if (COLOR_VALUES.includes(n)) return n;
  throw new Error(t('automation.group.args.badColorAuto', { colors: Object.keys(TOPIC_COLORS).join(t('automation.group.listSep')) }));
}
