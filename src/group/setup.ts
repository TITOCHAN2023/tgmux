/** `tgmux setup` step and `tgmux doctor` checks for /g (src/setup.ts, src/doctor.ts call these). */
import { Bot } from 'grammy';
import type { Config } from '../config.js';
import type { Check } from '../doctor.js';
import type { SecretStore } from '../secrets.js';
import { proxyAgent } from '../tg.js';
import { hasUserSession, loadGram } from './mtproto.js';

export const WORKSPACE_STEPS = `/g（一個需求一個專屬空間）需要一個開啟話題的群組當「工作區」：
  1. 在 Telegram 建一個群組 → 群組設定 → 開啟「話題（Topics）」
  2. 把 bot 加進去並設為管理員，至少勾選「管理話題」
  3. 在那個群組傳 /workspace（tgmux 管理者），或在這裡填群組 id（-100 開頭）
不設定也可以：在 Forum 群組裡直接傳 /g，或在私聊用話題（BotFather 開 Threaded Mode）。`;

/** Parse a workspace chat id: supergroups are -100…; returns undefined for blank. */
export function parseWorkspaceId(s: string): number | undefined {
  const t = s.trim();
  if (!t) return undefined;
  const n = Number(t);
  if (!Number.isSafeInteger(n) || !String(n).startsWith('-100')) throw new Error('工作區群組 id 應該是 -100 開頭的數字（把群組訊息轉給 @userinfobot 之類的 bot 可以查到，或直接在群組裡傳 /workspace）');
  return n;
}

/** Interactive setup step; returns a config patch (or nothing). */
export async function groupSetupStep(p: { ask(q: string, def?: string): Promise<string>; confirm(q: string, def: boolean): Promise<boolean> }, cfg: Config): Promise<Record<string, unknown> | undefined> {
  console.log(`\n/g 工作區（選用）\n${WORKSPACE_STEPS}`);
  const cur = cfg.group?.workspaceChatId;
  if (!(await p.confirm(cur ? `目前工作區 ${cur}，要更改嗎？` : '現在設定工作區群組 id 嗎？', false))) return undefined;
  for (;;) {
    const raw = await p.ask('工作區群組 id（留空略過）', cur ? String(cur) : undefined);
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
    out.push({ status: 'info', title: '/g 工作區', detail: '未設定：/g 只能在 Forum 群組或私聊話題裡用', hint: '建一個開啟話題的群組、把 bot 設為管理員（管理話題），在群組裡傳 /workspace' });
  } else if (opts.offline || !opts.token) {
    out.push({ status: 'info', title: '/g 工作區', detail: `${ws}（未連線檢查）` });
  } else {
    const r = await (opts.probe ?? probeWorkspace)(opts.token, ws);
    if (!r.ok) out.push({ status: 'fail', title: '/g 工作區', detail: `${ws}：${r.error}`, hint: '確認 bot 在那個群組裡，且 workspaceChatId 正確（-100 開頭）' });
    else if (!r.isForum) out.push({ status: 'fail', title: '/g 工作區', detail: `「${r.title ?? ws}」沒有開啟話題`, hint: '群組設定 → 開啟「話題（Topics）」' });
    else if (!r.canManageTopics) out.push({ status: 'fail', title: '/g 工作區', detail: `bot 在「${r.title ?? ws}」不是有「管理話題」權限的管理員`, hint: '群組設定 → 管理員 → 加入 bot 並勾選「管理話題」' });
    else out.push({ status: 'ok', title: '/g 工作區', detail: `「${r.title ?? ws}」（話題已開、bot 可管理話題）` });
  }
  const backend = g.backend ?? 'topic';
  const wants = backend !== 'topic' || cfg.bots?.some((b) => b.groupCreation?.backend && b.groupCreation.backend !== 'topic');
  let logged = false;
  try {
    logged = hasUserSession(opts.store);
  } catch {}
  if (wants || logged) {
    const pkg = await (opts.gram ?? loadGram)().then(
      () => undefined,
      (e: any) => e?.message || String(e),
    );
    if (pkg) out.push({ status: backend === 'mtproto' ? 'fail' : 'warn', title: '/g 真群組（gramjs）', detail: '未安裝', hint: '在 tgmux 目錄執行 npm install telegram' });
    out.push(
      logged
        ? { status: 'ok', title: '/g 真群組帳號', detail: `已登入（後端 ${backend}）` }
        : { status: backend === 'mtproto' ? 'fail' : 'warn', title: '/g 真群組帳號', detail: '未登入', hint: 'tgmux group login' },
    );
  }
  return out;
}
