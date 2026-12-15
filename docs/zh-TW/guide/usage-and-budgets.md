# 用量與預算

[← README](../../../README.zh-TW.md)

CLI 有回報時，每則回覆結尾會顯示輸入／輸出 token 和上下文用量（`showUsageInFooter`）。聊天室裡的 `/usage`、主機上的 `tgmux usage` 和管理後台的「用量」頁讀的是同一份帳本。

## 用量帳本

CLI 每個回合回報的 token 用量（輸入、輸出、快取讀取、快取寫入，以及有的話還有費用和上下文用量）會寫進 `~/.tgmux/usage/usage-YYYY-MM-DD.jsonl`（UTC 日期，只追加，權限 600），格式與 botmux 的用量帳本對齊：每行帶有自己的 `recordId`、時間、會話／bot／聊天室／話題、觸發者的使用者 id、這個回合的增量，以及會話的累計值；CLI 啟動時，以及第一次取得 CLI 會話 id 時，會寫入一筆數值為零的 `kind:"ownership"` 標記。統計時依 `(bot, recordId)` 去重、排除標記，並且只加總增量欄位。

只記錄 CLI 自己回報的數字，絕不從文字估算；不回報用量的 CLI 沒有紀錄，它的回覆結尾也不會顯示任何東西。

## 數字從哪裡來

每個 runner 在回合結束時發出一個 `usage` 事件（只含這個回合的增量）：Claude 讀串流的 `result`（費用由累計值推算）或 transcript 的 `message.usage`；Codex 讀 `thread/tokenUsage/updated`；ACP 讀 `usage_update` 和 `session/prompt` 回傳的 `usage`；agy 讀 transcript 中每一步的 token 欄位；OpenCode 讀資料庫裡的 `tokens` 和 `cost`。上下文視窗大小只有在 CLI 有回報時才會填入。

在預設的 `send` 回覆模式下，tgmux 不讀 transcript，所以 Claude（tmux）和 agy 在那裡沒有用量回報；協定型 agent（stream-json、Codex app-server、ACP）仍然有。[模型代理](plugins-proxy-decisions.md#模型代理)可以為選擇加入的 agent 記錄用量。

## 定價

tgmux **不附任何自己的價格**。要估算 CLI 沒回報的費用，請在設定裡加上 `"pricing"`（內嵌物件，或像 `"~/.tgmux/pricing.json"` 這樣的檔案路徑）；格式見 [`docs/pricing.example.json`](../../pricing.example.json)：單位是每百萬 token 的美元，`models` 依模型 id 比對（先完全比對，再用 `*` 萬用字元，越具體越優先），都比對不到時才查 `agents`。範例檔裡的數字只是用來示範格式，所以**請自己對照供應商的價格頁確認**。估算的金額會寫進帳本的 `estCostUsd`（附上比對到的 `priceKey`），與 CLI 回報的 `costUsd` 分開；`tgmux usage` 會多一欄「預估 USD」。

## 預算

`"budgets"` 設定每日上限（`usd` 和／或 `tokens`）：`chatDaily` 是每個聊天室（包含所有話題，每個 bot 各自計算），`botDaily` 是整個 bot，`chats` / `bots` 可以個別覆寫。花費 = CLI 回報的費用，沒有的話用估算值；「今天」依 `timezone` 計算。達到 `warnAt`（預設 80%）時，聊天室會收到一次性的警告；達到 100% 時，目前的回合會完成，之後新的訊息（包括定時任務）會被擋下並附上說明，隔天自動恢復，或由管理者在該聊天室傳 `/budget override` 解除當天的限制（存在記憶體裡，所以 daemon 重啟後就會消失）。不回報用量又沒有價目表的 agent 不會被計入，預算也擋不住它們。

## `tgmux usage`

```bash
tgmux usage                       # 最近 7 天，依日期
tgmux usage --since 30d --by agent
tgmux usage --by chat --json      # --by day|agent|chat|session|model
```
