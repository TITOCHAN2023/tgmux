import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAnsi } from '../src/dashboard/ansi.ts';

test('plain text and lines', () => {
  assert.deepEqual(parseAnsi('a\nb'), [[{ t: 'a' }], [{ t: 'b' }]]);
  assert.deepEqual(parseAnsi(''), [[]]);
});

test('sgr colours, attributes and reset', () => {
  const [l] = parseAnsi('\x1b[1;31mred\x1b[0m plain \x1b[38;5;200mx\x1b[48;2;1;2;3my\x1b[7mz');
  assert.deepEqual(l, [
    { b: 1, fg: 1, t: 'red' },
    { t: ' plain ' },
    { fg: 200, t: 'x' },
    { fg: 200, bg: '#010203', t: 'y' },
    { fg: 200, bg: '#010203', inv: 1, t: 'z' },
  ]);
});

test('style carries across lines; bright colours; 39/49 reset', () => {
  const lines = parseAnsi('\x1b[92ma\nb\x1b[39m c');
  assert.deepEqual(lines, [[{ fg: 10, t: 'a' }], [{ fg: 10, t: 'b' }, { t: ' c' }]]);
});

test('non-SGR escapes and control characters are dropped, html is not interpreted', () => {
  const [l] = parseAnsi('\x1b]0;title\x07<b>&\x1b[2K\x07x\x1b(B');
  assert.deepEqual(l, [{ t: '<b>&x' }]);
});
