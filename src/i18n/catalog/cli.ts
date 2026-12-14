/** Message catalog: cli. zh-TW is the source of truth; en must have the same keys and placeholders. */
export const zhTW = {
  // ---- src/cli.ts
  'cli.status.sessionsError': '會話：{error}',
  'cli.pair.badTtl': '--ttl 要是 1 到 1440 之間的分鐘數',
  'cli.pair.code': '配對碼：{code}（{minutes} 分鐘內有效，到 {until}；只能用一次，舊的配對碼已失效）',
  'cli.pair.howTo': '用要加入的 Telegram 帳號私訊 bot：/pair {code}',
  'cli.pair.firstIsAdmin': '第一位配對的人會成為管理者。daemon 要在執行中才收得到。',
  'cli.schedule.creatorMention': '<a href="tg://user?id={uid}">建立者</a> {text}',
  'cli.schedule.noAgent': '沒有這個 agent：{agent}（可用：{agents}）',
  'cli.schedule.badBot': '看不懂的 bot：{ref}（用 bot 名稱、@username 或數字 id）',
  'cli.schedule.notAllowed': '使用者 {uid} 不在 bot「{bot}」的 allowedUsers 裡',
  'cli.schedule.claimButton': '🔑 認領，以我的身分執行',
  'cli.schedule.badButton': '看不懂的按鈕',
  'cli.schedule.claimed': '🔑 定時任務 {id} 已由 {userId} 認領，之後以這個身分執行。',
  'cli.schedule.claimedToast': '已認領 {id}',
  'cli.send.failed': 'tgmux send 失敗：{error}',
  'cli.skill.usage': '用法：tgmux skill list | tgmux skill show <name>',
  'cli.agyHook.installed': '已寫入 {file} 的 "tgmux" 項目（原檔備份在 {file}.tgmux-backup）。',
  'cli.agyHook.upToDate': '{file} 已是最新。',
  'cli.agyHook.removeHint': '移除：tgmux agy-hook uninstall（只刪 "tgmux" 這一項）',
  'cli.agyHook.removed': '已從 {file} 移除 "tgmux" 項目。',
  'cli.agyHook.notPresent': '{file} 裡沒有 "tgmux" 項目。',
  'cli.agyHook.statusOn': '已安裝（{file}）',
  'cli.agyHook.statusOff': '未安裝。執行 tgmux agy-hook install，Antigravity 的 ask_question 才會轉到 Telegram。',
  'cli.agyHook.usage': '用法：tgmux agy-hook install|uninstall|status',
  // ---- src/setup.ts
  'cli.setup.perm.default': '每次要用工具都在 Telegram 問你（最安全）',
  'cli.setup.perm.acceptEdits': '自動允許改檔，執行指令仍會問（建議）',
  'cli.setup.perm.plan': '只規劃不動手',
  'cli.setup.perm.bypassPermissions': '全部自動允許，只建議在隔離環境使用',
  'cli.setup.needsValue': '{flag} 需要一個值',
  'cli.setup.badUserId': '--allowed-users：{id} 不是 Telegram user id',
  'cli.setup.badLocale': '--locale 只能是 en、zh-TW 或 auto（收到 {value}）',
  'cli.setup.unknownFlag': '不認得的參數：{flag}（tgmux setup --help）',
  'cli.setup.help': `tgmux setup — 互動式設定（語言、token、預設 agent、工作目錄、權限模式、配對碼）

腳本用法（不問問題）：
  tgmux setup --non-interactive [選項]
    --token-stdin              從 stdin 讀 bot token（建議；也可以用環境變數 TGMUX_BOT_TOKEN）
    --token <token>            直接給 token（會留在 shell 歷史，不建議）
    --keep-token               沿用已儲存的 token
    --agent <名稱>             預設 agent（config.agents 的 key，例如 claude、codex）
    --cwd <路徑>               預設工作目錄（必須已存在）
    --permission-mode <模式>   default | acceptEdits | plan | bypassPermissions
    --allowed-users <id,...>   直接加入白名單（第一位成為管理者）
    --locale <en|zh-TW|auto>   介面語言（auto = 跟隨每位 Telegram 使用者的 App 語言）
    --skip-verify              不呼叫 Telegram getMe 驗證 token
    --no-pair                  不產生配對碼
    --start                    完成後在背景啟動 daemon
    --workspace-chat <id>      /g 工作區：開啟話題的群組 id（-100…；bot 要是可管理話題的管理員）

新增另一個 bot（同一個 daemon 跑多個 bot，各自的會話、偏好和紀錄分開）：
  tgmux setup --add-bot [名稱]                         互動式
  tgmux setup -y --add-bot <名稱> --token-stdin [--agent <id>] [--skip-verify]
    token 存成加密的 secret「bot-token-<名稱>」，並把 { name, defaultAgent } 加到 config.json 的 bots
    （原本沒有 bots 時，現有的 bot 會記成第一個、名稱 main）。改完執行 tgmux restart。
`,
  'cli.setup.intro': `
═══ tgmux 設定 ═══

第 1 步：建立 Telegram bot
  1. 在 Telegram 搜尋 @BotFather，傳 /newbot
  2. 依提示輸入顯示名稱和 username（必須以 bot 結尾，例如 my_tgmux_bot）
  3. BotFather 會回一串 token，格式像 123456789:AAH...，貼到下面
  要在群組裡用的話，之後再做：
  · /setprivacy → 選你的 bot → Disable：bot 才看得到群組裡沒有 @ 它的訊息
  · 建一個超級群並開啟 Topics（話題），把 bot 加進去；每個話題就是一個獨立會話
  · 私聊也能開話題：BotFather → /mybots → Bot Settings → Threaded Mode（若有此選項）
`,
  'cli.setup.cancelled': '已取消。',
  'cli.setup.inputEnded': '輸入已結束，設定中止',
  'cli.setup.pickNumber': '請輸入 1 到 {n} 的數字',
  'cli.setup.tokenOk': '✓ token 有效：@{username}（id {id}）',
  'cli.setup.tokenRejected': '✗ Telegram 拒絕這個 token（{error}）。請確認是完整複製，或到 @BotFather 用 /token 重新產生。',
  'cli.setup.tokenUnreachable': `✗ 連不到 Telegram：{error}
  目前{proxy}。若所在網路需要 proxy，設定 HTTPS_PROXY 或 TGMUX_PROXY 後再試。`,
  'cli.setup.configUnreadable': `無法讀取 {file}：{error}
請先修正或移走這個檔案再重跑 tgmux setup。`,
  'cli.setup.botExists': '已經有叫「{name}」的 bot',
  'cli.setup.badBotName': 'bot 名稱「{name}」不合法：1–32 個小寫英數、_ 或 -，開頭是英數',
  'cli.setup.botAdded': '✓ 已加入 bot「{name}」，token 存在 secret {secret}',
  'cli.setup.botAddedAs': '✓ 已加入 bot「{name}」（@{username}），token 存在 secret {secret}',
  'cli.setup.privacyOn': '提醒：這個 bot 的隱私模式開著，群組裡只看得到指令、@它 和回覆它的訊息。要用群上下文共享或訊息觸發：{hint}。',
  'cli.setup.botNext': '下一步：把 bot 加進群組（Forum 群組要給「管理話題」權限才能 /fork、--new-topic），然後 {start}。在群組裡傳 /introduce 讓它自我介紹。',
  'cli.setup.botNextRestart': '執行 tgmux restart 讓它上線',
  'cli.setup.botNextStart': '用 tgmux start -d 啟動',
  'cli.setup.addBotUsage': '用法：tgmux setup -y --add-bot <名稱> --token-stdin [--agent <id>]',
  'cli.setup.noAgent': '沒有這個 agent：{agent}（可用：{agents}）',
  'cli.setup.missingTokenAddBot': '缺少 token：用 --token-stdin',
  'cli.setup.badTokenFormat': 'token 格式不對（應該像 123456789:AAH...）',
  'cli.setup.mainTokenReuse': '這是主 bot 的 token；每個 bot 要用自己的 token（到 @BotFather /newbot 再建一個）',
  'cli.setup.addBotIntro': `
═══ 新增另一個 bot ═══
同一個 daemon 可以跑多個 bot（例如一個用 Claude、一個用 Codex），會話、偏好和紀錄各自分開。
  1. 在 @BotFather 傳 /newbot 再建一個 bot，拿到它的 token
  2. 要讓它看到群組裡沒有 @ 它的訊息（群上下文共享、訊息觸發）：/setprivacy → 選它 → Disable
`,
  'cli.setup.askBotName': 'bot 名稱（用在 tgmux handoff <名稱>，小寫英數）',
  'cli.setup.tooManyTries': '嘗試太多次，先結束。',
  'cli.setup.pasteBotToken': '貼上「{name}」的 bot token（輸入時不會顯示）',
  'cli.setup.badTokenRetry': '格式不對，token 應該像 123456789:AAH...',
  'cli.setup.mainTokenReuseShort': '這是主 bot 的 token；每個 bot 要用自己的 token。',
  'cli.setup.verifying': '驗證中…',
  'cli.setup.saveUnverified': '無法驗證，仍要儲存這個 token 嗎？',
  'cli.setup.botAgentQuestion': '「{name}」預設用哪個 agent？',
  'cli.setup.chooseNumber': '選擇編號',
  'cli.setup.tokenFlagWarning': '提醒：--token 會留在 shell 歷史和 ps 裡，下次建議改用 --token-stdin。',
  'cli.setup.missingToken': '缺少 token：用 --token-stdin、TGMUX_BOT_TOKEN 或 --keep-token',
  'cli.setup.tokenSaved': '✓ token 已儲存',
  'cli.setup.noStoredToken': '沒有已儲存的 token 可沿用',
  'cli.setup.cwdMissing': '工作目錄不存在：{dir}',
  'cli.setup.badPermissionMode': 'permissionMode 必須是：{modes}',
  'cli.setup.configWritten': '✓ 已寫入 {file}',
  'cli.setup.pairing': `
═══ 配對 ═══
配對碼：{code}（{minutes} 分鐘內有效，只能用一次，到 {until}）
daemon 啟動後，用你自己的 Telegram 帳號私訊 bot：
  /pair {code}
配對成功後你會被加進 allowedUsers 並成為管理者。過期的話執行 tgmux pair 重新產生。`,
  'cli.setup.langQuestion': '語言 / Language',
  'cli.setup.langNameZh': '繁體中文 (zh-TW)',
  'cli.setup.langAuto': 'auto：跟隨每位 Telegram 使用者的 App 語言',
  'cli.setup.keepToken': '已經有儲存的 token，要沿用嗎？',
  'cli.setup.tooManyTriesSetup': '嘗試太多次，先結束。準備好 token 後再執行 tgmux setup。',
  'cli.setup.pasteToken': '貼上 bot token（輸入時不會顯示）',
  'cli.setup.badTokenPasteAgain': '格式不對，token 應該像 123456789:AAH...，請重新貼上。',
  'cli.setup.tokenSaved600': '✓ token 已儲存（權限 600）',
  'cli.setup.step2': '第 2 步：選擇預設 agent（新會話用哪個 AI CLI；之後在聊天裡可以用 /agent 換）',
  'cli.setup.agentNotFound': '（找不到 {cmd}）',
  'cli.setup.agentNotOnPath': '提醒：PATH 上找不到 {cmd}，啟動前記得先安裝並登入。',
  'cli.setup.step3': '第 3 步：預設工作目錄（新會話在哪個目錄啟動；聊天裡可以用 /cd 或 /new <路徑> 換）',
  'cli.setup.askCwd': '工作目錄',
  'cli.setup.createDir': '{dir} 不存在，要建立嗎？',
  'cli.setup.step4': '第 4 步：權限模式（傳給 Claude Code 的 --permission-mode）',
  'cli.setup.configWritten600': '✓ 已寫入 {file}（權限 600）',
  'cli.setup.askPairing': '要產生配對碼，加入其他 Telegram 使用者嗎？',
  'cli.setup.workspaceSet': '✓ 已設定 /g 工作區',
  'cli.setup.askMoreBots': '要再加一個 bot 嗎？（同一個 daemon 跑多個 bot，例如一個 Claude、一個 Codex）',
  'cli.setup.daemonRunning': 'daemon 正在執行，執行 tgmux restart 讓新設定生效。',
  'cli.setup.askStart': '現在在背景啟動 tgmux 嗎？',
  'cli.setup.afterStart': `要開機或當掉後自動啟動：tgmux service install
檢查環境：tgmux doctor`,
  'cli.setup.laterStart': '之後用 tgmux start -d 啟動，tgmux service install 安裝保活，tgmux doctor 檢查環境。',
  // ---- src/doctor.ts
  'cli.doctor.lineDetail': '{icon} {title}：{detail}',
  'cli.doctor.listSep': '、',
  'cli.doctor.errorSep': '；',
  'cli.doctor.nodeOld': 'v{version}（需要 20 以上）',
  'cli.doctor.nodeOldHint': '升級 Node.js，例如用 nvm install 20',
  'cli.doctor.notFound': '找不到',
  'cli.doctor.tmuxInstallNeeded': '安裝 tmux（apt install tmux / brew install tmux）；預設 agent 跑在 tmux 裡，一定要有',
  'cli.doctor.tmuxInstallOptional': '安裝 tmux（apt install tmux / brew install tmux）；只有 tmux 類 agent 需要',
  'cli.doctor.tmuxOld': '{version}（建議 3.0 以上）',
  'cli.doctor.tmuxOldHint': '升級 tmux',
  'cli.doctor.permTitle': '權限 {file}',
  'cli.doctor.permOpen': '{mode}（其他人可讀）',
  'cli.doctor.sockTitle': 'IPC socket 路徑',
  'cli.doctor.sockTooLong': '{len} bytes，超過 unix socket 上限',
  'cli.doctor.sockTooLongHint': '設定較短的 TGMUX_SOCK，例如 /tmp/tgmux-$USER.sock',
  'cli.doctor.sockOk': '{sock}（{len} bytes）',
  'cli.doctor.agentDefault': 'agent {name}（預設）',
  'cli.doctor.cmdNotFound': '找不到 {cmd}',
  'cli.doctor.agentInstallHint': '安裝並登入 {cmd}，或用 tgmux setup 換預設 agent；cron/systemd 下記得把 PATH 寫進 {env}',
  'cli.doctor.agentNotInstalled': '未安裝（{cmd}）',
  'cli.doctor.usageTitle': '用量（send 模式）',
  'cli.doctor.usageMissing': '{agents} 在 send 模式下不會回報用量（不讀 CLI 的 transcript）',
  'cli.doctor.usageHint': '要記用量就開 model proxy：config.json 設 "modelProxy": {"enabled": true}，並在該 agent 加 "options": {"modelProxy": true}（見 docs/plugins-api.md）',
  'cli.doctor.versionFailed': '{bin}（--version 失敗）',
  'cli.doctor.versionFailedHint': '手動執行 {cmd} --version 看看錯誤',
  'cli.doctor.sandboxTitle': '檔案沙箱（bwrap）',
  'cli.doctor.sandboxOk': '可用；啟用的 agent：{agents}',
  'cli.doctor.sandboxFailHint': '{agents} 設了 "sandbox": true；裝好 bubblewrap 或關掉這個設定',
  'cli.doctor.agyTitle': 'Antigravity 提問轉發',
  'cli.doctor.agyOn': '已安裝（{file}）',
  'cli.doctor.agyOff': '未安裝；執行 tgmux agy-hook install 讓 ask_question 轉到 Telegram',
  'cli.doctor.daemonRunning': '執行中（pid {pid}）',
  'cli.doctor.daemonStopped': '未執行',
  'cli.doctor.systemdUnreachable': '{unit} 存在，但連不到 systemd --user',
  'cli.doctor.systemdUnreachableHint': '改用 tgmux service install --cron',
  'cli.doctor.lingerOff': '未開啟，登出後服務會停',
  'cli.doctor.keepAliveTitle': '保活',
  'cli.doctor.keepAliveCron': 'crontab 每 5 分鐘執行 scripts/run.sh',
  'cli.doctor.keepAliveNone': '未安裝，daemon 當掉或重開機後不會自動啟動',
  'cli.doctor.header': 'tgmux doctor（TGMUX_HOME={home}）',
  'cli.doctor.configMissing': '不存在，使用預設值',
  'cli.doctor.configFixHint': '修正 {file} 或重跑 tgmux setup',
  'cli.doctor.cwdTitle': '預設工作目錄',
  'cli.doctor.cwdMissing': '{dir} 不存在',
  'cli.doctor.cwdMissingHint': '建立該目錄，或用 tgmux setup 重新選',
  'cli.doctor.users': '{n} 人',
  'cli.doctor.usersWithAdmins': '{n} 人，管理者 {admins} 人',
  'cli.doctor.usersEmptyPairing': '空的（有一組配對碼等待使用）',
  'cli.doctor.usersEmpty': '空的，bot 會拒絕所有人',
  'cli.doctor.usersEmptyHint': 'tgmux pair，然後私訊 bot /pair <配對碼>',
  'cli.doctor.tokenFromEnv': '環境變數 TGMUX_BOT_TOKEN',
  'cli.doctor.tokenFromFile': '本機檔案',
  'cli.doctor.tokenSet': '已設定（{src}）',
  'cli.doctor.tokenSetMalformed': '已設定（{src}），但格式看起來不對',
  'cli.doctor.tokenSetMalformedHint': 'tgmux setup 重新輸入',
  'cli.doctor.tgTitle': 'Telegram 連線',
  'cli.doctor.tgOk': '@{username}（{proxy}）',
  'cli.doctor.tgBadToken': 'token 無效：{error}',
  'cli.doctor.tgBadTokenHint': '到 @BotFather 用 /token 重新取得，再跑 tgmux setup',
  'cli.doctor.tgError': '{error}（{proxy}）',
  'cli.doctor.tgErrorHint': '連不到 api.telegram.org：設定 HTTPS_PROXY 或 TGMUX_PROXY（daemon 用的話寫進 TGMUX_HOME/env）',
  'cli.doctor.tgSkipped': '已略過（--offline）',
  'cli.doctor.summaryFailsWarns': '✗ {fails} 項失敗，{warns} 項警告',
  'cli.doctor.summaryFails': '✗ {fails} 項失敗',
  'cli.doctor.summaryOkWarns': '✓ 沒有失敗項目，{warns} 項警告',
  'cli.doctor.summaryOk': '✓ 沒有失敗項目',
  'cli.doctor.privacyTitle': '群組訊息（@{username}）',
  'cli.doctor.privacyOff': '隱私模式已關閉，看得到群組所有訊息',
  'cli.doctor.privacyOn': '隱私模式開著：群組裡只看得到指令、@它 和回覆它的訊息；群上下文共享和訊息觸發看不到其他訊息（群組管理員例外）',
  'cli.doctor.botsFixHint': '修正 {file} 的 bots',
  'cli.doctor.botTokenSet': 'token 已設定（{secret}）',
  'cli.doctor.botTokenBadHint': '到 @BotFather 重新取得 token：tgmux secret set {secret}',
  'cli.doctor.calendarTitle': '工作日曆',
  'cli.doctor.calendarErrors': '{file}：{errors}',
  'cli.doctor.calendarErrorsHint': 'tgmux schedule calendars 看格式',
  'cli.doctor.calendarOk': '{file}（{names}）',
  'cli.doctor.calendarNone': '沒有日曆',
  // ---- src/service.ts
  'cli.service.alreadyRunning': 'tgmux 已在執行（pid {pid}）',
  'cli.service.systemctlFailed': 'systemctl --user {cmd} 失敗：{error}',
  'cli.service.startedSystemd': '已透過 systemd 啟動（{unit}）',
  'cli.service.startedBackground': '已在背景啟動（pid {pid}），日誌：{log}',
  'cli.service.connected': '✓ 已連上 Telegram',
  'cli.service.startFailed': '✗ daemon 啟動失敗，最後的日誌：',
  'cli.service.runDoctor': '可以執行 tgmux doctor 檢查設定。',
  'cli.service.stillStarting': '仍在啟動中，請用 tgmux logs -f 查看進度。',
  'cli.service.waitBusy': '有 {n} 個會話正在執行回合（{list}），最多等 {seconds} 秒讓它們結束（--force 不等）…',
  'cli.service.busyContinue': '仍有 {n} 個會話在執行，照樣繼續（tmux 會話的回合會在重啟後接續）。',
  'cli.service.notRunning': 'tgmux 沒有在執行',
  'cli.service.sigkill': 'pid {pid} 15 秒內沒有結束，改送 SIGKILL',
  'cli.service.stopped': '已停止（pid {pid}）',
  'cli.service.statusRunningSince': 'daemon：執行中（pid {pid}，啟動於 {since}）',
  'cli.service.statusRunning': 'daemon：執行中（pid {pid}）',
  'cli.service.statusStoppedByUser': 'daemon：未執行（已用 tgmux stop 停止，cron 不會自動拉起）',
  'cli.service.statusStopped': 'daemon：未執行',
  'cli.service.statusKeepAlive': '保活：{desc}',
  'cli.service.statusLog': '日誌：{log}',
  'cli.service.kaSystemdUnreachable': 'systemd unit {unit}（但目前無法連到 systemd --user）',
  'cli.service.kaSystemd': 'systemd --user {unit}（{enabled}，{state}）',
  'cli.service.kaNone': '未安裝（tgmux service install）',
  'cli.service.noLog': '還沒有日誌：{file}',
  'cli.service.wrote': '已寫入 {file}',
  'cli.service.enabled': '✓ 已啟用 {unit}（登入後自動啟動，當掉會自動重啟）',
  'cli.service.lingerTip': '提示：伺服器登出後也要繼續跑的話，執行一次 sudo loginctl enable-linger $USER',
  'cli.service.handOverToSystemd': '目前的 daemon 不是由 systemd 啟動，執行 tgmux restart 交給 systemd 管理。',
  'cli.service.runStart': '執行 tgmux start 啟動。',
  'cli.service.noCron': '找不到 crontab 指令，也沒有 systemd --user，無法安裝保活。可以自行用 scripts/run.sh 搭配其他排程工具。',
  'cli.service.crontabWriteFailed': '寫入 crontab 失敗',
  'cli.service.cronAdded': '✓ 已加入 crontab：每 5 分鐘檢查一次，沒在跑就用 scripts/run.sh 拉起',
  'cli.service.cronEnv': 'cron 的環境很精簡：PATH（node、claude 等）和 HTTPS_PROXY 請寫在 {file}（KEY=VALUE，每行一個）',
  'cli.service.wouldRemove': '會移除 {file}',
  'cli.service.removedUnit': '已移除 {file}（daemon 也一併停止）',
  'cli.service.wouldRemoveCron': '會從 crontab 移除 tgmux 那一行',
  'cli.service.removedCron': '已從 crontab 移除',
  'cli.service.nothingInstalled': '沒有安裝保活服務',
  // ---- src/dashboard/cli.ts
  'cli.dashboard.unsafeToken': '拒絕使用 token 檔：{error}',
  'cli.dashboard.rotated': '已輪換 token：舊的登入連結、已登入的瀏覽器和所有終端連結都已失效。',
  'cli.dashboard.disabled': '注意：config.json 裡 dashboard.enabled 是 false，daemon 不會啟動管理後台。',
  'cli.dashboard.loopback': '只監聽本機 {host}:{port}。從別台電腦開請用 SSH 轉發：ssh -L {port}:127.0.0.1:{port} <這台主機>',
  'cli.dashboard.secret': '這個連結等於管理員密碼：只給自己用，不要貼到群組。外流時執行 tgmux dashboard rotate。',
  //@@ZH
} satisfies Record<string, string>;

