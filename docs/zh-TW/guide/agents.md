# Agent（支援的 CLI）

[← README](../../../README.zh-TW.md)

agent 是一個 AI CLI，加上 tgmux 驅動它的方式。用 `/agent <id>` 切換，用 `defaultAgent` 設定預設值。tmux agent 可以用 `/attach` 或 `/term` 看到真正的 TUI；沒有終端的 agent 使用結構化協定。

## 內建 agent

| id | 方式 | 輸出來源 | 狀態 |
|---|---|---|---|
| `claude` | tmux TUI | `send`：`tgmux send` + 依畫面判斷回合結束；`observe`：transcript + hook | 已測試 |
| `codex` | app-server + tmux TUI | JSON-RPC | 已測試 |
| `agy` | tmux TUI | `send`：`tgmux send` + OSC 7501；`observe`：transcript + OSC 7501 | 已測試（observe） |
| `opencode` | tmux TUI | OpenCode 的 SQLite（`opencode.db`）；缺少 `sqlite3` 或 `python3` 時退回畫面差異比對 | 已測試（SQLite 路徑，透過 python3） |
| `cursor` | tmux TUI（`cursor-agent --trust`） | 畫面差異比對（工具 ✓ / ✗、思考：通用規則） | 未測試 |
| `kimi` | tmux TUI（`PI_PROGRAM_STATUS=1`、OSC 7501） | 畫面差異比對 | 未測試 |
| `copilot` | tmux TUI | 畫面差異比對 | 未測試 |
| `gemini` | tmux TUI | 畫面差異比對（工具 ✓ / ✗、思考：Gemini 規則） | 未測試（用畫面樣本測過） |
| `grok`（profile `grok`） | tmux TUI | `send`：`tgmux send`；畫面差異比對 | 已測試（一段簡短對話） |
| `pi` / `codebuddy` / `kiro` / `qwen`（同名 profile） | tmux TUI | 畫面差異比對 | 未測試（本機未安裝） |
| `claude-headless` / `codex-headless` | stream-json / app-server stdio | 結構化事件 | 已測試 |
| `agy-acp` / `opencode-acp` / `gemini-acp` / `qoder-acp` | ACP | 結構化事件 | agy 已測試 |

有 profile 名稱的列（`grok`、`pi` 等）安裝後才會出現在清單裡；`qwen` 要自己加（見下方）。

## 新增或修改 agent

`agents` 裡的項目會合併到內建設定之上：

```json
{
  "agents": {
    "grok": { "driver": "tui", "command": ["grok"], "options": { "profile": "grok" } },
    "claude-fast": { "driver": "claude-tmux", "command": ["claude"], "options": { "model": "sonnet" } }
  }
}
```

