# 維運

[← README](../../../README.zh-TW.md)

安裝、設定、執行、更新和移除 tgmux。

## 安裝

### 安裝程式（建議）

```bash
curl -fsSL https://raw.githubusercontent.com/TITOCHAN2023/tgmux/main/install.sh | bash
```

它做的事，一步一步來：

1. 檢查 Node.js 20+、npm 和 git（缺少時會印出如何用 nvm 或套件管理員取得 Node；它自己絕不安裝系統套件），缺少 tmux 時會警告。
2. 把儲存庫 clone 到 `~/.tgmux/app`，已經在那裡的話就用 `git pull` 更新。
3. 執行 `npm ci` 並建置 `dist/`，然後移除選用的 MTProto 套件 `telegram`（除非有指定，見下方）。`@napi-rs/canvas`（PNG 截圖）會保留。
4. 連結 `~/.local/bin/tgmux`，若 `~/.local/bin` 不在 `PATH` 上會告訴你。
5. 有終端機可以提問時執行 `tgmux setup`（用 curl 管線傳入時也可以），否則印出下一步要執行的指令。如果 tgmux 已經設定過，就保留你的設定，改為重啟執行中的 daemon。

重複執行是安全的：它會更新程式碼，並保留 `~/.tgmux` 裡的所有東西。

選項和變數（選項要放在 `bash -s --` 後面，例如 `curl … | bash -s -- --no-setup`）：

