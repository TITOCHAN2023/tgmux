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
}

type Key = 'agents' | 'start' | 'dir' | 'branch' | 'backend' | 'color';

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
}

const FLAGS: Record<string, Flag> = {
  agents: {
    kind: 'value',
    key: 'agents',
    apply(bag, v) {
      const refs = v.split(',').map((x) => x.trim());
      if (refs.some((x) => !x)) throw new Error('--agents 要用逗號分隔 bot 名稱（例如 --agents codex,review）');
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
};

/**
 * Parse `/g` arguments (botmux's contract):
 *  - options are read from the first non-empty line only; later lines are task text, verbatim;
 *  - `--flag value` and `--flag=value` (quotes allowed); missing values and duplicates are errors;
 *  - unknown `--xxx` stays in the name; a bare `--` ends the options (the rest is name / task).
 */
export function parseGroupArgs(raw: string, defaults: GroupCreationDefaults = {}): GroupArgs {
  const bag: Bag = { agents: [...(defaults.agents ?? [])], autoStart: defaults.autoStart === true, dir: defaults.dir };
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
    if (seen.has(f.key)) throw new Error(`選項重複：--${name}`);
    seen.add(f.key);
    if (f.kind === 'switch') {
      if (next === '=') throw new Error(`--${name} 不需要值`);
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
      if (!vm) throw new Error(`--${name} 缺少值`);
      rawValue = vm[2];
      end = nameEnd + vm[0].length;
    }
    if (!boundary(line.charAt(end))) throw new Error(`--${name} 的值格式不對`);
    let value = rawValue;
    if (value.startsWith('"') || value.startsWith("'")) {
      if (value.length < 2 || value.at(-1) !== value[0]) throw new Error(`--${name} 的引號沒有關閉`);
      value = value.slice(1, -1);
    }
    if (!value.trim()) throw new Error(`--${name} 缺少值`);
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
  };
}

/** Validate `bots[].groupCreation` from config.json. */
export function parseGroupCreationDefaults(v: unknown): GroupCreationDefaults {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error('groupCreation 必須是物件');
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!['agents', 'autoStart', 'dir', 'backend', 'privateReplyMode'].includes(k)) throw new Error(`groupCreation 不認得的欄位：${k}`);
  }
  const out: GroupCreationDefaults = {};
  if (o.agents !== undefined) {
    if (!Array.isArray(o.agents) || o.agents.some((x) => typeof x !== 'string' || !x.trim())) throw new Error('groupCreation.agents 必須是 bot 名稱陣列');
    out.agents = [...new Set((o.agents as string[]).map((x) => x.trim()))];
  }
  if (o.autoStart !== undefined) {
    if (typeof o.autoStart !== 'boolean') throw new Error('groupCreation.autoStart 必須是 true 或 false');
    out.autoStart = o.autoStart;
  }
  if (o.dir !== undefined) {
    if (typeof o.dir !== 'string' || !o.dir.trim()) throw new Error('groupCreation.dir 必須是路徑');
    out.dir = o.dir.trim();
  }
  if (o.backend !== undefined) {
    if (!['topic', 'mtproto', 'auto'].includes(o.backend as string)) throw new Error('groupCreation.backend 必須是 topic、mtproto 或 auto');
    out.backend = o.backend as GroupCreationDefaults['backend'];
  }
  if (o.privateReplyMode !== undefined) {
    if (!isReplyMode(o.privateReplyMode)) throw new Error('groupCreation.privateReplyMode 必須是 chat、topic 或 group');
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

/** Resolve a color option (name, number, "auto") to one of Telegram's values; `seed` picks the auto color. */
export function topicColor(v: number | string | undefined, seed: number): number {
  if (typeof v === 'number') {
    if (!COLOR_VALUES.includes(v)) throw new Error(`話題顏色只能是 ${Object.keys(TOPIC_COLORS).join('、')}`);
    return v;
  }
  const s = (v ?? 'auto').trim().toLowerCase();
  if (!s || s === 'auto') return COLOR_VALUES[Math.abs(seed) % COLOR_VALUES.length];
  if (TOPIC_COLORS[s] !== undefined) return TOPIC_COLORS[s];
  const n = Number(s.startsWith('#') ? `0x${s.slice(1)}` : s);
  if (COLOR_VALUES.includes(n)) return n;
  throw new Error(`話題顏色只能是 ${Object.keys(TOPIC_COLORS).join('、')} 或 auto`);
}
