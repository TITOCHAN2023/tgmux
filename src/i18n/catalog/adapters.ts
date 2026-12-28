/** Message catalog: adapters (src/adapters/glue/, botmux worker notices). zh-TW is the source of truth; en must have the same keys and placeholders. */
export const zhTW = {
  // ---- startup blockers (botmux worker.startup_blocked.*)
  'adapters.blocked.folder_trust': '⚠️ {cli} 卡在資料夾信任確認：{folder}。它在等人確認是否信任這個資料夾，這則訊息還沒開始處理。請用 /screen 或 tmux attach 選擇信任，確認後會自動接著處理。',
  'adapters.blocked.login': '⚠️ {cli} 卡在登入：它在等人完成登入，這則訊息還沒開始處理。請在本機（或 tmux attach）依提示登入，登入後會接著處理。',
  'adapters.blocked.update': '⚠️ {cli} 卡在升級確認：它在等人選擇是否升級，這則訊息還沒開始處理。請 tmux attach 做出選擇，之後會接著處理。',
  'adapters.blocked.terms': '⚠️ {cli} 卡在條款確認：它在等人接受新的使用條款，這則訊息還沒開始處理。請 tmux attach 確認後繼續。',
  'adapters.blocked.api_key': '⚠️ {cli} 卡在 API key 確認：它在環境變數裡發現一個 API key，在等人選擇是否用它登入（選「Yes」改用這個 key，選「No」繼續用原本的登入方式）。這則訊息還沒開始處理，tgmux 不會替你選。請 tmux attach 做出選擇，之後會接著處理。',
  'adapters.blocked.permission_mode': '⚠️ {cli} 卡在預設權限模式確認：它在問是否把 auto mode 設為預設權限模式（選「Yes」會改動本機 {cli} 的預設設定；選「No」維持現狀）。這則訊息還沒開始處理，tgmux 不會替你選。請 tmux attach 做出選擇，之後會接著處理。',
  'adapters.blocked.folderUnknown': '目前資料夾',
  'adapters.blocked.first_run': '⚠️ {cli} 卡在首次啟動設定，這則訊息還沒開始處理，tgmux 不會替你作答。畫面如下：\n\n{screen}\n\n請在這台機器的終端機手動執行一次 `{bin}`，完成設定（含接受條款）後再傳訊息。',
  // ---- input submission (botmux worker.submit_unconfirmed)
  'adapters.ebsd.empty': 'ebsd 的輸入清掉控制字元後是空的，沒有送出。',
  'adapters.ebsd.dirty': 'ebsd 的輸入框可能留有不完整的訊息，自動清理失敗；請在終端按 Ctrl+C 清空後再試。',
  'adapters.submitFailed': '⚠️ {cli} 無法送出這則訊息：{reason}',
  'adapters.unknownCli': '未知的 CLI 適配器：{cli}',
  // ---- Codex launch-time reasoning effort gate (botmux codexReasoningEffortDroppedNotice)
  'adapters.effortDropped.unconfirmed': '這次啟動暫時沒有使用思考強度 {effort}：還無法確認 {model} 支援這個檔位，已用 CLI 預設強度啟動；設定沒有變動。',
  'adapters.effortDropped.catalog': '這次啟動沒有使用思考強度 {effort}：codex 模型目錄顯示 {model} 不支援這個檔位，已用 CLI 預設強度啟動；設定沒有變動。',
  'adapters.effortDropped.static': '這次啟動沒有使用思考強度 {effort}：拿不到 {model} 可用的 codex 模型目錄，依內建檔位表這個檔位不受支援，已用 CLI 預設強度啟動；設定沒有變動。',
  'adapters.effortDropped.defaultModel': '（CLI 預設）',
  // ---- Antigravity transcript (botmux ANTIGRAVITY_TRUNCATED_REPLY_NOTICE)
  'adapters.agyTruncatedReply': '⚠️ 這則回覆的中間部分被 Antigravity 的會話紀錄截掉了（見上方 <truncated … bytes> 處），tgmux 沒能讀到完整內容，請在終端機裡查看全文。',
};

export const en: Record<keyof typeof zhTW, string> = {
  'adapters.blocked.folder_trust': '⚠️ {cli} is stuck on a folder trust confirmation for {folder}. It is waiting for someone to decide whether to trust this folder, so this message has not been processed yet. Choose to trust it with /screen or tmux attach; processing continues automatically afterwards.',
  'adapters.blocked.login': '⚠️ {cli} is stuck at sign-in: it is waiting for someone to finish logging in, so this message has not been processed yet. Sign in on this machine (or with tmux attach); processing continues afterwards.',
  'adapters.blocked.update': '⚠️ {cli} is stuck on an update prompt: it is waiting for someone to choose whether to update, so this message has not been processed yet. Make the choice with tmux attach to continue.',
  'adapters.blocked.terms': '⚠️ {cli} is stuck on a terms confirmation: it is waiting for someone to accept updated terms, so this message has not been processed yet. Confirm it with tmux attach to continue.',
  'adapters.blocked.api_key': '⚠️ {cli} is stuck on an API key confirmation: it found an API key in its environment and is waiting for someone to choose whether to sign in with it ("Yes" switches to that key, "No" keeps the current sign-in). This message has not been processed yet, and tgmux will not choose for you. Make the choice with tmux attach to continue.',
  'adapters.blocked.permission_mode': '⚠️ {cli} is stuck on a default permission mode question: it asks whether to make auto mode the default permission mode ("Yes" changes the default setting of {cli} on this machine; "No" keeps things as they are). This message has not been processed yet, and tgmux will not choose for you. Make the choice with tmux attach to continue.',
  'adapters.blocked.folderUnknown': 'the current folder',
  'adapters.blocked.first_run': '⚠️ {cli} is stuck on its first-run setup, so this message has not been processed yet, and tgmux will not answer it for you. The screen shows:\n\n{screen}\n\nRun `{bin}` once in a terminal on this machine to finish the setup (including accepting the terms), then send your message again.',
  'adapters.ebsd.empty': 'The ebsd input was empty after removing control characters; nothing was sent.',
  'adapters.ebsd.dirty': 'The ebsd input box may still hold a partial message and could not be cleared; press Ctrl+C in the terminal, then try again.',
  'adapters.submitFailed': '⚠️ {cli} could not submit this message: {reason}',
  'adapters.unknownCli': 'unknown CLI adapter: {cli}',
  'adapters.effortDropped.unconfirmed': 'This launch does not use reasoning effort {effort} for now: support for that level on {model} is not confirmed yet, so the CLI started with its default effort. Your setting is unchanged.',
  'adapters.effortDropped.catalog': 'This launch does not use reasoning effort {effort}: the codex model catalog says {model} does not support that level, so the CLI started with its default effort. Your setting is unchanged.',
  'adapters.effortDropped.static': 'This launch does not use reasoning effort {effort}: no codex model catalog was available for {model} and the built-in table does not list that level, so the CLI started with its default effort. Your setting is unchanged.',
  'adapters.effortDropped.defaultModel': '(CLI default)',
  'adapters.agyTruncatedReply': '⚠️ The middle of this reply was cut from Antigravity\'s session log (see <truncated … bytes> above), so tgmux could not read all of it. Check the full text in the terminal.',
};
