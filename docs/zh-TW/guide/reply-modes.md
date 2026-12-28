# 回覆方式（`replyMode`）

[← README](../../../README.zh-TW.md)

agent 的答覆如何回到 Telegram。在 `config.json` 用 `"replyMode"` 設定。

| 模式 | 誰負責交付答覆 | 會動 CLI 嗎？ |
|---|---|---|
| `send`（預設） | agent 執行 `tgmux send --response-kind final` | 有 botmux adapter 的 CLI：寫入和 botmux 相同的 hook 與設定（清單見 [agents](agents.md)）；其他 TUI：不寫。答覆永遠不從 CLI 讀取（思考與工具進度只被動讀來顯示，見下文） |
| `observe` | tgmux 讀 CLI 的輸出並串流出去 | 會：透過 `--settings` 加 hook，讀 transcript／資料庫／畫面 |

## `send`（預設）：agent 用 `tgmux send` 回覆

和 botmux 的預設模式相同：使用者在 Telegram 裡看不到終端機，所以 agent 必須自己執行 `tgmux send` 來交付答覆。有 botmux adapter 的 CLI（Claude Code、Codex、Antigravity、OpenCode，以及 [agents](agents.md) 列出的其他 CLI）完全照 botmux 的方式執行，包含它安裝的 hook 與設定，動到的每個檔案都列在那一頁。本節其餘內容說明沒有 adapter 的 TUI（Gemini、通用 TUI），這時 tgmux **不會介入 CLI**：

