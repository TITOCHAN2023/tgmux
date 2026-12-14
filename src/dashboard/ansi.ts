/**
 * Turns `tmux capture-pane -e` output into styled runs. The browser builds DOM
 * from these with textContent / CSSOM, so no HTML is ever generated from pane text.
 */

export interface Style {
  /** Foreground / background: palette index 0-255, or '#rrggbb'. */
  fg?: number | string;
  bg?: number | string;
  b?: 1;
  d?: 1;
  i?: 1;
  u?: 1;
  inv?: 1;
  s?: 1;
  /** Inside an OSC 8 hyperlink (rendered underlined; the URI itself is not kept). */
  l?: 1;
}

export interface Run extends Style {
  t: string;
}

export type Line = Run[];

const ESC_RE = /\x1b(?:\[([0-9;:?]*)([A-Za-z])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Za-z0-9]|.)/g;

function hex(n: number): string {
  return Math.max(0, Math.min(255, n | 0)).toString(16).padStart(2, '0');
}

function applySgr(style: Style, params: string): Style {
  const s: Style = { ...style };
  const p = params === '' ? [0] : params.split(/[;:]/).map((x) => (x === '' ? 0 : Number(x)));
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === 0) {
      // SGR reset does not end an OSC 8 hyperlink.
      for (const k of Object.keys(s)) if (k !== 'l') delete (s as any)[k];
    } else if (c === 1) s.b = 1;
    else if (c === 2) s.d = 1;
    else if (c === 3) s.i = 1;
    else if (c === 4) s.u = 1;
    else if (c === 7) s.inv = 1;
    else if (c === 9) s.s = 1;
    else if (c === 22) {
      delete s.b;
      delete s.d;
    } else if (c === 23) delete s.i;
    else if (c === 24) delete s.u;
    else if (c === 27) delete s.inv;
    else if (c === 29) delete s.s;
    else if (c >= 30 && c <= 37) s.fg = c - 30;
    else if (c >= 90 && c <= 97) s.fg = c - 90 + 8;
    else if (c === 39) delete s.fg;
    else if (c >= 40 && c <= 47) s.bg = c - 40;
    else if (c >= 100 && c <= 107) s.bg = c - 100 + 8;
    else if (c === 49) delete s.bg;
    else if (c === 38 || c === 48) {
      const key = c === 38 ? 'fg' : 'bg';
      if (p[i + 1] === 5 && p[i + 2] !== undefined) {
        s[key] = Math.max(0, Math.min(255, p[i + 2]));
        i += 2;
      } else if (p[i + 1] === 2 && p[i + 4] !== undefined) {
        s[key] = `#${hex(p[i + 2])}${hex(p[i + 3])}${hex(p[i + 4])}`;
        i += 4;
      }
    }
  }
  return s;
}

/** OSC 8 hyperlink: `ESC ] 8 ; params ; URI ST` opens a link, an empty URI closes it. */
function osc8(style: Style, seq: string): Style {
  const body = seq.replace(/^\x1b\]8;/, '').replace(/(?:\x07|\x1b\\)$/, '');
  const uri = body.slice(body.indexOf(';') + 1);
  const s: Style = { ...style };
  if (uri) s.l = 1;
  else delete s.l;
  return s;
}

function sameStyle(a: Style, b: Style): boolean {
  const ka = Object.keys(a).filter((k) => k !== 't');
  const kb = Object.keys(b).filter((k) => k !== 't');
  return ka.length === kb.length && ka.every((k) => (a as any)[k] === (b as any)[k]);
}

/** Parse captured pane text into lines of styled runs. Unknown escapes are dropped. */
export function parseAnsi(text: string): Line[] {
  const lines: Line[] = [];
  let style: Style = {};
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line: Line = [];
    const push = (t: string) => {
      // Strip remaining C0 controls (except tab) so nothing odd reaches the DOM.
      t = t.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
      if (!t) return;
      const last = line[line.length - 1];
      if (last && sameStyle(last, style)) last.t += t;
      else line.push({ ...style, t });
    };
    let pos = 0;
    ESC_RE.lastIndex = 0;
    for (let m: RegExpExecArray | null; (m = ESC_RE.exec(raw)); ) {
      push(raw.slice(pos, m.index));
      pos = m.index + m[0].length;
      if (m[2] === 'm' && !m[1]?.startsWith('?')) style = applySgr(style, m[1] ?? '');
      else if (m[0].startsWith('\x1b]8;')) style = osc8(style, m[0]);
    }
    push(raw.slice(pos));
    lines.push(line);
  }
  return lines;
}
