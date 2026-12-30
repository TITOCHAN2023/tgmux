/**
 * `tgmux setup`: interactive onboarding (BotFather token, default agent,
 * working dir, permission mode, pairing code). Every question also has a flag,
 * so `tgmux setup --non-interactive ...` works from scripts.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { audit } from './audit.js';
import { addBotToDaemon } from './bot-add.js';
import { resolveBots } from './bots.js';
import { ensureHome, expandHome, loadConfig, loadToken, paths, secrets, storeBotToken, writeDefaultConfig, type BotConfig, type Config } from './config.js';
import { privacyHint } from './introduce.js';
import { formatCode, mintPairingCode, PAIR_TTL_MS } from './pairing.js';
import { botIdOf, envOverride, ownerOf, tokenChange } from './bot-token.js';
import { checkBotToken, findExecutable, looksLikeToken, proxyDescription, type TokenCheck } from './probe.js';
import { daemonPid, serviceInstall, serviceInstalled, startDaemon } from './service.js';
import { groupSetupStep, parseWorkspaceId } from './group/setup.js';
import { getDefaultLocale, localeInfo, parseLocaleSetting, SUPPORTED_LOCALES, setDefaultLocale, t, type LocaleSetting } from './i18n/index.js';
import { defaultLocaleFor } from './i18n/resolve.js';

/** Permission modes offered by setup; `desc` follows the active locale (read at display time). */
export const PERMISSION_MODES: { readonly id: string; readonly desc: string }[] = [
  { id: 'default', get desc() { return t('cli.setup.perm.default'); } },
  { id: 'acceptEdits', get desc() { return t('cli.setup.perm.acceptEdits'); } },
  { id: 'plan', get desc() { return t('cli.setup.perm.plan'); } },
  { id: 'bypassPermissions', get desc() { return t('cli.setup.perm.bypassPermissions'); } },
];

export interface SetupFlags {
  nonInteractive: boolean;
  token?: string;
  tokenStdin: boolean;
  keepToken: boolean;
  /** --replace-bot: the new token may belong to a different bot than the main one now. */
  replaceBot?: boolean;
  agent?: string;
  cwd?: string;
  permissionMode?: string;
  allowedUsers?: number[];
  skipVerify: boolean;
  pair: boolean;
  start: boolean;
  /** Install the boot service (`tgmux service install`): true / false; undefined = ask (interactive) or skip (-y). */
  service?: boolean;
  help: boolean;
  /** `--add-bot [name]`: register another bot (token under secret bot-token-<name>, appended to `bots`). */
  addBot?: string | true;
  /** `--workspace-chat <id>`: forum supergroup for /g topics (config group.workspaceChatId). */
  workspaceChat?: number;
  /** `--locale <en|zh-TW|auto>`: config `locale` (CLI output, bot replies; auto = each Telegram user's app language). */
  locale?: LocaleSetting;
}

export function parseSetupArgs(argv: string[]): SetupFlags {
  const f: SetupFlags = { nonInteractive: false, tokenStdin: false, keepToken: false, skipVerify: false, pair: true, start: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(t('cli.setup.needsValue', { flag: a }));
      return v;
    };
    switch (a) {
      case '-y':
      case '--yes':
      case '--non-interactive':
        f.nonInteractive = true;
        break;
      case '--token':
        f.token = val();
        break;
      case '--token-stdin':
        f.tokenStdin = true;
        break;
      case '--replace-bot':
        f.replaceBot = true;
        break;
      case '--keep-token':
        f.keepToken = true;
        break;
      case '--agent':
        f.agent = val();
        break;
      case '--cwd':
        f.cwd = val();
        break;
      case '--permission-mode':
        f.permissionMode = val();
        break;
      case '--allowed-users':
        f.allowedUsers = val()
          .split(/[,\s]+/)
          .filter(Boolean)
          .map((s) => {
            const n = Number(s);
            if (!Number.isSafeInteger(n) || n <= 0) throw new Error(t('cli.setup.badUserId', { id: s }));
            return n;
          });
        break;
      case '--skip-verify':
        f.skipVerify = true;
        break;
      case '--no-pair':
        f.pair = false;
        break;
      case '--start':
        f.start = true;
        break;
      case '--service':
        f.service = true;
        break;
      case '--no-service':
        f.service = false;
        break;
      case '--add-bot': {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          f.addBot = next;
          i++;
        } else f.addBot = true;
        break;
      }
      case '--workspace-chat':
        f.workspaceChat = parseWorkspaceId(val());
        break;
      case '--locale':
      case '--lang': {
        const v = val();
        const loc = parseLocaleSetting(v);
        if (!loc) throw new Error(t('cli.setup.badLocale', { value: v, list: SUPPORTED_LOCALES.join(', ') }));
        f.locale = loc;
        break;
      }
      case '-h':
      case '--help':
        f.help = true;
        break;
      default:
        throw new Error(t('cli.setup.unknownFlag', { flag: a }));
    }
  }
  return f;
}

