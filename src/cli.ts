#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { ensureHome, initLocaleFromConfig, loadConfig, paths, secrets, writeDefaultConfig } from './config.js';
import { ConsoleTransport, readConsoleLines } from './console.js';
import { startDashboard } from './dashboard/server.js';
import { dashboardCommand } from './dashboard/cli.js';
import { registerSystemRoutes } from './dashboard/system-api.js';
import { makeDashboardWiring } from './dashboard/wiring.js'; // dashboard2
import { makeChatWiring } from './chatcmd/wiring.js'; // chat features (package B)
import { dispatchCmd, projectCmd, reportCmd, whiteboardCmd } from './chatcmd/cli.js';
import { callIpc, serveIpc } from './ipc.js';
import { log, warn } from './log.js';
import { Manager, UserError } from './manager.js';
import { createHistory, hubTlsFiles } from './history/index.js';
import { inboundEvent, RecordingTransport } from './history/recorder.js';
import { handleHistoryIpc } from './history/cli.js';
import { historyCmd, hubCmd, secretCmd } from './security-cli.js';
import { events } from './events.js';
import { botOf, keyOf, setPrimaryBot, Store, type SessionRec, type Target } from './store.js';
import { hostOnlyCommand, refuseBot } from './host-only.js';
import { runsSandboxed } from './access/opts.js';
import type { Transport } from './transport.js';
import { botAdder } from './bot-add.js';
import { BotHub, BotRouter, formatBots, LabeledTransport, loadBotToken, resolveBots, type BotSpec } from './bots.js';
import { sessionAuthFromEnv } from './turn-cred.js';
import { escapeHtml } from './render.js';
import { t } from './i18n/index.js';
import { withTargetLocale } from './i18n/resolve.js';
import { claimSchedule, handleScheduleIpc, schedulePolicy, telegramSchedule } from './schedule/commands.js';
import { dashboardSchedules, scheduleTimeZone } from './schedule/index.js';
import { Scheduler, schedulesFile } from './schedule/scheduler.js';
import { botsCmd, handoffCmd, peerRequestCmd, peersCmd, renameCmd, scheduleCmd, workflowCmd } from './automation-cli.js';
import { makeWorkflowWiring } from './workflow/wiring.js'; // ---- workflow
import { routes as workflowRouteRegistry } from './dashboard/routes.js'; // ---- workflow
import { contextSharingCommand, effortCheck, rosterSync, workflowsDir } from './data-wiring.js';
import { calendarFile, WorkCalendars } from './schedule/calendar.js';
import { makeDeliver } from './schedule/deliver.js';
import { runPrecondition } from './schedule/precondition.js';
import { runsFile } from './schedule/runs.js';
import { MessageTriggers, ObservingTransport, type ObservedMessage } from './schedule/triggers.js';
import { GroupContext } from './group-context.js';
import { introduceText } from './introduce.js';
import { PeerService } from './peers/service.js';
import { boundTelegramCalls, runTelegram } from './tg.js';
import { becomePrimary, cleanHolder, defaultHolder, type PrimaryHandle } from './hub/primary.js';
import { registerHubApi } from './hub/dashboard.js';
// ---- integrations (src/api/, src/hooks/, src/voice/, src/skills/)
import { apiCmd, hooksCmd, promptCmd, sessionCmd, skillsCmd, voiceCmd, webhookCmd } from './api/cli.js';
import { updateCmd } from './update.js';
import { webCommand } from './dashboard/public-url.js';
import { startAutoUpdate } from './update-quiet.js';
import { createIntegrations, virtualSink } from './api/index.js';
import { NullTransport } from './api/virtual.js';
import { isHostCaller, readHostToken } from './api/tokens.js';
import { baseUrl as dashboardBaseUrl, dashboardSettings } from './dashboard/settings.js';
import { withPreconditionEvents, withScheduleEvents } from './hooks/schedule.js';
import { decorateTransport } from './tx-chain.js';
import { setSkillBodyOverride } from './sendmode/skills.js';
import { getOverride } from './skills/prompts.js';
// Built-in skill bodies can be overridden ($TGMUX_HOME/prompts/skills/<name>.md; dashboard 自訂 / tgmux prompt).
setSkillBodyOverride((name) => getOverride(paths.home, `skill.${name}`));
// ---- end integrations
import { runDoctor } from './doctor.js';
import { formatCode, mintPairingCode } from './pairing.js';
import { daemonPid, printDaemonStatus, restartDaemon, serviceInstall, serviceUninstall, showLogs, startDaemon, stopDaemon, stopMarker } from './service.js';
import { runSetup } from './setup.js';
import { runAskHook, runPermHook } from './ask-hook.js';
import { agyHookInstalled, agyHooksPath, installAgyHook, uninstallAgyHook } from './runners/agy-hooks.js';
import { TMUX_SOCKET } from './runners/tmux.js';
import { UsageLedger } from './usage/ledger.js';
import { usageCmd } from './usage/cli.js';
// ---- sendmode
import { parseSendArgs, sendUsage, type SendArgs } from './sendmode/send-args.js';
import { skillByName, skillMarkdown, SKILLS } from './sendmode/skills.js';
// ---- /g group creation (src/group/)
import { groupCmd, groupExtras, makeGroupService } from './group/index.js';
import type { CommandMeta } from './group/types.js';
import { adminsFor, mayAdminister, allowedFor as liveAllowedFor } from './admin.js';
// ---- extensions: plugins, model proxy, decision board (src/plugins/, src/proxy/, src/decide/)
import { makeExtensionsWiring } from './ext-wiring.js';
import { pluginCmd } from './plugins/cli.js';
import { modelProxyCmd } from './proxy/cli.js';
import { decideCmd } from './decide/cli.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_DIR = path.join(ROOT, 'bin');

