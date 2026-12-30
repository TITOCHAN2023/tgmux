/** Masks secrets in what the dashboard shows: config values, command lines, webhook addresses. */
export const MASK = '••••••';
const WORDS = 'token|secret|passw|api[-_]?key|access[-_]?key|credential|cookie|auth|private';
const SECRET_KEY_RE = new RegExp(`(${WORDS})`, 'i');
const NAME = `[\\w.-]*(?:${WORDS})[\\w.-]*`;
const VALUE = `"[^"]*"|'[^']*'|[^\\s&"',;}]+`;
const BEARER = /\b(bearer|basic)\s+[^\s"']+/gi;
/** NAME=value, --name=value, ?name=value, "Name": value */
const ASSIGNED = new RegExp(`(${NAME}["']?\\s?[=:]\\s?)(${VALUE})`, 'gi');
/** --name value */
const FLAGGED = new RegExp(`((?:^|\\s)--?${NAME}\\s+)(${VALUE})`, 'gi');
/** https://user:password@host */
const USERINFO = /(\/\/[^\s/:@]*:)[^\s/@]+@/g;

/** One string: a shell command, an URL. */
export function redactText(s: string): string {
  return s.replace(USERINFO, `$1${MASK}@`).replace(BEARER, `$1 ${MASK}`).replace(ASSIGNED, `$1${MASK}`).replace(FLAGGED, `$1${MASK}`);
}

/** A command line: --api-key X, --token=X, API_KEY=X. */
export function redactArgs(argv: string[]): string[] {
  return argv.map((x, i) => {
    const set = /^(-{0,2}[\w.-]+)=/.exec(x);
    if (set && SECRET_KEY_RE.test(set[1])) return `${set[1]}=${MASK}`;
    const prev = argv[i - 1];
    if (prev && /^--?[\w-]+$/.test(prev) && SECRET_KEY_RE.test(prev)) return MASK;
    return redactText(x);
  });
}

/** Deep copy with secret-looking values and env maps masked. */
export function redact(v: unknown, key = ''): unknown {
  if (key && SECRET_KEY_RE.test(key) && v !== null && typeof v !== 'object') return MASK;
  if (Array.isArray(v)) return v.length && v.every((x) => typeof x === 'string') ? redactArgs(v) : v.map((x) => redact(x));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (/^env$/i.test(k) && x && typeof x === 'object') out[k] = Object.fromEntries(Object.keys(x).map((ek) => [ek, MASK]));
      else out[k] = redact(x, k);
    }
    return out;
  }
  return v;
}
