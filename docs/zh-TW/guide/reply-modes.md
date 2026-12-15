# 回覆方式（`replyMode`）

[← README](../../../README.zh-TW.md)

agent 的答覆如何回到 Telegram。在 `config.json` 用 `"replyMode"` 設定。

| 模式 | 誰負責交付答覆 | 會動 CLI 嗎？ |
|---|---|---|
| `send`（預設） | agent 執行 `tgmux send --response-kind final` | 不會：不寫 hook、不讀 transcript、不改設定 |
| `observe` | tgmux 讀 CLI 的輸出並串流出去 | 會：透過 `--settings` 加 hook，讀 transcript／資料庫／畫面 |

## `send`（預設）：agent 用 `tgmux send` 回覆

和 botmux 的預設模式相同：使用者在 Telegram 裡看不到終端機，所以 agent 必須自己執行 `tgmux send` 來交付答覆。tgmux **不會介入 CLI**：

- 它不寫 hook（不加 hook 的 `--settings`、不替 agy 裝全域 hook、不載入 OpenCode 插件），不讀 transcript 或 CLI 的資料庫來當作回覆，也不修改使用者或全域設定。
- 它只使用 CLI 官方支援、且只作用於這個行程的旗標和環境變數：Claude 用 `--append-system-prompt`（路由規則）、`--plugin-dir`（tgmux 的技能，放在 `$TGMUX_HOME/plugins/claude`）、`--session-id`（tgmux 自己指派會話 id，重啟後用 `--resume` 接續，所以不需要 SessionStart hook）、`--allowedTools 'Bash(tgmux send:*)' …`，以及 `CLAUDE_ENV_FILE`（指向 `$TGMUX_HOME/run/claude-env.sh`，讓 Claude 的 Bash 工具在登入 shell 重設 PATH 之後仍找得到 `tgmux`）；agy 用 `AGY_CLI_OSC7501`（CLI 自己發出的狀態訊號）和 `--settings '{"permissions":{"allow":["command(tgmux send)", …]}}'`（agy 只把 `--settings` 套用在這個會話，也不會儲存；沒有它的話，agy 即使在 `auto` 模式也會在每次 `tgmux send` 之前詢問；允許清單涵蓋 `tgmux send|history|skill|bots`；用 agent 選項 `"allowTgmux": false` 可以省略，或在 `args` 傳你自己的 `--settings`，它就會取代這個設定）。

### `tgmux send`

完整參考：`tgmux skill show tgmux-send`。

```bash
tgmux send 'Progress: tests are halfway through'                       # progress（預設）
tgmux send --response-kind final --mention-back <<'EOF'
## Result
Fixed. All tests pass.
EOF
tgmux send --response-kind auxiliary --files /abs/report.pdf --no-mention 'Full report'
tgmux send --response-kind final --buttons 'Apply|Not now' --mention-back 'Apply it?'
```

- `--response-kind progress|final|auxiliary`：每個回合恰好一個 final；宣告 final 之後再送 progress 會被拒絕，補充內容請用 auxiliary。如果回合執行期間有新訊息排隊，final 會自動切換成回應那則下一個訊息（stderr 會有提示）。
- 狀態卡就是回覆：progress 寫進這個回合的狀態卡（私聊是原生草稿，群組是編輯過的訊息）；final 取代卡片的內容並成為留下來的那則訊息（rich 或 HTML），附用量結尾加上 🔁 重試 / 📸 截圖。auxiliary 回覆、私訊、附件和排隊訊息的 final 是獨立的訊息。
- 在群組裡，每次傳送必須恰好使用 `--mention <user id|id:name|@username>`、`--mention-back`（這個回合的發話者）或 `--no-mention` 其中之一；私聊可以省略。
- 附件：`--images` / `--files` / `--videos`。`--buttons 'A|B'` 的選項被點擊時，會以新訊息的形式回到同一個會話。
- 輸出是 JSON：`{"success":true,"messageId":…,"messageIds":[…],"responseKind":"final"}`；stderr 帶有給 agent 的下一步提示；失敗時結束碼不為 0。
- 內文來源：`--content-file` > 位置參數 > stdin（heredoc）。

### agent 被告知什麼

Claude 從系統提示詞拿到 `<tgmux_routing>`（怎麼回覆、回覆種類、靜默標記、@ 規則），並從 `--plugin-dir` 拿到四個技能 `tgmux-send`、`tgmux-history`、`tgmux-schedule` 和 `tgmux-bots`。Codex 從 thread 的開發者指示拿到同樣的路由規則；其他 CLI 在會話的第一則訊息拿到路由規則，並用 `tgmux skill show <name>` 讀取技能內容。每則訊息都包在一個簡短的信封裡：會話的第一則訊息有 `<session_id>`、`<chat>`、`<sender>` 和 `<attachments>`；之後只有一行 `<tgmux_reminder>` 和 `<sender>`。CLI 自己的斜線指令（例如 `/compact`）原樣傳送，不加信封，也不期待回覆。

### 回合如何結束

