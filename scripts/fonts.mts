/**
 * Rebuild web/dashboard/fonts/hand-cjk.woff2, the handwriting for Chinese, Japanese and Korean page titles.
 * The full font has 22 MB; the page needs the characters of its titles only, so run this after adding or
 * changing one (test/ui-dashboard.test.ts says when):
 *
 *   npm i --no-save subset-font
 *   node --import tsx scripts/fonts.mts Xiaolai-Regular.ttf     (from github.com/lxgw/kose-font)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '../web/dashboard');

/** Every character that the pages set in handwriting (h1 and the overview headline) and Excalifont lacks. */
export function handCharacters(): string {
  const src = [...fs.readdirSync(path.join(web, 'tabs')).map((f) => `tabs/${f}`), 'index.html'].map((f) => fs.readFileSync(path.join(web, f), 'utf8')).join('\n');
  const keys = new Set([...src.matchAll(/head\(t\('([^']+)'/g), ...src.matchAll(/<h1 data-i18n="([^"]+)"/g), ...src.matchAll(/t\('(overview\.hero\.[^']+)'/g)].map((m) => m[1]));
  const chars = new Set<string>();
  for (const f of fs.readdirSync(path.join(web, 'i18n')).filter((x) => x.endsWith('.json'))) {
    const texts = JSON.parse(fs.readFileSync(path.join(web, 'i18n', f), 'utf8')) as Record<string, string>;
    for (const k of keys) for (const c of texts[k] ?? '') if (c.codePointAt(0)! >= 0x2e80) chars.add(c);
  }
  return [...chars].sort().join('');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const chars = handCharacters();
  // @ts-ignore: not a dependency, only needed here
  const { default: subset } = await import(process.env.SUBSET_FONT ?? 'subset-font');
  fs.writeFileSync(path.join(web, 'fonts/hand-cjk.woff2'), await subset(fs.readFileSync(process.argv[2]), chars, { targetFormat: 'woff2' }));
  fs.writeFileSync(path.join(web, 'fonts/hand-cjk.txt'), chars + '\n');
  console.log(`${[...chars].length} characters`);
}
