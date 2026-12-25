/** `tgmux doctor`: environment checks with fix hints. Never prints the bot token. */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { driverKind, envFileValue, loadConfig, loadToken, paths, type Config } from './config.js';
import { activePairing, pairingFile } from './pairing.js';
import { checkBotToken, findExecutable, looksLikeToken, proxyDescription, versionOf } from './probe.js';
import { agyHookInstalled, agyHooksPath } from './runners/agy-hooks.js';
import { sandboxAvailable } from './runners/sandbox.js';
import { cronInstalled, daemonPid, systemdUserAvailable, unitKillsSessions, unitName, unitPath } from './service.js';
import { loadBotToken, resolveBots, type BotSpec } from './bots.js';
import { privacyHint } from './introduce.js';
import { calendarFile, WorkCalendars } from './schedule/calendar.js';
import { secrets } from './config.js';
import { groupChecks } from './group/setup.js';
import { t } from './i18n/index.js';
import { agentsWithoutUsage } from './proxy/config.js';
import { detectFonts, type ShotFonts } from './screenshot.js';

export type Status = 'ok' | 'warn' | 'fail' | 'info';
export interface Check {
  status: Status;
  title: string;
  detail?: string;
  hint?: string;
}

const ICON: Record<Status, string> = { ok: '✓', warn: '!', fail: '✗', info: '·' };

export function formatCheck(c: Check): string {
  let s = c.detail ? t('cli.doctor.lineDetail', { icon: ICON[c.status], title: c.title, detail: c.detail }) : `${ICON[c.status]} ${c.title}`;
  if (c.hint && c.status !== 'ok') s += `\n    → ${c.hint}`;
  return s;
}

export function checkNode(version = process.versions.node): Check {
  const major = Number(version.split('.')[0]);
  return major >= 20
    ? { status: 'ok', title: 'Node.js', detail: `v${version}` }
    : { status: 'fail', title: 'Node.js', detail: t('cli.doctor.nodeOld', { version }), hint: t('cli.doctor.nodeOldHint') };
}

/** "tmux 3.5a" -> 3.5 ; "tmux next-3.6" -> 3.6 */
export function parseTmuxVersion(s: string): number | undefined {
  const m = s.match(/(\d+)\.(\d+)/);
  return m ? Number(`${m[1]}.${m[2]}`) : undefined;
}

export function checkTmux(needed: boolean): Check {
  const bin = findExecutable('tmux');
  if (!bin) {
    return {
      status: needed ? 'fail' : 'warn',
      title: 'tmux',
      detail: t('cli.doctor.notFound'),
      hint: needed ? t('cli.doctor.tmuxInstallNeeded') : t('cli.doctor.tmuxInstallOptional'),
    };
  }
  const v = versionOf('tmux', ['-V']) || '';
  const num = parseTmuxVersion(v);
  if (num !== undefined && num < 3) return { status: 'warn', title: 'tmux', detail: t('cli.doctor.tmuxOld', { version: v }), hint: t('cli.doctor.tmuxOldHint') };
  return { status: 'ok', title: 'tmux', detail: v || bin };
}

/** mode bits that must not be set for a private file/dir. */
export function checkPrivate(file: string, kind: 'file' | 'dir'): Check | undefined {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return undefined;
  }
  const mode = st.mode & 0o777;
  const want = kind === 'dir' ? 0o700 : 0o600;
  const title = t('cli.doctor.permTitle', { file });
  if (mode & 0o077) {
    return { status: 'fail', title, detail: t('cli.doctor.permOpen', { mode: mode.toString(8) }), hint: `chmod ${want.toString(8)} ${file}` };
  }
  return { status: 'ok', title, detail: mode.toString(8) };
}

export function checkSocketPath(sock = paths.sock): Check {
  const len = Buffer.byteLength(sock);
  return len > 100
    ? { status: 'fail', title: t('cli.doctor.sockTitle'), detail: t('cli.doctor.sockTooLong', { len }), hint: t('cli.doctor.sockTooLongHint') }
    : { status: 'ok', title: t('cli.doctor.sockTitle'), detail: t('cli.doctor.sockOk', { sock, len }) };
}

