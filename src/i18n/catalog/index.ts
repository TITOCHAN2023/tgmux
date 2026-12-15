/**
 * All message catalogs, merged. Each area file exports `zhTW` (source of truth) and `en`
 * (typed as Record<keyof zhTW, string>, so a missing English key fails `tsc`). Keys are
 * namespaced by area (`core.*`, `chat.*` …); test/i18n.test.ts checks there are no
 * duplicates across areas and that placeholders match between locales.
 */
import * as adapters from './adapters.js';
import * as automation from './automation.js';
import * as chat from './chat.js';
import * as cli from './cli.js';
import * as core from './core.js';
import * as dashboard from './dashboard.js';
import * as i18n from './i18n.js';
import * as integrations from './integrations.js';
import * as prompts from './prompts.js';
import * as turn from './turn.js'; // ---- chatcore
import * as workflow from './workflow.js';

export const AREAS = { adapters, automation, chat, cli, core, dashboard, i18n, integrations, prompts, turn, workflow };

export const zhTW = {
  ...adapters.zhTW,
  ...automation.zhTW,
  ...chat.zhTW,
  ...cli.zhTW,
  ...core.zhTW,
  ...dashboard.zhTW,
  ...i18n.zhTW,
  ...integrations.zhTW,
  ...prompts.zhTW,
  ...turn.zhTW,
  ...workflow.zhTW,
};

export type MessageKey = keyof typeof zhTW;

export const en: Record<MessageKey, string> = {
  ...adapters.en,
  ...automation.en,
  ...chat.en,
  ...cli.en,
  ...core.en,
  ...dashboard.en,
  ...i18n.en,
  ...integrations.en,
  ...prompts.en,
  ...turn.en,
  ...workflow.en,
};