| 選項／變數 | 作用 |
|---|---|
| `--no-setup` | 只安裝；之後自己執行 `tgmux setup` |
| `--with-mtproto`（別名 `--with-optional`） | 另外保留 `telegram`（gramjs，用於 `/g` 真群組）。已經裝了的話本來就會保留 |
| `--no-screenshots` | 移除 `@napi-rs/canvas`：終端截圖改以文字傳送。預設會保留，截圖是 PNG；缺少時 `tgmux doctor` 會警告並印出一行修復指令 |
| `--uninstall` | 移除 tgmux（見[解除安裝](#解除安裝)） |
| `TGMUX_HOME` | 資料目錄（預設 `~/.tgmux`） |
| `TGMUX_DIR` | 程式碼目錄（預設 `$TGMUX_HOME/app`） |
| `TGMUX_REF` | 分支、標籤或 commit（預設 `main`） |
| `TGMUX_REPO` | 要 clone 的 Git URL（預設 `https://github.com/TITOCHAN2023/tgmux.git`；測試時可用本機路徑或 `file://` URL） |
| `TGMUX_BIN_DIR` | 指令連結放在哪裡（預設 `~/.local/bin`） |
| `HTTPS_PROXY` | git、npm 使用，並透過 `~/.tgmux/env` 供 daemon 使用 |

### 手動安裝

```bash
git clone https://github.com/TITOCHAN2023/tgmux ~/.tgmux/app && cd ~/.tgmux/app
npm ci && npm run build
ln -s ~/.tgmux/app/bin/tgmux ~/.local/bin/tgmux
tgmux setup
```

`npm install -g github:TITOCHAN2023/tgmux` 已經接好（`prepare` 會建置 `dist/`，`files` 列出要發布的內容），但全域 git 安裝在 npm 10 和 11 上不可靠，可能留下指向已刪除暫存目錄的連結。請優先用安裝程式或手動步驟。

## 設定精靈

`tgmux setup` 會依序帶你做：

1. **語言**（英文、繁體中文，或依每位 Telegram 使用者自動判斷）。
2. **Bot token**：說明如何在 @BotFather 用 `/newbot` 建立 bot；貼上 token（輸入時隱藏）。它會用 `getMe` 驗證（透過 `HTTPS_PROXY` / `TGMUX_PROXY`），並以加密形式存在 `~/.tgmux`，權限 600。絕不要把它放進儲存庫。
3. **預設 agent**：列出 agent，並標出哪些 CLI 在你的 `PATH` 上。
4. **預設工作目錄**和**權限模式**（`default`、`acceptEdits`、`plan`、`bypassPermissions`）。
5. **配對**：白名單是空的時候，產生一次性配對碼（10 分鐘內有效）。
6. 選用：`/g --topic` 工作區群組、更多 bot。
7. **開機服務**：安裝 `tgmux service install`（預設是），並寫入 `~/.tgmux/env`。
8. **啟動**：啟動 daemon，然後印出配對那一行：`👉 用你自己的 Telegram 帳號私訊 @your_bot，傳送：  /pair ABCD-EFGH`。

用你自己的帳號把 `/pair` 訊息傳給你的 bot。你會加入 `allowedUsers`，而且身為第一個人，也會成為 `admins`。之後要加人，執行 `tgmux pair`（或在聊天室用 `/admin pair`），請對方傳送新的配對碼。更多配對說明：[指令 → 配對](commands.md#配對)。

再次執行 `tgmux setup` 時，會先問要沿用目前的 bot、新增另一個，還是更換 token。貼上別的 bot 的 token 不會直接取代目前的：精靈會說明有幾個群組會失聯，並建議新增為另一個 bot。同一個 bot 的新 token 則照常儲存。

使用群組時，請在 @BotFather 用 `/setprivacy` 關閉隱私模式，bot 才看得到沒有 @ 它的訊息。見[群組](groups.md)。

### 腳本化設定

```bash
echo "$BOT_TOKEN" | tgmux setup --non-interactive --token-stdin \
  --agent claude --cwd ~/projects/app --permission-mode acceptEdits \
  --allowed-users 123456789 --service --start
```

token 也可以來自 `TGMUX_BOT_TOKEN`。`--service` 安裝開機服務，`--start` 啟動 daemon，`--no-pair` 跳過配對碼。`tgmux setup --help` 列出所有旗標，包括 `--add-bot` 和 `--workspace-chat`。token 若屬於另一個 bot，要加 `--replace-bot` 才會取代目前的；`tgmux secret set bot-token` 也一樣，要加 `--replace`。

## 執行

```bash
tgmux start -d           # 在背景執行；日誌：~/.tgmux/logs/tgmux.log
tgmux status             # daemon 狀態、保活方式、會話（--json：機器可讀，包含 busy）
tgmux logs [-f] [-n 50]  # 顯示日誌（-f 持續追蹤）
tgmux stop | restart     # 最多等 60 秒讓執行中的回合結束；--force 不等待
tgmux start              # 在前景執行
tgmux start --console    # 不連 Telegram；在終端機裡模擬聊天室
tgmux list               # 列出會話
tgmux attach <id prefix> # 進入 tmux 會話（Ctrl-b d 離開）
tgmux dashboard          # 印出管理後台登入連結（第一行就是連結）
tgmux dashboard rotate   # 新的 token；舊連結、已登入的瀏覽器和終端連結都會失效
```

## 開機服務

```bash
tgmux service install            # 有 systemd 就裝使用者單元，否則加一行 crontab
tgmux service install --dry-run  # 印出會寫入的內容
tgmux service uninstall
```

- **systemd**：寫入 `~/.config/systemd/user/tgmux.service`（`Restart=on-failure`）。啟用後，`tgmux start/stop/restart` 會走 `systemctl --user`。要讓它在你登出伺服器後繼續執行，請執行一次 `sudo loginctl enable-linger $USER`。
- **cron**：每 5 分鐘執行 `scripts/run.sh`，daemon 沒在跑就啟動它。`tgmux stop` 之後，cron 會讓它保持停止，直到你執行 `tgmux start`。
- **`~/.tgmux/env`**：兩者都會讀這個檔案（`KEY=VALUE`，一行一個，權限 600）。`tgmux service install` 會在目前的 `PATH`（讓服務找得到 node、claude 和其他 CLI）和代理變數（`TGMUX_PROXY`、`HTTPS_PROXY`、`https_proxy`、`ALL_PROXY`、`NO_PROXY`）有設定、且檔案裡還沒有時加進去。既有的行絕不更動；`PATH` 或代理改變時請自己編輯該檔案，再執行 `tgmux restart`。
- `TGMUX_HOME` 不是預設值時，單元名稱會帶一個雜湊，所以多個實例可以並存。

## Doctor

`tgmux doctor` 會檢查 Node 版本、tmux、每個 agent 的執行檔和 `--version`、token 是否存在（不會印出來）、能否透過代理連到 Telegram、socket 路徑長度、`~/.tgmux` 裡的檔案權限、systemd / cron 狀態、每個 bot 的隱私模式、`/g` 工作區，以及沙箱工具。每個失敗項目都附有修正方式。`--offline` 跳過網路檢查。

## 更新

```bash
tgmux update            # 別名：tgmux upgrade
tgmux update --check    # 只檢查 checkout 是否落後
tgmux update --dry-run  # 印出步驟
```

對於 git checkout（安裝程式的 `~/.tgmux/app`），`tgmux update` 會：

1. 等執行中的回合結束（最多 60 秒，和 `tgmux restart` 一樣；`--force` 跳過這一步），
2. 執行 `git pull --ff-only`、`npm ci` 和 `npm run build`，然後移除 `telegram`（除非原本就裝了或加了 `--with-mtproto`；`--no-screenshots` 也會移除 `@napi-rs/canvas`），
3. 如果 daemon 原本在跑，就重啟它（對建置期間開始的回合再等一次）。

任何一步失敗時，daemon 會繼續跑舊版本。重新執行安裝程式效果相同（不含一開始的等待）。

### 靜默更新

```bash
tgmux update --when-idle             # 現在建置，等沒有人在用時才替換
tgmux update --when-idle --idle 30m  # 要全部閒置多久（預設 10m）
tgmux update --when-idle --ref main  # 改用本機的 commit 或分支，而不是上游
tgmux update --status                # 等待中／已更新／已退回
tgmux update --cancel
tgmux update --auto on               # 每天檢查一次（預設關閉）
```

開啟 `--auto on`（`config.json` 的 `update.auto`）後，daemon 每天抓一次上游分支，有新版就照 `--when-idle` 的方式更新。它會執行該分支上的任何內容，只適合用在你信任的倉庫。更新失敗並退回的版本不會重試。本機還沒推送的 commit 視為已是最新；如果兩邊分岔，日誌會寫明，不會安裝。

新版在 `~/.tgmux/update/stage` 建置，不動執行中的版本。背景 worker 會等到沒有任何會話在跑回合或背景任務、而且全部閒置滿 `--idle`，才替換版本並重啟 daemon。daemon 只是短暫不在（重啟或當掉）時會繼續等；用 `tgmux stop` 停掉的，2 分鐘後更新，並保持停止。daemon 起不來就還原成上一版（`dist.prev`）。過程不發任何聊天訊息，日誌在 `~/.tgmux/logs/update.log`。worker 等滿 7 天會放棄，重開機後也不會繼續，需要重新執行指令。只支援 git checkout。

## 重啟不會中斷回合

- 會話在 daemon 重啟後仍然存在：無介面（stream-json）會話用 `--resume` 接續，tmux 會話重新接回仍在跑的 tmux 會話。舊版產生的 systemd 單元會連 tmux 會話一起結束；`tgmux doctor` 會提醒，執行 `tgmux service install` 重新產生即可。
- 在預設的 `send` 回覆模式下，沒有任何東西依賴 transcript；見[回覆方式 → 重啟](reply-modes.md#重啟)。以下各點描述的是 `observe` 模式。
- 收到 SIGTERM 時，daemon 會送出待處理的編輯，並把進行中的回合（回覆訊息或草稿 id、開始時間、在 Claude transcript 中的位置）存進 `state.json`。
- 重啟後，Claude tmux 會話會重新接回同一則回覆訊息（或草稿），並從回合開頭重讀 transcript（不漏、不重複）；經過時間從原本的開始時間算起。如果 daemon 停機期間 Claude 已經完成、Stop hook 又沒送達，就依 transcript 的回合結束紀錄（`stop_hook_summary` / `turn_duration`）或畫面閒置來結束這個回合。
- Codex（tmux）和其他 tmux TUI 也會保留未結束的回合，並綁定同一則回覆：Codex 從 `thread/resume` 重播該回合的項目（如果還在跑就繼續追蹤，否則依紀錄結束）；agy / OpenCode 從回合開頭重讀它們的 transcript／資料庫；從畫面解析的 TUI 只會抓到重新接回之後才出現的行。窗格已不存在的回合會標為「已中斷」。沒有終端的 agent 會隨 daemon 一起結束，所以它們的回覆在關機時標為已中斷。
- Codex，新對話的第一個回合：在該回合完成之前，Codex 不會存任何可接續的東西，所以重啟後 `thread/resume` 會失敗。如果 tmux 裡的 app-server 仍載入著該 thread，tgmux 會重新加入（只接續中繼資料，或輪詢 `thread/read` 直到回合結束再訂閱）；如果 app-server 也不在了，就會開始新的對話，未結束的回覆會以錯誤結束並說明原因；請用 `/retry`。這在兩種回覆模式下都適用。
- `tgmux stop` / `tgmux restart` / `tgmux update` 在有回合執行時會警告並等待（最多 60 秒）；`--force` 不等待。請先用 `tgmux status --json` 檢查 `busy`。

## 檔案

| 路徑 | 內容 |
|---|---|
| `~/.tgmux/config.json` | 設定（[設定](configuration.md)） |
| `~/.tgmux/secrets.json`、`secrets.key` | 加密的機敏資料和它的金鑰（[安全](security.md)） |
| `~/.tgmux/env` | 開機服務的環境變數 |
| `~/.tgmux/state.json` | 會話和每個聊天室的設定 |
| `~/.tgmux/logs/tgmux.log` | daemon 日誌（達 10 MB 時輪替） |
| `~/.tgmux/history/`、`usage/`、`audit/` | 訊息紀錄、用量帳本、稽核日誌 |
| `~/.tgmux/app` | `install.sh` 安裝的程式碼 |

所有檔案的權限是 600，目錄是 700。完整清單：[SECURITY.md](../../../SECURITY.md)。

## 解除安裝

```bash
curl -fsSL https://raw.githubusercontent.com/TITOCHAN2023/tgmux/main/install.sh | bash -s -- --uninstall
```

這會停止 daemon，移除開機服務、`~/.local/bin/tgmux` 連結和 `~/.tgmux/app`。設定、機敏資料和紀錄仍留在 `~/.tgmux`；要全部移除，也請刪掉那個目錄。手動安裝的話：`tgmux stop && tgmux service uninstall`，然後刪掉 checkout 和連結。
