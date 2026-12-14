/**
 * Small i18n layer (modelled on botmux's src/i18n): flat, typed keys → template strings,
 * `{name}` interpolation and ICU-style plurals (see format.ts).
 *
 * The active locale at a call site is, in order:
 *   1. the explicit `locale` argument of t()
 *   2. the async context set with withLocale() (a Telegram update, a session event,
 *      a dashboard request: see resolve.ts for how a chat's locale is chosen)
 *   3. the process default, set by the entry point from config / env (setDefaultLocale)
 *
 * The module default before any setDefaultLocale() is zh-TW: existing behaviour for
 * library callers and tests. Entry points (daemon, CLI) choose en for fresh installs.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { en, type MessageKey, zhTW } from './catalog/index.js';
import { format, type Params } from './format.js';
import type { Locale } from './types.js';

export type { MessageKey } from './catalog/index.js';
export type { Params } from './format.js';
export * from './types.js';

const dictionaries: Record<Locale, Record<string, string>> = { 'zh-TW': zhTW, en };

let defaultLocale: Locale = 'zh-TW';
const als = new AsyncLocalStorage<Locale>();

export function getDefaultLocale(): Locale {
  return defaultLocale;
}

export function setDefaultLocale(loc: Locale): void {
  defaultLocale = loc;
}

/** The locale in effect here: the async context's, else the process default. */
export function currentLocale(): Locale {
  return als.getStore() ?? defaultLocale;
}

/** Run fn (and everything it schedules) with `loc` as the active locale. */
export function withLocale<T>(loc: Locale, fn: () => T): T {
  return als.run(loc, fn);
}

/** Translate a key. Falls back to zh-TW, then to the key itself (loud, never empty). */
export function t(key: MessageKey, params?: Params, locale?: Locale): string {
  const loc = locale ?? currentLocale();
  const tpl = dictionaries[loc]?.[key] ?? zhTW[key] ?? key;
  return format(tpl, params, loc);
}

/** True when the key exists (for dynamic keys built at runtime, e.g. `core.state.${s}`). */
export function hasKey(key: string): key is MessageKey {
  return key in zhTW;
}

/** t() for a key built at runtime; returns `fallback` (default: the key) when unknown. */
export function tDyn(key: string, params?: Params, fallback?: string, locale?: Locale): string {
  return hasKey(key) ? t(key, params, locale) : (fallback ?? key);
}

/** The whole dictionary for a locale (dashboard catalog endpoint, tests). */
export function dictionary(loc: Locale): Readonly<Record<string, string>> {
  return dictionaries[loc];
}
