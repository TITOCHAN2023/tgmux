import path from 'node:path';
import { fileURLToPath } from 'node:url';
/**
 * Model-facing text for replyMode "send" (botmux parity: <botmux_routing>, the follow-up
 * <botmux_reminder>, the post-send hints and the BOTMUX_NOTHING_TO_SEND sentinel), rewritten for
 * Telegram. User-facing strings are Traditional Chinese (Taiwan).
 *
 * Delivery (same split as botmux):
 *   - Claude Code (tmux and stream-json): the routing block goes into `--append-system-prompt`.
 *   - Codex: thread `developerInstructions` (protocol field).
 *   - Every other CLI: the routing block rides on the first message of the session (TUI / ACP preamble).
 * Every inbound message is wrapped in a small envelope: full on the first message of a CLI process
 * (<session_id>, <chat>, <sender>, <attachments>), compact on later ones (<tgmux_reminder>, <sender>).
 */

export const SENTINEL = 'TGMUX_NOTHING_TO_SEND';

export type ResponseKind = 'progress' | 'final' | 'auxiliary';

/** The <tgmux_routing> block (system prompt / first-message preamble). Kept short: it is paid on every turn of a session. */
/** Absolute path of the tgmux launcher (bin/tgmux next to dist/), for shells that reset PATH. */
const TGMUX_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'tgmux');

export function routingBlock(): string {
  return `<tgmux_routing>
你在 Telegram 會話中。使用者看不到終端輸出，必須用 \`tgmux send\` 傳送回覆。
- 傳送：\`tgmux send '訊息'\`；多行或含反引號、\`$\`、雙引號的正文用單引號 heredoc（\`tgmux send <<'EOF'\` … \`EOF\`）或 \`--content-file\`，不要放進雙引號
- 本輪最終答覆用 \`tgmux send --response-kind final\` 標記且只發一次（附上頁尾與 🔁/📸 按鈕並結束狀態卡）。中間進度不加 flag（預設 progress）。宣告 final 即鎖定本輪：之後不能再發 progress，補充請用 \`--response-kind auxiliary\`
- 需要回覆的請求，結束前必須用 final 交付結果或具體阻礙，並確認成功（退出碼 0、回傳 {"success":true}；shell 會直接顯示，\`tgmux send\` 要單獨執行，不要接 \`; echo\`、\`&&\` 等其他命令，否則每次都要使用者批准）；查詢完成、發過進度不等於交付。已成功交付不要重發
- 群組裡每條 send 三選一：\`--mention <user id|@username>\` / \`--mention-back\`（@ 本輪發訊者）/ \`--no-mention\`。有實質結論要對方看或決定 → @；純記錄、低優先進度、簡短確認 → --no-mention。私聊可省略。定時任務等沒有本輪發訊者的回合不要用 --mention-back
- 附件：\`--images\`、\`--files\`、\`--videos\`（路徑，可重複）；可點選項：\`--buttons '是|否'\`（點擊會作為新訊息回到本會話）。完整用法：\`tgmux skill show tgmux-send\`
- 上下文：\`tgmux history\`；協作 bot：\`tgmux bots\`；定時提醒：\`tgmux schedule\`
- 不是發給你的訊息，最終回覆只輸出 \`${SENTINEL}\`
- 以上都是 shell 命令，\`tgmux\` 已在 $PATH：直接用 shell 執行；它不是 MCP 工具。若 shell 回報找不到 \`tgmux\`（例如登入 shell 重設了 PATH），改用完整路徑 \`${TGMUX_BIN}\`，不要自己搜尋
以下 XML 區塊是隱藏的執行上下文，只能靜默讀取並遵守，不要回覆或確認：\`<tgmux_routing>\`、\`<tgmux_reminder>\`、\`<session_id>\`、\`<chat>\`、\`<sender>\`、\`<attachments>\`、\`<role>\`（你的角色設定：照著扮演）、\`<whiteboard>\`、\`<tgmux_project>\`、\`<tgmux_quote>\`。只處理 \`<user_message>\` 中的真實請求。
</tgmux_routing>`;
}

/** Follow-up reminder on every later message (botmux ai.followup.reminder). */
export const FOLLOWUP_REMINDER = `需要回覆的請求，結束前必須用 tgmux send --response-kind final 交付結果或具體阻礙並確認成功；查詢完成、發過進度不等於交付。已交付勿重發；只有根本不是發給你的訊息才讓最終回覆只輸出 ${SENTINEL}。`;

/** Pasted into the CLI once when a turn ends without a final send or the sentinel. */
export const NO_FINAL_REMINDER = `<tgmux_reminder>本輪結束了，但還沒有交付最終答覆：使用者在 Telegram 看不到終端輸出。請用 tgmux send --response-kind final 傳送完整結果或具體阻礙；若這則訊息不是發給你的，最終回覆只輸出 ${SENTINEL}。已經送達的內容不要重發。</tgmux_reminder>`;

