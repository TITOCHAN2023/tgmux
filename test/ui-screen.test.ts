import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { parseAnsi } from '../src/dashboard/ansi.ts';
import { DisplayHub, parsePaneInfo } from '../src/display.ts';
import { TuiRunner } from '../src/runners/tui.ts';
import { displayGlyph, GLYPH_FALLBACK, loadCanvas, renderAnsiPng, setGlyphCoverage } from '../src/screenshot.ts';
import type { SessionRec } from '../src/store.ts';
import { extraPatterns, geminiScraper, genericScraper, ScrapeTracker } from '../src/tui-scrape.ts';

const FIX = path.join(import.meta.dirname, 'fixtures', 'tui');
const fixture = (n: string) => fs.readFileSync(path.join(FIX, n), 'utf8');

// ---------------------------------------------------------------- ANSI: OSC 8 links

test('OSC 8 hyperlinks mark runs as links; SGR reset does not end the link; the URI is not kept', () => {
  const [line] = parseAnsi('see \x1b]8;;https://ex.com/a\x1b\\li\x1b[1mnk\x1b[0m!\x1b]8;;\x1b\\ end');
  assert.deepEqual(
    line.map((r) => [r.t, r.l ?? 0, r.b ?? 0]),
    [
      ['see ', 0, 0],
      ['li', 1, 0],
      ['nk', 1, 1],
      ['!', 1, 0],
      [' end', 0, 0],
    ],
  );
  assert.doesNotMatch(JSON.stringify(line), /ex\.com/);
  // BEL-terminated form and id= parameters.
  const [l2] = parseAnsi('\x1b]8;id=x;http://a\x07A\x1b]8;;\x07B');
  assert.deepEqual(l2.map((r) => [r.t, r.l ?? 0]), [['A', 1], ['B', 0]]);
});

// ---------------------------------------------------------------- glyph fallback

test('glyph fallback: only when no host font has the glyph', () => {
  for (const k of ['⏵', '⏴', '⏺', '⎿', '✻', '✶']) assert.ok(GLYPH_FALLBACK[k], k);
  setGlyphCoverage({ '⏵': false, '⎿': true, '⏺': false });
  assert.equal(displayGlyph('⏵'), '▶');
  assert.equal(displayGlyph('⎿'), '⎿', 'kept when a font has it');
  assert.equal(displayGlyph('⏺️'), '●', 'variation selector dropped with the fallback');
  assert.equal(displayGlyph('a'), 'a');
  assert.equal(displayGlyph('中'), '中');
  setGlyphCoverage(undefined);
});

test('screenshot: cursor block, link underline and fallback glyphs render', { skip: !(await loadCanvas()) && 'no @napi-rs/canvas' }, async () => {
  const ansi = 'ab \x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\ ⏵⏵ ⎿ done\n$ ';
  const plain = await renderAnsiPng(ansi, { cols: 20, rows: 3, scale: 1 });
  const withCursor = await renderAnsiPng(ansi, { cols: 20, rows: 3, scale: 1, cursor: { x: 2, y: 1 } });
  assert.ok(plain && withCursor);
  assert.notDeepEqual(plain, withCursor, 'the cursor changes the picture');
  // Cursor outside the grid is ignored rather than throwing.
  assert.ok(await renderAnsiPng(ansi, { cols: 20, rows: 3, scale: 1, cursor: { x: 99, y: 99 } }));
});

// ---------------------------------------------------------------- pane info / copy mode

test('pane info: cursor when visible, scrolled region in copy mode', () => {
  assert.deepEqual(parsePaneInfo('110 45 3 7 1 0 0'), { cols: 110, rows: 45, cursor: { x: 3, y: 7 }, scrolled: 0 });
  assert.deepEqual(parsePaneInfo('110 45 3 7 0 0 0'), { cols: 110, rows: 45, cursor: undefined, scrolled: 0 });
  // Copy mode scrolled up 12 lines: no live cursor, the scrolled region is captured.
  assert.deepEqual(parsePaneInfo('80 24 0 23 1 1 12'), { cols: 80, rows: 24, cursor: undefined, scrolled: 12 });
  assert.deepEqual(parsePaneInfo(''), { cols: 80, rows: 24, cursor: undefined, scrolled: 0 });
});

