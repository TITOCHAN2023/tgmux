import type { BotRow } from './bots.js';
import { escapeHtml } from './render.js';
import { t } from './i18n/index.js';

/**
 * `/introduce`: the bot posts a short self-introduction (which agent it runs, what it can
 * do, how to address it) and, with several bots, its peers. In groups it also warns when
 * Telegram privacy mode keeps it from seeing ordinary messages.
 */

export interface IntroduceInput {
  name: string;
  username?: string;
  agent: string;
  agentDescription?: string;
  cwd?: string;
  /** Chat is a group / supergroup. */
  group: boolean;
  /** Bot can read all group messages: privacy mode off (getMe) or admin in this chat. undefined = unknown. */
  canReadAll?: boolean;
  /** Group context sharing is on (config groupContext.enabled). */
  groupContext: boolean;
  /** All bots of this daemon (self included), with chat membership when known. */
  peers: BotRow[];
}

/** How to turn off privacy mode, in the active locale. */
export function privacyHint(): string {
  return t('core.introduce.privacyHint');
}

/** @deprecated evaluated once at import (process default locale): use privacyHint(). */
export const PRIVACY_HINT = privacyHint();

export function introduceText(i: IntroduceInput): string {
  const me = i.username ? `@${escapeHtml(i.username)}` : escapeHtml(i.name);
  const lines = [
    t('core.introduce.hello', { me, name: escapeHtml(i.name) }),
    t('core.introduce.agent', { agent: escapeHtml(i.agent), desc: i.agentDescription ? ` — ${escapeHtml(i.agentDescription)}` : '' }),
    ...(i.cwd ? [t('core.introduce.cwd', { cwd: escapeHtml(i.cwd) })] : []),
    '',
    t('core.introduce.canDo'),
    t('core.introduce.canDo1'),
    t('core.introduce.canDo2'),
    t('core.introduce.canDo3'),
    '',
    t('core.introduce.howTo'),
    i.group
      ? t('core.introduce.howToGroup', { user: escapeHtml(i.username || i.name) })
      : t('core.introduce.howToPrivate'),
  ];
  const others = i.peers.filter((p) => !p.self);
  if (others.length) {
    lines.push('', t('core.introduce.peers'));
    for (const p of others) {
      const where = p.inChat === true ? t('core.introduce.inChat') : p.inChat === false ? t('core.introduce.notInChat') : '';
      lines.push(t('core.introduce.peer', {
          handle: p.username ? '@' + escapeHtml(p.username) : escapeHtml(p.name),
          name: escapeHtml(p.name),
          agent: p.defaultAgent ? t('core.introduce.peerAgent', { agent: escapeHtml(p.defaultAgent) }) : '',
          where: where ? t('core.introduce.peerWhere', { where }) : '',
        }));
    }
    lines.push(t('core.introduce.handoff'));
  }
  if (i.group) {
    if (i.canReadAll === false) {
      lines.push(
        '',
        t('core.introduce.privacyOn', { ctx: i.groupContext ? t('core.introduce.privacyCtx') : '', hint: escapeHtml(privacyHint()) }),
      );
    } else if (i.canReadAll && i.groupContext) {
      lines.push('', t('core.introduce.ctxOn'));
    }
  }
  return lines.join('\n');
}
