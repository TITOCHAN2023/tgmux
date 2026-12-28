/**
 * tgmux: the few TOML forms codex-family-trust.ts looks at (botmux uses the smol-toml package): string values in
 * `[projects."<path>"]`, `[profiles.<name>.projects."<path>"]` and the top level, dotted or inline-table spellings.
 * Anything else is skipped; a header or a string it cannot read throws, which the caller treats as "leave it to the CLI".
 */
type Table = Record<string, unknown>;

const KEY = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*/y;

function keyPath(src: string, at: number): { path: string[]; end: number } | undefined {
  const path: string[] = [];
  for (let i = at; ; i++) {
    KEY.lastIndex = i;
    const m = KEY.exec(src);
    if (!m) return undefined;
    path.push(m[1] !== undefined ? (JSON.parse(`"${m[1]}"`) as string) : (m[2] ?? m[3]!));
    i = KEY.lastIndex;
    if (src[i] !== '.') return { path, end: i };
  }
}

function put(root: Table, path: string[], value: unknown): void {
  let t = root;
  for (const k of path.slice(0, -1)) {
    const next = Object.hasOwn(t, k) ? t[k] : undefined;
    if (next && typeof next === 'object') t = next as Table;
    else {
      const fresh: Table = Object.create(null) as Table;
      t[k] = fresh;
      t = fresh;
    }
  }
  const last = path[path.length - 1]!;
  if (value !== undefined || !Object.hasOwn(t, last)) t[last] = value;
}

/** One value at `at`: a string, an inline table, or undefined for everything else. */
function value(src: string, at: number): { value: unknown; end: number } {
  while (src[at] === ' ' || src[at] === '\t') at++;
  if (src[at] === '"' && !src.startsWith('"""', at)) {
    const m = /"((?:[^"\\]|\\.)*)"/y;
    m.lastIndex = at;
    const r = m.exec(src);
    if (!r) throw new Error('unterminated string');
    return { value: JSON.parse(`"${r[1]}"`), end: m.lastIndex };
  }
  if (src[at] === "'" && !src.startsWith("'''", at)) {
    const end = src.indexOf("'", at + 1);
    if (end < 0) throw new Error('unterminated string');
    return { value: src.slice(at + 1, end), end: end + 1 };
  }
  if (src[at] === '{') {
    const t: Table = Object.create(null) as Table;
    let i = at + 1;
    for (;;) {
      while (/[\s,]/.test(src[i] ?? '')) i++;
      if (src[i] === '}') return { value: t, end: i + 1 };
      const k = keyPath(src, i);
      if (!k || src[k.end] !== '=') throw new Error('bad inline table');
      const v = value(src, k.end + 1);
      put(t, k.path, v.value);
      i = v.end;
    }
  }
  const m = /[^,}\n#]*/y;
  m.lastIndex = at;
  m.exec(src);
  return { value: undefined, end: m.lastIndex };
}

export function parseTrustToml(text: string): Table {
  const root: Table = Object.create(null) as Table;
  let base: string[] = [];
  let fence: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    if (fence) {
      if (raw.includes(fence)) fence = undefined;
      continue;
    }
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[[')) {
      base = ['\0array'];
      continue;
    }
    if (line.startsWith('[')) {
      const k = keyPath(line, 1);
      if (!k || line[k.end] !== ']') throw new Error('bad table header');
      base = k.path;
      continue;
    }
    const k = keyPath(line, 0);
    if (!k || line[k.end] !== '=') continue; // inside a multi-line array
    const rest = line.slice(k.end + 1).trim();
    const open = /^("""|''')/.exec(rest)?.[1];
    if (open) {
      if (!rest.slice(3).includes(open)) fence = open;
      continue;
    }
    put(root, [...base, ...k.path], value(line, k.end + 1).value);
  }
  return root;
}
