# Scheduled tasks

[← README](../../README.md)

When the time comes, the daemon sends the prompt into the session of the target chat (topic). If there is no session, it starts one, and the reply streams back into the chat as usual.

## In chat

```text
/schedule 0 9 * * * Summarize yesterday's issues
/schedule 0 9 * * 1-5 Check CI; only speak up if something is red
/schedule every 30m silent Check the service; alert with tgmux send only if it is down
/schedule 每天9:00 整理昨天的 issue          (Chinese time expressions work too)
/schedule list            /schedule remove <id>     /schedule pause|resume|run <id>
```

After the time expression you can add the keywords `silent` (`靜默`), `新話題` (new topic every run), `專屬話題` (one dedicated topic) or `私訊` (DM), and any `--flag` from below.

## From a session or the host (`tgmux schedule`)

Inside a session, the CLI uses `tgmux schedule` (like `tgmux send`, it authenticates with the session's own secret, and it can only see and change tasks belonging to its own bot and chat):

```bash
tgmux schedule add "every 2h" "Inspect services" [--name N] [--silent] [--top-level]
tgmux schedule add "2026-12-31T10:00" "Release reminder"
tgmux schedule add "7 10 * * *" "After PR #123 is merged, switch back to the trunk" --until-done --deadline 2026-12-20 [--retry-every 6h]
tgmux schedule list [--all] [--json]
tgmux schedule update <id> --schedule "0 9 * * 1-5" --prompt "New content"
tgmux schedule pause|resume|remove|run <id>
tgmux schedule done <id|self> --note "Switched back to the trunk"
```

## Behavior

- **Time expressions**: a 5-field cron (macros such as `@daily` also work), `every 30m` (intervals that divide 60 minutes / 24 hours evenly are aligned to the clock), `30m` / `in 2h` (one-shot), an ISO time, `每天9:00`, `工作日每天9:00`, `每週一10:00`, `每月1號9:00`, `每小時`, `30分鐘後`, `明天9:00`. Cron and the Chinese forms are evaluated in the configured `timezone`; an ISO time without a time zone also uses that time zone. (The Chinese forms are the only natural-language forms the parser accepts; the English forms are cron, `@` macros, `every <duration>`, `in <duration>` / `<duration>` and ISO times.)
- **Location**: by default, the chat and topic where the task was created; `--top-level` switches to the chat's main page. From a host terminal (outside a session), add `--chat <id> [--thread <id>] [--bot <name>]`; there you can see and manage all tasks.
- **Silent** (`--silent`, or the keyword `silent` / `靜默` in `/schedule`): no start notification is sent and the streamed reply is not delivered; when the agent needs to notify someone, it calls `tgmux send` itself.
- **Until done** (`--until-done`): on each run, the end of the prompt gets the run number, the deadline and how to mark completion; the task only ends after the agent confirms the work is finished and runs `tgmux schedule done <id>`. If a one-shot task finishes without being marked done, it runs again after `--retry-every` (default 1 day); a failed delivery is retried within 1 hour. When `--deadline` is reached, one last wrap-up run happens, and the task is then closed as "expired".
- **Storage**: `~/.tgmux/schedules.json` (mode 600, atomic writes), recording the next run time, the slot of the last run, and a ledger (runs, failures, missed runs).
- **Restarts and catch-up**: the "next run time" is written to the file before delivery, so a daemon crash or restart never runs the same slot twice (a run interrupted mid-delivery is recorded as failed and not resent). Anything within 5 minutes after the scheduled time counts as on time. For slots missed while the daemon was down: recurring tasks jump straight to the next occurrence (recorded as "missed"); one-shot tasks are caught up once if within 24 hours, otherwise closed as "missed"; `--until-done` tasks are caught up immediately once, then rejoin their original rhythm. Slots that fall during a pause are not made up after resuming.
- The "Scheduled tasks" tab in the dashboard lets you add, edit (the form validates fields and previews the next 5 run times), pause, resume, run now and delete tasks; each task has a "Runs" page.
- The local socket has mode 600, so any program under the same system account (including the agent itself) can connect. Session scoping is meant to prevent accidental operations, not to be a security boundary against programs running under the same account.

## Advanced options

These options can be set via `tgmux schedule add|update`, `/schedule` and the dashboard, and are all stored in `schedules.json`:

```bash
tgmux schedule add "0 9 * * *" "Prepare the daily report" --workdays             # workdays only (uses the holiday list file)
tgmux schedule add "every 30m" "Check deploy result" --if 'test -f deploy.done' --if-timeout 20s
tgmux schedule add "每天17:30" "Generate today's discussion summary" --new-topic    # open a new topic on every run
tgmux schedule add "every 30m" "Check services, report only if abnormal" --silent --agent codex --model gpt-5-mini
tgmux schedule add "every 1h" "Inspection" --notify-failures 3          # notify the creator after 3 consecutive failures (default 3, 0 = never notify)
tgmux schedule add "每天9:00" "Prepare the daily report" --task-topic --reasoning-effort high   # one fixed topic, reasoning effort high
tgmux schedule add "0 18 * * 1-5" "Today's to-dos" --dm --run-as 123456789          # DM the run-as identity
tgmux schedule add "every 1h" "Inspection" --chats '-100123,-100456/7'                 # also deliver to other chats
tgmux schedule add "every 30m" "Check disk" --if 'df -h / >&3; test -f /srv/ready'   # output on FD 3 is appended to the prompt
tgmux schedule claim <id>                                       # claim the task; it then runs as you
tgmux schedule update <id> --no-workdays --no-if --no-new-topic --no-agent --no-model --no-task-topic --no-dm --no-chats --no-run-as
tgmux schedule runs <id>                                         # recent run records
tgmux schedule preview "0 9 * * *" --workdays                    # the next 5 runs
```

```text
/schedule 每天9:00 新話題 --workdays Summarize yesterday's issues
/schedule update <id> --if 'test -f /srv/ready.flag'
/schedule runs <id>
```

- **Work calendar** (`--workdays`, or `--calendar <name>` to pick a calendar): only automatically triggered recurring tasks consult the calendar, and non-working days are skipped (recorded as "skipped", not a failure and not made up later). Manual runs, message triggers and the wrap-up run at an `--until-done` deadline ignore the calendar; one-shot tasks cannot use it. If you want the task to also run on make-up working days that fall on a weekend, write the schedule as every day (`0 9 * * *`), not `1-5`. tgmux ships no holiday data for any country, so maintain `~/.tgmux/work-calendar.json` yourself (the path can be changed with config `workCalendar`); changes take effect without a restart. Without this file, the `default` calendar simply uses Monday to Friday; if the file is broken, the named calendar does not exist, or the date is outside `coverage`, the task does not run and is recorded as failed. `tgmux schedule calendars` prints the current calendars and the format:

  ```json
  {
    "version": 1,
    "calendars": {
      "default": {
        "timeZone": "Asia/Taipei",
        "workWeek": [1, 2, 3, 4, 5],
        "restDates": ["2027-01-01", "2027-02-05"],
        "workDates": ["2027-02-20"],
        "coverage": { "start": "2027-01-01", "end": "2027-12-31" }
      }
    }
  }
  ```

  | Field | Description |
  |---|---|
  | `version` | Always `1` |
  | `calendars` | Calendar name → definition; a name is 1–64 alphanumeric characters, `_` or `-` |
  | `timeZone` | Optional; the time zone used to decide "what day is today"; defaults to the scheduled task's time zone |
  | `workWeek` | Optional; the regular working days of the week, `0` is Sunday; defaults to `[1,2,3,4,5]` |
  | `restDates` | Extra rest days (public holidays, company holidays), `YYYY-MM-DD` |
  | `workDates` | Extra working days (make-up working days on weekends) |
  | `coverage` | Optional; the date range for which the data has been verified; outside it the task does not run, reminding you to update the data |

  All dates above are examples and do not represent the actual holidays of any region.

- **Bash precondition** (`--if '<command>'`): before every run, the command is executed on the host with `bash -c`; only exit 0 sends the prompt to the agent, and any other exit code is recorded as "skipped". A timeout (`--if-timeout`, default 30 seconds, at most 10 minutes) or a failure to execute is recorded as a failure. The command runs in the target session's working directory under the daemon's own system account (it does not switch to another user and does not go through sudo); `TGMUX_*` environment variables are removed (neither the bot token nor the session secret is visible), and on timeout the whole process group is killed. Manual runs also check the precondition. **Risk**: this effectively lets whoever creates the task run arbitrary commands on the host, outside the agent's sandbox. Therefore sessions and chats whose agent runs in a sandbox (`"sandbox": true`) cannot set `--if`; it can only be set from the host terminal or the dashboard. The first 300 characters of output are stored in the run record, so do not print sensitive data.
- **New topic on every run** (`--new-topic`, or `/schedule … 新話題 …`): every run opens a new topic with `createForumTopic` (named after the task name or the start of the prompt plus the date and time) and runs in a new session in that topic. If the chat is not a Forum group, or the bot lacks the "Manage Topics" permission, the run falls back to the task's original location, and the run record notes this.
- **Specify agent / model** (`--agent <id>`, `--model <name>`): only affects new sessions that this task opens itself (with `--new-topic` every run is a new session, so it always applies). If a session already exists at the target location, its existing agent and model are kept, and the run record notes this. Claude-family agents use the `--model` argument; other CLIs use the agent's `options.model`.
- **Consecutive-failure notification** (`--notify-failures N`, default 3): after N consecutive failures the creator is notified once (by DM; if they have never messaged the bot privately, the bot @-mentions them in the task's chat instead); the count restarts after one success. Failures include: delivery failed, a turn ended with an error, the precondition timed out, a broken calendar file.
- **Run-as identity**: a task runs as the first valid person among "claimer → `--run-as <user id>` → creator". That person is the initiator of those turns (`tgmux send --dm caller` DMs them, and usage is billed to them). If that person is removed from `allowedUsers`, the task still runs but has no identity, and a reminder with a "🙋 Claim" button is posted once a day in the task's chat; when someone presses it (or uses `/schedule claim <id>` or `tgmux schedule claim <id>`), they become the new run-as identity. `--run-as` can only be set from the host terminal or the dashboard.
- **Permission levels** (config `schedule.permissions`): `create` (`allowed`｜`admins`, who may create), `manage` (`allowed`｜`creator`｜`admins`, who may modify, pause and delete; default `creator`: the creator, the claimer and admins), `claim` (`allowed`｜`admins`, who may claim a task that has lost its identity; while the identity is still valid, claiming requires manage permission). When `admins` is empty, all `allowedUsers` count as admins. `tgmux schedule` inside a session uses the identity of the initiator of the current turn; a turn without an initiator (for example the task's own turn) can only pause / remove / done `self`.
  ```json
  "schedule": { "permissions": { "create": "allowed", "manage": "creator", "claim": "allowed" } }
  ```
- **Dedicated task topic** (`--task-topic`, or `/schedule … 專屬話題 …`): the first run opens a topic (named after the task name), and every later run happens in that same topic and the same session; if the topic is deleted it is reopened automatically, and the run record notes this. You can choose either this or `--new-topic` (a new topic every run), not both.
- **DM delivery** (`--dm`, or `/schedule … 私訊 …`): every run is delivered to the private chat of the run-as identity (they must have messaged the bot privately first). It cannot be set when there is no run-as identity.
- **Binding multiple chats** (`--chats '-100123,-100456/7,42'`, set from the host terminal or the dashboard): on each run the same task is also delivered to these chats (`chatId[/topic id]`, up to 4 more; private-chat targets must be in `allowedUsers`), and each location runs in its own session. On partial failure the run record states which ones failed; it only counts as a failure if all of them fail. `--no-chats` removes the binding. It cannot be combined with `--dm` or `--task-topic`.
- **Extra information from the precondition (FD 3)**: whatever the `--if` command writes to file descriptor 3 (up to 8000 characters) is appended to the prompt, labeled "Precondition supplementary information (FD 3)", for example `--if 'df -h / >&3; test -f ready'`. stdout / stderr still only go into the run record. **Note**: the FD 3 content is sent directly to the model, so do not write sensitive data to it.
- **Reasoning effort** (`--reasoning-effort low|medium|high|xhigh|max|minimal`, `--no-reasoning-effort` to remove): like `--agent` / `--model`, it only affects sessions newly opened by the task. Claude uses `--effort` (`minimal` not supported); Codex uses the app-server's `model_reasoning_effort` setting (`xhigh` and `max` not supported); other CLIs do not support it, and it is rejected when such an agent is specified.
- **Run records**: each task keeps its most recent 50 runs (`~/.tgmux/schedule-runs.json`, mode 600): start time, trigger type (scheduled, catch-up, manual, message trigger), status (completed, failed, skipped, interrupted), duration (until the CLI turn ends; a run that has not ended within 30 minutes is recorded as submitted), location, a note, and a link to the start-notification message (a t.me link exists only for supergroups). They can be viewed with `tgmux schedule runs <id>`, `/schedule runs <id>`, and the dashboard's "Runs" page.

## Message triggers

```bash
tgmux schedule add --on-message '部署失敗|deploy failed' "Investigate the cause of the failure and summarize it for everyone" [--from-bot ci] [--max-per-hour 6] [--debounce 30s]
tgmux schedule add "0 9 * * *" "Daily inspection" --on-message '巡檢一下'     # scheduled and message triggers can be combined
tgmux schedule add --on-message '.' "Fetch data as requested" --trigger-include '取數,撈資料' --trigger-exclude '測試' --max-per-day 20
tgmux schedule update <id> --no-on-message
```

```text
/schedule --on-message '部署失敗' Investigate the cause of the failure
```

- In the chat the task belongs to (only the bound topic if the task is bound to one), any message matching the regular expression (case-insensitive) runs the task's prompt once. The triggering message is appended to the prompt as JSON, labeled "untrusted data"; what to do is determined by the task content.
- Only messages the task's own bot can read count, not those another bot received or posted elsewhere. Messages that are matched: messages from people in `allowedUsers`, messages from other bots of the same daemon in a group this bot is in (including their replies, matched only after streaming ends), and this bot's `allowedBots`. Messages from other strangers in the group never trigger. `--from-bot <name|@username|id>` watches only one bot.
- It never triggers itself: messages sent by the task's own bot are always ignored.
- A creator is required: for tasks created in Telegram, the person who sent the message is recorded; for tasks created with `tgmux schedule` inside a session, the speaker of the current turn is recorded; when created from the host terminal or the dashboard, add `--creator <Telegram user id>` (who must be in this bot's `allowedUsers`). If the creator is later removed from `allowedUsers`, triggering stops.
- Flood protection: multiple matching messages within `--debounce` (default 30 seconds) are merged into one run (at most 5 attached); each task runs at most `--max-per-hour` times per hour (default 6, max 60), and all tasks in the same chat / topic together run at most 20 times per hour, with a notice posted once in the chat when exceeded; while a task is still running, new triggers wait for it to finish before running (waiting at most 10 minutes). These limits also stop infinite loops where two bots trigger each other.
- **Keyword filters**: `--trigger-include '取數,報表'` requires the message to also contain at least one of the keywords, and `--trigger-exclude '測試'` suppresses the trigger if any of them is contained (case-insensitive, comma-separated, up to 20 each); they are evaluated after the regular expression.
- **Daily cap**: `--max-per-day N` (max 500): the task triggers at most N times within 24 hours; the count is stored in the task and does not reset on restart.
- **Quoted attachments**: when the triggering message is a reply to (quotes) another message, the data section includes the quoted message's id, author and content; if the quoted message has files, they are downloaded at run time and their paths are attached too (if a download fails, the reason is noted).
- With only `--on-message` and no time, the task is triggered by messages alone; after it is paused, messages no longer trigger it. One-shot tasks and `--until-done` tasks cannot have message triggers.
- Telegram limitation: bots in groups have privacy mode on by default and only receive commands, @-mentions and replies to them; ordinary messages from others are not received and therefore cannot trigger. To match all messages, turn off privacy mode in @BotFather or make the bot a group admin (see [Groups → Group context sharing](groups.md#group-context-sharing)). Messages from bots of the same daemon are unaffected, since they are matched directly inside the daemon.