function agentChecks(cfg: Config): Check[] {
  const out: Check[] = [];
  const seen = new Map<string, string | undefined>();
  for (const [name, spec] of Object.entries(cfg.agents)) {
    const cmd = spec.command[0];
    const isDefault = name === cfg.defaultAgent;
    const title = isDefault ? t('cli.doctor.agentDefault', { name }) : `agent ${name}`;
    const bin = findExecutable(cmd);
    if (!bin) {
      out.push(
        isDefault
          ? { status: 'fail', title, detail: t('cli.doctor.cmdNotFound', { cmd }), hint: t('cli.doctor.agentInstallHint', { cmd, env: path.join(paths.home, 'env') }) }
          : { status: 'info', title, detail: t('cli.doctor.agentNotInstalled', { cmd }) },
      );
      continue;
    }
    if (!seen.has(bin)) seen.set(bin, versionOf(bin));
    const v = seen.get(bin);
    out.push({ status: v || !isDefault ? 'ok' : 'warn', title, detail: v ? `${bin}  ${v}` : t('cli.doctor.versionFailed', { bin }), hint: t('cli.doctor.versionFailedHint', { cmd }) });
  }
  const sandboxed = Object.entries(cfg.agents).filter(([, s]) => s.sandbox).map(([n]) => n);
  if (sandboxed.length) {
    const sb = sandboxAvailable();
    out.push(
      sb.ok
        ? { status: 'ok', title: t('cli.doctor.sandboxTitle'), detail: t('cli.doctor.sandboxOk', { agents: sandboxed.join(t('cli.doctor.listSep')) }) }
        : { status: 'fail', title: t('cli.doctor.sandboxTitle'), detail: sb.error, hint: t('cli.doctor.sandboxFailHint', { agents: sandboxed.join(t('cli.doctor.listSep')) }) },
    );
  }
  if (Object.values(cfg.agents).some((s) => s.command[0] === 'agy') && findExecutable('agy')) {
    out.push(
      agyHookInstalled()
        ? { status: 'ok', title: t('cli.doctor.agyTitle'), detail: t('cli.doctor.agyOn', { file: agyHooksPath() }) }
        : { status: 'info', title: t('cli.doctor.agyTitle'), detail: t('cli.doctor.agyOff') },
    );
  }
  return out;
}

function keepAliveChecks(): Check[] {
  const out: Check[] = [];
  const pid = daemonPid();
  out.push(pid ? { status: 'ok', title: 'daemon', detail: t('cli.doctor.daemonRunning', { pid }) } : { status: 'info', title: 'daemon', detail: t('cli.doctor.daemonStopped'), hint: 'tgmux start -d' });
  const sd = systemdUserAvailable();
  if (fs.existsSync(unitPath())) {
    if (!sd) {
      out.push({ status: 'warn', title: 'systemd', detail: t('cli.doctor.systemdUnreachable', { unit: unitPath() }), hint: t('cli.doctor.systemdUnreachableHint') });
    } else {
      const en = (spawnSync('systemctl', ['--user', 'is-enabled', unitName()], { encoding: 'utf8' }).stdout || '').trim();
      const act = (spawnSync('systemctl', ['--user', 'is-active', unitName()], { encoding: 'utf8' }).stdout || '').trim();
      out.push({ status: en === 'enabled' ? 'ok' : 'warn', title: 'systemd', detail: `${unitName()} ${en}/${act}`, hint: `systemctl --user enable ${unitName()}` });
      if (unitKillsSessions()) out.push({ status: 'warn', title: 'systemd KillMode', detail: t('cli.doctor.killMode'), hint: 'tgmux service install' });
      const linger = (spawnSync('loginctl', ['show-user', os.userInfo().username, '-p', 'Linger', '--value'], { encoding: 'utf8' }).stdout || '').trim();
      if (linger && linger !== 'yes') {
        out.push({ status: 'warn', title: 'systemd linger', detail: t('cli.doctor.lingerOff'), hint: 'sudo loginctl enable-linger $USER' });
      }
    }
  } else if (cronInstalled()) {
    out.push({ status: 'ok', title: t('cli.doctor.keepAliveTitle'), detail: t('cli.doctor.keepAliveCron') });
  } else {
    out.push({ status: 'warn', title: t('cli.doctor.keepAliveTitle'), detail: t('cli.doctor.keepAliveNone'), hint: 'tgmux service install' });
  }
  return out;
}