const USAGE = `tgmux — Telegram ↔ AI coding CLI bridge

  tgmux setup                interactive setup: bot token, default agent, workdir, pairing (--help for flags)
  tgmux pair [--ttl MIN]     mint a one-time pairing code; DM the bot "/pair <code>" to get allowed
  tgmux doctor [--offline]   check node, tmux, agent CLIs, token, Telegram reachability, permissions
  tgmux init                 create ~/.tgmux/config.json
  tgmux start                run the daemon (foreground)
  tgmux start -d             run the daemon in the background (logs: $TGMUX_HOME/logs/tgmux.log)
  tgmux stop | restart [--force]
                             stop / restart the background daemon (waits up to 60 s for running turns unless --force)
  tgmux status [--json]      daemon status, keep-alive and active sessions (--json: machine-readable, with busy state)
  tgmux logs [-f] [-n N]     show (and follow) the daemon log
  tgmux service install [--systemd|--cron] [--dry-run]   keep the daemon alive (systemd --user, else cron)
  tgmux service uninstall
  tgmux start --console      run against this terminal instead of Telegram (for testing)
  tgmux list                 list active sessions
  tgmux attach <id-prefix>   attach to a tmux-mode session
  tgmux send [text] [--response-kind progress|final|auxiliary] [--images F] [--files F] [--videos F]
             [--mention ID|@user] [--mention-back] [--no-mention] [--buttons 'A|B'] [--dm <userId|caller>] [--content-file F]
                             (inside a session) the agent's reply tool; text may come from stdin (tgmux send --help)
  tgmux skill list|show <name>   tgmux's built-in skills (tgmux-send, tgmux-history, tgmux-schedule, tgmux-bots)
  tgmux history [--scope session|topic|chat] [--limit N] [--since T] [--until T] [--query Q] [--json]
                             (inside a session) read earlier messages of this chat/topic
  tgmux schedule add|list|update|remove|pause|resume|run|done ...
                             scheduled prompts (cron, every 2h, 30m, 每天9:00; --until-done); tgmux schedule --help
  tgmux bots [--local]       (inside a session) list the bots of this daemon (and, with a hub, of other machines)
  tgmux workflow list|show|run|new|status|runs|cancel|approve|retry|save|validate ...
                             multi-step workflows (DAG, gates, loops; $TGMUX_HOME/workflows/*.json); tgmux workflow --help
  tgmux rename <name>        (inside a session) name this session, for the dashboard, /sessions and tgmux list
  tgmux handoff <bot> [text] (inside a session) hand the next step to another bot in this chat/topic; text may come from stdin
  tgmux peers [read <name>]  (inside a session) list the user's other sessions / read the latest messages of one
  tgmux ask <name> <question> | assign <name> <task>
                             (inside a session) ask another session, or give it work; its answer comes back here
  tgmux hub serve|token ...  central history hub for several daemons (tgmux hub --help)
  tgmux secret list|set|rm   encrypted secret store (bot-token, hub-token)
  tgmux secret rekey         re-encrypt every secret under a new master key (TGMUX_NEW_MASTER_KEY for env keys)
  tgmux secret backend [keychain|file]   keep the master key in the OS keychain (libsecret / macOS) or a 0600 file
  tgmux dashboard [current|rotate]  print the management web login URL / rotate its token
  tgmux dashboard local|public [port]   listen on this machine only (bring your own tunnel) / on all interfaces
  tgmux dashboard url [<domain|ip:port>|off]   custom address for web links
  tgmux dashboard shell [on <telegram id>|lock|off]   who confirms the dashboard's host terminal
  tgmux dashboard otp [setup|add [name]|status|devices|remove <id>|off]   log in to the dashboard with a one-time code and a device key
  tgmux agy-hook install|uninstall|status   forward Antigravity ask_question to Telegram
                             (adds/removes a "tgmux" entry in ~/.gemini/config/hooks.json)
  tgmux group login|logout|status   opt-in real groups for /g: log in your own Telegram account (MTProto)
  tgmux usage [--since 7d] [--until T] [--by day|agent|chat|session|model] [--json]
                             token usage from the ledger ($TGMUX_HOME/usage/usage-YYYY-MM-DD.jsonl)
  tgmux whiteboard status|enable|disable|list|current|read|update|write|create|path
                             shared project-status whiteboard of a chat (tgmux whiteboard --help)
  tgmux project init|update|status|close|resume   (inside a session) pinned project progress card
  tgmux dispatch <bot> --title T <task>   (inside a session) hand a sub-task to another bot in a new topic
  tgmux report <summary> [--status completed|blocked|failed|in_progress]   (inside a session) report a sub-task
  tgmux serve --api-only     run only the HTTP API (trigger / webhooks / headless), no Telegram
  tgmux session start|send|wait|result|list|close|bind|publish ...
                             headless sessions without a chat (tgmux session --help)
  tgmux api token add|list|revoke    bearer tokens for the trigger / results API
  tgmux webhook add|list|rm|rotate|enable|disable|logs   inbound webhook connectors
  tgmux hooks [list] | hooks test <event>   lifecycle hooks ($TGMUX_HOME/hooks.json)
  tgmux voice status|tts|asr|disable|test-tts|test-asr   speech to text / voice summaries
  tgmux skills add|list|update|rm|show     install agent skills (claude / codex / agents)
  tgmux prompt show|set|reset|history      override the built-in system prompt
  tgmux update [--check] [--dry-run] [--force] [--with-mtproto] [--no-screenshots]   pull, rebuild and restart the daemon (waits for running turns)
  tgmux update --when-idle [--idle 10m] [--ref REF] | --status | --cancel | --auto on|off   silent update: build aside, swap once every session is quiet (--auto: check daily)
  tgmux plugin list|install|enable|disable|remove|service|skill ...   plugins (tgmux plugin --help)
  tgmux model-proxy status|key set <upstream>   local model API proxy for opted-in agents
  tgmux decide ask|list|cancel|answer ...  (inside a session) ask the owner to decide; answers come back as a message
`;

async function main(argv: string[]): Promise<number> {
  initLocaleFromConfig();
  const [cmd, ...rest] = argv;
  const hostOnly = hostOnlyCommand(argv);
  if (hostOnly && refuseBot(hostOnly)) return 1;
  switch (cmd) {
    case '--version':
    case '-v':
    case 'version': {
      const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
      process.stdout.write(`tgmux ${pkg.version}\n`);
      return 0;
    }
    case 'init':
      return init();
    case 'start':
      if (rest.includes('-d') || rest.includes('--daemon')) return startDaemon();
      return start(rest.includes('--console'));
    case 'stop':
      return stopDaemon({ force: rest.includes('--force') || rest.includes('-f') });
    case 'restart':
      return restartDaemon({ force: rest.includes('--force') || rest.includes('-f') });
    case 'logs':
      return logsCmd(rest);
    case 'setup':
      return runSetup(rest);
    case 'pair':
      return pairCmd(rest);
    case 'doctor':
      return runDoctor({ offline: rest.includes('--offline') });
    case 'service':
      return serviceCmd(rest);
    case 'send':
      return send(rest);
    // `skill`: the built-in skills (botmux `botmux skill show`); `skills`: ones the user installed.
    // Each passes what it doesn't handle to the other, so either spelling works.
    case 'skill':
      return skillCmd(rest);
    case 'skills':
      return skillsCmd(rest);
    case 'hook':
      return hook(rest[0]);
    // ---- adapters (src/adapters/glue/hook-clients.ts): botmux's hook / statusline clients
    case 'session-ready':
    case 'user-prompt-hook':
    case '__claude-compaction-v1':
    case '__claude-stop-failure-v1':
      return (await import('./adapters/glue/hook-clients.js')).runAdapterHook(cmd);
    case 'zcode-lifecycle-hook':
      await (await import('./adapters/services/zcode-session-hook.js')).runZcodeSessionHookCli();
      process.stdout.write('{}\n');
      return 0;
    case 'statusline':
      await (await import('./adapters/services/statusline-command.js')).runStatusline();
      return 0;
    case 'history':
      return historyCmd(rest);
    case 'schedule':
    case 'schedules':
      return scheduleCmd(rest);
    case 'bots':
      return botsCmd(rest);
    case 'workflow':
    case 'workflows':
      return workflowCmd(rest);
    case 'handoff':
      return handoffCmd(rest);
    case 'peers':
      return peersCmd(rest);
    case 'ask':
    case 'assign':
      return peerRequestCmd(cmd === 'ask' ? 'ask' : 'task', rest);
    case 'rename':
      return renameCmd(rest);
    case 'hub':
      return hubCmd(rest);
    case 'secret':
    case 'secrets':
      return secretCmd(rest);
    case 'list':
      return list();
    case 'status':
      if (rest.includes('--json')) return statusJson();
      if (!printDaemonStatus()) return 0;
      return list().catch((e) => {
        console.error(t('cli.status.sessionsError', { error: e?.message || e }));
        return 1;
      });
    case 'attach':
      return attach(rest[0]);
    case 'dashboard':
      return dashboardCommand(rest);
    case 'agy-hook':
      return agyHookCmd(rest[0]);
    case 'usage':
      return usageCmd(rest);
    // ---- extensions
    case 'plugin':
    case 'plugins':
      return pluginCmd(rest);
    case 'model-proxy':
      return modelProxyCmd(rest);
    case 'decide':
    case 'decisions':
      return decideCmd(rest);
    // ---- integrations (src/api/cli.ts)
    case 'serve':
      if (!rest.includes('--api-only')) return (console.error('usage: tgmux serve --api-only'), 2);
      return start(false, true);
    case 'session':
    case 'sessions':
      return sessionCmd(rest);
    case 'api':
      return apiCmd(rest);
    case 'webhook':
    case 'webhooks':
      return webhookCmd(rest);
    case 'hooks':
      return hooksCmd(rest);
    case 'voice':
      return voiceCmd(rest);
    case 'prompt':
      return promptCmd(rest);
    case 'update':
    case 'upgrade':
      return updateCmd(rest, ROOT);
    case 'group':
      return groupCmd(rest);
    // ---- chat features (package B)
    case 'whiteboard':
      return whiteboardCmd(rest);
    case 'project':
      return projectCmd(rest);
    case 'dispatch':
      return dispatchCmd(rest);
    case 'report':
      return reportCmd(rest);
    default:
      process.stdout.write(USAGE);
      return cmd ? 1 : 0;
  }
}