- 它不寫 hook（不加 hook 的 `--settings`、不替 agy 裝全域 hook、不載入 OpenCode 插件），絕不從 transcript 或 CLI 的資料庫讀取答覆，也不修改使用者或全域設定。思考過程與工具進度只被動讀來顯示（[見下文](#思考過程旁路cot只用來顯示)），可以用 `/cot off` 關掉。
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

Claude 從系統提示詞拿到 `<tgmux_routing>`（怎麼回覆、回覆種類、靜默標記、@ 規則），並從 `--plugin-dir` 拿到四個技能 `tgmux-send`、`tgmux-history`、`tgmux-schedule` 和 `tgmux-bots`。Codex 從 thread 的開發者指示拿到同樣的路由規則；其他 CLI 在會話的第一則訊息拿到路由規則，並用 `tgmux skill show <name>` 讀取技能內容。會話的第一則訊息包在一個簡短的信封裡，有 `<session_id>`、`<chat>`、`<sender>` 和 `<attachments>`。之後看是哪個 CLI：

- **Claude、Codex、Antigravity**：只送你的原文。換人說話（或定時任務觸發）才再附 `<sender>`，其他區塊有內容才附；終端可能誤認成指令的文字（`!…`、`@file`、`/path`）仍包在 `<user_message>` 裡。規則一直在上下文中：Claude 放在系統提示詞，Codex 和 Antigravity 在壓縮對話或 `/clear` 後會再送一次。沒有 final 就結束的回合會提醒一次（[見下](#回合如何結束)），所以平常不用重複。
- **其他 CLI**：每則訊息都附一行 `<tgmux_reminder>` 和 `<sender>`，因為 tgmux 無法得知它們何時壓縮了對話。

`"turnReminder": true`（全域或單一 bot，Dashboard 也能設）讓所有 CLI 都恢復每則提醒，下一則訊息生效。

CLI 自己的斜線指令（例如 `/compact`）原樣傳送，不加信封，也不期待回覆。

### 回合如何結束

tmux agent（沒有 Stop hook）：送出一則訊息就開始一個回合；結束是從畫面偵測的：畫面有幾秒沒變、看得到 CLI 的輸入框，而且沒有「esc to interrupt」（Claude），或是 CLI 自己的 OSC 7501 狀態（agy）。回合結束時：

1. 已送出 final → 回合完成。
2. agent 的最後一行是 `TGMUX_NOTHING_TO_SEND`：Claude、Codex、Antigravity 從 CLI 自己的 transcript 讀，沒有 transcript 的看畫面上有沒有新出現這一行（訊息不是對它說的，或它已經用一般傳送完整回答了）→ 靜默結束，並移除狀態卡。
3. 兩者都沒有 → 向 CLI 貼一次提醒，請它用 `tgmux send --response-kind final` 交付，或印出靜默標記；如果仍然兩者都沒有，聊天室會收到說明和一張終端截圖，回合就此結束。

權限確認和選單（Claude 的「Do you want to proceed?」和 AskUserQuestion 選單、agy 的審批對話框）從畫面偵測（agy：它的 OSC 7501 `blocked` 狀態）；Telegram 會顯示「🔐 <agent> 在等你：<它在問什麼>」，附上 CLI 畫面和對應的數字按鈕，按一個就會送出按鍵。對於沒有編號的選單（agy），Enter 按鈕會標上被反白的選項。

### 協定型 agent

沒有終端的 agent（`claude-headless`、`codex`、`codex-headless`、ACP）：它們本來就是協定用戶端，所以這不算介入，工具和思考仍會依協定事件顯示在狀態卡上。回覆仍以 `tgmux send` 的 final 為準；如果 agent 沒送，就用協定自己的最終文字當備援（結尾標示「protocol final output」），只有協定也沒有文字時，才適用上面的提醒／說明流程。

### 思考過程旁路（CoT，只用來顯示）

答覆**永遠不會**從 CLI 讀取：答覆只有 agent 用 `tgmux send` 送出的內容。和 botmux 一樣，tgmux 會**被動讀取** CLI 的思考過程與工具進度，**只用來顯示**，讓狀態卡不會一直停在「思考中…」：

| CLI | 讀什麼（唯讀） |
|---|---|
| Claude（tmux） | 它自己的會話 transcript `~/.claude/projects/<目錄>/<會話 id>.jsonl`（會遵守 `$CLAUDE_CONFIG_DIR`）：thinking 區塊、工具呼叫與結果、模型、token 用量 |
| agy | 它的對話紀錄 `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`（沒有時退回精簡版）：思考、工具呼叫與結果、token 數 |
| Codex（tmux） | 它本來就會送出的 app-server 協定事件：公開的推理摘要與說明、工具項目 |
| OpenCode | 它的 SQLite 資料庫（唯讀）：已完成的 reasoning 片段、工具片段、token 用量 |

- 思考內容放進原生草稿（私聊）的 `<tg-thinking>` 區塊和狀態卡的 💭 部分；工具步驟進時間軸；觀察到的模型、effort、上下文用量，以及工作目錄與 git 分支，顯示在卡片標頭和最終答覆的頁尾。旁路暫時沒有資料時，草稿仍會顯示「思考中… 12s」，秒數持續增加；最終答覆送達後，思考內容會摺疊保留在答覆上方。
- transcript 裡的敘述文字會被丟掉：不顯示，也絕不當成答覆。不寫任何東西：不加 hook、不改設定、不動 CLI 的檔案。解析程式移植自 botmux（`src/botmux/`，MIT）。
- 盡力而為：找不到 transcript 時，卡片就維持原本的樣子。每一輪最多顯示 60,000 字的思考過程（之後顯示「…」）。
- 聊天裡 `/cot off` 隱藏、`/cot on` 恢復、`/cot show` 臨時看一次（這一輪或下一輪）、`/cot` 查狀態。bot 選項 `cotEnabled: false`（全域或單一 bot）會完全關閉旁路：新會話完全不讀。

### 用量數字

Claude（tmux）、agy 和 OpenCode 的 token 用量與上下文大小透過上面的旁路回報（`cotEnabled: false` 時沒有）；協定型 agent（stream-json、Codex app-server、ACP）照常回報；其他 TUI 只能透過 [模型代理](plugins-proxy-decisions.md)。

### 重啟

對於進行中的回合，做過哪些傳送、有沒有送出 final、有沒有發過提醒，都存在 `state.json`，不依賴 transcript。重啟後，tmux 類會話會重新接回同一張狀態卡，並在畫面閒置後依上面的規則收尾。更多資訊見[維運 → 重啟不會中斷回合](operations.md#重啟不會中斷回合)。

## `observe`：tgmux 讀 CLI 的輸出（會介入）

舊的行為：Claude（tmux）透過 `--settings` 取得 `SessionStart` / `Stop` / `Notification` / `PreToolUse` / `PermissionRequest` hook，tgmux 讀 Claude 的 transcript、agy 的 transcript、OpenCode 的 SQLite 或畫面文字，並把輸出當成回覆串流出去；權限和提問會透過 hook 變成「允許／一律允許／拒絕」按鈕，OpenCode 透過 `OPENCODE_CONFIG_CONTENT` 載入提問插件，agy 的提問需要執行 `tgmux agy-hook install`（它會寫入全域的 `~/.gemini/config/hooks.json`）。適合想要即時文字串流、不介意 tgmux 介入 CLI 的人。設定 `"replyMode": "observe"`。`tgmux send` 在這個模式下也能用（主動訊息、附件、@），但 final 不會取代串流的回覆。

## 與 botmux 的差異

- **@ 提及**：Telegram 用使用者 id（`tg://user?id=`）或 `@username`；私聊不強制三選一的規則。
- **卡片**：Telegram 沒有互動式卡片，所以沒有 `--card-json`、`card patch`、`--diff` 可收合面板、`--attention` 看板和 `--urgent` 升級；最終答覆是單一的 Markdown（rich 或 HTML）訊息，Telegram 不支援的格式會被降級。
- **`--buttons`**：botmux 用 `botmux ask` 阻塞到有人回答；tgmux 的按鈕不會阻塞，點擊會變成下一則訊息。
- **回合結束**：botmux 的 Claude 依賴 Stop / UserPromptSubmit hook；tgmux 的 `send` 模式只看畫面和協定事件，所以每回合的提醒寫在信封裡（不是 hook 注入的 system-reminder）。
- **沒有交付 final**：botmux 會退回 transcript 的最終文字；tgmux 絕不從 transcript 取答覆（只讀來顯示思考過程），所以改成「提醒一次 → 說明加截圖」。只有協定型 agent 會退回協定文字。
- **自動轉發最終回覆**：botmux 的 `replyDelivery: "transcript"` 對應 tgmux 的 `observe`，但 `observe` 串流的是所有輸出，不只是最後一則訊息，也還沒有靜默標記，以及「送出 final 之後就不再轉發」的處理。
- **群組**：Telegram bot 不能建立群組，所以 `/g` 預設使用 Telegram 的聊天選擇器（或 forum 話題，或透過 MTProto 用你自己的帳號）；見[群組](groups.md)。
- **主／備**：只有輪詢租約會在機器之間移動；botmux 還會透過外部儲存搬移會話、排程和管理後台登入。見[紀錄與 hub](history-and-hub.md#主備-daemon)。
- **進度**：在 botmux 裡，progress 預設是獨立的訊息（只有統一回覆卡時才更新卡片）；tgmux 一律寫進狀態卡（私聊是原生草稿），只有帶 @、附件或按鈕的 progress 才是獨立的訊息。
