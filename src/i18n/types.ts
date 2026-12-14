/** Locales tgmux ships. zh-TW is the source language; en is the default for fresh installs. */
export type Locale = 'en' | 'zh-TW';

/** A locale setting as stored in config / chat settings: a locale, or "auto" (from Telegram's language_code). */
export type LocaleSetting = Locale | 'auto';

export const SUPPORTED_LOCALES: readonly Locale[] = ['en', 'zh-TW'] as const;

export function isLocale(v: unknown): v is Locale {
  return v === 'en' || v === 'zh-TW';
}

export function isLocaleSetting(v: unknown): v is LocaleSetting {
  return v === 'auto' || isLocale(v);
}

/**
 * Lenient parse of a user-typed or environment locale: "zh", "zh-TW", "zh_TW.UTF-8",
 * "zh-Hant", "en", "en_US.UTF-8", "auto". Any zh* maps to zh-TW (the only Chinese
 * catalog). Unknown values give undefined.
 */
export function parseLocaleSetting(v: unknown): LocaleSetting | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim().toLowerCase();
  if (!s) return undefined;
  if (s === 'auto') return 'auto';
  if (s.startsWith('zh')) return 'zh-TW';
  if (s.startsWith('en')) return 'en';
  return undefined;
}

/** Telegram `from.language_code` (IETF tag): zh* → zh-TW, anything else → en. */
export function localeFromLanguageCode(code: string | undefined): Locale | undefined {
  if (!code) return undefined;
  return code.toLowerCase().startsWith('zh') ? 'zh-TW' : 'en';
}

/** Locale from POSIX env (LC_ALL > LC_MESSAGES > LANG): zh* → zh-TW, other set values → en. */
export function localeFromEnv(env: NodeJS.ProcessEnv = process.env): Locale | undefined {
  const v = env.LC_ALL || env.LC_MESSAGES || env.LANG;
  if (!v || v === 'C' || v === 'POSIX' || v.startsWith('C.')) return undefined;
  return v.toLowerCase().startsWith('zh') ? 'zh-TW' : 'en';
}