export const en: Record<keyof typeof zhTW, string> = {
  // ---- src/cli.ts
  'cli.status.sessionsError': 'Sessions: {error}',
  'cli.pair.badTtl': '--ttl must be a number of minutes between 1 and 1440',
  'cli.pair.code': 'Pairing code: {code} (valid for {minutes} min, until {until}; single use, older codes are now invalid)',
  'cli.pair.howTo': 'From the Telegram account to add, DM the bot: /pair {code}',
  'cli.pair.firstIsAdmin': 'The first person to pair becomes an admin. The daemon must be running to receive it.',
  'cli.schedule.creatorMention': '<a href="tg://user?id={uid}">Creator</a> {text}',
  'cli.schedule.noAgent': 'No such agent: {agent} (available: {agents})',
  'cli.schedule.badBot': 'Unknown bot: {ref} (use a bot name, @username or numeric id)',
  'cli.schedule.notAllowed': 'User {uid} is not in the allowedUsers of bot "{bot}"',
  'cli.schedule.claimButton': '🔑 Claim: run as me',
  'cli.schedule.badButton': 'Unknown button',
  'cli.schedule.claimed': '🔑 Schedule {id} was claimed by {userId} and will run as that user from now on.',
  'cli.schedule.claimedToast': 'Claimed {id}',
  'cli.send.failed': 'tgmux send failed: {error}',
  'cli.skill.usage': 'Usage: tgmux skill list | tgmux skill show <name>',
  'cli.agyHook.installed': 'Wrote the "tgmux" entry to {file} (original backed up to {file}.tgmux-backup).',
  'cli.agyHook.upToDate': '{file} is already up to date.',
  'cli.agyHook.removeHint': 'To remove: tgmux agy-hook uninstall (only deletes the "tgmux" entry)',
  'cli.agyHook.removed': 'Removed the "tgmux" entry from {file}.',
  'cli.agyHook.notPresent': 'No "tgmux" entry in {file}.',
  'cli.agyHook.statusOn': 'Installed ({file})',
  'cli.agyHook.statusOff': 'Not installed. Run tgmux agy-hook install so Antigravity\'s ask_question is forwarded to Telegram.',
  'cli.agyHook.usage': 'Usage: tgmux agy-hook install|uninstall|status',
  // ---- src/setup.ts
  'cli.setup.perm.default': 'Ask you in Telegram before every tool use (safest)',
  'cli.setup.perm.acceptEdits': 'Allow file edits automatically, still ask before running commands (recommended)',
  'cli.setup.perm.plan': 'Plan only, change nothing',
  'cli.setup.perm.bypassPermissions': 'Allow everything automatically; only for isolated environments',
  'cli.setup.needsValue': '{flag} needs a value',
  'cli.setup.badUserId': '--allowed-users: {id} is not a Telegram user id',
  'cli.setup.badLocale': '--locale must be en, zh-TW or auto (got {value})',
  'cli.setup.unknownFlag': 'Unknown option: {flag} (tgmux setup --help)',
  'cli.setup.help': `tgmux setup — interactive setup (language, token, default agent, working directory, permission mode, pairing code)

Scripted use (no questions):
  tgmux setup --non-interactive [options]
    --token-stdin              read the bot token from stdin (recommended; or the TGMUX_BOT_TOKEN env var)
    --token <token>            pass the token directly (stays in shell history, not recommended)
    --keep-token               keep the stored token
    --agent <name>             default agent (a key of config.agents, e.g. claude, codex)
    --cwd <path>               default working directory (must exist)
    --permission-mode <mode>   default | acceptEdits | plan | bypassPermissions
    --allowed-users <id,...>   add to the allow-list directly (the first becomes an admin)
    --locale <en|zh-TW|auto>   interface language (auto = each Telegram user's app language)
    --skip-verify              don't verify the token with Telegram getMe
    --no-pair                  don't create a pairing code
    --start                    start the daemon in the background when done
    --workspace-chat <id>      /g workspace: the group id where topics are opened (-100…; the bot must be an admin that can manage topics)

Add another bot (one daemon runs several bots, each with its own sessions, preferences and history):
  tgmux setup --add-bot [name]                         interactive
  tgmux setup -y --add-bot <name> --token-stdin [--agent <id>] [--skip-verify]
    The token is stored as the encrypted secret "bot-token-<name>" and { name, defaultAgent } is added to bots in config.json
    (without bots, the existing bot becomes the first one, named main). Run tgmux restart afterwards.
`,
  'cli.setup.intro': `
═══ tgmux setup ═══

Step 1: create a Telegram bot
  1. In Telegram, search for @BotFather and send /newbot
  2. Enter a display name and a username when asked (must end in bot, e.g. my_tgmux_bot)
  3. BotFather replies with a token like 123456789:AAH...; paste it below
  To use it in groups, later:
  · /setprivacy → pick your bot → Disable, so the bot sees group messages that don't @ it
  · Create a supergroup with Topics enabled and add the bot; each topic is a separate session
  · Private chats can have topics too: BotFather → /mybots → Bot Settings → Threaded Mode (if available)
`,
  'cli.setup.cancelled': 'Cancelled.',
  'cli.setup.inputEnded': 'Input closed, setup aborted',
  'cli.setup.pickNumber': 'Enter a number from 1 to {n}',
  'cli.setup.tokenOk': '✓ Token is valid: @{username} (id {id})',
  'cli.setup.tokenRejected': '✗ Telegram rejected this token ({error}). Make sure you copied all of it, or generate a new one with /token in @BotFather.',
  'cli.setup.tokenUnreachable': `✗ Can't reach Telegram: {error}
  Currently: {proxy}. If your network needs a proxy, set HTTPS_PROXY or TGMUX_PROXY and try again.`,
  'cli.setup.configUnreadable': `Can't read {file}: {error}
Fix or move this file, then run tgmux setup again.`,
  'cli.setup.botExists': 'There is already a bot named "{name}"',
  'cli.setup.badBotName': 'Invalid bot name "{name}": 1–32 lowercase letters, digits, _ or -, starting with a letter or digit',
  'cli.setup.botAdded': '✓ Added bot "{name}"; the token is stored in secret {secret}',
  'cli.setup.botAddedAs': '✓ Added bot "{name}" (@{username}); the token is stored in secret {secret}',
  'cli.setup.privacyOn': 'Note: this bot has privacy mode on, so in groups it only sees commands, @mentions of it and replies to it. For group context sharing or message triggers: {hint}.',
  'cli.setup.botNext': 'Next: add the bot to a group (forum groups must grant "Manage topics" for /fork and --new-topic), then {start}. Send /introduce in the group to have it introduce itself.',
  'cli.setup.botNextRestart': 'run tgmux restart to bring it online',
  'cli.setup.botNextStart': 'start it with tgmux start -d',
  'cli.setup.addBotUsage': 'Usage: tgmux setup -y --add-bot <name> --token-stdin [--agent <id>]',
  'cli.setup.noAgent': 'No such agent: {agent} (available: {agents})',
  'cli.setup.missingTokenAddBot': 'Missing token: use --token-stdin',
  'cli.setup.badTokenFormat': 'Malformed token (should look like 123456789:AAH...)',
  'cli.setup.mainTokenReuse': 'That\'s the main bot\'s token; each bot needs its own token (create another with /newbot in @BotFather)',
  'cli.setup.addBotIntro': `
═══ Add another bot ═══
One daemon can run several bots (e.g. one on Claude, one on Codex), each with its own sessions, preferences and history.
  1. Send /newbot to @BotFather to create another bot and get its token
  2. To let it see group messages that don't @ it (group context sharing, message triggers): /setprivacy → pick it → Disable
`,
  'cli.setup.askBotName': 'Bot name (used in tgmux handoff <name>; lowercase letters and digits)',
  'cli.setup.tooManyTries': 'Too many attempts, stopping here.',
  'cli.setup.pasteBotToken': 'Paste the bot token for "{name}" (input is hidden)',
  'cli.setup.badTokenRetry': 'Malformed; a token looks like 123456789:AAH...',
  'cli.setup.mainTokenReuseShort': 'That\'s the main bot\'s token; each bot needs its own token.',
  'cli.setup.verifying': 'Verifying…',
  'cli.setup.saveUnverified': 'Couldn\'t verify. Save this token anyway?',
  'cli.setup.botAgentQuestion': 'Which agent should "{name}" use by default?',
  'cli.setup.chooseNumber': 'Choose a number',
  'cli.setup.tokenFlagWarning': 'Note: --token stays in shell history and ps output; use --token-stdin next time.',
  'cli.setup.missingToken': 'Missing token: use --token-stdin, TGMUX_BOT_TOKEN or --keep-token',
  'cli.setup.tokenSaved': '✓ Token saved',
  'cli.setup.noStoredToken': 'No stored token to keep',
  'cli.setup.cwdMissing': 'Working directory does not exist: {dir}',
  'cli.setup.badPermissionMode': 'permissionMode must be one of: {modes}',
  'cli.setup.configWritten': '✓ Wrote {file}',
  'cli.setup.pairing': `
═══ Pairing ═══
Pairing code: {code} (valid for {minutes} min, single use, until {until})
Once the daemon is running, DM the bot from your own Telegram account:
  /pair {code}
After pairing you are added to allowedUsers and become an admin. If it expires, run tgmux pair for a new one.`,
  'cli.setup.langQuestion': 'Language',
  'cli.setup.langNameZh': '繁體中文 (zh-TW)',
  'cli.setup.langAuto': 'auto: follow each Telegram user\'s app language',
  'cli.setup.keepToken': 'A token is already stored. Keep it?',
  'cli.setup.tooManyTriesSetup': 'Too many attempts, stopping here. Run tgmux setup again once you have the token.',
  'cli.setup.pasteToken': 'Paste the bot token (input is hidden)',
  'cli.setup.badTokenPasteAgain': 'Malformed; a token looks like 123456789:AAH... Paste it again.',
  'cli.setup.tokenSaved600': '✓ Token saved (mode 600)',
  'cli.setup.step2': 'Step 2: choose the default agent (which AI CLI new sessions use; switch later in chat with /agent)',
  'cli.setup.agentNotFound': ' ({cmd} not found)',
  'cli.setup.agentNotOnPath': 'Note: {cmd} isn\'t on PATH; install it and log in before starting.',
  'cli.setup.step3': 'Step 3: default working directory (where new sessions start; change it in chat with /cd or /new <path>)',
  'cli.setup.askCwd': 'Working directory',
  'cli.setup.createDir': '{dir} doesn\'t exist. Create it?',
  'cli.setup.step4': 'Step 4: permission mode (passed to Claude Code as --permission-mode)',
  'cli.setup.configWritten600': '✓ Wrote {file} (mode 600)',
  'cli.setup.askPairing': 'Create a pairing code to add other Telegram users?',
  'cli.setup.workspaceSet': '✓ /g workspace set',
  'cli.setup.askMoreBots': 'Add another bot? (one daemon can run several bots, e.g. one Claude, one Codex)',
  'cli.setup.daemonRunning': 'The daemon is running; run tgmux restart to apply the new settings.',
  'cli.setup.askStart': 'Start tgmux in the background now?',
  'cli.setup.afterStart': `To start on boot and after crashes: tgmux service install
Check the environment: tgmux doctor`,
  'cli.setup.laterStart': 'Later: start with tgmux start -d, keep it running with tgmux service install, check the environment with tgmux doctor.',
  // ---- src/doctor.ts
  'cli.doctor.lineDetail': '{icon} {title}: {detail}',
  'cli.doctor.listSep': ', ',
  'cli.doctor.errorSep': '; ',
  'cli.doctor.nodeOld': 'v{version} (20 or later required)',
  'cli.doctor.nodeOldHint': 'Upgrade Node.js, e.g. nvm install 20',
  'cli.doctor.notFound': 'not found',
  'cli.doctor.tmuxInstallNeeded': 'Install tmux (apt install tmux / brew install tmux); the default agent runs in tmux, so it is required',
  'cli.doctor.tmuxInstallOptional': 'Install tmux (apt install tmux / brew install tmux); only tmux-based agents need it',
  'cli.doctor.tmuxOld': '{version} (3.0 or later recommended)',
  'cli.doctor.tmuxOldHint': 'Upgrade tmux',
  'cli.doctor.permTitle': 'Permissions {file}',
  'cli.doctor.permOpen': '{mode} (readable by others)',
  'cli.doctor.sockTitle': 'IPC socket path',
  'cli.doctor.sockTooLong': '{len} bytes, over the unix socket limit',
  'cli.doctor.sockTooLongHint': 'Set a shorter TGMUX_SOCK, e.g. /tmp/tgmux-$USER.sock',
  'cli.doctor.sockOk': '{sock} ({len} bytes)',
  'cli.doctor.agentDefault': 'agent {name} (default)',
  'cli.doctor.cmdNotFound': '{cmd} not found',
  'cli.doctor.agentInstallHint': 'Install {cmd} and log in, or pick another default agent with tgmux setup; under cron/systemd put PATH into {env}',
  'cli.doctor.agentNotInstalled': 'not installed ({cmd})',
  'cli.doctor.usageTitle': 'usage (send mode)',
  'cli.doctor.usageMissing': '{agents} report no usage in send mode (the CLI transcript is not read)',
  'cli.doctor.usageHint': 'To record usage, turn on the model proxy: "modelProxy": {"enabled": true} in config.json and "options": {"modelProxy": true} on the agent (see docs/plugins-api.md)',
  'cli.doctor.versionFailed': '{bin} (--version failed)',
  'cli.doctor.versionFailedHint': 'Run {cmd} --version by hand to see the error',
  'cli.doctor.sandboxTitle': 'File sandbox (bwrap)',
  'cli.doctor.sandboxOk': 'available; enabled for agents: {agents}',
  'cli.doctor.sandboxFailHint': '{agents} set "sandbox": true; install bubblewrap or turn that setting off',
  'cli.doctor.agyTitle': 'Antigravity question forwarding',
  'cli.doctor.agyOn': 'installed ({file})',
  'cli.doctor.agyOff': 'not installed; run tgmux agy-hook install to forward ask_question to Telegram',
  'cli.doctor.daemonRunning': 'running (pid {pid})',
  'cli.doctor.daemonStopped': 'not running',
  'cli.doctor.systemdUnreachable': '{unit} exists, but systemd --user is unreachable',
  'cli.doctor.systemdUnreachableHint': 'Use tgmux service install --cron instead',
  'cli.doctor.lingerOff': 'off; the service stops when you log out',
  'cli.doctor.keepAliveTitle': 'Keep-alive',
  'cli.doctor.keepAliveCron': 'crontab runs scripts/run.sh every 5 minutes',
  'cli.doctor.keepAliveNone': 'not installed; the daemon won\'t restart after a crash or reboot',
  'cli.doctor.header': 'tgmux doctor (TGMUX_HOME={home})',
  'cli.doctor.configMissing': 'missing, using defaults',
  'cli.doctor.configFixHint': 'Fix {file} or rerun tgmux setup',
  'cli.doctor.cwdTitle': 'Default working directory',
  'cli.doctor.cwdMissing': '{dir} doesn\'t exist',
  'cli.doctor.cwdMissingHint': 'Create the directory, or pick another with tgmux setup',
  'cli.doctor.users': '{n, plural, one {# user} other {# users}}',
  'cli.doctor.usersWithAdmins': '{n, plural, one {# user} other {# users}}, {admins, plural, one {# admin} other {# admins}}',
  'cli.doctor.usersEmptyPairing': 'empty (a pairing code is waiting to be used)',
  'cli.doctor.usersEmpty': 'empty; the bot rejects everyone',
  'cli.doctor.usersEmptyHint': 'tgmux pair, then DM the bot /pair <code>',
  'cli.doctor.tokenFromEnv': 'env var TGMUX_BOT_TOKEN',
  'cli.doctor.tokenFromFile': 'local file',
  'cli.doctor.tokenSet': 'set ({src})',
  'cli.doctor.tokenSetMalformed': 'set ({src}), but it looks malformed',
  'cli.doctor.tokenSetMalformedHint': 'Enter it again with tgmux setup',
  'cli.doctor.tgTitle': 'Telegram connection',
  'cli.doctor.tgOk': '@{username} ({proxy})',
  'cli.doctor.tgBadToken': 'invalid token: {error}',
  'cli.doctor.tgBadTokenHint': 'Get a new one with /token in @BotFather, then run tgmux setup',
  'cli.doctor.tgError': '{error} ({proxy})',
  'cli.doctor.tgErrorHint': 'Can\'t reach api.telegram.org: set HTTPS_PROXY or TGMUX_PROXY (for the daemon, put it in TGMUX_HOME/env)',
  'cli.doctor.tgSkipped': 'skipped (--offline)',
  'cli.doctor.summaryFailsWarns': '✗ {fails, plural, one {# failure} other {# failures}}, {warns, plural, one {# warning} other {# warnings}}',
  'cli.doctor.summaryFails': '✗ {fails, plural, one {# failure} other {# failures}}',
  'cli.doctor.summaryOkWarns': '✓ No failures, {warns, plural, one {# warning} other {# warnings}}',
  'cli.doctor.summaryOk': '✓ No failures',
  'cli.doctor.privacyTitle': 'Group messages (@{username})',
  'cli.doctor.privacyOff': 'privacy mode is off; sees every group message',
  'cli.doctor.privacyOn': 'privacy mode is on: in groups it only sees commands, @mentions of it and replies to it; group context sharing and message triggers miss other messages (unless it\'s a group admin)',
  'cli.doctor.botsFixHint': 'Fix bots in {file}',
  'cli.doctor.botTokenSet': 'token set ({secret})',
  'cli.doctor.botTokenBadHint': 'Get a new token from @BotFather: tgmux secret set {secret}',
  'cli.doctor.calendarTitle': 'Work calendar',
  'cli.doctor.calendarErrors': '{file}: {errors}',
  'cli.doctor.calendarErrorsHint': 'See tgmux schedule calendars for the format',
  'cli.doctor.calendarOk': '{file} ({names})',
  'cli.doctor.calendarNone': 'no calendars',
  // ---- src/service.ts
  'cli.service.alreadyRunning': 'tgmux is already running (pid {pid})',
  'cli.service.systemctlFailed': 'systemctl --user {cmd} failed: {error}',
  'cli.service.startedSystemd': 'Started via systemd ({unit})',
  'cli.service.startedBackground': 'Started in the background (pid {pid}), log: {log}',
  'cli.service.connected': '✓ Connected to Telegram',
  'cli.service.startFailed': '✗ The daemon failed to start. Last log lines:',
  'cli.service.runDoctor': 'Run tgmux doctor to check the setup.',
  'cli.service.stillStarting': 'Still starting; follow progress with tgmux logs -f.',
  'cli.service.waitBusy': '{n, plural, one {# session is} other {# sessions are}} mid-turn ({list}); waiting up to {seconds}s for them to finish (--force skips this)…',
  'cli.service.busyContinue': '{n, plural, one {# session is} other {# sessions are}} still running; continuing anyway (turns in tmux sessions resume after the restart).',
  'cli.service.notRunning': 'tgmux is not running',
  'cli.service.sigkill': 'pid {pid} didn\'t exit within 15s; sending SIGKILL',
  'cli.service.stopped': 'Stopped (pid {pid})',
  'cli.service.statusRunningSince': 'daemon: running (pid {pid}, started {since})',
  'cli.service.statusRunning': 'daemon: running (pid {pid})',
  'cli.service.statusStoppedByUser': 'daemon: not running (stopped with tgmux stop; cron won\'t restart it)',
  'cli.service.statusStopped': 'daemon: not running',
  'cli.service.statusKeepAlive': 'Keep-alive: {desc}',
  'cli.service.statusLog': 'Log: {log}',
  'cli.service.kaSystemdUnreachable': 'systemd unit {unit} (but systemd --user is unreachable right now)',
  'cli.service.kaSystemd': 'systemd --user {unit} ({enabled}, {state})',
  'cli.service.kaNone': 'not installed (tgmux service install)',
  'cli.service.noLog': 'No log yet: {file}',
  'cli.service.wrote': 'Wrote {file}',
  'cli.service.enabled': '✓ Enabled {unit} (starts at login, restarts after a crash)',
  'cli.service.lingerTip': 'Tip: to keep it running after you log out of the server, run sudo loginctl enable-linger $USER once',
  'cli.service.handOverToSystemd': 'The running daemon wasn\'t started by systemd; run tgmux restart to hand it over to systemd.',
  'cli.service.runStart': 'Run tgmux start to start it.',
  'cli.service.noCron': 'No crontab command and no systemd --user, so keep-alive can\'t be installed. Use scripts/run.sh with another scheduler instead.',
  'cli.service.crontabWriteFailed': 'Writing the crontab failed',
  'cli.service.cronAdded': '✓ Added to crontab: checks every 5 minutes and starts it with scripts/run.sh if it isn\'t running',
  'cli.service.cronEnv': 'cron runs with a minimal environment: put PATH (node, claude, …) and HTTPS_PROXY in {file} (KEY=VALUE, one per line)',
  'cli.service.wouldRemove': 'Would remove {file}',
  'cli.service.removedUnit': 'Removed {file} (the daemon was stopped too)',
  'cli.service.wouldRemoveCron': 'Would remove the tgmux line from the crontab',
  'cli.service.removedCron': 'Removed from the crontab',
  'cli.service.nothingInstalled': 'No keep-alive service is installed',
  // ---- src/dashboard/cli.ts
  'cli.dashboard.unsafeToken': 'Refusing to use the token file: {error}',
  'cli.dashboard.rotated': 'Token rotated: old login links, logged-in browsers and all terminal links are now invalid.',
  'cli.dashboard.disabled': 'Note: dashboard.enabled is false in config.json, so the daemon won\'t start the dashboard.',
  'cli.dashboard.loopback': 'Listening on {host}:{port} only. To open it from another machine, forward it over SSH: ssh -L {port}:127.0.0.1:{port} <this-host>',
  'cli.dashboard.secret': 'This link is as good as the admin password: keep it to yourself, don\'t paste it into groups. If it leaks, run tgmux dashboard rotate.',
  //@@EN
};
