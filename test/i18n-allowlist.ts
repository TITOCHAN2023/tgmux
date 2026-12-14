/**
 * Intentional CJK literals outside the catalogs (test/i18n.test.ts). Only input parsing
 * belongs here: Chinese time expressions (每天9:00), Chinese command aliases, character
 * classes. Never user-visible output: that goes into src/i18n/catalog/*.
 * `pattern` is matched against the literal's source text (quotes included).
 */
export interface Allow {
  file: string;
  pattern: RegExp;
  reason: string;
}

export const ALLOW: Allow[] = [
  { file: 'src/tg.ts', pattern: /一-鿿/, reason: 'filename character class keeps CJK letters' },
];
