/**
 * Rebuild web/dashboard/fonts/hand-cjk.woff2, the handwriting for the overview headline in Chinese, Japanese and Korean.
 * The full font has 22 MB; the page needs the characters of that headline only, so run this after
 * changing it (test/ui-dashboard.test.ts says when):
 *
 *   npm i --no-save subset-font
 *   node --import tsx scripts/fonts.mts Xiaolai-Regular.ttf     (from github.com/lxgw/kose-font)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '../web/dashboard');

/** Every character of the overview headline that Excalifont lacks. */
export function handCharacters(): string {
  const chars = new Set<string>();
  for (const f of fs.readdirSync(path.join(web, 'i18n')).filter((x) => x.endsWith('.json'))) {
    const texts = JSON.parse(fs.readFileSync(path.join(web, 'i18n', f), 'utf8')) as Record<string, string>;
    for (const k of ['quiet', 'quietSub', 'sessions', 'busySub', 'needsSub']) for (const c of texts[`overview.hero.${k}`] ?? '') if (c.codePointAt(0)! >= 0x2e80) chars.add(c);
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