function pairCmd(args: string[]): number {
  const i = args.indexOf('--ttl');
  const minutes = i >= 0 ? Number(args[i + 1]) : 10;
  if (!(minutes > 0 && minutes <= 24 * 60)) {
    console.error(t('cli.pair.badTtl'));
    return 1;
  }
  const { code, expiresAt } = mintPairingCode(Date.now(), minutes * 60_000);
  console.log(t('cli.pair.code', { code: formatCode(code), minutes, until: new Date(expiresAt).toLocaleTimeString() }));
  console.log(t('cli.pair.howTo', { code: formatCode(code) }));
  console.log(t('cli.pair.firstIsAdmin'));
  return 0;
}

function logsCmd(args: string[]): Promise<number> {
  let n = 50;
  const i = args.indexOf('-n');
  if (i >= 0) n = Number(args[i + 1]);
  if (!Number.isInteger(n) || n < 0) {
    console.error('usage: tgmux logs [-f] [-n N]');
    return Promise.resolve(1);
  }
  return showLogs(n, args.includes('-f') || args.includes('--follow'));
}

function serviceCmd(args: string[]): number {
  const [sub, ...flags] = args;
  const dryRun = flags.includes('--dry-run');
  if (sub === 'install') {
    const mode = flags.includes('--systemd') ? 'systemd' : flags.includes('--cron') ? 'cron' : 'auto';
    return serviceInstall({ mode, dryRun });
  }
  if (sub === 'uninstall') return serviceUninstall({ dryRun });
  console.error('usage: tgmux service install [--systemd|--cron] [--dry-run] | tgmux service uninstall [--dry-run]');
  return 1;
}

function init(): number {
  ensureHome();
  const created = writeDefaultConfig();
  console.log(created ? `created ${paths.config}` : `${paths.config} already exists`);
  console.log(`Tip: \`tgmux setup\` walks through all of this interactively.
Next:
  1. Create a bot with @BotFather, then run: tgmux setup   (or: tgmux secret set bot-token < file)
  2. Put your Telegram user id into "allowedUsers" in ${paths.config}
     (unknown: start the daemon and DM the bot; it replies with your id)
  3. tgmux start`);
  return 0;
}

