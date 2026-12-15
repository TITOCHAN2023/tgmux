# 整合

[← README](../../../README.zh-TW.md)

從其他程式驅動 tgmux 的方式，以及額外的輸入與輸出管道。完整參考：[docs/integrations-api.md](../../integrations-api.md)。

- **Hook**（`$TGMUX_HOME/hooks.json`）：在會話開始／結束、每個回合結束、工具呼叫、加入群組等事件發生時，執行你的指令或 HTTP 呼叫；`prompt.submit` 和 `chat.bot_added` 可以被同步攔截。
- **Trigger API**（`tgmux api token add`）：`POST /api/trigger` 從腳本或 CI 啟動一個回合，支援同步等待結果、非同步輪詢和冪等鍵；外部資料在交給 CLI 之前一律會包成不受信任的內容。
- **Webhook**（`tgmux webhook add`）：token 或 HMAC 驗證、重放保護和呼叫紀錄（敏感欄位會遮蔽）；可以固定到某個聊天室、由請求指定，或每個事件開一個話題。
- **無聊天室會話**（`tgmux session start|send|wait|bind|publish`）：在終端機或 CI 裡跑一個回合，之後再綁到聊天室接續。`tgmux serve --api-only` 只跑 API，不連 Telegram。
- **語音**：語音訊息會自動轉成文字；`/tts` 把上一則回覆念成最多 5 句話的語音摘要。可以接 OpenAI 相容服務、whisper.cpp、edge-tts、piper，或自訂指令。
- **接上已在執行的 CLI**：`/adopt` 列出本機 tmux 裡的 CLI 和最近的 Claude / Codex 對話；`/detach` 中斷連接，原本的 CLI 不受影響。
- **技能與提示詞**：`tgmux skills add`、`tgmux prompt set`；管理後台的「自訂」頁可以編輯內建提示詞和技能，並有快照可以還原。
- **自動復原**：暫時性錯誤會自動接續，額度用完時由備援 agent 接手（`recovery`）；`resources` 限制同時執行的數量和最低可用記憶體。
- **回合結果**（`"turnResults": {"enabled": true}`）：保留最近的回合結果，供 API 取用。

```json
"recovery": { "transientRetries": 2, "transientDelayMs": 5000, "quotaFallbackChain": ["claude", "codex"] },
"resources": { "minFreeMemoryMB": 512, "maxLiveRunners": 8 }
```

語音設定範例：

```bash
tgmux voice asr --engine openai --base-url https://api.openai.com/v1 --model whisper-1 --key-stdin < key
tgmux voice tts --engine edge-tts --voice en-US-AriaNeural
tgmux voice status
```
