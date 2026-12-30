# 管理後台與網頁終端

[← README](../../../README.zh-TW.md)

daemon 啟動時，會在 `127.0.0.1:7895` 開一個網頁管理後台，可以看會話清單（名稱、agent、聊天室／話題、目錄、狀態、attach 指令）、中斷回合、關閉會話、依日期／agent／聊天室／會話／模型查看 token 用量，也能看設定（敏感欄位會遮蔽）、每個 agent 的執行檔找不找得到，以及 daemon 最近的日誌。

「已關閉」分頁列出最近關閉的會話（名稱或最後一則訊息、agent、聊天室／話題、關閉時間）；按「恢復」會回到原本的聊天室或話題，接續同一個 CLI 會話（與聊天室裡 `/sessions` 的 ▶ 按鈕相同；如果那裡有進行中的會話，會先關閉它並通知該聊天室）。

```bash
tgmux dashboard          # 印出 http://127.0.0.1:7895/?token=…，用瀏覽器開啟
```

- 第一次開啟 token 連結後，瀏覽器會記住登入狀態（HttpOnly、SameSite=Strict 的 cookie，30 天），token 也會從網址列移除。
- 只監聽本機。要從別台電腦開啟，請用 SSH 轉發：`ssh -L 7895:127.0.0.1:7895 <host>`；或放在 TLS 反向代理後面並設定自己的網址（見下文）。
- 這個連結等同管理者密碼，所以不要貼在群組裡。若外洩，請執行 `tgmux dashboard rotate`。

## 監聽模式與網址

| 模式 | 監聽 | 適用 |
|---|---|---|
| 本機（預設） | `127.0.0.1:<port>` | 自己轉發出去（Cloudflare Tunnel、反向代理、SSH）。tgmux 不管理 tunnel |
| 公網 | `0.0.0.0:<port>` | 可以直接連入的機器 |

```
/dash local [port]
/dash public [port]
/dash url dash.example.com      # 可選：連結用的網址（網域用 https，IP:port 用 http）
/dash url off
/dash url                       # 查看模式和網址，並重新測試
```

在主機上用 `tgmux dashboard local|public|url …`。改完立即生效，不用重啟 daemon。

有自訂網址時，連結（`/term`、`/dash`）都用它。沒有的話，本機模式用 `127.0.0.1`；公網模式在主機能透過公網 IP 連回管理後台時用公網 IP，否則用區域網路 IP。網卡只有私有位址時，會向 `https://1.1.1.1/cdn-cgi/trace` 查詢公網 IP。

每次修改後，tgmux 會自己打開網址，告訴你連到的是這個管理後台、前面的登入頁、別的伺服器，還是完全連不到。測試是從主機發出的，雲端防火牆仍可能擋住其他人。使用代理時要開 WebSocket。公網模式沒有 TLS 時是未加密的 http，token 和終端內容可能在途中被看到。

## Mini App 與角色

`dashboard.publicUrl` 是 https 時，Telegram 使用者可以透過 Mini App 登入：在私聊輸入 `/dash`，bot 會回覆一個開啟管理後台的按鈕。