/** `tgmux setup --help` (active locale). */
export function setupHelp(): string {
  return t('cli.setup.help');
}

function botfatherIntro(): string {
  return t('cli.setup.intro');
}

/** Line-based prompter. Lines are queued, so piped answers work too. */
class Prompter {
  private rl: readline.Interface;
  private queue: string[] = [];
  private waiters: ((l: string | null) => void)[] = [];
  private closed = false;
  private muted = false;

  constructor() {
    const out = new Writable({
      write: (chunk, _enc, cb) => {
        if (!this.muted) process.stdout.write(chunk);
        cb();
      },
    });
    this.rl = readline.createInterface({ input: process.stdin, output: out, terminal: !!process.stdin.isTTY });
    this.rl.on('line', (l) => {
      const w = this.waiters.shift();
      if (w) w(l);
      else this.queue.push(l);
    });
    this.rl.on('close', () => {
      this.closed = true;
      for (const w of this.waiters.splice(0)) w(null);
    });
    this.rl.on('SIGINT', () => {
      process.stdout.write(`\n${t('cli.setup.cancelled')}\n`);
      process.exit(130);
    });
  }

  private next(): Promise<string> {
    if (this.queue.length) return Promise.resolve(this.queue.shift()!);
    if (this.closed) return Promise.reject(new Error(t('cli.setup.inputEnded')));
    return new Promise((resolve, reject) => this.waiters.push((l) => (l === null ? reject(new Error(t('cli.setup.inputEnded'))) : resolve(l))));
  }

  async ask(q: string, def?: string): Promise<string> {
    this.rl.setPrompt(`${q}${def ? ` [${def}]` : ''}: `);
    this.rl.prompt();
    const l = (await this.next()).trim();
    return l || def || '';
  }

  async confirm(q: string, def: boolean): Promise<boolean> {
    for (;;) {
      const a = (await this.ask(`${q} ${def ? '[Y/n]' : '[y/N]'}`)).toLowerCase();
      if (!a) return def;
      if (['y', 'yes', '是', '好'].includes(a)) return true;
      if (['n', 'no', '否', '不'].includes(a)) return false;
    }
  }

  async hidden(q: string): Promise<string> {
    process.stdout.write(`${q}: `);
    this.rl.setPrompt('');
    this.muted = true;
    try {
      return (await this.next()).trim();
    } finally {
      this.muted = false;
      process.stdout.write('\n');
    }
  }

  async choose(q: string, items: { id: string; label: string }[], def: string): Promise<string> {
    items.forEach((it, i) => console.log(`  ${String(i + 1).padStart(2)}. ${it.label}`));
    const defIdx = Math.max(0, items.findIndex((it) => it.id === def)) + 1;
    for (;;) {
      const a = await this.ask(q, String(defIdx));
      const n = Number(a);
      if (Number.isInteger(n) && n >= 1 && n <= items.length) return items[n - 1].id;
      const byId = items.find((it) => it.id === a);
      if (byId) return byId.id;
      console.log(t('cli.setup.pickNumber', { n: items.length }));
    }
  }

