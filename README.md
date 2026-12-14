# tgmux

Bridge Telegram chats to [Claude Code](https://docs.anthropic.com/en/docs/claude-code): one chat (or forum topic) = one Claude session, with live-streamed replies.

在 Telegram 裡用 Claude Code。一個私聊或一個 Forum 話題對應一個 Claude 會話，回覆即時串流。設計參考了 [botmux](https://github.com/deepcoldy/botmux)（飛書版），程式碼是重新寫的精簡版。

## 功能

- **兩種執行模式**
  - `stream`（預設）：`claude -p` 搭配 stream-json 常駐行程。結構化事件，不需要讀終端畫面。
  - `tmux`：互動式 Claude 跑在 tmux 裡，可以 `tmux attach` 進去看真正的 TUI。輸出來自 Claude 的 transcript，回合邊界由 Claude 的 `SessionStart`、`Stop`、`Notification` hook 回報。
- 私聊和 Forum 超級群的話題都支援，每個話題各自是獨立的會話
- 串流回覆：文字即時更新，工具呼叫顯示成一行摘要，超過 4096 字自動分段
- 權限審批：Claude 要執行工具時，Telegram 會出現「允許／拒絕」按鈕（tmux 模式會轉發 TUI 上的選項）
- 「⏹ 停止」按鈕和 `/stop` 可以中斷目前回合，會話會保留
- 圖片、檔案、語音：下載到本機後，把路徑交給 Claude
- `tgmux send`：Claude 可以主動傳訊息或檔案回聊天室
- 會話持久化：daemon 重啟後，stream 模式用 `--resume` 接續，tmux 模式直接接回還在跑的 tmux
- 使用者白名單（`allowedUsers`）

## 安裝

```bash
git clone <this repo> tgmux && cd tgmux
npm install && npm run build
npm link            # 選用：把 `tgmux` 指令放進 PATH
```

需要 Node.js 20 以上、tmux（tmux 類 agent 需要），以及至少一個已安裝並登入的 AI CLI（`claude`、`codex`、`agy`…）。

## 快速上手

```bash
tgmux setup      # 互動式設定，跟著提示走
tgmux doctor     # 檢查環境
```

`tgmux setup` 會依序：

1. **建立 bot**：說明怎麼在 @BotFather 用 `/newbot` 建 bot，請你貼上 token（輸入時不顯示），再用 `getMe` 驗證（會走 `HTTPS_PROXY` / `TGMUX_PROXY`）。token 存在 `~/.tgmux`，權限 600，不要放進 repo。
2. **選預設 agent**：列出 `config.agents`，標出 PATH 上找得到哪些 CLI。
3. **選預設工作目錄**和**權限模式**（`default`、`acceptEdits`、`plan`、`bypassPermissions`）。
4. **配對**：白名單還是空的時候，印出一組一次性配對碼（10 分鐘內有效）。
5. 問你要不要馬上在背景啟動。

daemon 起來之後，用自己的 Telegram 帳號私訊 bot：

```
/pair ABCD-EFGH
```

配對成功就會把你的 user id 加進 `allowedUsers`，第一位配對的人同時成為管理者（`admins`）。要加其他人就在主機上執行 `tgmux pair` 產生新的配對碼。配對碼只存雜湊值，用過或過期就失效；同一個人短時間內猜錯 5 次會被暫時擋下，一組碼總共錯 10 次就作廢。

群組用法：在 BotFather 用 `/setprivacy` 關閉 privacy mode（bot 才看得到沒有 @ 它的訊息），建立超級群並開啟 Topics，把 bot 加進去；每個話題是一個獨立會話。

### 腳本化設定

```bash
echo "$BOT_TOKEN" | tgmux setup --non-interactive --token-stdin \
  --agent claude --cwd ~/projects/app --permission-mode acceptEdits \
  --allowed-users 123456789 --start
```

也可以用環境變數 `TGMUX_BOT_TOKEN` 提供 token。完整參數見 `tgmux setup --help`。

### config.json

| 欄位 | 預設 | 說明 |
|---|---|---|
| `allowedUsers` | `[]` | 允許使用的 Telegram user id；空陣列代表拒絕所有人。通常由 `/pair` 自動加入 |
| `admins` | `[]` | 管理者（`allowedUsers` 的子集），第一位配對的人自動加入 |
| `defaultCwd` | `~` | 新會話的工作目錄 |
| `defaultMode` | `stream` | `stream` 或 `tmux` |
| `permissionMode` | `acceptEdits` | 傳給 `claude --permission-mode` |
| `claudeBin` | `claude` | Claude Code 執行檔 |
| `extraArgs` | `[]` | 每次啟動 claude 時額外加上的參數 |
| `idleMinutes` | `30` | stream 模式閒置多久就停掉行程（會話保留，下次會接續） |
| `editIntervalMs` | `1500` | 串流訊息兩次編輯之間的最短間隔 |

要走 proxy 的話，設定 `HTTPS_PROXY`（或 `TGMUX_PROXY`）。

## 執行與維運

```bash
tgmux start -d           # 背景執行，日誌寫到 ~/.tgmux/logs/tgmux.log
tgmux status             # daemon 狀態、保活方式、目前的會話
tgmux logs [-f] [-n 50]  # 看日誌（-f 持續跟隨）
tgmux stop | restart
tgmux start              # 前景執行
tgmux start --console    # 不連 Telegram，用終端模擬聊天，方便測試
tgmux list               # 列出會話
tgmux attach <id 前綴>    # 進入 tmux 模式的會話（離開時按 Ctrl-b d）
```

### 開機自動啟動、當掉自動重啟

```bash
tgmux service install            # 有 systemd --user 就裝 user unit，否則加一行 crontab
tgmux service install --dry-run  # 只印出會寫入的內容
tgmux service uninstall
```

- **systemd**：寫入 `~/.config/systemd/user/tgmux.service`（`Restart=on-failure`），啟用後 `tgmux start/stop/restart` 會改用 `systemctl --user`。伺服器登出後也要繼續跑，執行一次 `sudo loginctl enable-linger $USER`。
- **cron**：每 5 分鐘呼叫 `scripts/run.sh`，沒在跑就拉起來。`tgmux stop` 之後不會被 cron 拉回來，直到你再執行 `tgmux start`。
- 兩種方式都會讀 `~/.tgmux/env`（`KEY=VALUE`，每行一個），把 `PATH`（node、claude 等所在目錄）和 `HTTPS_PROXY` 寫在這裡。這個檔案權限設成 600。
- 用非預設的 `TGMUX_HOME` 時，unit 名稱會帶上一段雜湊，多個實例可以並存。

`tgmux doctor` 會檢查 Node 版本、tmux、各 agent 的執行檔與 `--version`、token 是否存在（不會印出來）、能否透過 proxy 連到 Telegram、socket 路徑長度、`~/.tgmux` 裡的檔案權限，以及 systemd/cron 狀態，每一項失敗都附上修正方式。不想連網可以加 `--offline`。

## 聊天指令

| 指令 | 作用 |
|---|---|
| `/new [路徑]` | 開新會話 |
| `/stop` | 中斷目前回合 |
| `/status` | 查看會話狀態 |
| `/cd <路徑>` | 切換工作目錄（會開新會話，因為 Claude 的歷史依目錄保存） |
| `/mode stream\|tmux` | 切換執行模式 |
| `/attach` | 顯示 tmux attach 指令 |
| `/close` | 關閉會話 |

其他以 `/` 開頭的訊息會原樣交給 Claude。

## 架構

```
Telegram ──long polling──▶ tg.ts ──▶ manager.ts ──▶ runners/stream.ts  (claude -p, stream-json)
   ▲                                   │   ▲        runners/tmux.ts    (tmux + transcript + hooks)
   └──── reply.ts (throttled edits) ◀──┘   │
                                  ipc.ts ◀─┴── `tgmux send` / `tgmux hook`  (unix socket + per-session secret)
```

- 會話鍵是 `chatId:threadId`。狀態存在 `~/.tgmux/state.json`（權限 600）。
- 子行程拿不到 bot token：`TGMUX_*`、`BOTMUX_*`、`CLAUDECODE*` 這些環境變數會先清掉。tmux 模式使用獨立的 socket（`tmux -L tgmux`）。
- `tgmux send` 和 hook 呼叫都要帶每個會話各自的 secret，只能操作自己的會話。

## 安全

bot 能在你的機器上執行指令，等於一個遠端 shell。`allowedUsers` 一定要設定，token 檔案要維持 600 權限。`permissionMode: bypassPermissions` 只建議在隔離環境使用。

## 開發

```bash
npm run build && npm test
```