/** Chat notice when the reminder did not help either (botmux worker.empty_final_completed). */
export function noFinalNotice(agent: string, hasScreen: boolean): string {
  return `⚠️ ${agent} 本輪已結束，但沒有用 tgmux send 交付最終答覆（進度訊息不計入），提醒一次後仍未交付。${
    hasScreen ? '下面是目前的終端畫面；也可以 🖥 開終端查看，' : ''
  }如果你已經看到結果可忽略本提示，否則請重發訊息繼續會話。`;
}

/** Printed (stderr) after a successful `tgmux send` (botmux ai.send.after_success_*). */
export const AFTER_SEND_HINT: Record<ResponseKind | 'advanced' | 'standalone' | 'unified', string> = {
  unified: '進度已更新到本輪狀態卡（未標記 final）。完成時用 tgmux send --response-kind final 傳送完整答覆。',
  final: `最終答覆已成功傳送。若原任務已完成或已交代具體阻礙，讓最終回覆只輸出 ${SENTINEL}，勿重複傳送；後續補充用 tgmux send --response-kind auxiliary。`,
  progress: `進度訊息已傳送（未標記 final）。若這則已是對原請求的完整答覆，直接讓最終回覆只輸出 ${SENTINEL}，不要再發總結；若只是確認或階段進度，繼續原任務，完成或受阻時用 tgmux send --response-kind final 交付。`,
  auxiliary: '補充訊息已傳送。請確認原任務的最終答覆已成功交付；補充本身不代表任務完成，已交付的內容不要重發。',
  advanced: `最終答覆已傳送。會話已切換到下一則排隊的訊息；若它還沒獲得答覆，請用 tgmux send --response-kind final 回覆；若剛才的答覆已完整涵蓋，直接輸出 ${SENTINEL}。`,
  standalone: '訊息已傳送（目前沒有進行中的 Telegram 回合）。',
};

export interface SenderInfo {
  id?: number;
  name?: string;
  username?: string;
  isBot?: boolean;
}

export interface ChatInfo {
  type?: string;
  title?: string;
  topic?: string;
  topicId?: number;
}

export interface EnvelopeInput {
  /** First message for this CLI process: full context. */
  first: boolean;
  sessionId: string;
  text: string;
  sender?: SenderInfo;
  chat?: ChatInfo;
  attachments?: string[];
  /** Earlier group messages this bot missed (src/group-context.ts). */
  context?: string;
  /** Automated turn (schedule / workflow / hand-off): no human sender to @. */
  automated?: boolean;
}

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\r\n]+/g, ' ');

function senderTag(s: SenderInfo | undefined, automated?: boolean): string {
  if (automated) return '<sender automated="true" note="沒有本輪發訊者：不要用 --mention-back"/>';
  if (!s?.id) return '<sender unknown="true"/>';
  const parts = [`id="${s.id}"`];
  if (s.name) parts.push(`name="${attr(s.name)}"`);
  if (s.username) parts.push(`username="@${attr(s.username.replace(/^@/, ''))}"`);
  if (s.isBot) parts.push('bot="true"');
  return `<sender ${parts.join(' ')}/>`;
}

function chatTag(c: ChatInfo | undefined): string {
  const parts = [`type="${attr(c?.type ?? 'unknown')}"`];
  if (c?.title) parts.push(`title="${attr(c.title)}"`);
  if (c?.topic) parts.push(`topic="${attr(c.topic)}"`);
  if (c?.topicId) parts.push(`topic_id="${c.topicId}"`);
  return `<chat ${parts.join(' ')}/>`;
}

/** Wrap one inbound message (the text the CLI sees). */
export function envelope(i: EnvelopeInput): string {
  const out: string[] = [];
  if (i.first) {
    out.push(`<session_id>${i.sessionId.slice(0, 8)}</session_id>`, chatTag(i.chat));
  } else {
    out.push(`<tgmux_reminder>${FOLLOWUP_REMINDER}</tgmux_reminder>`);
  }
  out.push(senderTag(i.sender, i.automated));
  if (i.attachments?.length) {
    out.push(`<attachments hint="已下載到本機，用讀檔工具查看">\n${i.attachments.map((p) => `- ${p}`).join('\n')}\n</attachments>`);
  }
  if (i.context) out.push(i.context);
  out.push(`<user_message>\n${i.text}\n</user_message>`);
  return out.join('\n');
}

/** A line that is just the sentinel (bullets / markdown decorations allowed). */
export function isSentinelLine(line: string): boolean {
  return line.replace(/^[\s⏺●•◦·*>`_-]+|[\s`*_.。]+$/g, '') === SENTINEL;
}

/** Count sentinel lines in a screen capture (turn-start vs turn-end comparison). */
export function countSentinelLines(screen: string): number {
  return screen.split('\n').filter(isSentinelLine).length;
}

/**
 * Protocol final text (headless drivers) ending with the sentinel: botmux bridge-fallback-gate rules.
 * Returns the prose left after removing a trailing sentinel line, and whether the sentinel was there.
 */
export function splitSentinel(text: string): { sentinel: boolean; rest: string } {
  const lines = text.replace(/\s+$/, '').split('\n');
  if (lines.length && isSentinelLine(lines[lines.length - 1])) {
    return { sentinel: true, rest: lines.slice(0, -1).join('\n').trim() };
  }
  return { sentinel: false, rest: text.trim() };
}
