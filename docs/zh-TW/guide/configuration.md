# 設定

[← README](../../../README.zh-TW.md)

設定放在 `~/.tgmux/config.json`（權限 600）。`tgmux setup` 會寫入基本項目，其餘都是選用。多數變更需要 `tgmux restart`。管理者指令（`/admin …`）和管理後台會幫你寫入檔案並立即生效。

資料目錄是 `~/.tgmux`，除非設定了 `TGMUX_HOME`。

## 核心欄位

| 欄位 | 預設值 | 說明 |
|---|---|---|
| `allowedUsers` | `[]` | 可以使用 bot 的 Telegram 使用者 id。空的表示拒絕所有人。`/pair` 會幫你加入使用者 |
| `admins` | `[]` | 管理者（`allowedUsers` 的子集）。第一個配對的人會成為管理者 |
| `defaultCwd` | `~` | 新會話的工作目錄 |
| `defaultAgent` | `claude` | 新會話使用的 agent（`agents` 的鍵）；見 [Agent](agents.md) |
| `agents` | 內建清單 | 新增或覆寫 agent：`{"id": {"driver": "tui", "command": ["opencode"], "options": {...}, "sandbox": false}}` |
| `permissionMode` | `acceptEdits` | 傳給 `claude --permission-mode`（`default`、`acceptEdits`、`plan`、`bypassPermissions`） |
| `extraArgs` | `[]` | 每次啟動 Claude 時附加的參數 |
| `idleMinutes` | `30` | 閒置的無介面（stream-json）行程超過這個時間就停止；會話會保留，下次再接續 |
| `editIntervalMs` | `1500` | 串流訊息兩次編輯之間的最短間隔 |
| `replyMode` | `send` | `send`：agent 用 `tgmux send` 回覆，tgmux 不動 CLI。`observe`：tgmux 讀 CLI 的輸出（會介入）。見[回覆方式](reply-modes.md) |
| `showUsageInFooter` | `true` | CLI 有回報時，在回覆結尾顯示輸入／輸出 token 和上下文用量 |
| `streamMode` | `auto` | 回覆的串流方式：`auto`、`edit`、`draft`、`rich`。見[狀態與截圖](status-and-screenshots.md#串流streammode) |
| `screenshot` | 自動偵測 | `fonts`（`mono`、`cjk`、`emoji` 字型路徑）、`fontSize`（14）、`scale`（1.5）、`intervalMs`（10000）、`defaultMode`（`screenshot` 或 `hidden`）、`update`（`resend` 或 `edit`） |
| `locale` | `en`（見下方） | 介面語言：`en`、`zh-TW`、`zh-CN`、`ja`、`ko`、`es` 或 `auto`。也可以每個 bot 各自設定：`bots[].locale` |
| `timezone` | 主機時區 | 定時任務用的 IANA 時區（例如 `Asia/Taipei`）。`TGMUX_TIMEZONE` 優先 |
| `workCalendar` | `~/.tgmux/work-calendar.json` | `--workdays` 用的假日檔；見[定時任務](schedules.md#進階選項) |
| `schedule` | — | `{"permissions": {"create", "manage", "claim"}}`；見[定時任務](schedules.md#進階選項) |
| `workflows` | `{"enabled": true}` | `dir`（預設 `~/.tgmux/workflows`）、`maxConcurrent`（5）；見 [Workflow](workflows.md) |
| `bots` | 一個 bot | 一個 daemon 跑多個 bot；見[多 bot](multi-bot.md)。`tgmux setup --add-bot` 可新增一個 |
| `group` | — | `/g` 設定：`backend`、`workspaceChatId`、`iconColor`、`autoTitle`、`worktreeDir`、`mtproto`；見[群組](groups.md) |
| `groupContext` | `{"enabled": true, "maxMessages": 20, "maxChars": 4000}` | 被叫到時補看錯過的群組訊息；見[群組](groups.md#群上下文共享) |
| `history` | `{"enabled": true}` | 訊息紀錄：`retentionDays`、`maxPerChat`、`recordHost`；見[紀錄與 hub](history-and-hub.md) |
| `hub` | — | 多台機器共用的中心化 hub：`url`、`tokenFile`、`machineName`、`roster`、`tls`、`primary`；見[紀錄與 hub](history-and-hub.md#中心化-hub) |
| `dashboard` | `{"enabled": true, "host": "127.0.0.1", "port": 7895}` | 管理後台；另有 `publicUrl`（在反向代理後面時用）和 `termLinkMinutes`（可輸入終端連結的有效時間，預設 60）；見[管理後台](dashboard.md) |
| `ipc` | `{"turnGraceSeconds": 120, "sessionSecret": "grace"}` | 每回合憑證：`turnGraceSeconds`、`sessionSecret`（`grace`、`always`、`never`）、`secretInEnv`（預設 false）、`restartWindowMinutes`（預設 30，`0` 表示不持久化）；見[安全](security.md#每回合-ipc-憑證) |
| `pricing` | — | 用來估算費用的價目表（內嵌或 JSON 檔路徑）；見[用量與預算](usage-and-budgets.md#定價) |
| `budgets` | — | 每日上限：`{"chatDaily": {"usd": 5}, "botDaily": {"usd": 20, "tokens": 50000000}, "chats": {...}, "bots": {...}, "warnAt": 0.8}` |
| `recovery`、`resources`、`turnResults` | — | 自動重試與額度備援、runner 上限、儲存的回合結果；見[整合](integrations.md) |
| `modelProxy`、`steward` | — | 本機模型 API 代理和決策看板；見[插件、代理、決策](plugins-proxy-decisions.md) |

v0.1 的舊欄位仍可載入：`claudeBin`（設定 `claude` 指令）和 `defaultMode`（`tmux` → agent `claude`，`stream` → agent `claude-headless`），僅在沒設 `defaultAgent` 時生效。

## 聊天選項

這些可以全域設定，也可以每個 bot 各自設定（`bots[].<field>`；以 bot 的值為準）。管理後台的「Bot 設定」頁可編輯。參考：[docs/chat-api.md](../../chat-api.md#config-fields-registerconfigfields-all-per-bot-botsx-global-x-is-the-fallback)。

| 欄位 | 說明 |
|---|---|
| `blockedUsers` | 到處都被忽略的使用者（管理者和 `allowedUsers` 不能被封鎖） |
| `p2pOpen` | 任何人都可以私訊 bot 聊天（操作類指令仍需在 `allowedUsers` 裡） |
| `regularGroupMentionMode` | 群組是否需要 @：`always`（預設）、`topic`、`never`、`ambient` |
| `soloGroupMentionBypass` | 只有一個人加這個 bot 的群組不需要 @（預設 true） |
| `defaultOncall` | `{enabled, workingDir}`：該 bot 的使用者把它加進群組或在群組裡說話時，把群組綁定到這個目錄（值班） |
| `restrictGrantCommands` | 訪客（被授權的使用者）只能說話，不能用斜線指令 |
| `canTalkDaemonCommands` | 訪客可以執行的 tgmux 指令，例如 `["status", "help"]` |
| `grantDefaultMinutes`、`grantDefaultQuota` | 授權卡的預設值（60 分鐘、3 則訊息） |
| `autoGrantRequestCards` | 群組裡未授權的人 @ bot 時，貼出申請卡（預設 true） |
| `grantRequestToOwnerDm` | 改把申請卡傳到管理者的私聊 |
| `defaultModel`、`defaultEffort` | 新會話的模型和推理強度 |
| `pinStreamingCard` | 在群組釘選執行中的狀態卡（需要釘選權限） |
| `cardCommandButtons` | 狀態卡上最多 4 個斜線指令按鈕，例如 `[{"label": "🗜 Compact", "command": "/compact"}]` |
| `longTaskReminderMinutes` | 回合執行這麼久時貼出提醒（會重複；0 表示關閉） |
| `footerSignature` | 附加在最終回覆結尾的文字 |
| `hideLocalAddresses` | 從回覆中移除主機路徑和本機位址 |
| `feedback` | 最終回覆上的 👍 / 👌 / 👎 按鈕：`{"enabled": true, "reasons": [...]}` |
| `customPassthroughCommands`、`disabledPassthroughCommands` | 額外傳給 CLI 的斜線指令，或被拒絕的指令 |
| `assistantMode`、`assistantTemplateDir` | 個人助理模式：每個會話一位擁有者、每位擁有者一個目錄、必須使用沙箱；範本檔會複製進去 |
| `autoStartOnGroupJoin` | 白名單使用者把 bot 加進群組時，開啟會話並打招呼 |
| `autoStartOnNewTopic` | 建立 forum 話題時開啟會話 |
| `welcomeDm` | bot 第一次上線時私訊管理者一次（預設 true） |
| `idleAutoCompact` | 新會話的 `/idlecompact` 預設值：`{enabled, minutes}` |

只能每個 bot 各自設定的欄位：`name`、`tokenSecret`、`defaultAgent`、`defaultCwd`、`allowedUsers`、`admins`、`allowedBots`、`capabilities`、`description`、`groupCreation`。見[多 bot](multi-bot.md)。

## 代理

設定 `HTTPS_PROXY`（或優先採用的 `TGMUX_PROXY`；`https_proxy` 和 `ALL_PROXY` 也可以）。`tgmux service install` 會把目前的值複製到 `~/.tgmux/env`，讓服務也使用它。

## 語言

tgmux 支援英文和繁體中文（`en`、`zh-TW`）。

- **每個聊天室**：`/lang <代碼>|auto|reset` 設定目前聊天室的語言（`reset` 移除聊天室的設定）；只輸入 `/lang` 會列出所有語言。
- **設定檔**：`locale` 設全域，`bots[].locale` 設每個 bot。`auto` 跟隨發話者的 Telegram App 語言，tgmux 沒有的語言用英文。簡體字和 `zh-CN`／`zh-SG`／`zh-MY` 用 `zh-CN`，其他中文用 `zh-TW`。
- **優先順序**：聊天室 > bot > 全域 > 預設。
- **預設**：新安裝跟隨 `LANG` / `TGMUX_LOCALE`，否則用英文。沒有 `locale` 的既有設定檔維持繁體中文，所以升級不會改變你看到的語言。
- **CLI 輸出**跟隨設定檔的 `locale`，否則看 `LANG`。
- **管理後台**：標題列有語言切換。
- **給 agent 的提示**：中文聊天室用中文，其他語言一律用英文。
- **翻譯品質**：英文和繁體中文是人工撰寫；簡體中文由繁體轉換；日文、韓文、西班牙文是機器翻譯。某個語言缺少的文字會顯示英文。歡迎指正。

新增語言：在 `src/i18n/types.ts` 的 `LOCALE_INFO` 和 `web/dashboard/i18n.js` 的 `LOCALE_NAMES` 加上它。接著用 `node --import tsx scripts/i18n.mts missing <代碼> todo.json` 匯出待翻譯的文字，翻完用 `... import <代碼> todo.json` 匯入。之後新增的文字也用這兩個指令補上。

## 環境變數

| 變數 | 作用 |
|---|---|
| `TGMUX_HOME` | 資料目錄（預設 `~/.tgmux`） |
| `TGMUX_BOT_TOKEN` | 用這個 bot token 取代機敏資料庫（其他 bot 用 `TGMUX_BOT_TOKEN_<NAME>`） |
| `TGMUX_PROXY`、`HTTPS_PROXY` | Telegram 用的代理 |
| `TGMUX_LOCALE` | 新安裝的預設語言 |
| `TGMUX_TIMEZONE` | 定時任務的時區 |
| `TGMUX_MASTER_KEY` | 機敏資料庫的主金鑰，取代 `secrets.key`；見[安全](security.md) |
| `TGMUX_SOCK` | IPC socket 路徑（預設 `~/.tgmux/run/tgmux.sock`） |
| `TGMUX_TMUX_SOCKET` | tmux 伺服器名稱（預設 `tgmux`），用來隔離測試用的 daemon |
| `TGMUX_NO_CANVAS` | `1` = 只用文字截圖 |
| `TGMUX_FONT_MONO`、`TGMUX_FONT_CJK`、`TGMUX_FONT_EMOJI` | 截圖字型 |
| `TGMUX_NO_SYSTEMD` | 讓 `tgmux service install` 改用 cron 而不是 systemd |
| `TGMUX_NODE` | `bin/tgmux` 和 cron 腳本使用的 Node 執行檔 |