  close() {
    this.rl.close();
  }
}

export interface AgentRow {
  id: string;
  cmd: string;
  installed: boolean;
  description?: string;
}

export function agentRows(cfg: Config, envPath = process.env.PATH || ''): AgentRow[] {
  return Object.entries(cfg.agents).map(([id, spec]) => ({
    id,
    cmd: spec.command[0],
    installed: !!findExecutable(spec.command[0], envPath),
    description: spec.description,
  }));
}

/** Current default if installed, else the first installed agent, else the current default. */
export function pickDefaultAgent(cfg: Config, rows: AgentRow[]): string {
  if (rows.find((r) => r.id === cfg.defaultAgent)?.installed) return cfg.defaultAgent;
  return rows.find((r) => r.installed)?.id ?? cfg.defaultAgent;
}

/** Merge `patch` into config.json, keeping fields we do not manage. */
export function writeConfigPatch(patch: Record<string, unknown>): void {
  ensureHome();
  writeDefaultConfig();
  const raw = JSON.parse(fs.readFileSync(paths.config, 'utf8'));
  const merged = { ...raw, ...patch };
  const tmp = `${paths.config}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, paths.config);
  fs.chmodSync(paths.config, 0o600);
}

function existingToken(): string | undefined {
  try {
    const t = loadToken();
    return t || undefined;
  } catch {
    return undefined;
  }
}

const mainName = (cfg: Config): string => cfg.bots?.[0]?.name ?? 'main';

/** A token line in $TGMUX_HOME/env wins over the one just stored: say so, or the change seems lost. */
function warnOverride(token: string): void {
  const key = envOverride(token);
  if (key) console.log(t('cli.setup.envOverrides', { key, file: path.join(paths.home, 'env') }));
}

/** `defaultCwd` as written in config.json. */
function rawDefaultCwd(): string | undefined {
  try {
    return JSON.parse(fs.readFileSync(paths.config, 'utf8')).defaultCwd;
  } catch {
    return undefined;
  }
}

async function askCwd(p: Prompter, def: string): Promise<string> {
  for (;;) {
    const raw = await p.ask(t('cli.setup.askCwd'), def);
    const abs = path.resolve(expandHome(raw));
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) return raw;
    if (await p.confirm(t('cli.setup.createDir', { dir: abs }), false)) {
      fs.mkdirSync(abs, { recursive: true });
      return raw;
    }
  }
}

function describeCheck(r: TokenCheck): string {
  if (r.ok) return t('cli.setup.tokenOk', { username: r.username, id: r.id });
  if (r.kind === 'unauthorized') return t('cli.setup.tokenRejected', { error: r.error });
  return t('cli.setup.tokenUnreachable', { error: r.error, proxy: proxyDescription() });
}

/** Make `setting` the process locale now (auto → the terminal's language, like the daemon does). */
function applyLocale(setting: LocaleSetting): void {
  setDefaultLocale(setting === 'auto' ? defaultLocaleFor('auto', true) : setting);
}

/** Language step: --locale, else ask (default: config.json's `locale`, else the current process default). */
async function chooseLocale(p: Prompter, f: SetupFlags): Promise<LocaleSetting> {
  if (f.locale) {
    applyLocale(f.locale);
    return f.locale;
  }
  let current: LocaleSetting | undefined;
  try {
    current = parseLocaleSetting(JSON.parse(fs.readFileSync(paths.config, 'utf8')).locale);
  } catch {}
  const loc = (await p.choose(
    t('cli.setup.langQuestion'),
    [
      ...SUPPORTED_LOCALES.map((l) => ({ id: l, label: `${localeInfo(l).name} (${l})` })),
      { id: 'auto', label: t('cli.setup.langAuto') },
    ],
    current ?? getDefaultLocale(),
  )) as LocaleSetting;
  applyLocale(loc);
  return loc;
}

export interface SetupDeps {
  checkToken: (token: string) => Promise<TokenCheck>;
  startDaemon: () => Promise<number>;
  /** `tgmux service install` (also writes $TGMUX_HOME/env). Optional so older callers keep working. */
  serviceInstall?: () => number;
  serviceInstalled?: () => boolean;
  daemonPid?: () => number | null | undefined;
  /** Tell the running daemon about a new bot; rejects when it cannot start it. */
  bringOnline?: (name: string) => Promise<unknown>;
}

const DEFAULT_DEPS: SetupDeps = { checkToken: (t) => checkBotToken(t, 15), startDaemon, serviceInstall: () => serviceInstall(), serviceInstalled };

export async function runSetup(argv: string[], deps: SetupDeps = DEFAULT_DEPS): Promise<number> {
  const f = parseSetupArgs(argv);
  if (f.help) {
    process.stdout.write(setupHelp());
    return 0;
  }
  ensureHome();
  let cfg: Config;
  try {
    cfg = loadConfig();
  } catch (e: any) {
    console.error(t('cli.setup.configUnreadable', { file: paths.config, error: e?.message || e }));
    return 1;
  }
  if (f.addBot !== undefined) return f.nonInteractive ? addBotNonInteractive(f, cfg, deps) : addBotInteractive(f, cfg, deps);
  return f.nonInteractive ? setupNonInteractive(f, cfg, deps) : setupInteractive(f, cfg, deps);
}

// ---------------------------------------------------------------- another bot (multi-bot)

/** Bot list after adding `name`; throws (zh-TW) for a bad or duplicate name. Pre-multi-bot configs keep their bot as "main". */
export function botsWith(cfg: Pick<Config, 'bots'>, name: string, agent?: string, cwd?: string): BotConfig[] {
  const n = name.trim().toLowerCase();
  const current: BotConfig[] = cfg.bots?.length ? cfg.bots : [{ name: 'main' }];
  if (current.some((b) => String(b.name).toLowerCase() === n)) throw new Error(t('cli.setup.botExists', { name: n }));
  const next = [...current, { name: n, ...(agent ? { defaultAgent: agent } : {}), ...(cwd ? { defaultCwd: cwd } : {}) }];
  try {
    resolveBots({ bots: next });
  } catch {
    throw new Error(t('cli.setup.badBotName', { name }));
  }
  return next;
}

/** Store the token as bot-token-<name> and append the bot to config.json. */
export function saveExtraBot(cfg: Config, name: string, token: string, agent?: string, cwd?: string): { secret: string; bots: BotConfig[] } {
  const bots = botsWith(cfg, name, agent, cwd);
  const owner = ownerOf(cfg, token);
  if (owner) throw new Error(t('cli.setup.tokenTaken', { name: owner }));
  const spec = resolveBots({ bots }).find((b) => b.name === name.trim().toLowerCase())!;
  ensureHome();
  secrets().set(spec.tokenSecret, token.trim());
  audit('secret.write', { name: spec.tokenSecret });
  writeConfigPatch({ bots });
  return { secret: spec.tokenSecret, bots };
}

async function addBotDone(deps: SetupDeps, name: string, secret: string, username?: string, canReadAll?: boolean): Promise<void> {
  console.log(username ? t('cli.setup.botAddedAs', { name, username, secret }) : t('cli.setup.botAdded', { name, secret }));
  if (canReadAll === false) console.log(t('cli.setup.privacyOn', { hint: privacyHint() }));
  if (!(deps.daemonPid ?? daemonPid)()) return console.log(t('cli.setup.botNext', { start: t('cli.setup.botNextStart') }));
  try {
    await (deps.bringOnline ?? addBotToDaemon)(name);
  } catch (e: any) {
    console.log(t('cli.addBot.failed', { name, error: e?.message || e }));
    return console.log(t('cli.setup.botNext', { start: t('cli.setup.botNextRestart') }));
  }
  console.log(t('cli.addBot.online', { name }));
  console.log(t('cli.addBot.next'));
}

async function addBotNonInteractive(f: SetupFlags, cfg: Config, deps: SetupDeps): Promise<number> {
  if (f.addBot === true) {
    console.error(t('cli.setup.addBotUsage'));
    return 1;
  }
  const name = f.addBot!;
  try {
    botsWith(cfg, name, f.agent);
  } catch (e: any) {
    console.error(e.message);
    return 1;
  }
  if (f.agent && !cfg.agents[f.agent]) {
    console.error(t('cli.setup.noAgent', { agent: f.agent, agents: Object.keys(cfg.agents).join(', ') }));
    return 1;
  }
  const token = f.tokenStdin ? fs.readFileSync(0, 'utf8').trim() : f.token?.trim();
  if (!token) {
    console.error(t('cli.setup.missingTokenAddBot'));
    return 1;
  }
  if (!looksLikeToken(token)) {
    console.error(t('cli.setup.badTokenFormat'));
    return 1;
  }
  const owner = ownerOf(cfg, token);
  if (owner) {
    console.error(t('cli.setup.tokenTaken', { name: owner }));
    return 1;
  }
  if (f.cwd && !fs.existsSync(expandHome(f.cwd))) {
    console.error(t('cli.setup.cwdMissing', { dir: f.cwd }));
    return 1;
  }
  let username: string | undefined;
  let canReadAll: boolean | undefined;
  if (!f.skipVerify) {
    const r = await deps.checkToken(token);
    console.log(describeCheck(r));
    if (!r.ok) return 1;
    username = r.username;
    canReadAll = r.canReadAll;
  }
  const { secret } = saveExtraBot(cfg, name, token, f.agent, f.cwd);
  await addBotDone(deps, name.toLowerCase(), secret, username, canReadAll);
  return 0;
}

async function addBotInteractive(f: SetupFlags, cfg: Config, deps: SetupDeps, prompter?: Prompter): Promise<number> {
  const p = prompter ?? new Prompter();
  try {
    console.log(t('cli.setup.addBotIntro'));
    let name = typeof f.addBot === 'string' ? f.addBot : '';
    for (;;) {
      if (!name) name = await p.ask(t('cli.setup.askBotName'), `bot${(cfg.bots?.length || 1) + 1}`);
      try {
        botsWith(cfg, name);
        break;
      } catch (e: any) {
        console.log(e.message);
        name = '';
      }
    }
    name = name.toLowerCase();
    let token = '';
    let username: string | undefined;
    let canReadAll: boolean | undefined;
    for (let attempt = 0; ; attempt++) {
      if (attempt >= 5) {
        console.log(t('cli.setup.tooManyTries'));
        return 1;
      }
      token = attempt === 0 && f.token ? f.token.trim() : await p.hidden(t('cli.setup.pasteBotToken', { name }));
      if (!looksLikeToken(token)) {
        console.log(t('cli.setup.badTokenRetry'));
        continue;
      }
      const owner = ownerOf(cfg, token);
      if (owner) {
        console.log(t('cli.setup.tokenTaken', { name: owner }));
        continue;
      }
      if (f.skipVerify) break;
      process.stdout.write(`${t('cli.setup.verifying')}\n`);
      const r = await deps.checkToken(token);
      console.log(describeCheck(r));
      if (r.ok) {
        username = r.username;
        canReadAll = r.canReadAll;
        break;
      }
      if (r.kind === 'unauthorized') continue;
      if (await p.confirm(t('cli.setup.saveUnverified'), false)) break;
    }
    const rows = agentRows(cfg);
    console.log(`\n${t('cli.setup.botAgentQuestion', { name })}`);
    const agent = await p.choose(
      t('cli.setup.chooseNumber'),
      rows.map((r) => ({ id: r.id, label: `${r.installed ? '✓' : '✗'} ${r.id.padEnd(15)} ${r.description || r.cmd}` })),
      f.agent && cfg.agents[f.agent] ? f.agent : pickDefaultAgent(cfg, rows),
    );
    console.log(`\n${t('cli.setup.botCwdQuestion', { name })}`);
    const cwd = await askCwd(p, f.cwd || rawDefaultCwd() || '~');
    const { secret } = saveExtraBot(cfg, name, token, agent, cwd === rawDefaultCwd() ? undefined : cwd);
    await addBotDone(deps, name, secret, username, canReadAll);
    return 0;
  } catch (e: any) {
    console.error(`\n${e?.message || e}`);
    return 1;
  } finally {
    if (!prompter) p.close();
  }
}

async function setupNonInteractive(f: SetupFlags, cfg: Config, deps: SetupDeps): Promise<number> {
  // 1. token
  let token: string | undefined;
  let username: string | undefined;
  if (f.tokenStdin) token = fs.readFileSync(0, 'utf8').trim();
  else if (f.token) {
    token = f.token.trim();
    console.error(t('cli.setup.tokenFlagWarning'));
  } else if (process.env.TGMUX_BOT_TOKEN?.trim()) token = process.env.TGMUX_BOT_TOKEN.trim();
  else if (f.keepToken || existingToken()) token = undefined; // keep stored one
  else {
    console.error(t('cli.setup.missingToken'));
    return 1;
  }
  if (token !== undefined) {
    if (!looksLikeToken(token)) {
      console.error(t('cli.setup.badTokenFormat'));
      return 1;
    }
    const c = tokenChange(cfg, token);
    if (c.kind === 'taken') {
      console.error(t('cli.setup.tokenTaken', { name: c.owner }));
      return 1;
    }
    if (c.kind === 'other' && !f.replaceBot) {
      console.error(t('cli.setup.otherBot', { name: mainName(cfg), old: c.oldId, id: botIdOf(token)!, groups: c.groups }));
      console.error(t('cli.setup.otherBotFlagHint'));
      return 1;
    }
    if (!f.skipVerify) {
      const r = await deps.checkToken(token);
      console.log(describeCheck(r));
      if (!r.ok) return 1;
      username = r.username;
    }
    storeBotToken(token);
    console.log(t('cli.setup.tokenSaved'));
    warnOverride(token);
  } else if (!existingToken()) {
    console.error(t('cli.setup.noStoredToken'));
    return 1;
  }

  // 2. config
  const patch: Record<string, unknown> = {};
  if (f.agent) {
    if (!cfg.agents[f.agent]) {
      console.error(t('cli.setup.noAgent', { agent: f.agent, agents: Object.keys(cfg.agents).join(', ') }));
      return 1;
    }
    patch.defaultAgent = f.agent;
  }
  if (f.cwd) {
    if (!fs.existsSync(expandHome(f.cwd))) {
      console.error(t('cli.setup.cwdMissing', { dir: f.cwd }));
      return 1;
    }
    patch.defaultCwd = f.cwd;
  }
  if (f.permissionMode) {
    if (!PERMISSION_MODES.some((m) => m.id === f.permissionMode)) {
      console.error(t('cli.setup.badPermissionMode', { modes: PERMISSION_MODES.map((m) => m.id).join(' | ') }));
      return 1;
    }
    patch.permissionMode = f.permissionMode;
  }
  if (f.allowedUsers?.length) {
    const users = [...new Set([...cfg.allowedUsers, ...f.allowedUsers])];
    patch.allowedUsers = users;
    patch.admins = cfg.admins.length ? cfg.admins : [users[0]];
  }
  if (f.workspaceChat) patch.group = { ...(cfg.group ?? {}), workspaceChatId: f.workspaceChat };
  if (f.locale) {
    patch.locale = f.locale;
    applyLocale(f.locale);
  }
  writeConfigPatch(patch);
  console.log(t('cli.setup.configWritten', { file: paths.config }));

  // 3. service, start, then the pairing code last (it is what the user acts on next)
  const pair = f.pair && !cfg.allowedUsers.length && !f.allowedUsers?.length;
  if (f.service && deps.serviceInstall && deps.serviceInstall() !== 0) return 1;
  if (f.start) {
    const code = await deps.startDaemon();
    if (code !== 0) {
      if (pair) console.log(t('cli.setup.pairLater'));
      return code;
    }
  }
  if (pair) printPairing(username);
  return 0;
}

/** The pairing code, ending with one line that says exactly what to send to which bot. */
function printPairing(username?: string): void {
  const { code, expiresAt } = mintPairingCode();
  const bot = username ? `@${username} (https://t.me/${username})` : t('cli.setup.yourBot');
  console.log(t('cli.setup.pairing', { code: formatCode(code), minutes: Math.round(PAIR_TTL_MS / 60_000), until: new Date(expiresAt).toLocaleTimeString(), bot }));
}

async function setupInteractive(f: SetupFlags, cfg: Config, deps: SetupDeps): Promise<number> {
  const p = new Prompter();
  try {
    // 0. language (first, so the rest of the wizard is in it)
    const locale = await chooseLocale(p, f);
    writeConfigPatch({ locale });

    console.log(botfatherIntro());

    // 1. token
    let haveToken = false;
    let username: string | undefined;
    const old = existingToken();
    if (old) {
      let name = mainName(cfg);
      if (!f.skipVerify) {
        const r = await deps.checkToken(old);
        console.log(describeCheck(r));
        if (r.ok) name = `@${(username = r.username)}`;
      }
      // Running setup again usually means "one more bot": say so before a token is asked for.
      const what = f.keepToken
        ? 'keep'
        : f.token
          ? 'token'
          : await p.choose(
              t('cli.setup.chooseNumber'),
              [
                { id: 'keep', label: t('cli.setup.again.keep', { name }) },
                { id: 'add', label: t('cli.setup.again.add', { name }) },
                { id: 'token', label: t('cli.setup.again.token', { name }) },
              ],
              'keep',
            );
      if (what === 'add') return await addBotInteractive({ ...f, addBot: true }, loadConfig(), deps, p);
      haveToken = what === 'keep';
    }
    for (let attempt = 0; !haveToken; attempt++) {
      if (attempt >= 5) {
        console.log(t('cli.setup.tooManyTriesSetup'));
        return 1;
      }
      const token = f.token?.trim() && attempt === 0 ? f.token.trim() : await p.hidden(t('cli.setup.pasteToken'));
      if (!looksLikeToken(token)) {
        console.log(t('cli.setup.badTokenPasteAgain'));
        continue;
      }
      const c = tokenChange(cfg, token);
      if (c.kind === 'taken') {
        console.log(t('cli.setup.tokenTaken', { name: c.owner }));
        continue;
      }
      let newName: string | undefined;
      if (!f.skipVerify) {
        process.stdout.write(`${t('cli.setup.verifying')}\n`);
        const r = await deps.checkToken(token);
        console.log(describeCheck(r));
        if (!r.ok && r.kind === 'unauthorized') continue;
        if (!r.ok && !(await p.confirm(t('cli.setup.saveUnverified'), false))) continue;
        if (r.ok) newName = r.username;
      }
      if (c.kind === 'other' && !f.replaceBot) {
        console.log(`\n${t('cli.setup.otherBot', { name: username ? `@${username}` : mainName(cfg), old: c.oldId, id: newName ? `@${newName}` : botIdOf(token)!, groups: c.groups })}`);
        const what = await p.choose(
          t('cli.setup.chooseNumber'),
          [
            { id: 'add', label: t('cli.setup.other.add') },
            { id: 'replace', label: t('cli.setup.other.replace') },
            { id: 'cancel', label: t('cli.setup.other.cancel') },
          ],
          'add',
        );
        if (what === 'add') return await addBotInteractive({ ...f, token, addBot: true }, loadConfig(), deps, p);
        if (what === 'cancel') {
          console.log(t('cli.setup.nothingChanged'));
          return 1;
        }
      }
      username = newName;
      storeBotToken(token);
      console.log(t('cli.setup.tokenSaved600'));
      warnOverride(token);
      haveToken = true;
    }

    // 2. agent
    console.log(`\n${t('cli.setup.step2')}`);
    const rows = agentRows(cfg);
    const agent = await p.choose(
      t('cli.setup.chooseNumber'),
      rows.map((r) => ({ id: r.id, label: `${r.installed ? '✓' : '✗'} ${r.id.padEnd(15)} ${r.description || r.cmd}${r.installed ? '' : t('cli.setup.agentNotFound', { cmd: r.cmd })}` })),
      f.agent && cfg.agents[f.agent] ? f.agent : pickDefaultAgent(cfg, rows),
    );
    if (!rows.find((r) => r.id === agent)?.installed) console.log(t('cli.setup.agentNotOnPath', { cmd: cfg.agents[agent].command[0] }));

    // 3. cwd
    console.log(`\n${t('cli.setup.step3')}`);
    const cwdRaw = await askCwd(p, f.cwd || rawDefaultCwd() || '~');

    // 4. permission mode
    console.log(`\n${t('cli.setup.step4')}`);
    const permissionMode = await p.choose(
      t('cli.setup.chooseNumber'),
      PERMISSION_MODES.map((m) => ({ id: m.id, label: `${m.id.padEnd(18)} ${m.desc}` })),
      f.permissionMode || cfg.permissionMode,
    );

    const patch: Record<string, unknown> = { defaultAgent: agent, defaultCwd: cwdRaw, permissionMode };
    if (f.allowedUsers?.length) {
      const users = [...new Set([...cfg.allowedUsers, ...f.allowedUsers])];
      patch.allowedUsers = users;
      patch.admins = cfg.admins.length ? cfg.admins : [users[0]];
    }
    writeConfigPatch(patch);
    console.log(`\n${t('cli.setup.configWritten600', { file: paths.config })}`);

    // 5. pairing
    const hasUsers = cfg.allowedUsers.length > 0 || !!f.allowedUsers?.length;
    const pair = f.pair && (!hasUsers || (await p.confirm(t('cli.setup.askPairing'), false)));

    // 5b. /g workspace (src/group/)
    const groupPatch = f.workspaceChat ? { group: { ...(cfg.group ?? {}), workspaceChatId: f.workspaceChat } } : await groupSetupStep(p, cfg);
    if (groupPatch) {
      writeConfigPatch(groupPatch);
      console.log(t('cli.setup.workspaceSet'));
    }

    // 6. more bots
    if (await p.confirm(t('cli.setup.askMoreBots'), false)) {
      await addBotInteractive({ ...f, addBot: true }, loadConfig(), deps, p);
    }

    // 7. boot service (also writes $TGMUX_HOME/env with PATH and the proxy)
    const installed = deps.serviceInstalled?.() ?? false;
    if (deps.serviceInstall && !installed && f.service !== false) {
      if (f.service || (await p.confirm(`\n${t('cli.setup.askService')}`, true))) deps.serviceInstall();
    }

    // 8. start, then the pairing code last
    if (daemonPid()) {
      console.log(`\n${t('cli.setup.daemonRunning')}`);
    } else if (f.start || (await p.confirm(`\n${t('cli.setup.askStart')}`, true))) {
      p.close();
      const code = await deps.startDaemon();
      if (code !== 0) {
        if (pair) console.log(t('cli.setup.pairLater'));
        return code;
      }
      console.log(`\n${t('cli.setup.afterStart')}`);
    } else {
      console.log(`\n${t('cli.setup.laterStart')}`);
    }
    if (pair) printPairing(username);
    return 0;
  } catch (e: any) {
    console.error(`\n${e?.message || e}`);
    return 1;
  } finally {
    p.close();
  }
}
