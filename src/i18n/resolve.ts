/**
 * Which locale a chat sees. Priority:
 *   1. per-chat setting (/lang en|zh-TW|auto, ChatSettings.locale)
 *   2. per-bot config `locale`
 *   3. global config `locale`
 *   4. when the first setting found is "auto": Telegram from.language_code (zh* → zh-TW, else en)
 *   5. the process default (en for fresh installs, zh-TW when an existing config has no locale)
 *
 * The manager registers a resolver for targets (it owns the store and config), so code that
 * only has a Target (scheduler, IPC, session events) can run in the chat's locale.
 */
import { currentLocale, getDefaultLocale, withLocale } from './index.js';
import { type Locale, type LocaleSetting, isLocaleSetting, localeFromLanguageCode, parseLocaleSetting } from './types.js';

export interface LocaleInputs {
  chat?: LocaleSetting | string;
  bot?: LocaleSetting | string;
  global?: LocaleSetting | string;
  /** Telegram from.language_code of the current (or last seen) sender. */
  languageCode?: string;
  fallback?: Locale;
}

export function resolveLocale(o: LocaleInputs): Locale {
  const fallback = o.fallback ?? getDefaultLocale();
  const first = [o.chat, o.bot, o.global].map(parseLocaleSetting).find((v) => v !== undefined);
  if (first === undefined) return fallback;
  if (first === 'auto') return localeFromLanguageCode(o.languageCode) ?? fallback;
  return first;
}

/**
 * Process default from a config's `locale` plus whether a config file existed:
 * set → that locale ("auto" → env, else en); missing in an existing config → zh-TW
 * (current users keep their language); no config at all → env (TGMUX_LOCALE, LANG), else en.
 */
export function defaultLocaleFor(configLocale: unknown, configExists: boolean, env: NodeJS.ProcessEnv = process.env): Locale {
  const set = parseLocaleSetting(configLocale);
  const fromEnv = (): Locale | undefined => {
    const t = parseLocaleSetting(env.TGMUX_LOCALE);
    if (t && t !== 'auto') return t;
    const v = env.LC_ALL || env.LC_MESSAGES || env.LANG;
    if (!v || v === 'C' || v === 'POSIX' || v.startsWith('C.')) return undefined;
    return v.toLowerCase().startsWith('zh') ? 'zh-TW' : 'en';
  };
  if (set === 'en' || set === 'zh-TW') return set;
  if (set === 'auto') return fromEnv() ?? 'en';
  if (configExists) return 'zh-TW';
  return fromEnv() ?? 'en';
}

// ---- target registry (set by the manager)

type TargetLike = { chatId: number; threadId?: number; bot?: string };
let targetResolver: ((t: TargetLike) => Locale) | undefined;

export function setTargetLocaleResolver(fn: ((t: TargetLike) => Locale) | undefined): void {
  targetResolver = fn;
}

/** The locale of a chat; the current one when no resolver is registered (tests, CLI). */
export function localeForTarget(t: TargetLike | undefined): Locale {
  if (!t || !targetResolver) return currentLocale();
  try {
    return targetResolver(t);
  } catch {
    return currentLocale();
  }
}

/** Run fn in the chat's locale. */
export function withTargetLocale<T>(t: TargetLike | undefined, fn: () => T): T {
  return withLocale(localeForTarget(t), fn);
}

// ---- last seen language_code per chat (for "auto" outside an update: scheduler, session events)

const lastCode = new Map<string, string>();
const codeKey = (chatId: number, bot?: string) => `${bot ?? ''}/${chatId}`;

export function rememberLanguageCode(chatId: number, bot: string | undefined, code: string | undefined): void {
  if (!code) return;
  const k = codeKey(chatId, bot);
  if (lastCode.get(k) === code) return;
  if (lastCode.size > 10_000) lastCode.clear();
  lastCode.set(k, code);
}

export function lastLanguageCode(chatId: number, bot?: string): string | undefined {
  return lastCode.get(codeKey(chatId, bot));
}

export { isLocaleSetting };