test('display: remote (headless) agents say clearly there is no screen; copy-mode shots say so in the caption', async () => {
  const sent: string[] = [];
  const photos: string[] = [];
  const rec = { id: 'r1', target: { chatId: 1 }, agent: 'claude-headless' } as unknown as SessionRec;
  const tmuxRec = { id: 'r2', target: { chatId: 2 }, agent: 'claude' } as unknown as SessionRec;
  let captured = 0;
  const hub = new DisplayHub({
    tx: {
      send: async (_t, h) => (sent.push(h), 1),
      edit: async () => {},
      sendFile: async () => {},
      typing: async () => {},
      react: async () => {},
      sendPhoto: async (_t, _png, o) => (photos.push(o?.caption ?? ''), 2),
    },
    capture: async () => (captured++, { ansi: 'x', cols: 10, rows: 2, scrolled: 5 }),
    saveMode: () => {},
    noScreen: (r) => (r.agent === 'claude-headless' ? '「claude-headless」是無終端（遠端協定）模式' : undefined),
    render: async () => Buffer.from('png'),
  });
  assert.match(await hub.oneShot(rec), /無終端（遠端協定）/);
  assert.equal(captured, 0, 'no capture attempted for a screenless agent');
  hub.turnStart({ ...rec, display: 'screenshot' } as SessionRec);
  assert.equal(hub.isLive(rec), false, 'no live screenshot loop for it either');
  assert.equal(await hub.oneShot(tmuxRec), '');
  assert.match(photos[0], /捲動檢視（往上 5 行）/);
});

// ---------------------------------------------------------------- screen-scraped TUIs

/** Feed the fixture the way TuiRunner does: cleaned lines that were not on screen before the submit. */
function feedScreens(tracker: ScrapeTracker, before: string, ...screens: string[]) {
  const pre = new Set(TuiRunner.clean(before));
  for (const s of screens) tracker.feed(TuiRunner.clean(s).filter((l) => !pre.has(l)));
}

test('gemini scrape: tools with ✓/✗ and thinking from screen diffs, each emitted once', () => {
  const ev: string[] = [];
  const t = new ScrapeTracker(geminiScraper(), {
    tool: (s, id) => ev.push(`tool ${id} ${s}`),
    toolResult: (id, ok) => ev.push(`result ${id} ${ok ? 'ok' : 'fail'}`),
    thinking: (x) => ev.push(`think ${x.trim()}`),
  });
  const before = fixture('gemini-before.txt');
  feedScreens(t, before, fixture('gemini-running.txt'), fixture('gemini-running.txt'), fixture('gemini-done.txt'));
  assert.deepEqual(ev, [
    'tool scr-1 🔧 ReadFile: package.json',
    'result scr-1 ok',
    'tool scr-2 🔧 Shell: npm test',
    'think Analyzing test failures',
    'result scr-2 fail',
    'tool scr-3 🔧 Edit: src/math.ts: return a - b; => return a + b;',
    'result scr-3 ok',
  ]);
  // Ordinary text is never a tool; chrome lines are kept out of the reply text.
  assert.equal(geminiScraper().tool('- one item in a normal list'), undefined);
  assert.equal(geminiScraper().tool('x = 1 is not a tool'), undefined);
  assert.ok(t.isChrome('✓  ReadFile package.json'));
  assert.ok(!t.isChrome('✦ The failing test came from a sign error'));
  // A new turn starts clean.
  t.reset();
  ev.length = 0;
  feedScreens(t, before, fixture('gemini-done.txt'));
  assert.equal(ev.filter((e) => e.startsWith('tool')).length, 3);
});

test('generic scrape is conservative; user patterns from agent options', () => {
  const ev: string[] = [];
  const t = new ScrapeTracker(genericScraper(), {
    tool: (s) => ev.push(s),
    toolResult: (_id, ok) => ev.push(ok ? '✓' : '✗'),
    thinking: (x) => ev.push(`💭${x.trim()}`),
  });
  t.feed(TuiRunner.clean(fixture('generic.txt')));
  assert.deepEqual(ev, ['🔧 Read: README.md', '✓', '🔧 Bash: npm run lint', '✗', '💭Reading the docs', '💭checking the build config']);

  const custom = genericScraper(extraPatterns({ toolPattern: '^\\[(?<status>ok|err|run)\\] (?<name>\\w+)(?: (?<args>.*))?$', thinkingPattern: '^~ (?<text>.+)$' }));
  assert.deepEqual(custom.tool('[ok] Deploy prod'), { s: 'Deploy: prod', ok: true });
  assert.deepEqual(custom.tool('[run] Deploy'), { s: 'Deploy', ok: undefined });
  assert.equal(custom.thinking('~ weighing options'), 'weighing options');
  assert.deepEqual(custom.tool('✓ Read a.ts'), { s: 'Read: a.ts', ok: true }, 'built-in patterns still apply');
  assert.equal(extraPatterns({ toolPattern: '(' }), undefined, 'a broken regex is ignored');
});
