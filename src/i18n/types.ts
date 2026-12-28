/**
 * The languages tgmux ships. zh-TW is the source of truth for the keys, en the default for fresh installs
 * and the fallback for texts a language does not have yet. To add one: docs/guide/configuration.md.
 */
export interface LocaleInfo {
  /** Shown in menus, in the language itself. */
  name: string;
  /** <html lang>. */
  html: string;
  /** Tag for Intl (dates). */
  intl: string;
  /** Telegram command menus know two-letter codes only; zh-CN has none of its own (Telegram has one "zh"). */
  menuCode?: string;
}

export const LOCALE_INFO = {
  en: { name: 'English', html: 'en', intl: 'en-US', menuCode: 'en' },
  'zh-TW': { name: '繁體中文', html: 'zh-Hant-TW', intl: 'zh-TW', menuCode: 'zh' },
  'zh-CN': { name: '简体中文', html: 'zh-Hans-CN', intl: 'zh-CN' },
  ja: { name: '日本語', html: 'ja', intl: 'ja-JP', menuCode: 'ja' },
  ko: { name: '한국어', html: 'ko', intl: 'ko-KR', menuCode: 'ko' },
  es: { name: 'Español', html: 'es', intl: 'es', menuCode: 'es' },
} as const satisfies Record<string, LocaleInfo>;

export type Locale = keyof typeof LOCALE_INFO;

/** A locale setting as stored in config / chat settings: a locale, or "auto" (from Telegram's language_code). */
export type LocaleSetting = Locale | 'auto';

export const SUPPORTED_LOCALES = Object.keys(LOCALE_INFO) as readonly Locale[];

export function localeInfo(l: Locale): LocaleInfo {
  return LOCALE_INFO[l];
}

export function isLocale(v: unknown): v is Locale {
  return typeof v === 'string' && Object.hasOwn(LOCALE_INFO, v);
}

export function isLocaleSetting(v: unknown): v is LocaleSetting {
  return v === 'auto' || isLocale(v);
}

/**
 * The shipped locale for a language tag ("zh_CN.UTF-8", "zh-Hans-SG", "ja-JP", "en"), or undefined.
 * Chinese goes by script: Hans, or mainland China / Singapore / Malaysia → zh-CN; anything else → zh-TW.
 */
export function matchLocale(tag: string | undefined): Locale | undefined {
  const s = (tag ?? '').trim().toLowerCase().replace(/_/g, '-').replace(/[.@].*$/, '');
  const lang = s.split('-')[0];
  if (lang === 'zh') return /-(hans|cn|sg|my)\b/.test(s) && !/-hant\b/.test(s) ? 'zh-CN' : 'zh-TW';
  return SUPPORTED_LOCALES.find((l) => l === lang);
}

/** Lenient parse of a user-typed or environment locale, or "auto". Unknown values give undefined. */
export function parseLocaleSetting(v: unknown): LocaleSetting | undefined {
  if (typeof v !== 'string') return undefined;
  return v.trim().toLowerCase() === 'auto' ? 'auto' : matchLocale(v);
}

/** Telegram `from.language_code` (IETF tag); a language tgmux does not have → en. */
export function localeFromLanguageCode(code: string | undefined): Locale | undefined {
  return code ? (matchLocale(code) ?? 'en') : undefined;
}

/** Locale from POSIX env (LC_ALL > LC_MESSAGES > LANG); a language tgmux does not have → en. */
export function localeFromEnv(env: NodeJS.ProcessEnv = process.env): Locale | undefined {
  const v = env.LC_ALL || env.LC_MESSAGES || env.LANG;
  if (!v || v === 'C' || v === 'POSIX' || v.startsWith('C.')) return undefined;
  return matchLocale(v) ?? 'en';
}