export async function runDoctor(opts: { offline?: boolean } = {}): Promise<number> {
  const checks: Check[] = [];
  const print = (c: Check) => {
    checks.push(c);
    console.log(formatCheck(c));
  };

  console.log(`${t('cli.doctor.header', { home: paths.home })}\n`);
  print(checkNode());

  let cfg: Config | undefined;
  try {
    cfg = loadConfig();
    print({ status: fs.existsSync(paths.config) ? 'ok' : 'warn', title: 'config.json', detail: fs.existsSync(paths.config) ? paths.config : t('cli.doctor.configMissing'), hint: 'tgmux setup' });
  } catch (e: any) {
    print({ status: 'fail', title: 'config.json', detail: e?.message || String(e), hint: t('cli.doctor.configFixHint', { file: paths.config }) });
  }

  const tmuxNeeded = !!cfg && /tmux|tui/.test(driverKind(cfg.agents[cfg.defaultAgent]) || '');
  print(checkTmux(tmuxNeeded));

  if (cfg) {
    for (const c of agentChecks(cfg)) print(c);
    // ---- runners: send-mode TUIs report usage only through the model proxy (opt-in per agent)
    const noUsage = agentsWithoutUsage(cfg);
    if (noUsage.length) print({ status: 'info', title: t('cli.doctor.usageTitle'), detail: t('cli.doctor.usageMissing', { agents: noUsage.join(t('cli.doctor.listSep')) }), hint: t('cli.doctor.usageHint') });
    print(
      fs.existsSync(cfg.defaultCwd)
        ? { status: 'ok', title: t('cli.doctor.cwdTitle'), detail: cfg.defaultCwd }
        : { status: 'fail', title: t('cli.doctor.cwdTitle'), detail: t('cli.doctor.cwdMissing', { dir: cfg.defaultCwd }), hint: t('cli.doctor.cwdMissingHint') },
    );
    print(
      cfg.allowedUsers.length
        ? { status: 'ok', title: 'allowedUsers', detail: cfg.admins.length ? t('cli.doctor.usersWithAdmins', { n: cfg.allowedUsers.length, admins: cfg.admins.length }) : t('cli.doctor.users', { n: cfg.allowedUsers.length }) }
        : {
            status: 'warn',
            title: 'allowedUsers',
            detail: activePairing() ? t('cli.doctor.usersEmptyPairing') : t('cli.doctor.usersEmpty'),
            hint: t('cli.doctor.usersEmptyHint'),
          },
    );
  }

  let token: string | undefined;
  try {
    token = loadToken();
    const src = process.env.TGMUX_BOT_TOKEN?.trim() ? t('cli.doctor.tokenFromEnv') : envFileValue('TGMUX_BOT_TOKEN') ? t('cli.doctor.tokenFromEnvFile', { file: path.join(paths.home, 'env') }) : t('cli.doctor.tokenFromFile');
    print(
      looksLikeToken(token)
        ? { status: 'ok', title: 'bot token', detail: t('cli.doctor.tokenSet', { src }) }
        : { status: 'warn', title: 'bot token', detail: t('cli.doctor.tokenSetMalformed', { src }), hint: t('cli.doctor.tokenSetMalformedHint') },
    );
  } catch (e: any) {
    print({ status: 'fail', title: 'bot token', detail: (e?.message || String(e)).split(token || '\u0000').join('<token>'), hint: 'tgmux setup' });
  }

  if (token && !opts.offline) {
    const r = await checkBotToken(token, 15);
    if (r.ok) {
      print({ status: 'ok', title: t('cli.doctor.tgTitle'), detail: t('cli.doctor.tgOk', { username: r.username, proxy: proxyDescription() }) });
      print(privacyCheck(r.username, r.canReadAll, cfg));
    }
    else if (r.kind === 'unauthorized') print({ status: 'fail', title: t('cli.doctor.tgTitle'), detail: t('cli.doctor.tgBadToken', { error: r.error }), hint: t('cli.doctor.tgBadTokenHint') });
    else print({ status: 'fail', title: t('cli.doctor.tgTitle'), detail: t('cli.doctor.tgError', { error: r.error, proxy: proxyDescription() }), hint: t('cli.doctor.tgErrorHint') });
  } else if (opts.offline) {
    print({ status: 'info', title: t('cli.doctor.tgTitle'), detail: t('cli.doctor.tgSkipped') });
  }

  if (cfg) for (const c of await extraBotChecks(cfg, !!opts.offline)) print(c);
  // ---- /g group creation (src/group/): workspace forum + real-group backend
  if (cfg) for (const c of await groupChecks(cfg, { token, offline: !!opts.offline, store: secrets() })) print(c);
  if (cfg) {
    const c = calendarCheck(cfg);
    if (c) print(c);
  }

  print(checkSocketPath());
  for (const [f, kind] of [
    [paths.home, 'dir'],
    [paths.config, 'file'],
    [paths.token, 'file'],
    [paths.state, 'file'],
    [pairingFile(), 'file'],
    [path.join(paths.home, 'env'), 'file'],
  ] as const) {
    const c = checkPrivate(f, kind);
    if (c) print(c);
  }

  for (const c of screenshotChecks(cfg?.screenshot?.fonts)) print(c);
  for (const c of keepAliveChecks()) print(c);

  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  console.log(`\n${fails ? (warns ? t('cli.doctor.summaryFailsWarns', { fails, warns }) : t('cli.doctor.summaryFails', { fails })) : warns ? t('cli.doctor.summaryOkWarns', { warns }) : t('cli.doctor.summaryOk')}`);
  return fails ? 1 : 0;
}

// ---- screenshots (PNG via @napi-rs/canvas, fonts)

/** The installed copy (the directory with package.json and node_modules). */
function appRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

