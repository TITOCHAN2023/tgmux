/** `tgmux setup` step and `tgmux doctor` checks for /g (src/setup.ts, src/doctor.ts call these). */
import { Bot } from 'grammy';
import type { Config } from '../config.js';
import type { Check } from '../doctor.js';
import type { SecretStore } from '../secrets.js';
import { proxyAgent } from '../tg.js';
import { hasUserSession, loadGram } from './mtproto.js';
import { t } from '../i18n/index.js';

export function workspaceSteps(): string {
  return t('automation.group.setup.steps');
}

/** Parse a workspace chat id: supergroups are -100…; returns undefined for blank. */
export function parseWorkspaceId(s: string): number | undefined {
  const v = s.trim();
  if (!v) return undefined;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || !String(n).startsWith('-100')) throw new Error(t('automation.group.setup.badId'));
  return n;
}

/** Interactive setup step; returns a config patch (or nothing). */
export async function groupSetupStep(p: { ask(q: string, def?: string): Promise<string>; confirm(q: string, def: boolean): Promise<boolean> }, cfg: Config): Promise<Record<string, unknown> | undefined> {
  console.log(`\n${t('automation.group.setup.heading')}\n${workspaceSteps()}`);
  const cur = cfg.group?.workspaceChatId;
  if (!(await p.confirm(cur ? t('automation.group.setup.change', { cur }) : t('automation.group.setup.setNow'), false))) return undefined;
  for (;;) {
    const raw = await p.ask(t('automation.group.setup.askId'), cur ? String(cur) : undefined);
    try {
      const id = parseWorkspaceId(raw);
      return id ? { group: { ...(cfg.group ?? {}), workspaceChatId: id } } : undefined;
    } catch (e: any) {
      console.log(e.message);
    }
  }
}

export type WorkspaceProbe = (token: string, chatId: number) => Promise<{ ok: boolean; title?: string; isForum?: boolean; canManageTopics?: boolean; error?: string }>;

/** getChat + getChatMember(me) through the daemon's proxy logic; never echoes the token. */
export const probeWorkspace: WorkspaceProbe = async (token, chatId) => {
  const agent = proxyAgent();
  const apiRoot = process.env.TGMUX_TELEGRAM_API?.replace(/\/+$/, '') || undefined;
  const bot = new Bot(token, { client: { apiRoot, timeoutSeconds: 15, baseFetchConfig: agent ? { agent, compress: true } : { compress: true } } });
  try {
    const me = await bot.api.getMe();
    const chat: any = await bot.api.getChat(chatId);
    const m: any = await bot.api.getChatMember(chatId, me.id);
    return { ok: true, title: chat.title, isForum: !!chat.is_forum, canManageTopics: m.status === 'creator' || (m.status === 'administrator' && !!m.can_manage_topics) };
  } catch (e: any) {
    return { ok: false, error: String(e?.description ?? e?.message ?? e).split(token).join('<token>') };
  }
};

/** doctor: /g workspace and real-group backend. */
export async function groupChecks(cfg: Config, opts: { token?: string; offline?: boolean; store: SecretStore; probe?: WorkspaceProbe; gram?: () => Promise<unknown> }): Promise<Check[]> {
  const out: Check[] = [];
  const g = cfg.group ?? {};
  const ws = g.workspaceChatId;
  if (!ws) {
    out.push({ status: 'info', title: t('automation.group.doctor.ws'), detail: t('automation.group.doctor.wsUnset'), hint: t('automation.group.doctor.wsUnsetHint') });
  } else if (opts.offline || !opts.token) {
    out.push({ status: 'info', title: t('automation.group.doctor.ws'), detail: t('automation.group.doctor.wsOffline', { ws }) });
  } else {
    const r = await (opts.probe ?? probeWorkspace)(opts.token, ws);
    if (!r.ok) out.push({ status: 'fail', title: t('automation.group.doctor.ws'), detail: t('automation.group.doctor.wsError', { ws, error: r.error }), hint: t('automation.group.doctor.wsErrorHint') });
    else if (!r.isForum) out.push({ status: 'fail', title: t('automation.group.doctor.ws'), detail: t('automation.group.doctor.wsNoTopics', { title: r.title ?? ws }), hint: t('automation.group.doctor.wsNoTopicsHint') });
    else if (!r.canManageTopics) out.push({ status: 'fail', title: t('automation.group.doctor.ws'), detail: t('automation.group.doctor.wsNoRights', { title: r.title ?? ws }), hint: t('automation.group.doctor.wsNoRightsHint') });
    else out.push({ status: 'ok', title: t('automation.group.doctor.ws'), detail: t('automation.group.doctor.wsOk', { title: r.title ?? ws }) });
  }
  const backend = g.backend ?? 'request_chat';
  // request_chat needs no account; only mtproto / auto use the MTProto library.
  const mt = (b?: string) => b === 'mtproto' || b === 'auto';
  const wants = mt(backend) || cfg.bots?.some((b) => mt(b.groupCreation?.backend));
  let logged = false;
  try {
    logged = hasUserSession(opts.store);
  } catch {}
  if (wants || logged) {
    const pkg = await (opts.gram ?? loadGram)().then(
      () => undefined,
      (e: any) => e?.message || String(e),
    );
    if (pkg) out.push({ status: backend === 'mtproto' ? 'fail' : 'warn', title: t('automation.group.doctor.gramjs'), detail: t('automation.group.cli.notInstalledShort'), hint: t('automation.group.doctor.gramjsHint') });
    out.push(
      logged
        ? { status: 'ok', title: t('automation.group.doctor.account'), detail: t('automation.group.doctor.loggedIn', { backend }) }
        : { status: backend === 'mtproto' ? 'fail' : 'warn', title: t('automation.group.doctor.account'), detail: t('automation.group.doctor.notLoggedIn'), hint: 'tgmux group login' },
    );
  }
  return out;
}
