# 狀態卡、串流與截圖

[← README](../../../README.zh-TW.md)

## 狀態卡

每個回合的回覆分成狀態列和內容：

```
🔵 回覆中 · claude · 1m05s · 🧩 1 個子任務執行中
┃ …另外 12 個工具
┃ ✓ Read: src/reply.ts
┃ ✗ Bash: npm test
┃ ▸ Edit: src/status.ts          ← 可展開的引用區塊
┃ 💭 先看看測試為什麼失敗…          ← 思考片段（CLI 有提供時）

（回覆內容）

輸入 12k · 輸出 1.2k · 上下文 45k/200k (23%)
```

- 狀態（顏色沿用 botmux 卡片標題的顏色）：🔵 思考中／執行工具／回覆中，🟡 等你回應（權限或提問），🟢 完成，🔴 錯誤，🟠 已中斷。經過時間會自動更新（私聊每 5 秒，群組每 10 秒）。
- **很久沒有進展**：執行中的回合超過 2 分鐘沒有輸出、工具或思考事件（等你回應的時間不算），狀態會變成「⚠️ 很久沒有進展 · 上次動作 3m 前」，下方列出可以嘗試的按鈕（📸 看畫面是否卡在確認提示、🖥 開啟終端、🔄 重啟 CLI、⏹ 停止再 🔁 重試），其中多一個 🔄 重啟 CLI（等同 `/restart`，保留上下文）。
- **子任務數**：Claude 的 Task / Agent 工具（子 agent）還在執行時，狀態列會顯示「🧩 N 個子任務執行中」。Codex 的 collab agent 要等 runner 回報 collab 工具事件才會計入（目前 Codex runner 不轉發這類事件）。
- 工具結果（✓ / ✗）來自 Claude（stream-json 和 tmux transcript）、Codex、ACP，以及對從畫面解析的 TUI 盡力而為的解析（見 [Agent](agents.md)）。思考片段來自 Claude 的 thinking、Codex 的推理摘要、ACP 的 thought，以及 Gemini 畫面上的「⠏ topic (esc to cancel…)」。`/cot off` 會隱藏工具時間軸和思考片段。
- 長的回覆會拆成多則訊息，狀態列放在最後一則的開頭；內容絕不會因為狀態列而被截斷。
- 執行中的按鈕：⏹ 停止、📸 截圖、🖥 終端（tmux 類 agent；🖥 走 `/term` 的流程，連結一律用私訊傳送）。完成後：🔁 重試、📸 截圖。

## 終端截圖

**終端截圖**（tmux 類 agent）：用 `tmux capture-pane -e` 擷取畫面，再用 `@napi-rs/canvas` 畫成 PNG（深色主題、16／256／真彩色、粗體，中日韓字元占兩格）。