| Driver | 執行的東西 |
|---|---|
| `claude-tmux` | tmux 裡的互動式 Claude Code |
| `codex-tmux` | `codex app-server` 加上 tmux 裡的 `codex --remote` TUI |
| `tui` | tmux 裡的任何 TUI；`options.profile` 選擇畫面規則（`agy`、`opencode`、`cursor`、`kimi`、`copilot`、`gemini`、`generic` 等） |
| `claude-stream` | 無介面的 `claude -p`，搭配 stream-json |
| `codex-app` | 無介面的 Codex app-server，走 stdio |
| `acp` | 無介面的 Agent Client Protocol，走 stdio |
| `adapter` | tmux 裡的 botmux CLI 適配器（`cli`：適配器 id，例如 `claude-code`），見 [botmux CLI 適配器](#botmux-cli-適配器driver-adapter) |

每個 agent 的其他欄位：`description`、`models` 和 `efforts`（`/model`、`/effort` 選單用的清單）、`sandbox`（見下方）。`env`、`wrapper` 等選項說明在 [docs/integrations-api.md](../../integrations-api.md#recovery-resources-agents)。

## botmux CLI 適配器（driver `adapter`）

`"driver": "adapter"` 用移植自 [botmux](https://github.com/deepcoldy/botmux)（MIT，見 `THIRD_PARTY_NOTICES.md`）的程式碼來跑 CLI：啟動參數、啟動處理（自動接受資料夾信任；Claude Code 2.1.347 預設選在「No, exit」，tgmux 會先移到「Yes」，但信任整個 repository（例如家目錄本身就是 repository）的版本會留給你處理並發出提示；SessionStart 就緒訊號、登入／升級／條款／API key／預設權限模式，以及像 Antigravity CLI 首次啟動引導這類首次設定（提示會附上畫面內容，請你在終端機手動跑一次該 CLI）等啟動阻擋提示，這些不會替你選）、提示的貼上方式與在 CLI transcript 裡確認已送出、回合結束判斷（botmux 的閒置偵測、OSC 7501 程式狀態、忙碌頁尾保持）與中斷鍵。回覆仍然來自 `tgmux send`；observe 模式沿用舊的 runner。

```json
{ "agents": { "claude": { "driver": "adapter", "cli": "claude-code", "command": ["claude"], "env": { "ANTHROPIC_BASE_URL": "https://example.invalid" } } } }
```

**預設。** 內建 agent `claude`、`codex`、`agy`、`opencode`、`cursor`、`kimi`、`copilot` 都用 `"driver": "adapter"`。設定裡明確寫了 tmux driver 的 agent 保留原本的 driver：observe 模式照舊跑那個 driver；send 模式下，`claude-tmux`、`codex-tmux` 以及 `tui` 的 `agy`、`opencode`、`cursor`、`kimi`、`copilot`、`grok`、`pi`、`codebuddy`、`kiro` profile 會改由對應的 adapter 執行（這些 CLI 舊的 send 模式 runner 已刪除）。加上 `"options": { "adapter": false }` 可以保留單純的 TUI runner，例如只是模仿 CLI 畫面的包裝腳本。沒有寫 `driver` 的 agent 會在載入時遷移：名稱和內建 agent 相同時疊加在內建設定上（所以 `{ "claude": { "command": ["/opt/claude"] } }` 仍然走 adapter），有 `cli` 的則變成 adapter agent。

已移植的終端機 CLI：`claude-code`、`codex`、`antigravity`、`opencode`、`opencode2`、`cursor`、`kimi`、`copilot`、`grok`、`kiro-cli`、`reasonix`、`pi`、`oh-my-pi`、`codebuddy`、`hermes`、`mimocode`、`seed`、`relay`、`genius`、`aiden`、`coco`、`traex`、`mtr`、`codem`、`ebsd`、`nca`、`zcode`、`doubao`、`dsh-tui`。botmux 走 ACP 或 app-server 的 CLI，由 tgmux 自己的 driver 執行：`codex-headless`、`agy-acp`、`qoder-acp`、`atomcode`、`minimax`、`onlyloops`、`doubao-acp`。還沒移植：`linbo`、`mir`、`mira`、`dsh`、`dsh-web`（各自需要專用的橋接程式），以及 `riff`、`mojo`、`remote-runner`（在別的服務或主機上執行）。

**已安裝的 CLI 會自動出現。** 不在上面內建表格裡的 CLI，只要程式在 daemon 的 PATH 上，`/agent` 就會列出來，不必改設定（裝好後重啟 tgmux）。`agents` 裡的同名項目優先。`seed` 到 `dsh-tui` 這批只跑過移植來的測試，沒有用真的 CLI 實測。`aiden` 與 `dsh-tui` 不會回報自己的會話 id，tgmux 重啟這兩個 CLI 時會開新對話。

需要 `node:sqlite` 的讀取（Hermes、Cursor 用量）在 Node 20 下會降級。`env` 就是 botmux 的 per-bot `env`：tgmux／botmux 變數、Claude 會話標記、`CLAUDE_CONFIG_DIR`、`CODEX_HOME` 等保留名稱會被丟掉。

**會寫入的地方**（與 botmux 相同）：

| 位置 | 內容 |
|---|---|
| `~/.claude/settings.json`（`hooks`） | `PreToolUse`（matcher `AskUserQuestion`）與 `PermissionRequest` → `<tgmux>/bin/tgmux hook claude-code`；`SessionStart` → `tgmux session-ready`；`UserPromptSubmit` → `tgmux user-prompt-hook`；`PreCompact` → `tgmux __claude-compaction-v1`；`StopFailure` → `tgmux __claude-stop-failure-v1`。會話啟動時寫入，可重複執行。條目以 `tgmux` 啟動器名稱辨識，同一台機器上 botmux 自己的條目（`cli.js`／`botmux`）不會被動到；不在 tgmux 會話裡時每個 hook 都不做任何事。 |
| Claude 的行程 `--settings`（不落地） | `statusLine` → `tgmux statusline`（每 60 秒更新）；`permissionMode: "bypassPermissions"` 時另加 `skipDangerousModePermissionPrompt` 與 `permissions.defaultMode`。你自己的 statusline（專案或使用者設定）照常執行：`tgmux statusline` 會轉給它。 |
| `$TGMUX_HOME/run/<session>.claude-settings.json`（0600） | 設了 `env` 時，同一份 `--settings` 改用檔案傳，值不會出現在 `ps` 裡。 |
| `$TGMUX_HOME/statusline/<session>/latest.json` | 最後一次 statusline 資料（context window、5 小時／7 天額度），用量頁尾會讀它。 |
| Codex 的程序參數（不落地） | `--no-alt-screen`；`bypassPermissions` 時加 `--dangerously-bypass-approvals-and-sandbox` 與 `--dangerously-bypass-hook-trust`；`-c shell_environment_policy.set.TGMUX_SESSION/TGMUX_SOCK/TGMUX_HOME`（Codex 不會把環境變數傳給 shell 指令，`tgmux send` 需要它們）；`-c check_for_update_on_startup=false`；`-c notice.hide_rate_limit_model_nudge=true`。不會寫入 `~/.codex`：tgmux 只讀 `history.jsonl`（確認訊息已送出）和該會話的 rollout（思考、工具步驟、用量、`task_complete` 回合結束）。 |
| `~/.gemini/config/hooks.json`（`tgmux` 項目） | Antigravity `PreToolUse`（matcher `ask_question`）→ `tgmux hook antigravity`（問題轉到聊天室）。與 `tgmux agy-hook install` 寫的是同一個項目；botmux 自己的 `botmux` 項目不動。Antigravity 在支援的版本會加上 `AGY_CLI_OSC7501=on`（程式狀態），並在 `~/.gemini/antigravity-cli/tgmux/` 下加 `--log-file` 追蹤回合與分支。和 botmux 不同，tgmux 不替每個會話建立獨立的 Antigravity 資料夾：會話共用 `~/.gemini/antigravity-cli`。 |
| `~/.config/opencode/plugin/tgmux-ask.js`、`~/.config/opencode/plugins/tgmux-ask.js`、`~/.config/mimocode/plugin/tgmux-ask.js` | OpenCode（1.x）、OpenCode 2 與 MiMo Code（OpenCode 的分支）的外掛，把原生 `question` 工具轉給 `tgmux hook opencode`／`opencode2`（旁邊 botmux 的 `botmux-ask.js` 不動）。不在 tgmux 會話裡時 hook 什麼都不輸出，由 OpenCode 自己的選單處理。OpenCode 的資料庫只讀不寫（需要 Node 22+ 的 `node:sqlite`；較舊的 Node 下改用畫面判斷是否送出）。 |
| `$GROK_HOME/hooks/tgmux-session-ready.json`（預設 `~/.grok`） | Grok `SessionStart` → `tgmux session-ready`（不在 tgmux 裡時直接放行）。旁邊 botmux 的 `botmux-session-ready.json` 不動。 |
| `~/.zcode/cli/config.json`（`hooks.events`） | ZCode 的 `SessionStart`／`UserPromptSubmit`／`Stop` → `tgmux zcode-lifecycle-hook`：把會話 id 和送出確認（只存雜湊，不存內容）記在 `$TGMUX_HOME/zcode-runtime/`。在 tgmux 會話之外不做任何事，botmux 的項目不動。 |
| `$TGMUX_HOME/pi-skills/extensions/`、`$TGMUX_HOME/omp-plugin/`、`$TGMUX_HOME/cursor-plugin/` | Pi 的回合邊界擴充（用 `--extension` 傳入）與各 CLI 的外掛資料夾；botmux 把它們放在 `~/.botmux`。 |

沒有設 `bypassPermissions` 時，tgmux 會傳 `--permission-mode <permissionMode>`，並讓自己的指令（`tgmux send`、`history`、`skill`、`bots`）不必確認就能執行。

## 從畫面解析的 TUI

**工具與思考**（`generic`、`cursor`、`gemini` profile）：沒有 transcript 可讀，所以只能從每秒一次的畫面差異盡力推測，規則刻意保守：一行必須同時有狀態符號和已知的工具名稱才算工具，例如 Gemini 的「✓ ReadFile package.json」和「x Shell npm test」（⊷ / o / ? 表示執行中，之後變成 ✓ 或 x 時再補上結果）；通用規則只認「✓ / ✗ + Read / Write / Edit / Bash / Shell / Grep…」。一般的「- 清單項目」和「x = 1」不會被當成工具。思考片段取自「⠏ topic (esc to cancel…)」和「Thinking: …」。這樣辨識出來的行不會再出現在回覆內文裡。你可以在 agent 的 `options` 加自己的規則：`toolPattern`（正規表示式，具名群組為 `status`、`name`、`args`；status 中 ✓ / ok / done 算成功，✗ / x / fail / error 算失敗，其他都算執行中）和 `thinkingPattern`（群組 `text`，或第一個群組）。

## Agent 選項

TUI agent 的 `options`：`model`（傳給 CLI 的模型旗標）、`args`（額外參數陣列；全域的 `extraArgs` 只套用在 Claude）、`readyPattern`（覆寫「輸入框已就緒」的畫面規則）。cursor 的 `force`、kimi 的 `auto`、copilot 的 `allowAllTools`、gemini 的 `yolo` 會開啟各自的「免審批」旗標，預設都是關的。Codex 的 `requestUserInput: true` 讓 app-server 即使在一般模式也能向使用者提問（`--enable default_mode_request_user_input`）。

## 提問轉發（Ask）

agent 提問時，聊天室會顯示提問訊息，一次一題：

- 單選：點選項即送出；多選：點選項切換 ✅，再按「送出」
- 「✏️ 其他」或純文字問題：傳一則文字訊息當答案（這段文字不會當成新訊息傳給 agent）
- 「略過」，或 30 分鐘內沒有回答：agent 會收到「使用者沒有回答」

協定型 agent（Claude stream-json、Codex、ACP）在兩種回覆模式下都用同樣方式轉發提問。tmux agent 在預設的 `send` 模式下不安裝任何 hook：權限確認和選單從畫面讀取，用數字按鈕顯示（[回覆方式](reply-modes.md#回合如何結束)）。下表的 hook 和插件列適用於 `observe` 模式。

| CLI | 接法 |
|---|---|
| Claude（tmux） | tgmux 透過 `--settings` 加一個 `PreToolUse` hook（只攔截 `AskUserQuestion`）；hook 等 Telegram 的答案，並透過 `updatedInput.answers` 回傳；TUI 不再畫出選單 |
| Claude（stream-json） | `can_use_tool` 控制請求，用 `allow` + `updatedInput.answers` 回應 |
| Codex | app-server 的 `item/tool/requestUserInput` 請求，依問題 id 回答 |
| Claude 權限確認（tmux） | 同一個 `--settings` 會加一個 `PermissionRequest` hook：Claude 要顯示權限對話框時，Telegram 會顯示「✅ 允許 / ✅ 一律允許（本會話） / ❌ 拒絕」，結果透過 hook 的 `decision` 回傳（在 2.1.346 驗證過）。「一律允許」會套用 Claude 自己提供的 `permission_suggestions`，但一律限制在本會話內（`destination: "session"`），不會寫入使用者或專案的設定檔；注意 Claude 的建議有時是「把本會話切到 acceptEdits 模式」。15 分鐘內沒有人按按鈕就視為拒絕。若 daemon 連不上或回合已結束，hook 不輸出任何東西，Claude 照常顯示終端對話框；原本的 Notification + 畫面選項按鈕仍是備援。要關閉，在該 agent 設 `"options": {"permissionHook": false}` |
| OpenCode（tmux） | tgmux 產生插件 `~/.tgmux/run/opencode/tgmux-ask.js`，只透過這個 CLI 行程的 `OPENCODE_CONFIG_CONTENT` 載入（OpenCode 會把它和你的設定合併，插件清單相加，不會動 `~/.config/opencode`）。插件收到 `question.asked` 時呼叫 `tgmux hook ask-opencode`，答案透過 `/question/{id}/reply` 回傳，「略過」用 `/reject`。插件載入用 `opencode debug config`（1.19.4）驗證過；**實際的提問流程還沒有用真的模型完整跑過**（測試當時模型 API 失敗）。`"options": {"askPlugin": false}` 可關閉 |
| Cursor、Kimi | 不支援。Cursor Agent 有 `preToolUse` hook 和 AskQuestion 工具，但本機的 `cursor-agent` 無法啟動（要先安裝 Cursor IDE），所以無法驗證；本機也沒有 Kimi CLI |
| Antigravity | agy 只讀全域的 `~/.gemini/config/hooks.json`（`--settings` 不接受 hook），所以要手動執行一次 `tgmux agy-hook install`；它只會新增一個名為 `"tgmux"` 的項目，不動其他項目；`tgmux agy-hook uninstall` 只移除那個項目。在 tgmux 會話以外，這個 hook 什麼都不做 |

daemon 連不上時，hook 不輸出任何東西，CLI 照常在終端裡提問。

## 檔案沙箱（選用）

在 agent 設定加上 `"sandbox": true`（或用 `{"rw": ["~/data"], "ro": ["~/refs"]}` 加入路徑），CLI 就會用 bubblewrap 啟動：

- 根目錄是空的 tmpfs；`/usr`、`/etc` 等系統目錄唯讀
- 每個會話有自己的家目錄和 `/tmp`（放在 `~/.tgmux/sandbox/s`，會話關閉時刪除）
- 真正的家目錄只掛載這些：工作目錄（可寫）、PATH 上的工具和 node（唯讀），以及這個 CLI 的狀態目錄（`~/.claude`、`~/.codex`、`~/.gemini` 等）裡的設定、skill、插件、自訂指令、`CLAUDE.md`／`AGENTS.md`（唯讀）和對話紀錄（可寫，因為 tgmux 要讀；Claude 只掛載這個工作目錄的紀錄）
- CLI 寫的其他東西都留在私有家目錄，所以在沙箱裡做什麼，都不會改變沙箱外的 CLI 會執行的內容
- 登入資料會複製進去，兩邊任一方更新登入都會同步過去。也就是說，存心搗亂的 agent 可以把主機的登入換成同類型的另一組；完全不信任的 agent 請用獨立的系統帳號執行。Claude 的 MCP 登入不會複製。如果主機上沒有登入，在沙箱裡新做的登入只留在沙箱裡。OpenCode 會用自己的伺服器，對話留在私有家目錄，所以會話關閉後就不能再恢復
- `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.config/gh`、`~/.tgmux` 這類目錄絕不掛載，把它們或上層目錄寫進 `rw`／`ro` 也不會；工作目錄不能是家目錄，也不能包含 `~/.tgmux`
- daemon 的環境變數裡，名稱像金鑰的（`*_TOKEN`、`*_SECRET`、`*_API_KEY` 等）不會帶進去，各 CLI 的登入變數除外。要多帶就設 `"sandbox": {"env": ["OPENROUTER_API_KEY"]}`
- 附件只看得到這個會話所在聊天的
- 工作不能離開沙箱：會話不能把工作交給沒有沙箱的 agent（`handoff`、`dispatch`、`workflow`、`schedule --agent`、`assign`）；用 `/agent` 換成沒有沙箱的 agent，也只有該 bot 的管理員可以
- 工作目錄和主機共用。agent 留在裡面的東西（git hook、腳本、CLI 的專案設定），你在沙箱外使用這個目錄時就會執行，請先看過。tgmux 自己不會替這種聊天建立 git worktree（`/tw`、`/g --branch`、`/repo`）
- Claude 的 `~/.claude.json` 第一次會複製一份到私有家目錄，之後兩份各自獨立
- 只支援 Linux；需要 `bwrap` 和非特權 user namespace；缺少時，開啟會話會直接回報錯誤，`tgmux doctor` 也會檢查
- 網路預設不限制。`"sandbox": {"net": false}` 會加上 `--unshare-net`（只剩 loopback，連 DNS 都無法解析）；tgmux 的 IPC 是 unix socket，不受影響。**多數 agent 需要網路才能呼叫模型 API，沒有網路就跑不起來**，所以這只適合本地模型或不需要網路的工具；因此預設不開，啟動時也會記一則警告
- bwrap 裡的 Codex：Codex 自己的沙箱（`workspace-write`）可以巢狀執行，已在 Linux 5.4 上用 `codex sandbox`（0.163.0）驗證：工作目錄可寫，私有家目錄被 Codex 設為唯讀，並啟用 seccomp。巢狀需要主機允許再深一層的非特權 user namespace；若你的主機不允許，Codex 的指令會失敗，這時請在該 agent 設 `"options": {"sandbox": "danger-full-access"}`，改由 bwrap 負責檔案系統限制
- macOS：使用 `sandbox-exec` 搭配產生的 profile（家目錄中只有工作目錄、CLI 狀態目錄和 PATH 上的工具可讀；寫入限於工作目錄、狀態目錄、暫存目錄和 tgmux 的 run 目錄；`~/.ssh` 等以及其他會話的憑證一律封鎖；`net: false` 會封鎖對外 IP）。**只有 profile 文字有單元測試，沒有在真的 Mac 上跑過**，而且 `sandbox-exec` 已被 Apple 標為棄用

```json
{ "agents": { "claude-box": { "driver": "claude-tmux", "command": ["claude"], "sandbox": true } } }
```
