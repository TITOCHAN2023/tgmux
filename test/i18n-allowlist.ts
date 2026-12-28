/**
 * Intentional CJK literals outside the catalogs (test/i18n.test.ts). Only input parsing
 * belongs here: Chinese time expressions (每天9:00), Chinese command aliases, character
 * classes. Never user-visible output: that goes into src/i18n/catalog/*.
 * `pattern` is matched against the literal's source text (quotes included).
 */
export interface Allow {
  file: string;
  pattern: RegExp;
  reason: string;
}

export const ALLOW: Allow[] = [
  { file: 'src/tg.ts', pattern: /一-鿿/, reason: 'filename character class keeps CJK letters' },
  { file: 'src/access/modes.ts', pattern: /綁定: 'bind'.*解綁: 'unbind'/, reason: '/oncall Chinese subcommand aliases (綁定/解綁/狀態) next to bind/unbind/status (input parsing)' },
  { file: 'src/chatcmd/features.ts', pattern: /^'預設'$/, reason: '/model and /effort accept 預設 as an alias of default / reset (input parsing)' },
  { file: 'src/project/store.ts', pattern: /；;·/, reason: '--remaining splits on full-width or ASCII semicolons (input parsing)' },
  { file: 'src/decide/service.ts', pattern: /\[=:：\]/, reason: 'decide option "A=…" also accepts a full-width colon (input parsing)' },
  { file: 'src/botmux/codex-app-cot.ts', pattern: /^'。！？!\?'$/, reason: 'ported botmux parser: sentence-end punctuation set for Codex commentary (input parsing)' },
  { file: 'src/adapters/cli/traex-footer.ts', pattern: /无法访问 Git 仓库/, reason: 'ported botmux parser: a notice line TRAE CLI prints in Chinese (screen parsing)' },
  { file: 'src/adapters/cli/traex.ts', pattern: /'＠'/, reason: 'a full-width @ in a session title keeps the TUI from opening its file picker (input sent to the CLI)' },
  { file: 'src/adapters/cli/zcode.ts', pattern: /输入提示词|输入内容会排队|队列（/, reason: 'ported botmux parser: ZCode shows these lines in Chinese or English (screen parsing)' },
  { file: 'src/adapters/services/doubao-transcript.ts', pattern: /需求|已|搜索|读取|。！？/, reason: 'ported botmux parser: headings and tool status lines in Doubao exports (transcript parsing)' },
  { file: 'src/adapters/services/zcode-session.ts', pattern: /会话/, reason: 'ported botmux parser: the label before a session id in a prompt (input parsing)' },
  { file: 'web/dashboard/i18n.js', pattern: /繁體中文|简体中文|日本語/, reason: 'language names, each in its own script' },
  { file: 'src/i18n/types.ts', pattern: /繁體中文|简体中文|日本語/, reason: 'language names, each in its own script' },
  { file: 'web/dashboard/forms.js', pattern: /\[\\s,，\]\+/, reason: 'id list input accepts a full-width comma' },
  { file: 'web/dashboard/tabs/groups.js', pattern: /\[\\s,，\]\+/, reason: 'user-id input accepts a full-width comma' },
  { file: 'web/dashboard/tabs/workflows.js', pattern: /已經存在\|already exists/, reason: 'matches the server "already exists" error (zh or en) to offer overwrite' },
  { file: 'src/manager.ts', pattern: /every 2h \| 30m \| 每天9:00/, reason: 'SYSTEM_PROMPT (English) shows the agent that schedule accepts Chinese time expressions (input syntax)' },
  { file: 'src/hooks/recovery.ts', pattern: /額度\|限額/, reason: 'QUOTA_RE matches Chinese quota errors from CLIs (input parsing)' },
  { file: 'src/voice/engines.ts', pattern: /。！？/, reason: 'sentence splitter character class includes CJK punctuation' },
  { file: 'src/sendmode/prompts.ts', pattern: /_\.。\]/, reason: 'sentinel line matcher strips a trailing CJK full stop (input parsing)' },
  { file: 'src/usage/ledger.ts', pattern: /가-힣/, reason: 'display-width character class (wide CJK / Hangul glyphs)' },
  { file: 'src/cli.ts', pattern: /30m, 每天9:00; --until-done/, reason: 'USAGE (English) shows that schedule accepts Chinese time expressions (input syntax)' },
  { file: 'src/setup.ts', pattern: /^'(是|好|否|不)'$/, reason: 'setup y/n prompt also accepts Chinese yes/no answers (input parsing)' },
  { file: 'src/config-writer.ts', pattern: /\[\\s,，\]\+/, reason: 'id list input accepts a full-width comma' },
  { file: 'src/schedule/spec.ts', pattern: /^(?:[^　-〿㐀-鿿＀-￯]|[〇「」一七三上下两个中九二五今作個兩八六凌分十午半号后周四天小工後拜整日早时明星時晚晨月期每点礼禮秒號週鐘钟零點])*$/, reason: 'Chinese time-expression parser (每天9:00, 每週一, 30分鐘後, 明天9點): only parser vocabulary/numerals and quote characters' },
  { file: 'src/schedule/commands.ts', pattern: /^(?:[^　-〿㐀-鿿＀-￯]|[「」专信修停列删刪启啟單執复完專属屬復恢成执改新日暂暫曆清独獨用禁私立紀編聊行表訊記話誌認认话輯錄除静靜領題领题默])*$/, reason: '/schedule Chinese action aliases (列表/刪除/暫停…), prompt keywords (靜默/新話題/私訊) and 「」 quotes (input parsing)' },
  { file: 'src/schedule/scheduler.ts', pattern: /^\/\[,，\]\/$/, reason: 'keyword list input accepts a full-width comma' },
  { file: 'src/group/mtproto.ts', pattern: /^\/輸入已結束\|input closed\/$/, reason: 'recognizes the terminal prompt\'s "input closed" error in either locale' },
  { file: 'src/group/title.ts', pattern: /^(?:[^　-〿㐀-鿿＀-￯]|[。「」『』标標題题！：？])*$/, reason: 'cleans AI title output: strips a "標題:" prefix and CJK quotes / punctuation (input parsing)' },
  { file: 'src/workflow/commands.ts', pattern: /^'(列表|執行|执行|新增|狀態|紀錄|取消)'$/, reason: '/workflow Chinese subcommand aliases (input parsing)' },
  { file: 'src/workflow/commands.ts', pattern: /「\(\[\^」\]\*\)」/, reason: '/workflow argument parser accepts 「」-quoted values (input parsing)' },
  { file: 'src/adapters/cli/claude-code.ts', pattern: /用户引用了消息\|User quoted a message/, reason: 'ported botmux parser: strips botmux envelope markers (zh or en) from Claude input (input parsing)' },
  { file: 'src/adapters/utils/claude-prompt-suggestion.ts', pattern: /（\[\^（）\]\*）/, reason: 'ported botmux parser: full-width parentheses in prompt suggestions (input parsing)' },
  { file: 'src/adapters/services/codex-transcript.ts', pattern: /^'＠'$/, reason: 'ported botmux parser: full-width at sign in Codex mention text (input parsing)' },
  { file: 'src/adapters/utils/session-rename-text.ts', pattern: /^'(＠|、)'$/, reason: 'ported botmux parser: full-width punctuation normalized in session titles (input parsing)' },
];
