# 管理後台與網頁終端

[← README](../../../README.zh-TW.md)

daemon 啟動時，會在 `127.0.0.1:7895` 開一個網頁管理後台，可以看會話清單（名稱、agent、聊天室／話題、目錄、狀態、attach 指令）、中斷回合、關閉會話、依日期／agent／聊天室／會話／模型查看 token 用量，也能看設定（敏感欄位會遮蔽）、每個 agent 的執行檔找不找得到，以及 daemon 最近的日誌。

「已關閉」分頁列出最近關閉的會話（名稱或最後一則訊息、agent、聊天室／話題、關閉時間）；按「恢復」會回到原本的聊天室或話題，接續同一個 CLI 會話（與聊天室裡 `/sessions` 的 ▶ 按鈕相同；如果那裡有進行中的會話，會先關閉它並通知該聊天室）。

```bash
tgmux dashboard          # 印出 http://127.0.0.1:7895/?token=…，用瀏覽器開啟
```

- 第一次開啟 token 連結後，瀏覽器會記住登入狀態（HttpOnly、SameSite=Strict 的 cookie，30 天），token 也會從網址列移除。
- 只監聽本機。要從別台電腦開啟，請用 SSH 轉發：`ssh -L 7895:127.0.0.1:7895 <host>`；或放在 TLS 反向代理後面並設定 `dashboard.publicUrl`。
- 這個連結等同管理者密碼，所以不要貼在群組裡。若外洩，請執行 `tgmux dashboard rotate`。

## Mini App 與角色

`dashboard.publicUrl` 是 https 時，Telegram 使用者可以透過 Mini App 登入：在私聊輸入 `/dash`，bot 會回覆一個開啟管理後台的按鈕。

| 角色 | 方式 | 可以做 |
|---|---|---|
| owner | `tgmux dashboard` 的 token 連結 | 全部，包括主機終端和新增 bot |
| admin | `admins` 中的使用者用 Mini App 登入 | 所有管理功能 |
| viewer | 白名單使用者用 Mini App 登入，且需要 `dashboard.miniApp.viewers: true` | 唯讀頁面 |

```json
"dashboard": {
  "publicUrl": "https://dash.example.com",
  "miniApp": { "enabled": true, "viewers": false, "maxAgeSeconds": 3600, "menuButton": true }
}
```

把人從 `admins` 或 `allowedUsers` 移除後，在他下一次請求時生效。`tgmux dashboard rotate` 會讓所有人登出。API 與安全細節：[docs/dashboard-api.md](../../dashboard-api.md)。

## 頁面

總覽、工作台、會話、已關閉的會話、終端、監控室、紀錄、用量與洞察、定時任務、workflow、群組與建群、角色、agent、Bot 設定、連接器（webhook / Trigger API）、hook、技能與自訂（提示詞和技能覆寫）、插件、模型代理、決策、hub、回饋、監控與日誌、設定。每個功能頁都有自己的說明；這份指南的各主題頁說明它們做什麼。

## 網頁終端

tmux agent（`claude`、`codex`、`agy`、`opencode` 等，driver 為 `claude-tmux`、`codex-tmux` 或 `tui`）都有網頁終端。

| | 唯讀 | 可輸入 |
|---|---|---|
| 開啟方式 | 管理後台會話清單的「唯讀終端」 | 管理後台的「可輸入終端」，或在聊天室傳 `/term` |
| 憑證 | 管理後台的登入 cookie | 每個會話專屬的連結憑證，預設 60 分鐘後過期 |
| 能做什麼 | 看即時畫面 | 輸入文字、按鍵（Esc、Tab、方向鍵、Ctrl+C…）、貼上多行文字 |

可輸入連結的憑證放在網址 `#` 後面，所以瀏覽器不會把它送給伺服器，頁面載入後也會從網址列移除。拿到可輸入連結的人都能操作那個會話，所以不要轉傳。畫面用 `tmux capture-pane` 擷取，透過 WebSocket 傳送；前端是純 HTML，不會從外部 CDN 載入任何東西。同一個會話開多個終端視窗會共用一個擷取迴圈（每 400 ms 一次，沒人看時停止）；第一次傳送是整個畫面，之後只傳有變化的列（捲動時是「上移 N 列 + 新的列」），每 15 秒重傳一次整個畫面，前端失去同步時會自動要求整個畫面。