| 角色 | 方式 | 可以做 |
|---|---|---|
| owner | `tgmux dashboard` 的 token 連結，或[驗證碼和裝置金鑰](#用驗證碼和裝置金鑰登入) | 全部，包括[主機終端](#主機終端)、新增 bot，以及[只有主機能決定的事](security.md) |
| admin | 全域 `admins` 或開啟頁面的那個 bot 的管理員用 Mini App 登入 | 管理功能。只管單一 bot 的管理員只能改那個 bot |
| viewer | 白名單使用者用 Mini App 登入，且需要 `dashboard.miniApp.viewers: true` | 唯讀頁面 |

```json
"dashboard": {
  "publicUrl": "https://dash.example.com",
  "miniApp": { "enabled": true, "viewers": false, "maxAgeSeconds": 3600, "menuButton": true }
}
```

把人從 `admins` 或 `allowedUsers` 移除後，在他下一次請求時生效。「登出」會讓這次登入完全失效，複製出去的 cookie 和登入期間建立的終端連結也一樣。`tgmux dashboard rotate` 會讓所有人登出。API 與安全細節：[docs/dashboard-api.md](../../dashboard-api.md)。

## 用驗證碼和裝置金鑰登入

手邊沒有終端機可以執行 `tgmux dashboard` 時使用：在登入頁輸入驗證器 App 的 6 位數驗證碼，**並且**用已登記的手機或電腦的裝置金鑰（passkey）確認。兩者每次都要有。登入後的權限和 token 連結相同。

預設關閉，只能在主機的終端機（SSH 或本機）設定。bot、管理後台和 bot 會話裡的指令都不能設定。

1. 管理後台要有 https 網域：`tgmux dashboard url dash.example.com`。裝置金鑰不能用在 IP 位址或 http；在主機上，或透過轉發到相同連接埠的 SSH，可以用 `http://localhost:<port>`。
2. `tgmux dashboard otp setup` 會顯示一次密鑰。把它加到驗證器 App，再輸入 App 顯示的驗證碼。
3. 接著會印出一個連結，10 分鐘內有效，只能用一次。先確認開頭是你自己的網址，再到要登記的裝置上開啟並建立金鑰。
4. 裝置和終端機會顯示相同的號碼，核對後輸入 `y`。

| 指令（在主機上） | 作用 |
|---|---|
| `tgmux dashboard otp` | 查看是否啟用、用於哪個網址、是否鎖定 |
| `tgmux dashboard otp add [名稱]` | 再登記一台裝置 |
| `tgmux dashboard otp devices` | 列出裝置 |
| `tgmux dashboard otp remove <ID>` | 移除裝置，用它登入的瀏覽器會登出 |
| `tgmux dashboard otp off` | 刪除密鑰和所有裝置，用這個方式登入的瀏覽器都會登出 |

- 每次登入、每次鎖定，以及裝置的新增和移除，都會用 Telegram 通知全域管理員，並寫進稽核日誌。
- 同一位址失敗 5 次會封鎖 10 分鐘。不論來源，累計失敗 20 次就會對所有人鎖定這個登入方式，先是 5 分鐘，持續失敗時最長 1 小時。token 連結不受影響。
- 金鑰只屬於建立時的網址。更改 `dashboard.publicUrl` 後，請執行 `off` 再重新 `setup`。
- Telegram Mini App 裡不會顯示這個表單。

手機遺失與威脅模型：[安全](security.md#用驗證碼和裝置金鑰登入)。

## 頁面

總覽、工作台、會話、已關閉的會話、終端、監控室、紀錄、用量與洞察、定時任務、workflow、群組與建群、角色、agent、Bot 設定、連接器（webhook / Trigger API）、hook、技能與自訂（提示詞和技能覆寫）、插件、模型代理、決策、白板、任務分派、訊息監聽、授權人員、hub、回饋、監控與日誌、設定、系統。每個功能頁都有自己的說明；這份指南的各主題頁說明它們做什麼。

- **系統**：版本、檢查更新、閒置時更新、每天自動更新、重新啟動 tgmux，以及決策看板、白板、回饋按鈕的開關。各功能自己的頁面上也有同一個開關。
- **會話**：可以改名，也可以在沒有進行中會話的聊天開新會話。
- 聊天用名稱選。只會列出 tgmux 看過的聊天；最後一個選項可以輸入 ID。
- **任務分派**：寫下任務，依 bot 的 `description`、`capabilities`（在 Bot 設定填）和忙碌程度建議交給誰。這是固定規則，不呼叫模型。
- **訊息監聽**：聊天裡出現指定內容時讓 bot 開始做事（和 `tgmux schedule add --on-message` 是同一種任務）。
- **授權人員**：使用者、管理者、訪客、授權申請和封鎖名單放在同一頁。
- **Agents**：可以改 agent 的指令、模型、環境變數、沙箱和模型代理，或複製成新的。指令會在主機上執行，所以只有用 `tgmux dashboard` 連結登入的主機管理者能改。
- **監控**和**用量**有趨勢圖；主機負載每分鐘記錄一次，保留 24 小時。
- hub 要先在 `config.json` 設定，才會出現在選單。

## 主機終端

這台主機的 shell，權限等同 daemon 的使用者，用來排錯和手動修復。它能執行任何指令，所以有三道關卡：

1. **只限 owner 登入。** 只有 owner（用 `tgmux dashboard` 的連結，或驗證碼和裝置金鑰登入）看得到「終端」頁；從 Telegram 開的管理後台沒有這一頁。
2. **預設關閉，只能在主機上啟用。** 在主機的終端機（SSH 或本機）執行 `tgmux dashboard shell on <Telegram ID>`，登記一位可以確認的全域管理員（`config.json` 的 `admins`）。bot、管理後台，以及在 bot 會話裡執行的指令都不能啟用。
3. **每次都要確認。** 按「要求解鎖」後，網頁會顯示一個數字，每位登記過的管理員會收到一張卡片，上面有來源位址和瀏覽器。其中一人要在 3 分鐘內按下相同的數字；按錯就直接拒絕。

解鎖只對那個瀏覽器的登入有效。15 分鐘沒有輸入、滿 2 小時、登出、按「上鎖」或 daemon 重啟，都會重新上鎖。上鎖不會結束 shell 和裡面正在跑的程式，再次解鎖就能回到原來的畫面。

| 指令 | 作用 |
|---|---|
| `/dash shell` | 查看自己是否已登記 |
| `/dash shell lock` | 立刻鎖上所有瀏覽器（卡片上也有按鈕） |
| `/dash shell off` | 對所有人停用，並結束所有 shell |
| `tgmux dashboard shell` | 在主機上使用：查看、`on <ID>`、`lock`、`off` |

要求、確認、拒絕、上鎖，以及 shell 的開啟和結束，都會寫進[稽核紀錄](security.md)。輸入的內容可能含有密碼，所以不記錄。如果收到沒有人要求過的卡片，表示有人拿到了 token 連結：請按「拒絕」，並執行 `tgmux dashboard rotate`。

不再是全域管理員的人會自動失去登記。連不上 Telegram 時無法解鎖，請改用 SSH。

這道鎖只保護這一頁。拿到 token 連結的人仍能修改 agent 的指令，也能在會話的可寫終端裡輸入，所以請把這個連結當成 SSH 金鑰保管。

## 網頁終端

tmux agent（`claude`、`codex`、`agy`、`opencode` 等，driver 為 `claude-tmux`、`codex-tmux` 或 `tui`）都有網頁終端。

| | 唯讀 | 可輸入 |
|---|---|---|
| 開啟方式 | 管理後台會話清單的「唯讀終端」 | 管理後台的「可輸入終端」，或在聊天室傳 `/term` |
| 憑證 | 管理後台的登入 cookie | 每個會話專屬的連結憑證，預設 60 分鐘後過期 |
| 能做什麼 | 看即時畫面 | 輸入文字、按鍵（Esc、Tab、方向鍵、Ctrl+C…）、貼上多行文字 |

終端預設是深色。右上角的按鈕可以切換成淺色，選擇會記在瀏覽器裡。

可輸入連結的憑證放在網址 `#` 後面，所以瀏覽器不會把它送給伺服器，頁面載入後也會從網址列移除。拿到可輸入連結的人都能操作那個會話，所以不要轉傳。畫面用 `tmux capture-pane` 擷取，透過 WebSocket 傳送；前端是純 HTML，不會從外部 CDN 載入任何東西。同一個會話開多個終端視窗會共用一個擷取迴圈（每 400 ms 一次，沒人看時停止）；第一次傳送是整個畫面，之後只傳有變化的列（捲動時是「上移 N 列 + 新的列」），每 15 秒重傳一次整個畫面，前端失去同步時會自動要求整個畫面。
