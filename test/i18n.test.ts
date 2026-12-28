/** i18n: catalog completeness, formatting, locale resolution, menus, and no leftover CJK outside the catalogs. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AREAS, en, zhTW } from '../src/i18n/catalog/index.ts';
import { format, placeholders } from '../src/i18n/format.ts';
import { dictionary, getDefaultLocale, setDefaultLocale, t, withLocale } from '../src/i18n/index.ts';
import { defaultLocaleFor, resolveLocale } from '../src/i18n/resolve.ts';
import { LOCALE_INFO, localeFromLanguageCode, parseLocaleSetting } from '../src/i18n/types.ts';
import { scanFile, walk } from './fixtures/cjk-scan.ts';
import { ALLOW } from './i18n-allowlist.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rel = (f: string) => path.relative(root, f).split(path.sep).join('/');

test('catalogs: every key in both locales, same placeholders, no duplicates across areas', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zhTW).sort());
  const seen = new Map<string, string>();
  for (const [area, mod] of Object.entries(AREAS)) {
    assert.deepEqual(Object.keys(mod.en).sort(), Object.keys(mod.zhTW).sort(), `area ${area}: key sets differ`);
    for (const k of Object.keys(mod.zhTW)) {
      assert.ok(!seen.has(k), `key ${k} in both ${seen.get(k)} and ${area}`);
      seen.set(k, area);
    }
  }
  const bad: string[] = [];
  for (const k of Object.keys(zhTW) as (keyof typeof zhTW)[]) {
    if (placeholders(zhTW[k]).join() !== placeholders(en[k]).join()) bad.push(`${k}: zh-TW {${placeholders(zhTW[k])}} vs en {${placeholders(en[k])}}`);
    if (typeof en[k] !== 'string' || (!en[k].trim() && zhTW[k].trim())) bad.push(`${k}: empty English`);
  }
  assert.deepEqual(bad, []);
});

test('catalogs: English values contain no CJK (except intentional examples marked in the key)', () => {
  const cjk = /[㐀-䶿一-鿿]/;
  const bad = Object.entries(en).filter(([k, v]) => cjk.test(v) && !/\.(zh|cjk|example)[A-Z.]|Zh$|\.zh$/.test(k));
  assert.deepEqual(bad.map(([k]) => k), []);
});

test('optional languages: known keys, same placeholders, plurals with an "other" branch; the rest falls back to English', () => {
  const bot = (l: string) => JSON.parse(fs.readFileSync(path.join(root, 'locales', `${l}.json`), 'utf8')) as Record<string, string>;
  const optional = Object.fromEntries(Object.keys(LOCALE_INFO).filter((l) => l !== 'en' && l !== 'zh-TW').map((l) => [l, bot(l)]));
  const bad: string[] = [];
  const check = (where: string, from: Record<string, string>, texts: Record<string, string>) => {
    for (const [k, v] of Object.entries(texts)) {
      if (from[k] === undefined) bad.push(`${where} ${k}: unknown key`);
      else if (placeholders(v).join() !== placeholders(from[k]).join()) bad.push(`${where} ${k}: placeholders differ`);
      if (/plural,/.test(v) && !/other \{/.test(v)) bad.push(`${where} ${k}: plural without other`);
    }
  };
  const dash = (l: string) => JSON.parse(fs.readFileSync(path.join(root, 'web/dashboard/i18n', `${l}.json`), 'utf8'));
  for (const [l, texts] of Object.entries(optional)) {
    check(l, en, texts);
    check(`${l} dashboard`, dash('en'), dash(l));
    // Mostly translated: a language that rots away should be noticed.
    const people = Object.keys(en).filter((k) => !k.startsWith('prompts.'));
    const have = people.filter((k) => k in texts).length / people.length;
    if (have < 0.9) bad.push(`${l}: only ${Math.round(have * 100)}% of the bot texts`);
    if (Object.keys(dash(l)).length / Object.keys(dash('en')).length < 0.9) bad.push(`${l}: dashboard less than 90%`);
  }
  assert.deepEqual(bad, []);
  assert.deepEqual(Object.keys(optional['zh-CN']).sort(), Object.keys(zhTW).sort(), 'zh-CN is generated: node --import tsx scripts/i18n.mts zh-CN');
  assert.equal(dictionary('ja')['i18n.menu.lang'], optional.ja['i18n.menu.lang']);
  assert.equal(t('i18n.menu.lang', undefined, 'ko'), optional.ko['i18n.menu.lang']);
  assert.equal(t('prompts.sendmode.noFinalReminder', { sentinel: 'X' }, 'ja'), t('prompts.sendmode.noFinalReminder', { sentinel: 'X' }, 'en'));
});

test('the dashboard offers the same languages as the bot', () => {
  const src = fs.readFileSync(path.join(root, 'web/dashboard/i18n.js'), 'utf8');
  for (const [l, i] of Object.entries(LOCALE_INFO)) assert.match(src, new RegExp(`'?${l}'?: '${i.name}'`), l);
});

test('dashboard JSON catalogs: same keys and placeholders', () => {
  const dir = path.join(root, 'web/dashboard/i18n');
  if (!fs.existsSync(dir)) return;
  const zh = JSON.parse(fs.readFileSync(path.join(dir, 'zh-TW.json'), 'utf8'));
  const e = JSON.parse(fs.readFileSync(path.join(dir, 'en.json'), 'utf8'));
  assert.deepEqual(Object.keys(e).sort(), Object.keys(zh).sort());
  for (const k of Object.keys(zh)) assert.equal(placeholders(e[k]).join(), placeholders(zh[k]).join(), k);
});

test('format: interpolation and plurals', () => {
  assert.equal(format('hi {name}', { name: 'x' }, 'en'), 'hi x');
  assert.equal(format('hi {name}', {}, 'en'), 'hi {name}', 'missing stays visible');
  const p = '{n, plural, =0 {no files} one {# file} other {# files}} in {dir}';
  assert.equal(format(p, { n: 0, dir: 'a' }, 'en'), 'no files in a');
  assert.equal(format(p, { n: 1, dir: 'a' }, 'en'), '1 file in a');
  assert.equal(format(p, { n: 3, dir: 'a' }, 'en'), '3 files in a');
  assert.equal(format('{n, plural, other {# 個檔案}}', { n: 1 }, 'zh-TW'), '1 個檔案');
  assert.equal(format('{n, plural, one {one {x}} other {many {x}}}', { n: 2, x: 'y' }, 'en'), 'many y');
  assert.deepEqual(placeholders(p), ['dir', 'n']);
  assert.equal(format('json { "a": 1 }', { a: 1 }, 'en'), 'json { "a": 1 }');
});

test('t(): explicit locale, async context, process default', async () => {
  const prev = getDefaultLocale();
  setDefaultLocale('en');
  assert.equal(t('i18n.lang.usage'), en['i18n.lang.usage']);
  assert.equal(t('i18n.lang.usage', undefined, 'zh-TW'), zhTW['i18n.lang.usage']);
  await withLocale('zh-TW', async () => {
    await new Promise((r) => setTimeout(r, 1));
    assert.equal(t('i18n.lang.usage'), zhTW['i18n.lang.usage'], 'context survives awaits');
  });
  assert.equal(t('i18n.lang.set', { locale: 'en' }), 'Language of this chat set to en.');
  setDefaultLocale(prev);
});

test('locale resolution order', () => {
  assert.equal(resolveLocale({ chat: 'en', bot: 'zh-TW', global: 'zh-TW', fallback: 'zh-TW' }), 'en');
  assert.equal(resolveLocale({ bot: 'en', global: 'zh-TW', fallback: 'zh-TW' }), 'en');
  assert.equal(resolveLocale({ global: 'en', fallback: 'zh-TW' }), 'en');
  assert.equal(resolveLocale({ chat: 'auto', bot: 'en', languageCode: 'zh-hans', fallback: 'en' }), 'zh-CN', 'auto uses language_code');
  assert.equal(resolveLocale({ global: 'auto', languageCode: 'de', fallback: 'zh-TW' }), 'en', 'non-zh → en');
  assert.equal(resolveLocale({ global: 'auto', fallback: 'zh-TW' }), 'zh-TW', 'auto without a code → default');
  assert.equal(resolveLocale({ fallback: 'zh-TW' }), 'zh-TW');
  assert.equal(localeFromLanguageCode('zh-TW'), 'zh-TW');
  assert.equal(localeFromLanguageCode('en-GB'), 'en');
  assert.equal(parseLocaleSetting('zh_TW.UTF-8'), 'zh-TW');
  for (const [tag, want] of [['zh', 'zh-TW'], ['zh-HK', 'zh-TW'], ['zh-Hant-SG', 'zh-TW'], ['zh_CN.UTF-8', 'zh-CN'], ['zh-SG', 'zh-CN'], ['zh-Hans', 'zh-CN'], ['ja-JP', 'ja'], ['ko', 'ko'], ['es-419', 'es'], ['ES', 'es']]) assert.equal(parseLocaleSetting(tag), want, tag);
  assert.equal(parseLocaleSetting('fr'), undefined);
});

test('default locale: fresh install en (or LANG), existing config without locale zh-TW', () => {
  assert.equal(defaultLocaleFor(undefined, false, {}), 'en');
  assert.equal(defaultLocaleFor(undefined, false, { LANG: 'zh_TW.UTF-8' }), 'zh-TW');
  assert.equal(defaultLocaleFor(undefined, false, { LANG: 'C.UTF-8' }), 'en');
  assert.equal(defaultLocaleFor(undefined, true, { LANG: 'en_US.UTF-8' }), 'zh-TW', 'existing users keep Chinese');
  assert.equal(defaultLocaleFor('en', true, { LANG: 'zh_TW.UTF-8' }), 'en');
  assert.equal(defaultLocaleFor('auto', true, { LANG: 'zh_CN.UTF-8' }), 'zh-CN');
  assert.equal(defaultLocaleFor(undefined, false, { TGMUX_LOCALE: 'zh-TW', LANG: 'en_US.UTF-8' }), 'zh-TW');
});

test('command menus: one list per language_code', async () => {
  const { CommandMenus } = await import('../src/tg.ts');
  const calls: unknown[] = [];
  const api = {
    setMyCommands: async (cmds: { command: string; description: string }[], o?: any) => void calls.push(['set', o?.language_code ?? o?.scope?.chat_id ?? 'default', cmds.map((c) => c.description).join('|')]),
    deleteMyCommands: async () => {},
  };
  const prev = getDefaultLocale();
  setDefaultLocale('en');
  const m = new CommandMenus({ api } as any, (loc: string) => [{ command: 'lang', description: t('i18n.menu.lang') }, { command: 'help', description: loc }], () => [7], () => [], () => 'zh-TW');
  await m.init();
  setDefaultLocale(prev);
  const codes = calls.map((c) => (c as string[])[1]);
  assert.deepEqual(codes.slice(0, 6), ['default', 'en', 'zh', 'ja', 'ko', 'es'], 'one list per Telegram language code');
  assert.deepEqual(calls.slice(0, 3), [
    ['set', 'default', `${en['i18n.menu.lang']}|en`],
    ['set', 'en', `${en['i18n.menu.lang']}|en`],
    ['set', 'zh', `${zhTW['i18n.menu.lang']}|zh-TW`],
  ]);
  assert.match(String((calls[6] as string[])[2]), /zh-TW$/, 'admin menu in the admin chat locale');
});

test('no CJK string literals outside the catalogs (allowlist: test/i18n-allowlist.ts)', () => {
  const files = [...walk(path.join(root, 'src')), ...walk(path.join(root, 'web'))].filter((f) => !rel(f).startsWith('src/i18n/catalog/'));
  const left: string[] = [];
  for (const f of files) {
    const r = rel(f);
    for (const h of scanFile(f)) {
      if (ALLOW.some((a) => a.file === r && a.pattern.test(h.text))) continue;
      left.push(`${r}:${h.line}: ${h.text.slice(0, 100).replace(/\n/g, '⏎')}`);
    }
  }
  assert.equal(left.length, 0, `${left.length} CJK literal(s) outside the catalogs:\n${left.slice(0, 200).join('\n')}`);
});