/** Load @napi-rs/canvas the way screenshots do; the error text when it cannot be loaded. */
function probeCanvas(): string | undefined {
  try {
    const m = createRequire(import.meta.url)('@napi-rs/canvas');
    return m?.createCanvas || m?.default?.createCanvas ? undefined : 'createCanvas missing';
  } catch (e: any) {
    return String(e?.code === 'MODULE_NOT_FOUND' ? 'not installed' : e?.message || e).split('\n')[0].slice(0, 200);
  }
}

/**
 * PNG screenshots: @napi-rs/canvas loads (else the one-line fix), and which font files the renderer
 * will use (Latin mono, CJK, emoji). A missing CJK font draws Chinese / Japanese / Korean as boxes.
 */
export function screenshotChecks(explicit: ShotFonts = {}, o: { canvas?: () => string | undefined; fonts?: ShotFonts; root?: string } = {}): Check[] {
  const title = t('cli.doctor.shotTitle');
  if (process.env.TGMUX_NO_CANVAS === '1') return [{ status: 'info', title, detail: t('cli.doctor.shotForcedText') }];
  const err = (o.canvas ?? probeCanvas)();
  if (err) {
    const fix = `cd ${o.root ?? appRoot()} && npm install --no-save --no-audit --no-fund @napi-rs/canvas`;
    return [{ status: 'warn', title, detail: t('cli.doctor.shotNoCanvas', { error: err }), hint: t('cli.doctor.shotNoCanvasHint', { fix }) }];
  }
  const f = o.fonts ?? detectFonts(explicit);
  const none = t('cli.doctor.shotFontNone');
  const detail = t('cli.doctor.shotFonts', { mono: f.mono ?? none, cjk: f.cjk ?? none, emoji: f.emoji ?? none });
  if (!f.cjk) return [{ status: 'warn', title, detail, hint: t('cli.doctor.shotNoCjkHint') }];
  if (!f.mono) return [{ status: 'warn', title, detail, hint: t('cli.doctor.shotNoMonoHint') }];
  return [{ status: 'ok', title, detail }];
}

// ---- multi-bot / group context / schedules

/** Telegram privacy mode: in groups the bot only sees commands, @mentions and replies to it. */
export function privacyCheck(username: string, canReadAll: boolean | undefined, cfg?: Config): Check {
  const title = t('cli.doctor.privacyTitle', { username });
  if (canReadAll) return { status: 'ok', title, detail: t('cli.doctor.privacyOff') };
  return {
    status: cfg?.groupContext?.enabled === false ? 'info' : 'warn',
    title,
    detail: t('cli.doctor.privacyOn'),
    hint: privacyHint(),
  };
}

/** Additional bots (config `bots[1..]`): token present and, online, getMe + privacy mode. */
async function extraBotChecks(cfg: Config, offline: boolean): Promise<Check[]> {
  let specs: BotSpec[];
  try {
    specs = resolveBots(cfg);
  } catch (e: any) {
    return [{ status: 'fail', title: 'bots', detail: e?.message || String(e), hint: t('cli.doctor.botsFixHint', { file: paths.config }) }];
  }
  const out: Check[] = [];
  for (const sp of specs.filter((s) => !s.primary)) {
    let token: string;
    try {
      token = loadBotToken(sp);
    } catch (e: any) {
      out.push({ status: 'warn', title: `bot ${sp.name}`, detail: e?.message || String(e), hint: `tgmux secret set ${sp.tokenSecret}` });
      continue;
    }
    if (offline) {
      out.push({ status: 'ok', title: `bot ${sp.name}`, detail: t('cli.doctor.botTokenSet', { secret: sp.tokenSecret }) });
      continue;
    }
    const r = await checkBotToken(token, 15);
    if (!r.ok) {
      out.push({ status: 'fail', title: `bot ${sp.name}`, detail: r.error, hint: r.kind === 'unauthorized' ? t('cli.doctor.botTokenBadHint', { secret: sp.tokenSecret }) : undefined });
      continue;
    }
    out.push({ status: 'ok', title: `bot ${sp.name}`, detail: `@${r.username}` });
    out.push(privacyCheck(r.username, r.canReadAll, cfg));
  }
  return out;
}

/** The work calendar file used by `--workdays`, when present. */
function calendarCheck(cfg: Config): Check | undefined {
  const cal = new WorkCalendars(calendarFile(paths.home, cfg.workCalendar), 'UTC').list();
  if (!cal.exists) return undefined;
  if (cal.errors.length) return { status: 'warn', title: t('cli.doctor.calendarTitle'), detail: t('cli.doctor.calendarErrors', { file: cal.file, errors: cal.errors.join(t('cli.doctor.errorSep')) }), hint: t('cli.doctor.calendarErrorsHint') };
  return { status: 'ok', title: t('cli.doctor.calendarTitle'), detail: t('cli.doctor.calendarOk', { file: cal.file, names: cal.names.join(', ') || t('cli.doctor.calendarNone') }) };
}
