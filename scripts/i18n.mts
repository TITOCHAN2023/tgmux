/**
 * Translation upkeep (node --import tsx scripts/i18n.mts <command>):
 *
 *   missing <locale> [out.json]    texts the language does not have yet, in English: { bot: {…}, web: {…} }
 *   import <locale> <file.json>    add translated texts (same shape) to the catalogs
 *   zh-CN                          rebuild Simplified from Traditional Chinese (needs: npm i --no-save opencc-js)
 *
 * zh-TW and en are edited by hand in src/i18n/catalog/*.ts and web/dashboard/i18n/. Everything else is
 * optional: a missing text is shown in English.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { en, zhTW } from '../src/i18n/catalog/index.js';
import { placeholders } from '../src/i18n/format.js';
import { isLocale } from '../src/i18n/types.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = (l: string) => path.join(root, 'web/dashboard/i18n', `${l}.json`);
const bot = (l: string) => path.join(root, 'locales', `${l}.json`);
type Texts = Record<string, string>;
const readJson = (f: string): Texts => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {});
/** Texts for the model (prompts.*) stay English in the optional languages. */
const forPeople = (k: string) => !k.startsWith('prompts.');

function write(l: string, texts: Texts, dash: Texts): void {
  const inOrder = (from: object, t: Texts) => Object.keys(from).filter((k) => t[k] !== undefined).map((k) => [k, t[k]]);
  const save = (f: string, from: object, t: Texts) => fs.writeFileSync(f, JSON.stringify(Object.fromEntries(inOrder(from, t)), null, 1) + '\n');
  save(bot(l), en, texts);
  save(web(l), readJson(web('en')), dash);
}

const [cmd, locale, file] = process.argv.slice(2);
if (cmd === 'zh-CN') {
  // @ts-ignore: not a dependency, only needed here
  const { ConverterFactory, Locale } = await import(process.env.OPENCC ?? 'opencc-js');
  // Terms the converter leaves Taiwanese or gets wrong.
  const terms = [['设置档', '配置文件'], ['屏幕截取', '截图'], ['屏幕截图', '截图'], ['逾时', '超时'], ['权杖', '令牌'], ['品质', '质量'], ['透过', '通过'], ['复原', '恢复'], ['激活', '启用'], ['机敏', '敏感'], ['纪录', '记录'],
    ['预设', '默认'], ['终端机', '终端'], ['送出', '发送'], ['自订', '自定义'], ['管理者', '管理员'], ['工作阶段', '会话'], ['回传', '返回'], ['套件', '软件包'], ['名册', '名单'],
    ['私讯', '私聊'], ['目前', '当前'], ['建置', '构建'], ['沙盒', '沙箱'], ['覆写', '覆盖'], ['帐', '账'], ['凭证', '证书'], ['证书失效', '凭证失效'], ['全域', '全局'], ['则数', '条数'], ['字以内', '个字符以内'], ['运行档', '可执行文件']];
  // 則 as a measure word for messages is 条 in Simplified Chinese; elsewhere (否則, 規則 …) it stays.
  const measure = (t: string) => t.replace(/([\d}一二两两几每这那该某此上下首末前后多整数#]\s?)则(?!会|不)/g, '$1条').replace(/不限则数/g, '不限条数').replace(/「/g, '“').replace(/」/g, '”');
  const convert = ConverterFactory(Locale.from.twp, Locale.to.cn.concat([terms]));
  const all = (t: Texts) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, measure(terms.reduce((s, [a, b]) => s.replaceAll(a, b), convert(v) as string))]));
  write('zh-CN', all(zhTW), all(readJson(web('zh-TW'))));
} else if ((cmd === 'missing' || cmd === 'import') && isLocale(locale)) {
  const have = readJson(bot(locale));
  const dash = readJson(web(locale));
  const enWeb = readJson(web('en'));
  if (cmd === 'missing') {
    const pick = (from: Texts, got: Texts) => Object.fromEntries(Object.entries(from).filter(([k]) => forPeople(k) && got[k] === undefined));
    const out = JSON.stringify({ bot: pick(en, have), web: pick(enWeb, dash) }, null, 1);
    if (file) fs.writeFileSync(file, out + '\n');
    else console.log(out);
  } else {
    const add = JSON.parse(fs.readFileSync(file, 'utf8')) as { bot?: Texts; web?: Texts };
    const check = (from: Texts, t: Texts = {}) =>
      Object.fromEntries(
        Object.entries(t).filter(([k, v]) => {
          const why = from[k] === undefined ? 'unknown key' : placeholders(v).join() !== placeholders(from[k]).join() ? 'placeholders differ' : '';
          if (why) console.error(`skipped ${k}: ${why}`);
          return !why;
        }),
      );
    write(locale, { ...have, ...check(en, add.bot) }, { ...dash, ...check(enWeb, add.web) });
  }
} else {
  console.error('usage: scripts/i18n.mts missing <locale> [out.json] | import <locale> <file.json> | zh-CN');
  process.exitCode = 1;
}