- `/screenshot` 送出一張截圖；回合結束後按 📸 也一樣。
- 游標位置畫成方塊（`#{cursor_x},#{cursor_y}`；游標隱藏時不畫）；OSC 8 超連結畫成藍色底線文字（網址本身不會出現在圖裡）。
- 窗格在複製模式下往上捲動時，截圖會顯示捲到的那一段（`#{scroll_position}`），說明文字會寫「捲動檢視（往上 N 行）」。
- 主機上沒有任何字型有的符號（例如 Claude Code 的 ⏵⏵，或只有彩色 emoji 字型才有的 ⏺）會換成相近的傳統字元（⏵→▶、⏴→◀、⏺→●、⎿→└、✻/✶→*…），避免出現豆腐方塊；字型有這些符號時，就原樣保留（用 `fc-list` 判斷；沒有 fontconfig 時一律替換）。
- 沒有終端的（遠端協定）agent（`claude-headless`、`codex-headless`、各種 ACP agent）沒有畫面：`/screenshot`、📸 和 `/display` 只會說明這一點，而不是假裝截圖失敗。
- 即時截圖（tmux 類會話預設開啟，用 `/display hidden` 關閉，每個會話各自儲存；預設值用 `screenshot.defaultMode` 更改）：回合執行期間，每 10 秒先貼一張新截圖，再刪掉上一張（`screenshot.update: "resend"`，預設），所以最新的畫面永遠在聊天室最下面；如果刪除失敗（超過 48 小時，或群組沒有權限）就退回原地編輯，`screenshot.update: "edit"` 則一律原地編輯。你傳訊息或按按鈕 1 秒後會再更新一次；畫面沒變的話就不更新。在群組裡，每 10 秒最多一張，與狀態列每秒更新共用每分鐘 20 則訊息的額度。回合結束時，最後一張截圖會留在原處（不帶按鈕），然後才送出最終回覆，所以回覆是最後一則訊息。執行中按 📸 會切換這個開關。
- 傳到同一個聊天室的截圖，上傳間隔至少 3 秒。
- `@napi-rs/canvas` 是選用依賴，有預先建置好的二進位檔。`install.sh` 和 `tgmux update` 會保留它（用 `--no-screenshots` 可以不裝）。沒有它，或載入失敗時，截圖會是 `<pre>` 文字畫面；`tgmux doctor` 會警告並印出一行修復指令，也會列出找到的等寬／CJK／emoji 字型（沒有 CJK 字型時警告）。設定 `TGMUX_NO_CANVAS=1` 可強制使用文字。
- 字型不隨專案附帶。搜尋順序是：`config.json` 的 `screenshot.fonts`、環境變數 `TGMUX_FONT_MONO` / `TGMUX_FONT_CJK` / `TGMUX_FONT_EMOJI`、`~/.tgmux/fonts/`、常見的系統路徑（DejaVu Sans Mono、Noto Sans CJK、Noto Color Emoji、macOS 的 Menlo / PingFang），最後是 `fc-match`。在 Debian / Ubuntu 上可以安裝 `fonts-dejavu-core fonts-noto-cjk fonts-noto-color-emoji`。

## 串流（`streamMode`）

| 值 | 私聊 | 群組 |
|---|---|---|
| `auto`（預設） | Telegram 原生串流（`sendRichMessageDraft`）：有即時秒數的狀態列、工具步驟、`<tg-thinking>` 區塊和回覆文字，並有原生的停止按鈕。回合結束時 `sendRichMessage` 留下完整回覆 | 編輯 HTML 訊息 |
| `edit` | 編輯 HTML 訊息 | 編輯 HTML 訊息 |
| `draft` | 用 `sendMessageDraft`（HTML）串流，最後以 HTML 訊息收尾 | 編輯 HTML 訊息 |
| `rich` | 與 `auto` 相同 | 編輯 Rich Message |

當聊天室拒絕草稿方法（400 / 404）時，tgmux 會為那個聊天室退回備案（rich 草稿 → HTML 草稿 → 編輯），並只記錄一次。

### Rich Messages

Bot API 10.1 新增了 `sendRichMessage` / `sendRichMessageDraft`（grammY 1.48 已有型別），`editMessageText` 也可以帶 `rich_message`。使用 Rich Messages 時（私聊的 `auto`，以及任何地方的 `rich`）：

- 回覆以 Rich Markdown 送出：agent 原本的 Markdown（標題、表格、清單、待辦清單）由 Telegram 原生渲染，單一則訊息最多約 30,000 字，長回覆很少需要拆分。狀態列仍在最上面。
- 為了讓一般文字保持原樣，程式碼以外的 `$`（公式）、`||`（劇透）和 `==`（螢光標記）會被跳脫，無法辨識的 `<tags>` 會轉成文字。
- 在私聊裡，內文用 `sendRichMessageDraft` 串流，最後送出完整訊息；在群組裡，直接編輯同一則 rich 訊息。
- 當伺服器不認得這些方法（例如較舊的自架 Bot API 伺服器）時，該則訊息會改用一般 HTML 重送，之後所有回覆都直接用 HTML；內容被拒絕時，只有該則訊息退回 HTML。