tmux agent（沒有 Stop hook）：送出一則訊息就開始一個回合；結束是從畫面偵測的：畫面有幾秒沒變、看得到 CLI 的輸入框，而且沒有「esc to interrupt」（Claude），或是 CLI 自己的 OSC 7501 狀態（agy）。回合結束時：

1. 已送出 final → 回合完成。
2. 畫面上出現一行 `TGMUX_NOTHING_TO_SEND`（訊息不是對它說的，或它已經用一般傳送完整回答了）→ 靜默結束，並移除狀態卡。
3. 兩者都沒有 → 向 CLI 貼一次提醒，請它用 `tgmux send --response-kind final` 交付，或印出靜默標記；如果仍然兩者都沒有，聊天室會收到說明和一張終端截圖，回合就此結束。

權限確認和選單（Claude 的「Do you want to proceed?」和 AskUserQuestion 選單、agy 的審批對話框）從畫面偵測（agy：它的 OSC 7501 `blocked` 狀態）；Telegram 會顯示「🔐 <agent> 在等你：<它在問什麼>」，附上 CLI 畫面和對應的數字按鈕，按一個就會送出按鍵。對於沒有編號的選單（agy），Enter 按鈕會標上被反白的選項。

### 協定型 agent

沒有終端的 agent（`claude-headless`、`codex`、`codex-headless`、ACP）：它們本來就是協定用戶端，所以這不算介入，工具和思考仍會依協定事件顯示在狀態卡上。回覆仍以 `tgmux send` 的 final 為準；如果 agent 沒送，就用協定自己的最終文字當備援（結尾標示「protocol final output」），只有協定也沒有文字時，才適用上面的提醒／說明流程。

### 用量數字

`send` 模式不讀 transcript，所以 Claude（tmux）和 agy 的 token 用量與上下文大小不會出現在結尾或用量帳本；協定型 agent（stream-json、Codex app-server、ACP）照常回報。

### 重啟

對於進行中的回合，做過哪些傳送、有沒有送出 final、有沒有發過提醒，都存在 `state.json`，不依賴 transcript。重啟後，tmux 類會話會重新接回同一張狀態卡，並在畫面閒置後依上面的規則收尾。更多資訊見[維運 → 重啟不會中斷回合](operations.md#重啟不會中斷回合)。

## `observe`：tgmux 讀 CLI 的輸出（會介入）

舊的行為：Claude（tmux）透過 `--settings` 取得 `SessionStart` / `Stop` / `Notification` / `PreToolUse` / `PermissionRequest` hook，tgmux 讀 Claude 的 transcript、agy 的 transcript、OpenCode 的 SQLite 或畫面文字，並把輸出當成回覆串流出去；權限和提問會透過 hook 變成「允許／一律允許／拒絕」按鈕，OpenCode 透過 `OPENCODE_CONFIG_CONTENT` 載入提問插件，agy 的提問需要執行 `tgmux agy-hook install`（它會寫入全域的 `~/.gemini/config/hooks.json`）。適合想要即時文字串流、不介意 tgmux 介入 CLI 的人。設定 `"replyMode": "observe"`。`tgmux send` 在這個模式下也能用（主動訊息、附件、@），但 final 不會取代串流的回覆。

## 與 botmux 的差異

- **@ 提及**：Telegram 用使用者 id（`tg://user?id=`）或 `@username`；私聊不強制三選一的規則。
- **卡片**：Telegram 沒有互動式卡片，所以沒有 `--card-json`、`card patch`、`--diff` 可收合面板、`--attention` 看板和 `--urgent` 升級；最終答覆是單一的 Markdown（rich 或 HTML）訊息，Telegram 不支援的格式會被降級。
- **`--buttons`**：botmux 用 `botmux ask` 阻塞到有人回答；tgmux 的按鈕不會阻塞，點擊會變成下一則訊息。
- **回合結束**：botmux 的 Claude 依賴 Stop / UserPromptSubmit hook；tgmux 的 `send` 模式只看畫面和協定事件，所以每回合的提醒寫在信封裡（不是 hook 注入的 system-reminder）。
- **沒有交付 final**：botmux 會退回 transcript 的最終文字；tgmux 對 tmux 類 agent 不讀 transcript，所以改成「提醒一次 → 說明加截圖」。只有協定型 agent 會退回協定文字。
- **自動轉發最終回覆**：botmux 的 `replyDelivery: "transcript"` 對應 tgmux 的 `observe`，但 `observe` 串流的是所有輸出，不只是最後一則訊息，也還沒有靜默標記，以及「送出 final 之後就不再轉發」的處理。
- **群組**：Telegram bot 不能建立群組，所以 `/g` 預設使用 Telegram 的聊天選擇器（或 forum 話題，或透過 MTProto 用你自己的帳號）；見[群組](groups.md)。
- **主／備**：只有輪詢租約會在機器之間移動；botmux 還會透過外部儲存搬移會話、排程和管理後台登入。見[紀錄與 hub](history-and-hub.md#主備-daemon)。
- **進度**：在 botmux 裡，progress 預設是獨立的訊息（只有統一回覆卡時才更新卡片）；tgmux 一律寫進狀態卡（私聊是原生草稿），只有帶 @、附件或按鈕的 progress 才是獨立的訊息。
