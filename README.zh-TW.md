[English](README.md) | 繁體中文

# tgmux

在 Telegram 裡使用 AI 程式開發 CLI（Claude Code、Codex、Gemini……）：一個聊天室或一個 Forum 話題對應一個 CLI 會話。

- **多種 CLI**：Claude Code、Codex、Antigravity、OpenCode、Gemini、Cursor、Copilot、Kimi 等，可跑在 tmux 裡或走結構化協定。用 `/agent` 切換。
- **即時狀態**：狀態卡顯示狀態、經過時間、工具步驟和思考；tmux agent 還會貼出即時的終端截圖。
- **用手機審批**：權限確認和 agent 的提問都會變成 Telegram 按鈕。
- **一個需求一個空間**：`/g` 為一項任務開專屬的群組（或話題），可選擇搭配自己的目錄、git worktree 和額外的 bot。
- **自動化**：定時任務、訊息觸發、多步驟 workflow、webhook 和 Trigger API。
- **跑在你自己的機器上**：單一 daemon、本機管理後台和網頁終端、加密的機敏資料、每回合輪換給 agent 的憑證。

設計參考了 [botmux](https://github.com/deepcoldy/botmux)（Lark／飛書版），程式碼是為 Telegram 重新寫的。驅動各家 CLI 的那一層正逐步直接移植自 botmux（`driver: "adapter"`，見 [Agents → botmux CLI 適配器](docs/zh-TW/guide/agents.md#botmux-cli-適配器driver-adapter)），會像 botmux 一樣在 CLI 的設定檔裡安裝 hook。

## 快速上手

**1. 安裝**（Linux 或 macOS）：

```bash
curl -fsSL https://raw.githubusercontent.com/TITOCHAN2023/tgmux/main/install.sh | bash
```

安裝程式會檢查 Node.js 和 tmux，把 tgmux 放進 `~/.tgmux/app`，把 `tgmux` 指令連結到 `~/.local/bin`，然後啟動 `tgmux setup`。setup 會要你提供 [@BotFather](https://t.me/BotFather) 發的 bot token、預設 CLI 和工作目錄，接著安裝開機服務並啟動 daemon。

**2. 配對**：setup 結尾會印出像這樣的一行：

```
👉 用你自己的 Telegram 帳號私訊 @my_tgmux_bot (https://t.me/my_tgmux_bot)，傳送：  /pair ABCD-EFGH
```

把那則訊息傳給你的 bot。你就進了白名單，而且是管理者。

**3. 跟 bot 說話。** 每則訊息都會交給 CLI，答覆回到聊天室。可以試試 `/status`、`/screenshot` 或 `/new ~/projects/app`。

其他安裝方式（npm、手動 clone）、更新與解除安裝：[維運](docs/zh-TW/guide/operations.md)。

## 需求

| | |
|---|---|
| 作業系統 | Linux 或 macOS（檔案沙箱只支援 Linux） |
| Node.js | 20 以上 |
| tmux | tmux 類 agent（`claude`、`codex`、`agy` 等）需要；3.2 以上 |
| git | 安裝程式和 `tgmux update` 會用到 |
| AI CLI | 至少安裝一個並已登入：`claude`、`codex`、`agy`、`opencode`、`gemini` 等 |
| Telegram bot | 用 @BotFather 建立；主機要連得到 `api.telegram.org`（必要時設定 `HTTPS_PROXY`） |

執行 `tgmux doctor` 可以檢查以上所有項目。

## 常用聊天指令

| 指令 | 作用 |
|---|---|
| `/new [path]` | 開新會話（可指定另一個目錄） |
| `/stop` | 中斷目前回合，會話會保留 |
| `/status` | 會話狀態：agent、目錄、狀態 |
| `/agent [id]` | 切換 CLI（Claude、Codex 等） |
| `/cd <path>` | 更換工作目錄（會開新會話） |
| `/sessions` | 這個聊天室的會話；已關閉的有「恢復」按鈕 |
| `/resume [id]` | 恢復已關閉的會話 |
| `/retry` | 重送上一則訊息 |
| `/fork <task>` | 分叉成新會話，繼承上下文 |
| `/screenshot` | 終端截圖（tmux agent） |
| `/term` | 可輸入的網頁終端連結（私訊給你） |
| `/model`、`/effort` | 用按鈕選模型和推理強度 |
| `/usage` | 這個會話和聊天室的 token 用量 |
| `/schedule …` | 定時任務，例如 `/schedule 0 9 * * 1-5 check CI` |
| `/g <name>` | 為一項任務建立專屬群組 |
| `/lang <code>` | 這個聊天室的介面語言（`en`、`zh-TW`、`zh-CN`、`ja`、`ko`、`es`） |

其他訊息、圖片和檔案都會交給 CLI。不認得的 `/指令` 會原樣傳給 CLI（例如 `/compact`）。完整清單見[指令](docs/zh-TW/guide/commands.md)。

## 更多資訊

| 主題 | 頁面 |
|---|---|
| `config.json` 所有欄位、語言設定 | [設定](docs/zh-TW/guide/configuration.md) |
| 聊天指令、管理者指令、`tgmux` CLI | [指令](docs/zh-TW/guide/commands.md) |
| 答覆如何送到 Telegram（`send` / `observe`） | [回覆方式](docs/zh-TW/guide/reply-modes.md) |
| 狀態卡、串流、終端截圖 | [狀態與截圖](docs/zh-TW/guide/status-and-screenshots.md) |
| 支援的 CLI、提問轉發、檔案沙箱 | [Agent](docs/zh-TW/guide/agents.md) |
| 用量帳本、定價、每日預算 | [用量與預算](docs/zh-TW/guide/usage-and-budgets.md) |
| 管理後台和網頁終端 | [管理後台](docs/zh-TW/guide/dashboard.md) |
| 定時任務和訊息觸發 | [定時任務](docs/zh-TW/guide/schedules.md) |
| `/g`、話題、私聊模式、群上下文 | [群組](docs/zh-TW/guide/groups.md) |
| 多個 bot、交接、其他機器上的 bot | [多 bot](docs/zh-TW/guide/multi-bot.md) |
| 多步驟 workflow | [Workflow](docs/zh-TW/guide/workflows.md) |
| Hook、Trigger API、webhook、語音 | [整合](docs/zh-TW/guide/integrations.md) |
| 插件、模型代理、決策看板 | [插件、代理、決策](docs/zh-TW/guide/plugins-proxy-decisions.md) |
| 訊息紀錄、搜尋、中心化 hub | [紀錄與 hub](docs/zh-TW/guide/history-and-hub.md) |
| 誰可以做什麼：管理員、使用者、訪客、後台角色 | [權限](docs/zh-TW/guide/permissions.md) |
| 威脅模型、機敏資料、憑證 | [安全](docs/zh-TW/guide/security.md) |
| 服務、日誌、doctor、更新、解除安裝 | [維運](docs/zh-TW/guide/operations.md) |
| 建置、測試、架構 | [開發](docs/zh-TW/guide/development.md) |

API 參考（英文）：[管理後台](docs/dashboard-api.md)、[整合](docs/integrations-api.md)、[插件](docs/plugins-api.md)、[聊天功能](docs/chat-api.md)。

## 與 botmux 的差異

- 用 Telegram 而不是 Lark／飛書：沒有互動式卡片，所以回覆是 Markdown 訊息加內嵌按鈕；按鈕不會卡住 agent（點擊會變成下一則訊息）。
- bot 不能建立 Telegram 群組，所以 `/g` 讓你用 Telegram 的聊天選擇器自己建群（或改用 Forum 話題，或透過 MTProto 用你自己的帳號建）。
- `send` 模式從畫面或協定判斷回合結束，不靠 hook；沒有最終答覆時，tmux agent 會被提醒一次，之後聊天室會收到說明和一張截圖。
- 答覆永遠不從 CLI 讀取。和 botmux 一樣，思考過程與工具進度會從 CLI 的 transcript／協定被動讀取，只用來顯示（狀態卡、`<tg-thinking>` 草稿）；`/cot off` 可隱藏，`cotEnabled: false` 完全不讀。見 [回覆方式 → 思考過程旁路](docs/zh-TW/guide/reply-modes.md#思考過程旁路cot只用來顯示)。
- 主／備 daemon 透過 hub 共用租約；會話不會在機器之間搬移。

詳情：[回覆方式 → 與 botmux 的差異](docs/zh-TW/guide/reply-modes.md#與-botmux-的差異)。

## 安全

bot 會在你的機器上執行指令，請把它當成遠端 shell：`allowedUsers` 保持精簡，只在隔離環境使用 `bypassPermissions`。見[安全](docs/zh-TW/guide/security.md)和 [SECURITY.md](SECURITY.md)。

## 授權

[MIT](LICENSE)。部分程式碼移植自 botmux（MIT）：見 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
