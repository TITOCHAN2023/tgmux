// ES module: loads the UI language first (same choice as the dashboard: localStorage, cookie, browser).
import { applyI18n, initialLocale, t, useLocale } from './i18n.js';

await useLocale(initialLocale(/(?:^|;\s*)tgmux_lang=([^;]+)/.exec(document.cookie)?.[1]));
applyI18n();

(() => {
  const $ = (id) => document.getElementById(id);
  const sid = location.pathname.split('/').pop();
  const store = `tgmux-term-${sid}`;
  // /host/<name>: host shell (locked, src/dashboard/shell-gate.ts); /term/<uuid>: a session's CLI.
  const wsPath = location.pathname.startsWith('/host/') ? `/ws/host/${sid}` : `/ws/term/${sid}`;
  // Embedded in the workbench / monitor room: no page chrome.
  if (new URLSearchParams(location.search).has('embed')) document.documentElement.classList.add('embed');

  // The writable grant arrives in the URL fragment (never sent to the server, never logged).
  // Move it to sessionStorage and drop it from the address bar / history.
  const m = /(?:^#|&)k=([^&]+)/.exec(location.hash);
  if (m) {
    sessionStorage.setItem(store, decodeURIComponent(m[1]));
    history.replaceState(null, '', location.pathname + location.search);
  }
  const grant = sessionStorage.getItem(store) || '';

  // ------------------------------------------------------------ colours: dark, or light when chosen (kept in this browser)
  const THEMES = {
    dark: {
      fg: '#e6edf3', bg: '#0d1117',
      base16: ['#484f58', '#ff7b72', '#3fb950', '#d29922', '#58a6ff', '#bc8cff', '#39c5cf', '#b1bac4',
        '#6e7681', '#ffa198', '#56d364', '#e3b341', '#79c0ff', '#d2a8ff', '#56d4dd', '#ffffff'],
    },
    light: {
      fg: '#1f2328', bg: '#ffffff',
      base16: ['#24292f', '#cf222e', '#116329', '#9a6700', '#0550ae', '#8250df', '#1b7c83', '#6e7781',
        '#57606a', '#a40e26', '#1a7f37', '#7d4e00', '#0969da', '#a475f9', '#3192aa', '#8c959f'],
    },
  };
  const THEME_KEY = 'tgmux-term-theme';
  let theme = THEMES.dark;
  function color(c) {
    if (typeof c === 'string') return c;
    if (c < 16) return theme.base16[c];
    if (c < 232) {
      const v = [0, 95, 135, 175, 215, 255];
      const i = c - 16;
      return `rgb(${v[Math.floor(i / 36)]},${v[Math.floor(i / 6) % 6]},${v[i % 6]})`;
    }
    const g = 8 + (c - 232) * 10;
    return `rgb(${g},${g},${g})`;
  }

  function wide(cp) {
    return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd);
  }

  function span(run, text, cursor) {
    const s = document.createElement('span');
    s.textContent = text;
    let fg = run.fg !== undefined ? color(run.fg) : '';
    let bg = run.bg !== undefined ? color(run.bg) : '';
    if (run.inv) [fg, bg] = [bg || theme.bg, fg || theme.fg];
    if (fg) s.style.color = fg;
    if (bg) s.style.backgroundColor = bg;
    const cls = ['b', 'd', 'i', 'u', 's'].filter((k) => run[k]);
    // OSC 8 hyperlink: shown underlined; the URI is not sent to the browser.
    if (run.l && !run.u) cls.push('u');
    if (cursor) cls.push('cur');
    if (cls.length) s.className = cls.join(' ');
    return s;
  }

  function renderLine(line, cx) {
    const row = document.createElement('div');
    row.className = 'row';
    let col = 0;
    let placed = cx === undefined;
    for (const run of line) {
      if (placed) { row.append(span(run, run.t)); continue; }
      const chars = Array.from(run.t);
      let before = '';
      let i = 0;
      for (; i < chars.length; i++) {
        const w = wide(chars[i].codePointAt(0)) ? 2 : 1;
        if (col + w > cx) break;
        col += w;
        before += chars[i];
      }
      if (i >= chars.length) { row.append(span(run, run.t)); continue; }
      if (before) row.append(span(run, before));
      row.append(span(run, chars[i], true));
      const after = chars.slice(i + 1).join('');
      if (after) row.append(span(run, after));
      placed = true;
    }
    if (!placed) {
      row.append(document.createTextNode(' '.repeat(Math.max(0, cx - col))));
      row.append(span({}, ' ', true));
    }
    return row;
  }

  const screen = $('screen');
  let follow = true;
  screen.addEventListener('scroll', () => {
    follow = screen.scrollTop + screen.clientHeight >= screen.scrollHeight - 8;
  });

  // Current screen: full frames replace it, delta frames patch changed rows only.
  let lines = null;
  let cursor = null;

  const curX = (y) => (cursor && cursor.y === y ? cursor.x : undefined);

  function render(f) {
    lines = f.lines.slice();
    cursor = f.cursor || null;
    const frag = document.createDocumentFragment();
    lines.forEach((line, y) => frag.append(renderLine(line, curX(y))));
    screen.replaceChildren(frag);
    trimEnd();
    if (follow) screen.scrollTop = screen.scrollHeight;
  }

  /** Rows below the last one with text are hidden: a new session's pane is mostly empty and would show only that part. */
  function trimEnd() {
    const rows = screen.children;
    let last = rows.length - 1;
    while (last > 0 && !rows[last].textContent.trim() && last !== cursor?.y) last--;
    for (let i = rows.length - 1; i >= 0; i--) rows[i].hidden = i > last;
  }

  function setTheme(name) {
    theme = THEMES[name];
    document.documentElement.classList.toggle('term-dark', name === 'dark');
    $('theme').textContent = t(name === 'dark' ? 'term.theme.light' : 'term.theme.dark');
    // Colours are set per run: draw what is on screen again.
    if (lines) render({ lines, cursor });
  }
  const savedTheme = () => (localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark');
  setTheme(savedTheme());
  $('theme').addEventListener('click', () => {
    localStorage.setItem(THEME_KEY, theme === THEMES.dark ? 'light' : 'dark');
    setTheme(savedTheme());
  });
  // Other open terminals (monitor room, other tabs) follow.
  window.addEventListener('storage', (e) => e.key === THEME_KEY && setTheme(savedTheme()));

  function patch(d) {
    if (!lines) return false;
    const rows = screen.children;
    if (d.shift) {
      lines.splice(0, d.shift);
      for (let i = 0; i < d.shift && rows.length; i++) rows[0].remove();
    }
    const dirty = new Set();
    // The old cursor row (it moved up with the shift).
    if (cursor) dirty.add(cursor.y - (d.shift || 0));
    while (lines.length > d.n) {
      lines.pop();
      rows[rows.length - 1].remove();
    }
    while (lines.length < d.n) {
      lines.push([]);
      screen.append(renderLine([], undefined));
    }
    for (const [i, line] of d.set) {
      if (i < 0 || i >= d.n) return false;
      lines[i] = line;
      dirty.add(i);
    }
    cursor = d.cursor || null;
    if (cursor) dirty.add(cursor.y);
    if (rows.length !== lines.length) return false;
    for (const y of dirty) if (y >= 0 && y < lines.length) rows[y].replaceWith(renderLine(lines[y], curX(y)));
    trimEnd();
    if (follow) screen.scrollTop = screen.scrollHeight;
    return true;
  }

  // ------------------------------------------------------------ connection
  let ws;
  let writable = false;
  let exp = 0;
  let closedFor = '';

  const REASONS = {
    unauthorized: t('term.reason.unauthorized'),
    invalid_link: t('term.reason.invalidLink'),
    expired: t('term.reason.expired'),
    session_closed: t('term.reason.sessionClosed'),
    no_terminal: t('term.reason.noTerminal'),
    shell_locked: t('term.reason.shellLocked'),
    auth_timeout: t('term.reason.authTimeout'),
  };

  function setMode(w, why) {
    writable = w;
    $('mode').textContent = w ? t('term.mode.writable') : t('term.mode.readonly');
    $('mode').classList.toggle('writable', w);
    $('controls').hidden = !w;
    if (!w && why === 'expired') $('status').textContent = t('term.expiredReadonly');
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}${wsPath}`);
    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', k: grant || undefined, s: sessionStorage.getItem('tgmux-session') || undefined }));
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'hello') {
        $('title').textContent = t('term.sessionTitle', { session: msg.session });
        exp = msg.exp || 0;
        setMode(!!msg.writable);
        $('status').textContent = '';
      } else if (msg.type === 'frame') render(msg);
      else if (msg.type === 'delta') {
        // Out of step (missed a frame, DOM changed): ask for a full frame.
        if (!patch(msg)) { lines = null; ws.send(JSON.stringify({ type: 'resync' })); }
      }
      else if (msg.type === 'mode') setMode(!!msg.writable, msg.reason);
      else if (msg.type === 'closed') closedFor = msg.reason;
      else if (msg.type === 'error') $('status').textContent = msg.message;
    };
    ws.onclose = (ev) => {
      setMode(false);
      $('mode').textContent = t('term.mode.disconnected');
      const reason = closedFor || ev.reason;
      closedFor = '';
      // The host terminal may be unlocked again from another tab: keep trying.
      if (reason === 'shell_locked') setTimeout(connect, 3000);
      if (REASONS[reason]) {
        $('status').textContent = REASONS[reason];
        return;
      }
      $('status').textContent = t('term.retrying');
      setTimeout(connect, 3000);
    };
  }

  setInterval(() => {
    if (!exp || !writable) { $('expiry').textContent = ''; return; }
    const left = Math.max(0, Math.floor((exp - Date.now()) / 1000));
    $('expiry').textContent = t('term.expiry', { left: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` });
  }, 1000);

  // ------------------------------------------------------------ input
  const send = (o) => writable && ws && ws.readyState === 1 && ws.send(JSON.stringify(o));

  const KEYMAP = {
    Enter: 'Enter', Backspace: 'BSpace', Escape: 'Escape', ArrowUp: 'Up', ArrowDown: 'Down',
    ArrowLeft: 'Left', ArrowRight: 'Right', Home: 'Home', End: 'End', PageUp: 'PPage', PageDown: 'NPage',
    Delete: 'DC', Insert: 'IC',
  };

  screen.addEventListener('keydown', (e) => {
    if (!writable || e.isComposing || e.metaKey) return;
    let key = null;
    if (e.key === 'Tab') key = e.shiftKey ? 'BTab' : 'Tab';
    else if (KEYMAP[e.key]) key = KEYMAP[e.key];
    else if (/^F([1-9]|1[0-2])$/.test(e.key)) key = e.key;
    else if (e.ctrlKey && !e.altKey && /^[a-z]$/i.test(e.key)) {
      if (e.key.toLowerCase() === 'v') return; // let the paste event handle it
      key = `C-${e.key.toLowerCase()}`;
    } else if (e.altKey && !e.ctrlKey && /^[a-z0-9]$/i.test(e.key)) key = `M-${e.key}`;
    if (key) {
      e.preventDefault();
      send({ type: 'keys', keys: [key] });
    } else if (!e.ctrlKey && !e.altKey && e.key.length >= 1 && Array.from(e.key).length === 1) {
      e.preventDefault();
      if (e.key === ' ') send({ type: 'keys', keys: ['Space'] });
      else send({ type: 'text', text: e.key });
    }
  });

  screen.addEventListener('paste', (e) => {
    if (!writable) return;
    const t = e.clipboardData && e.clipboardData.getData('text');
    if (t) {
      e.preventDefault();
      send({ type: 'paste', text: t });
    }
  });

  for (const b of $('keys').querySelectorAll('button')) {
    b.addEventListener('click', () => {
      send({ type: 'keys', keys: [b.dataset.key] });
      screen.focus();
    });
  }

  const input = $('input');
  function putInput(submit) {
    const t = input.value;
    if (t) send({ type: 'paste', text: t });
    if (submit) setTimeout(() => send({ type: 'keys', keys: ['Enter'] }), t ? 150 : 0);
    input.value = '';
  }
  $('put').addEventListener('click', () => putInput(false));
  $('input-form').addEventListener('submit', (e) => {
    e.preventDefault();
    putInput(true);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      putInput(true);
    }
  });

  connect();
})();