async function start(consoleMode: boolean, apiOnly = false): Promise<number> {
  ensureHome();
  const cfg = loadConfig();
  const specs = resolveBots(cfg);
  setPrimaryBot(specs[0].name);
  const store = new Store();

  if (fs.existsSync(paths.pid)) {
    const pid = Number(fs.readFileSync(paths.pid, 'utf8'));
    if (pid && pid !== process.pid && isAlive(pid)) {
      console.error(`tgmux is already running (pid ${pid})`);
      return 1;
    }
  }
  fs.writeFileSync(paths.pid, String(process.pid), { mode: 0o600 });
  fs.rmSync(stopMarker(), { force: true });

  let stop: () => Promise<void>;
  // `tgmux setup --add-bot`: only a daemon that polls Telegram can take one while running.
  let addBot: (name: string) => Promise<unknown> = async () => { throw new Error(t('cli.addBot.unsupported')); };

  // ---- multi-bot: one Manager for all bots; transports are routed by target.bot (src/bots.ts).
  const tokens = new Map<string, string>();
  if (!consoleMode && !apiOnly) {
    for (const sp of specs) {
      try {
        tokens.set(sp.name, loadBotToken(sp));
      } catch (e: any) {
        if (sp.primary) throw e;
        warn(`bot ${sp.name} skipped: ${e?.message || e}`);
      }
    }
  }
  // ---- integrations (src/api/virtual.ts): virtual (no-chat) targets never leave the process; real sends emit outbound.send
  const router = virtualSink(new BotRouter(), (t) => store.activeFor(keyOf(t))?.id);
  const manager = new Manager(cfg, store, router, BIN_DIR);
  manager.setBotDefaults((name) => specs.find((sp) => sp.name === name) ?? {});
  // data: the hub roster (other machines' bots) is filled in below once the history/hub client exists.
  let remoteBots: (() => Promise<import('./bots.js').RemoteBot[]>) | undefined;
  const botHub = new BotHub(specs, { tx: router, deliver: async (target, text, fromId) => void (await manager.onMessage({ target, text, ...(fromId ? { fromId } : {}), auto: {} })), callerOf: (id) => manager.callerOf(id), peopleOf: (id) => manager.peopleOf(id), escapes: (rec, to) => (to ? manager.escapes(rec, to) : runsSandboxed(cfg, rec.agent, rec.target.bot ?? specs[0].name)), isUser: (bot, uid) => liveAllowedFor(cfg, bot).includes(uid) || adminsFor(cfg, bot).includes(uid), mayTalk: (bot, chatId, userId) => chat.mayTalk(bot, chatId, userId), remote: () => (remoteBots ? remoteBots() : Promise.resolve([])), sendRemote: (h) => (history?.hub ? history.hub.sendHandoff(h) : Promise.reject(new Error('no hub'))) });
  const historyBot = (name = specs[0].name) => tokens.get(name)?.split(':')[0] ?? (name === specs[0].name ? 'console' : `console-${name}`);

  // Message history: local JSONL, optionally pushed to a central hub. One recorder per bot.
  const history = createHistory({ home: paths.home, cfg: cfg.history, hub: cfg.hub, getSecret: (n) => secrets().get(n) });
  // ---- hub: status page (src/hub/dashboard.ts); primary role is filled in once the lease is held.
  let hubRole: 'primary' | 'standby' | 'off' = cfg.hub?.primary?.enabled ? 'standby' : 'off';
  if (history?.hub && cfg.hub?.url) {
    registerHubApi({ hub: history.hub, url: cfg.hub.url, tls: hubTlsFiles(cfg.hub.tls), primary: () => ({ enabled: !!cfg.hub?.primary?.enabled, role: hubRole, holder: cfg.hub?.primary?.holder }) });
  }
  const sessionFor = (t: Target) => store.activeFor(keyOf(t))?.id;
  const recorders: RecordingTransport[] = [];
  // Message triggers see what this daemon's bots post (outbound) and what they receive (inbound).
  let triggers: MessageTriggers | undefined;
  const observe = (m: ObservedMessage) => triggers?.observe(m);
  const wrap = (name: string, tx: Transport) =>
    decorateTransport(tx, {
      name,
      recorder: history ? { bot: historyBot(name), name, sessionFor, record: (e) => history.record(e), unstableIds: consoleMode, host: cfg.history?.recordHost ? os.hostname() : undefined } : undefined,
      onRecorder: (r) => recorders.push(r),
      observe,
    });
  const recordInbound = (name: string, m: Omit<Parameters<typeof inboundEvent>[0], 'bot'> & { editedAt?: number; fetchQuoted?: () => Promise<string[]> }) => {
    const { editedAt, fetchQuoted, ...ev } = m;
    history?.record(inboundEvent({ ...ev, bot: historyBot(name), sessionId: sessionFor(m.target), unstableIds: consoleMode, host: cfg.history?.recordHost ? os.hostname() : undefined, ...(editedAt ? { editedAt } : {}) }));
    if (editedAt) return; // an edit updates the record; it never triggers tasks again
    const f = m.from;
    observe({
      target: m.target,
      text: m.text,
      messageId: m.messageId,
      ts: m.ts,
      from: { id: f?.id, name: [f?.first_name, f?.last_name].filter(Boolean).join(' ') || undefined, username: f?.username, isBot: f?.is_bot },
      ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      ...(fetchQuoted ? { fetchQuoted } : {}),
    });
  };
  // Live lists (config.json as /admin, pairing and the dashboard change it), not the startup copy in specs.
  const allowedFor = (bot: string) => liveAllowedFor(cfg, bot);
  const sandboxed = (t: Target) => runsSandboxed(cfg, manager.agentFor(t), t.bot ?? specs[0].name);

  // ---- schedules (src/schedule/)
  const tz = scheduleTimeZone(cfg);
  const scheduler = new Scheduler({
    file: schedulesFile(paths.home),
    runsFile: runsFile(paths.home),
    tz,
    calendars: new WorkCalendars(calendarFile(paths.home, cfg.workCalendar), tz),
    // ---- integrations (src/hooks/schedule.ts): schedule.fired
    deliver: withScheduleEvents(
      makeDeliver({
        hasBot: (b) => router.has(b),
        createTopic: (chatId, name, bot) => router.createTopic(chatId, name, bot),
        onMessage: (m) => manager.onMessage(m),
        noteDelivered: (sid, id) => scheduler.noteDelivered(sid, id),
        probe: (t) => router.typing(t),
      }),
    ),
    precondition: withPreconditionEvents((s) => runPrecondition(s.precondition!.cmd, manager.cwdFor(s.target), s.precondition!.timeoutMs)),
    notify: (s, text) =>
      withTargetLocale(s.target, async () => {
        const uid = s.createdBy?.userId;
        if (uid) {
          // DM the creator (works once they have messaged the bot), else mention them in the task's chat.
          const dm = await router.send({ chatId: uid, bot: botOf(s.target) }, escapeHtml(text)).then(() => true, () => false);
          if (dm) return;
          await router.send(s.target, t('cli.schedule.creatorMention', { uid, text: escapeHtml(text) }));
        } else await router.send(s.target, escapeHtml(text));
      }),
    checks: {
      agent: (a) => (cfg.agents[a] ? undefined : t('cli.schedule.noAgent', { agent: a, agents: Object.keys(cfg.agents).join(', ') })),
      bot: (ref) => (botHub.find(ref) || /^@?[A-Za-z][A-Za-z0-9_]{3,31}$/.test(ref) || /^\d{3,}$/.test(ref) ? undefined : t('cli.schedule.badBot', { ref })),
      creator: (tg, uid) => (allowedFor(botOf(tg)).includes(uid) || adminsFor(cfg, botOf(tg)).includes(uid) ? undefined : withTargetLocale(tg, () => t('cli.schedule.notAllowed', { uid, bot: botOf(tg) }))),
      effort: (agent, e) => effortCheck(cfg, agent, e),
    },
    // data: the run identity left allowedUsers → a claim button in the task's chat.
    claimNotice: (s, text) => withTargetLocale(s.target, async () => void (await router.send(s.target, escapeHtml(text), { buttons: [[{ text: t('cli.schedule.claimButton'), data: `sch:claim:${s.id}` }]] }))),
  });
  const policy = schedulePolicy(cfg.schedule?.permissions, (bot) => adminsFor(cfg, bot), (bot) => liveAllowedFor(cfg, bot));
  triggers = new MessageTriggers({
    scheduler,
    senderAllowed: (bot, f) => (f.ownBot ? true : f.isBot ? !!f.id && !!specs.find((sp) => sp.name === bot)?.allowedBots?.includes(f.id) : !!f.id && allowedFor(bot).includes(f.id)),
    fromBotMatches: (ref, f) => {
      const r = ref.replace(/^@/, '').toLowerCase();
      if (f.ownBot) {
        const b = botHub.find(ref);
        return !!b && b.spec.name === f.ownBot;
      }
      return !!f.isBot && (f.username?.toLowerCase() === r || String(f.id) === r);
    },
    // data: the run identity (claimer / --run-as / creator) must still be allowed.
    creatorAllowed: (s) => !!scheduler.validIdentity(s).userId,
    present: (bot, chatId) => botHub.runtime(bot)?.canPost?.(chatId),
    notice: async (s, text) => void (await router.send(s.target, escapeHtml(text))),
  });

  // Group context sharing (src/group-context.ts): needs the message history.
  // data: always built with history, so `/context-sharing on` can enable a chat while the global default is off.
  if (history) {
    const gc = new GroupContext({
      cfg: cfg.groupContext,
      tz,
      query: (q) => history.query(q),
      bots: () => specs.map((sp) => ({ name: sp.name, historyId: historyBot(sp.name), username: botHub.runtime(sp.name)?.username })),
      others: async () => (roster?.known() ?? []).map((b) => ({ name: `${b.name}@${b.machine}`, historyId: b.id, username: b.username })),
      enabledFor: (t) => store.chatSettings(t.chatId, specs[0].name).contextSharing,
    });
    manager.setGroupContext((m) => gc.digest(m), (t) => gc.seen(t));
  }

  // ---- workflow (src/workflow/wiring.ts): DAG engine, drafts, /workflow, wf: buttons, IPC, dashboard routes
  const wfDir = workflowsDir(cfg, paths.home);
  const wf = makeWorkflowWiring({ cfg, home: paths.home, dir: wfDir, get bots() { return specs.map((sp) => ({ name: sp.name, agent: sp.defaultAgent ?? cfg.defaultAgent, description: sp.description })); }, manager, router });
  wf.registerRoutes(workflowRouteRegistry);

  // ---- /g group creation (src/group/): one requirement = one topic / group
  const groupSvc = makeGroupService({ cfg, specs, store, manager, router, canPost: (b, chatId) => botHub.runtime(b)?.canPost?.(chatId) ?? Promise.resolve(undefined), tz });
  groupSvc.nameSessions();

  // ---- dashboard2: Mini App login, /dash, bot APIs, chats, host terminals, insights (src/dashboard/wiring.ts)
  const dash2 = makeDashboardWiring({
    cfg,
    specs,
    tokens,
    manager,
    store,
    router,
    history,
    historyBot: (name) => historyBot(name),
    groupCommands: groupSvc.commands() as any,
    scheduleTargets: () => scheduler.all().map((x) => x.target),
    consoleMode,
  });
  registerSystemRoutes({ busy: () => manager.listSessions().filter((x) => x.status === 'busy').length });
  // ---- end dashboard2

  // ---- chat features (package B, src/chatcmd/): grants, mention mode, oncall, roles, pickers, feedback, project, whiteboard
  const chat = makeChatWiring({ cfg, specs, store, manager, router, history: history ? { query: (q) => history.query(q) } : undefined, historyBot: (name) => historyBot(name), groupCommands: { ...groupSvc.commands(), ...groupSvc.chatHooks() } as any });
  // ---- /g extras: --role-profile, --card, /invite all, /dismiss (src/group/service.ts GroupExtras)
  groupSvc.attach(groupExtras({ chat: chat.features, store, manager, history: history ? (q) => history.query(q) : undefined }));

  // Sessions asking sessions (src/peers/): tgmux peers | ask | assign
  const peers = new PeerService({
    file: path.join(paths.home, 'peers.json'),
    cfg,
    store,
    bus: events,
    onMessage: (m) => manager.onMessage(m),
    busy: (id) => manager.isBusy(id),
    running: (id) => manager.isRunning(id),
    lastActivity: (id) => manager.lastActivity(id),
    callerOf: (id) => manager.callerOf(id),
    send: (target, html) => router.send(target, html),
  });
  const commands: Record<string, (target: Target, arg: string, userId: number, meta?: CommandMeta) => Promise<string>> = {
    ...dash2.commands, // dashboard2: /dash
    ...(consoleMode ? chat.consoleCommands() : {}), // chat features (tg.ts routes them through hooks.chat)
    // runners: daily budgets (src/usage/budget.ts)
    budget: async (target: Target, arg: string, userId: number) => manager.budgetCommand(target, arg, userId),
    ...groupSvc.commands(),
    schedule: (target: Target, arg: string, userId: number) => telegramSchedule(target, arg, scheduler, userId, { sandboxed, policy, escapes: (t, agent) => manager.escapes(t, t, agent) && !mayAdminister(cfg, userId, t.bot ?? specs[0].name) }),
    peers: async (target: Target, arg: string) => peers.command(target, arg),
    bots: async (target: Target) => `<pre>${escapeHtml(formatBots(await botHub.listAll(target)))}</pre>`,
    ...wf.commands, // ---- workflow
    context_sharing: async (target: Target, arg: string, userId: number) =>
      contextSharingCommand({ target, arg, userId, cfg, store, primaryBot: specs[0].name, historyOn: !!history, botHub }),
    introduce: async (target: Target) => {
      const name = botOf(target);
      const rt = botHub.runtime(name);
      const agent = manager.agentFor(target);
      const group = target.chatId < 0;
      let canReadAll = rt?.canReadAll;
      if (group && canReadAll === false && (await rt?.isAdmin?.(target.chatId))) canReadAll = true;
      return introduceText({
        name,
        username: rt?.username,
        agent,
        agentDescription: cfg.agents[agent]?.description,
        group,
        canReadAll,
        groupContext: !!history && (store.chatSettings(target.chatId, specs[0].name).contextSharing ?? cfg.groupContext?.enabled !== false),
        peers: await botHub.list(target),
      });
    },
  };

  // Usage ledger and history access for /fork (before restore() starts any runner). One Manager serves
  // every bot, so the bot id is resolved per session: ledger and history records keep each bot apart.
  const configure = (m: Manager): Manager => {
    m.setUsageLedger(new UsageLedger(path.join(paths.home, 'usage')), (name) => historyBot(name));
    if (history) m.setHistoryReader((q) => history.query({ ...q, bot: historyBot(q.bot) }));
    return m;
  };
  configure(manager);

  // ---- integrations (src/api/index.ts): hooks, trigger API, webhooks, turn results, voice, adopt, skills, recovery
  const dash = dashboardSettings(cfg);
  const integ = createIntegrations({
    cfg,
    store,
    manager,
    tx: router,
    home: paths.home,
    runDir: paths.run,
    get bots() { return specs.map((sp) => sp.name); },
    primaryBot: specs[0].name,
    botDefaults: (b) => specs.find((sp) => sp.name === b) ?? {},
    canPost: (b, chatId) => botHub.runtime(b)?.canPost?.(chatId) ?? Promise.resolve(undefined),
    baseUrl: () => dashboardBaseUrl(dashboardSettings(cfg)),
    apiOnly,
    onToolEvent: (e) => dash2.recordToolEvent(e), // dashboard insights ← tool.finished
  });
  Object.assign(commands, integ.commands);

  // ---- extensions (src/ext-wiring.ts): plugins, model proxy, decision board + steward
  const ext = makeExtensionsWiring({ cfg, specs, manager, tx: router, home: paths.home, runDir: paths.run, tgmuxBin: path.join(BIN_DIR, 'tgmux'), secrets: secrets(), boardUrl: () => dash.publicUrl });
  ext.attachCommands(commands);
  await ext.start(); // before restore(): sessions need the proxy port

  if (apiOnly) {
    // ---- integrations: core-only mode (tgmux serve --api-only): no Telegram, virtual sessions only
    for (const sp of specs) {
      router.add(sp.name, new NullTransport());
      botHub.register({ spec: sp });
    }
    await manager.restore();
    stop = () => manager.shutdown();
  } else if (consoleMode) {
    // Console impersonates every configured bot; prefix a line with "@<bot> " to talk to another one.
    const shared = new ConsoleTransport();
    for (const sp of specs) {
      router.add(sp.name, wrap(sp.name, chat.wrap(sp.name, specs.length > 1 ? new LabeledTransport(sp.name, shared) : shared)));
      botHub.register({ spec: sp });
    }
    readConsoleLines(async (input) => {
      const at = input.match(/^@([\w-]+)\s+([\s\S]*)$/);
      const name = at && specs.some((sp) => sp.name === at[1].toLowerCase()) ? at[1].toLowerCase() : specs[0].name;
      const line = at && name !== specs[0].name ? at[2] : input;
      const target: Target = { chatId: 0, bot: name };
      // i18n: like a Telegram update, the whole line runs in the console chat's locale (/lang, config).
      return withTargetLocale(target, async () => {
      if (!line.startsWith('/btn')) queueMicrotask(() => recordInbound(name, { target, text: line, from: { first_name: 'console' } }));
      let m = line.match(/^\/([a-z_]+)\s*(.*)$/i);
      const hy = line.match(/^\/([a-z_]+(?:-[a-z_]+)+)\s*(.*)$/i); // same hyphen alias as tg.ts
      if (hy && commands[hy[1].toLowerCase().replace(/-/g, '_')]) m = [hy[0], hy[1].replace(/-/g, '_'), hy[2]] as unknown as RegExpMatchArray;
      try {
        if (m && m[1] === 'btn') {
          // ---- integrations: buttons handled outside the Manager (e.g. adp: /adopt picker)
          const data = m[2].trim();
          const cb = ({ ...integ.callbacks, wf: wf.callback, ...ext.callbacks } as Record<string, ((d: string, u: number) => Promise<string>) | undefined>)[data.split(':')[0]]; // ---- workflow: wf: buttons
          console.log('toast:', cb ? await cb(data, 0) : await manager.onButton(data));
          return;
        }
        const extra = m ? commands[m[1].toLowerCase() as keyof typeof commands] : undefined;
        if (extra) {
          const out = await extra(target, m![2], 0);
          if (out) await router.send(target, out); // '' = already replied (e.g. /g works in the background)
          return;
        }
        if (m) {
          const out = await manager.command(target, m[1].toLowerCase(), m[2]);
          if (out) await router.send(target, out); // '' = the manager already replied
          if (out !== undefined || m[1] === 'stop') return;
        }
        void manager.onMessage({ target, text: line });
      } catch (e: any) {
        console.error(e instanceof UserError ? e.message : e);
      }
      });
    });
    await manager.restore();
    stop = () => manager.shutdown();
    log('console mode: type a message and press Enter');
  } else {
    const stops: (() => Promise<void>)[] = [];
    const leaders = new Map<string, PrimaryHandle>();
    // ---- hub: primary / standby (src/hub/primary.ts): wait for the bot's lease before polling.
    if (cfg.hub?.primary?.enabled) {
      if (!history?.hub) throw new Error('hub.primary needs hub.url and history enabled');
      const standbyExit = () => {
        try {
          if (Number(fs.readFileSync(paths.pid, 'utf8')) === process.pid) fs.unlinkSync(paths.pid);
        } catch {}
        process.exit(0);
      };
      process.once('SIGTERM', standbyExit);
      process.once('SIGINT', standbyExit);
      // One lease per bot, always taken in the same order: two daemons can never each hold what the other waits for.
      for (const id of [...new Set(specs.filter((sp) => tokens.get(sp.name)).map((sp) => historyBot(sp.name)))].sort()) {
        leaders.set(id, await becomePrimary({
          hub: history.hub,
          name: id,
          holder: cfg.hub.primary.holder ? cleanHolder(cfg.hub.primary.holder) : defaultHolder(paths.home, cfg.hub.machineName || os.hostname()),
          ttlSeconds: cfg.hub.primary.ttlSeconds ?? 30,
          stopWithoutHub: cfg.hub.primary.stopWithoutHub,
          log,
          // Exit non-zero: the service manager restarts us, and we come back as a standby.
          onLost: (why) => {
            warn(`hub lease lost (${why}): stopping so that only one daemon polls Telegram`);
            process.exitCode = 75;
            process.kill(process.pid, 'SIGTERM');
          },
        }));
      }
      hubRole = 'primary';
      process.off('SIGTERM', standbyExit);
      process.off('SIGINT', standbyExit);
    }
    const startBot = async (sp: BotSpec, token: string) => {
      stops.push(
        await runTelegram(cfg, token, (tx) => (router.add(sp.name, tx), manager), {
          wrapTransport: (tx) => wrap(sp.name, chat.wrap(sp.name, tx)),
          onInbound: (m) => recordInbound(sp.name, m),
          onPollConflict: () => leaders.get(historyBot(sp.name))?.conflict(),
          onChatMoved: (from, to) => history?.chatMoved(from, to),
          bot: { name: sp.name, allowedUsers: sp.allowedUsers, allowedBots: sp.allowedBots, ownIds: () => botHub.ownIds() },
          commands,
          transcribe: integ.transcribe, // ---- integrations (src/voice/)
          // data: inline buttons outside the Manager (schedule claim).
          callbacks: {
            adp: integ.callbacks.adp, // ---- integrations (/adopt picker)
            ...ext.callbacks, // ---- extensions: dc (decision cards)
            ...dash2.callbacks, // ---- dashboard2: hsh (host terminal cards)
            wf: wf.callback, // ---- workflow (gates, blocked nodes, drafts)
            sch: async (data, userId) => {
              const m = data.match(/^sch:claim:([0-9a-f]{8})$/);
              if (!m) return t('cli.schedule.badButton');
              const v = claimSchedule(scheduler, m[1], userId, policy);
              await router.send(v.target, escapeHtml(withTargetLocale(v.target, () => t('cli.schedule.claimed', { id: v.id, userId })))).catch(() => {});
              return t('cli.schedule.claimedToast', { id: v.id });
            },
          },
          buttonOwner: (data) => {
            const own = manager.buttonOwner(data);
            return own ? { bot: botOf(own), chatId: own.chatId } : (chat.buttonOwner(data) ?? wf.buttonOwner(data) ?? integ.buttonOwner(data));
          },
          onReady: (info) => (botHub.register({ spec: sp, ...info }), groupSvc.registerBot(sp.name, info), dash2.onBotReady(sp.name, info), integ.registerBot(sp.name, info), chat.onBotReady(sp.name, info)),
          chat: chat.tgHooks(sp.name),
          ...ext.tgHooks(sp.name), // ---- extensions: plugin commands in the menu
          addressed: (t, raw, from) => groupSvc.addressed(t, raw, from),
          topicCreated: (tg, name, uid) => groupSvc.topicCreated(tg, name, uid),
          topicState: (tg, state) => groupSvc.topicState(tg, state),
          route: (m) => wf.route(m) || groupSvc.route(m), // ---- workflow: ✏️ edit replies first
          lifecycle: false,
        }),
      );
    };
    for (const sp of specs) {
      const token = tokens.get(sp.name);
      if (!token) continue;
      try {
        await startBot(sp, token);
      } catch (e: any) {
        if (sp.primary) throw e;
        warn(`bot ${sp.name} failed to start: ${e?.message || e}`);
      }
    }
    // With hub leases a second daemon may hold this bot's: taking one more is left to a restart.
    if (!cfg.hub?.primary?.enabled) addBot = botAdder({ cfg, specs, tokens, start: startBot, forget: (name) => router.remove(name) });
    // Release the lease only after our pollers stopped, so a standby never overlaps with us.
    for (const l of leaders.values()) stops.push(() => l.stop());
    await manager.restore();
    stop = async () => {
      for (const s of stops) await s().catch((e) => warn('bot stop', e?.message));
      await manager.shutdown();
    };
  }
  peers.resume(); // sessions are restored: questions that were open when the daemon stopped go on
  scheduler.start();
  const stopAutoUpdate = startAutoUpdate(ROOT); // `update.auto`: daily check, applied when everything is quiet
  wf.resume(); // ---- workflow: continue runs that were going when the daemon stopped
  log(`schedules: ${scheduler.all().filter((x) => x.state === 'active').length} active (time zone ${tz})`);
  // data: cross-machine bot roster through the hub (register + list, cached).
  const roster = history?.hub && cfg.hub?.roster !== false ? rosterSync({ hub: history.hub, cfg, specs, botHub, historyBot }) : undefined;
  if (roster) remoteBots = roster.list;

  const sharedHistory = (rec: SessionRec) => store.chatSettings(rec.target.chatId, specs[0].name).contextSharing ?? cfg.groupContext?.enabled !== false;
  const ipc = serveIpc(paths.sock, async (req) => {
    // Per-turn credentials (src/turn-cred.ts): read ops take the session secret, chat ops need a turn token or the secret in the turn window.
    if (req.op === 'history') return handleHistoryIpc(req, { getSession: (id) => store.get(id), history, bot: historyBot(store.get(req.session)?.target.bot), shared: sharedHistory, auth: (r) => manager.authIpc(r, 'read') });
    // Session-less schedule / workflow calls act as the host (any chat, --if on the host, --run-as):
    // only a host-side CLI holding the host credential may make them, never a sandboxed agent.
    const hostOnly = () => {
      if (!isHostCaller(paths.run, (req as { host?: unknown }).host)) throw new Error('needs a tgmux session (TGMUX_SESSION) or the host credential: run it on the host as the daemon user');
    };
    // Every session of every chat (ids, chats, directories, attach commands): host CLIs only.
    if (req.op === 'status') hostOnly();
    if ((req as { op: string }).op === 'public-url') return hostOnly(), webCommand(cfg, String((req as { value?: unknown }).value ?? ''), 'cli'); // tgmux dashboard local|public|url
    if ((req as { op: string }).op === 'host-shell') return hostOnly(), dash2.hostShell(String((req as { value?: unknown }).value ?? '')); // tgmux dashboard shell
    if ((req as { op: string }).op === 'add-bot') return hostOnly(), addBot(String((req as { name?: unknown }).name ?? '')); // tgmux setup --add-bot
    if (req.op === 'schedule') {
      if (req.session === undefined) hostOnly();
      const rec = req.session !== undefined ? manager.authIpc(req, 'chat') : undefined;
      return handleScheduleIpc(req, scheduler, { rec, userId: rec ? manager.callerOf(rec.id) : undefined, sandboxed: rec ? runsSandboxed(cfg, rec.agent, rec.target.bot ?? specs[0].name) : false, policy, escapes: (agent) => !runsSandboxed(cfg, agent, rec?.target.bot ?? specs[0].name) }, specs[0].name);
    }
    if (req.op === 'bots') {
      const rec = manager.authIpc(req, 'read');
      return req.remote === false ? botHub.list(rec.target) : botHub.listAll(rec.target);
    }
    if (req.op === 'workflow' && req.session === undefined) hostOnly();
    if (req.op === 'workflow') return wf.ipc(req, (level) => (req.session !== undefined ? manager.authIpc(req as any, level) : undefined), (id) => manager.callerOf(id)); // ---- workflow
    // ---- integrations (src/api/routes.ts): tgmux session … (host credential in $TGMUX_HOME/api/host.token)
    if ((req as { op: string }).op === 'api') return integ.ipc(req as any);
    if (req.op === 'rename') return manager.agentRename(manager.authIpc(req, 'chat'), String(req.name ?? ''));
    if (req.op === 'peers') {
      const rec = manager.authIpc(req, 'chat');
      return withTargetLocale(rec.target, async () => {
        if (req.action === 'list') return peers.list(rec);
        if (req.action === 'ask' || req.action === 'task') return peers.request(rec, req.action, String(req.to ?? ''), String(req.text ?? ''));
        if (req.action === 'result') return peers.result(rec, String(req.id ?? ''));
        if (req.action !== 'read') throw new Error('unknown action');
        const to = peers.find(rec, String(req.to ?? ''));
        return handleHistoryIpc({ op: 'history', session: to.id, secret: '', scope: 'topic', limit: req.limit, since: req.since, query: req.query }, { getSession: () => to, auth: () => to, history, bot: historyBot(to.target.bot), shared: sharedHistory });
      });
    }
    if (req.op === 'handoff') return botHub.handoff(manager.authIpc(req, 'chat'), String(req.bot ?? ''), String(req.text ?? ''));
    const extOp = ext.ipc(req); // ---- extensions: plugin / model-proxy / decide
    if (extOp) return extOp;
    const chatOp = chat.ipc(req); // chat features: project / dispatch / report / whiteboard
    if (chatOp) return chatOp;
    return manager.onIpc(req);
  });
  log(`ipc listening on ${paths.sock}`);

  const dashboard = await startDashboard(
    cfg,
    Object.assign(manager, {
      schedules: dashboardSchedules(scheduler, { get bots() { return specs.map((sp) => sp.name); }, get agents() { return Object.keys(cfg.agents); }, primaryBot: specs[0].name }),
      // data: history-search API route (workflow routes: src/workflow/api.ts via the registry)
      integrations: { pre: integ.preHandler }, // ---- integrations (src/api/): bearer API + webhooks, own auth
      ...(history ? { historySearch: async (q: { query?: string; chatId?: number; bot?: string; limit?: number }) => {
        // History files are keyed by the bot's id; people know its name.
        const names = new Map(specs.map((sp) => [historyBot(sp.name), sp.name]));
        const events = await history.local.query({ ...q, bot: q.bot ? historyBot(q.bot) : undefined });
        return events.map((e) => ({ ...e, bot: names.get(e.bot) ?? e.bot }));
      } } : {}),
      ...dash2.backend, // dashboard2
    }),
  );
  if (dashboard) manager.setTermLinker((id, by) => dashboard.termLink(id, 'write', by));
  dash2.attach(dashboard); // dashboard2
  // ---- integrations: core-only ready line (scripts wait for it)
  if (apiOnly) {
    if (!dashboard) warn('API-only mode needs the dashboard HTTP server (dashboard.enabled is false or it failed to start)');
    else log(`tgmux api-only ready: ${dash.publicUrl ?? `http://${dash.host}:${dash.port}`} (POST /api/trigger, /webhook/<id>; tgmux session …)`);
  }

  let exiting = false;
  const shutdown = async (sig: string) => {
    if (exiting) return;
    exiting = true;
    log(`${sig}: shutting down`);
    boundTelegramCalls(); // every Telegram API call from here on has a bounded time
    // Never hang (a slow Telegram / proxy, a stuck runner): tgmux stop / systemd would SIGKILL us
    // before state and turn records are flushed. Whatever is not done by then is given up.
    setTimeout(() => {
      warn('shutdown: still busy after 8 s, exiting anyway');
      process.exit(1);
    }, 8000).unref();
    ipc.close();
    await dashboard?.close().catch(() => {});
    dash2.stop(); // dashboard2
    chat.stop();
    await ext.stop(); // ---- extensions: host services, model proxy
    scheduler.stop();
    peers.stop();
    stopAutoUpdate();
    triggers?.stop();
    void wf.stop(); // ---- workflow: running workflows are suspended and resume on the next start
    roster?.stop();
    await stop().catch((e) => warn('shutdown', e?.message));
    integ.stop(); // ---- integrations: after the manager, so hooks / turn results see the interrupted turns
    for (const r of recorders) r.flush();
    await history?.close().catch((e) => warn('history close', e?.message));
    try {
      if (Number(fs.readFileSync(paths.pid, 'utf8')) === process.pid) fs.unlinkSync(paths.pid);
    } catch {}
    process.exit(typeof process.exitCode === 'number' ? process.exitCode : 0);
  };
  // A stray rejected promise must not take the daemon (and every chat) down: log it loudly instead.
  process.on('unhandledRejection', (e) => warn('unhandled rejection:', e instanceof Error ? (e.stack ?? e.message) : e));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  return new Promise<number>(() => {}); // run forever
}

async function send(args: string[]): Promise<number> {
  // sendmode (src/sendmode/): `tgmux send` is the agent's reply tool (botmux `botmux send`).
  const auth = sessionAuthFromEnv(paths.run);
  if (!auth) {
    console.error('tgmux send only works inside a tgmux session (TGMUX_SESSION is not set)');
    return 1;
  }
  let parsed: SendArgs;
  try {
    parsed = parseSendArgs(args, () => (process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8')));
  } catch (e: any) {
    console.error(`tgmux send: ${e.message}`);
    console.error(sendUsage());
    return 2;
  }
  if (parsed.help) {
    console.log(sendUsage());
    return 0;
  }
  try {
    const r = await callIpc(paths.sock, { op: 'send', v: 2, ...auth, ...parsed.req }, 120_000);
    const { hint, ...out } = r ?? {};
    console.log(JSON.stringify(out));
    if (hint) console.error(hint);
    return 0;
  } catch (e: any) {
    console.log(JSON.stringify({ success: false, error: e?.message || String(e) }));
    console.error(t('cli.send.failed', { error: e?.message || e }));
    return 1;
  }
}

/** `tgmux skill list|show <name>`: the built-in skills for CLIs without a plugin channel (botmux `botmux skill show`). */
function skillCmd(args: string[]): number {
  const [sub, name] = args;
  if (sub === 'show' && name) {
    const s = skillByName(name);
    if (!s) return skillsCmd(args); // an installed skill
    console.log(skillMarkdown(s));
    return 0;
  }
  if (sub && sub !== 'list') return skillsCmd(args); // add / update / rm …
  if (!sub || sub === 'list') {
    for (const s of SKILLS) console.log(`${s.name.padEnd(16)} ${s.description}`);
    return 0;
  }
  console.error(t('cli.skill.usage'));
  return 1;
}

/** Called by Claude Code hooks in tmux mode. Never fails loudly: a broken hook must not break Claude. */
async function hook(event: string | undefined): Promise<number> {
  if (event === 'ask-claude' || event === 'ask-agy' || event === 'ask-opencode') return runAskHook(event.slice(4) as 'claude' | 'agy' | 'opencode');
  if (event === 'perm-claude') return runPermHook();
  if (event === 'claude-code') return (await import('./adapters/glue/hook-clients.js')).runClaudeCodeHook();
  // botmux hook names written by the ported adapters (OpenCode plugins, Antigravity hooks.json).
  if (event === 'opencode' || event === 'opencode2' || event === 'mimocode') return runAskHook('opencode');
  if (event === 'antigravity') return runAskHook('agy');
  try {
    const auth = sessionAuthFromEnv(paths.run);
    if (!auth || !event) return 0;
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
    } catch {}
    const slim = {
      session_id: payload.session_id,
      transcript_path: payload.transcript_path,
      message: payload.message,
      notification_type: payload.notification_type,
    };
    await callIpc(paths.sock, { op: 'hook', ...auth, event, payload: slim }, 5000);
  } catch {}
  return 0;
}

function agyHookCmd(sub: string | undefined): number {
  const file = agyHooksPath();
  if (sub === 'install') {
    const changed = installAgyHook(process.execPath, path.join(ROOT, 'dist', 'cli.js'));
    console.log(changed ? t('cli.agyHook.installed', { file }) : t('cli.agyHook.upToDate', { file }));
    console.log(t('cli.agyHook.removeHint'));
    return 0;
  }
  if (sub === 'uninstall') {
    console.log(uninstallAgyHook() ? t('cli.agyHook.removed', { file }) : t('cli.agyHook.notPresent', { file }));
    return 0;
  }
  if (sub === 'status' || !sub) {
    console.log(agyHookInstalled() ? t('cli.agyHook.statusOn', { file }) : t('cli.agyHook.statusOff'));
    return 0;
  }
  console.error(t('cli.agyHook.usage'));
  return 1;
}

/** `tgmux status --json`: daemon pid and sessions with their busy state (check before restarting). */
async function statusJson(): Promise<number> {
  const pid = daemonPid();
  let sessions: any[] | undefined;
  let error: string | undefined;
  if (pid) {
    try {
      sessions = await callIpc(paths.sock, { op: 'status', host: readHostToken(paths.run) }, 5000);
    } catch (e: any) {
      error = e?.message || String(e);
    }
  }
  const busy = (sessions ?? []).filter((r) => r.busy).map((r) => r.id);
  console.log(JSON.stringify({ running: !!pid, pid: pid ?? null, busy: busy.length > 0, busySessions: busy, sessions: sessions ?? [], ...(error ? { error } : {}) }, null, 2));
  return 0;
}

async function list(): Promise<number> {
  const rows: any[] = await callIpc(paths.sock, { op: 'status', host: readHostToken(paths.run) });
  if (!rows.length) console.log('no active sessions');
  for (const r of rows) {
    const where = `${r.target.chatId}${r.target.threadId ? '/' + r.target.threadId : ''}`;
    console.log(`${r.id.slice(0, 8)}${r.title ? `  [${r.title}]` : ''}  ${String(r.agent).padEnd(14)}  ${r.busy ? 'busy' : r.running ? 'idle' : 'stopped'}  ${where}  ${r.cwd}${r.attach ? '  → ' + r.attach : ''}`);
  }
  return 0;
}

function attach(prefix: string | undefined): number {
  if (!prefix) {
    console.error('usage: tgmux attach <session-id-prefix>');
    return 1;
  }
  const rec = new Store().find(prefix);
  if (!rec) {
    console.error('no session with that id');
    return 1;
  }
  if (spawnSync('tmux', ['-L', TMUX_SOCKET, 'has-session', '-t', `=tgmux-${rec.id.slice(0, 8)}`]).status !== 0) {
    console.error('that session has no live tmux (headless agent, or not started yet)');
    return 1;
  }
  return spawnSync('tmux', ['-L', TMUX_SOCKET, 'attach', '-t', `tgmux-${rec.id.slice(0, 8)}`], { stdio: 'inherit' }).status ?? 1;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== undefined) process.exitCode = code;
  },
  (e) => {
    console.error(e?.message || e);
    process.exit(1);
  },
);
