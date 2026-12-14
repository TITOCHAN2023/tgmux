import type { BotRow } from './bots.js';
import { escapeHtml } from './render.js';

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

export const PRIVACY_HINT =
  '在 @BotFather 用 /setprivacy 選這個 bot → Disable（改完要把 bot 移出群組再加回來才生效），或把 bot 設為群組管理員';

export function introduceText(i: IntroduceInput): string {
  const me = i.username ? `@${escapeHtml(i.username)}` : escapeHtml(i.name);
  const lines = [
    `👋 我是 ${me}（tgmux bot「${escapeHtml(i.name)}」）`,
    `Agent：<code>${escapeHtml(i.agent)}</code>${i.agentDescription ? ` — ${escapeHtml(i.agentDescription)}` : ''}`,
    ...(i.cwd ? [`工作目錄：<code>${escapeHtml(i.cwd)}</code>`] : []),
    '',
    '<b>我能做什麼</b>',
    '• 在主機上用 AI 編程 CLI 讀寫程式碼、執行指令，結果串流回這裡',
    '• /schedule 定時任務（cron、每天9:00、工作日、前置條件、訊息觸發）',
    '• /sessions、/resume、/fork、/retry 管理會話；/help 看全部指令',
    '',
    '<b>怎麼叫我</b>',
    i.group
      ? `• @${escapeHtml(i.username || i.name)} 加上你的需求，或回覆我的訊息\n• 指令要帶上 bot 名稱，例如 /status@${escapeHtml(i.username || i.name)}\n• Forum 話題裡已經有我的會話時，直接說話就好`
      : '• 直接傳訊息給我',
  ];
  const others = i.peers.filter((p) => !p.self);
  if (others.length) {
    lines.push('', '<b>同一個 daemon 的其他 bot</b>');
    for (const p of others) {
      const where = p.inChat === true ? '在這個聊天室' : p.inChat === false ? '不在這個聊天室' : '';
      lines.push(`• ${p.username ? '@' + escapeHtml(p.username) : escapeHtml(p.name)}（${escapeHtml(p.name)}${p.defaultAgent ? `，agent ${escapeHtml(p.defaultAgent)}` : ''}${where ? `，${where}` : ''}）`);
    }
    lines.push('交接：在會話裡執行 <code>tgmux handoff &lt;bot&gt; \'訊息\'</code>，對方會在同一個話題接手。');
  }
  if (i.group) {
    if (i.canReadAll === false) {
      lines.push(
        '',
        `⚠️ <b>隱私模式開著</b>：我在群組裡只看得到指令、@我 和回覆我的訊息${i.groupContext ? '，群上下文共享（被叫到時補看錯過的訊息）和訊息觸發只能用到其他 bot 看到的部分' : ''}。要讓我看到所有訊息：${escapeHtml(PRIVACY_HINT)}。`,
      );
    } else if (i.canReadAll && i.groupContext) {
      lines.push('', '群上下文共享已開啟：被叫到時，我會先補看上次發言後錯過的群組訊息。');
    }
  }
  return lines.join('\n');
}
