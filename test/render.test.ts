import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chunkMarkdown, mdToHtml, TOOL_MARK } from '../src/render.ts';

test('escapes html and formats inline markdown', () => {
  assert.equal(mdToHtml('a < b & **c** `x<y`'), 'a &lt; b &amp; <b>c</b> <code>x&lt;y</code>');
});

test('renders fenced code blocks, also unterminated ones while streaming', () => {
  assert.equal(mdToHtml('```ts\nlet a = 1 < 2;\n```'), '<pre><code class="language-ts">let a = 1 &lt; 2;</code></pre>');
  assert.equal(mdToHtml('```\npartial'), '<pre><code>partial</code></pre>');
});

test('tool lines render in italics', () => {
  assert.equal(mdToHtml(`${TOOL_MARK}🔧 Bash: ls`), '<i>🔧 Bash: ls</i>');
});

test('links and headings', () => {
  assert.equal(mdToHtml('# Title\n[x](https://e.com/a?b=1)'), '<b>Title</b>\n<a href="https://e.com/a?b=1">x</a>');
});

test('chunking respects the limit and keeps code fences balanced', () => {
  const body = Array.from({ length: 200 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n');
  const md = `intro\n\`\`\`\n${body}\n\`\`\`\nend`;
  const chunks = chunkMarkdown(md, 1000);
  assert.ok(chunks.length > 5);
  for (const c of chunks) {
    assert.ok(c.length <= 1000 + 10, `chunk too long: ${c.length}`);
    const fences = c.split('\n').filter((l) => l.startsWith('```')).length;
    assert.equal(fences % 2, 0, 'unbalanced fence');
  }
  assert.ok(chunks.join('\n').includes('line 199'));
});

test('very long single lines are hard-split', () => {
  const chunks = chunkMarkdown('y'.repeat(5000), 1000);
  assert.ok(chunks.length >= 5);
  assert.equal(chunks.join('').length, 5000);
});
