/** `tgmux doctor`: environment checks with fix hints. Never prints the bot token. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, loadToken, paths, type Config } from './config.js';
import { activePairing, pairingFile } from './pairing.js';
import { checkBotToken, findExecutable, looksLikeToken, proxyDescription, versionOf } from './probe.js';
import { agyHookInstalled, agyHooksPath } from './runners/agy-hooks.js';
import { sandboxAvailable } from './runners/sandbox.js';
import { cronInstalled, daemonPid, systemdUserAvailable, unitName, unitPath } from './service.js';
import { loadBotToken, resolveBots, type BotSpec } from './bots.js';
import { PRIVACY_HINT } from './introduce.js';
import { calendarFile, WorkCalendars } from './schedule/calendar.js';
import { secrets } from './config.js';
import { groupChecks } from './group/setup.js';

export type Status = 'ok' | 'warn' | 'fail' | 'info';
export interface Check {
  status: Status;
  title: string;
  detail?: string;
  hint?: string;
}

const ICON: Record<Status, string> = { ok: '✓', warn: '!', fail: '✗', info: '·' };

export function formatCheck(c: Check): string {
  let s = `${ICON[c.status]} ${c.title}${c.detail ? `：${c.detail}` : ''}`;
  if (c.hint && c.status !== 'ok') s += `\n    → ${c.hint}`;
  return s;
}

export function checkNode(version = process.versions.node): Check {
  const major = Number(version.split('.')[0]);
  return major >= 20
    ? { status: 'ok', title: 'Node.js', detail: `v${version}` }
    : { status: 'fail', title: 'Node.js', detail: `v${version}（需要 20 以上）`, hint: '升級 Node.js，例如用 nvm install 20' };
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
      detail: '找不到',
      hint: `安裝 tmux（apt install tmux / brew install tmux）${needed ? '；預設 agent 跑在 tmux 裡，一定要有' : '；只有 tmux 類 agent 需要'}`,
    };
  }
  const v = versionOf('tmux', ['-V']) || '';
  const num = parseTmuxVersion(v);
  if (num !== undefined && num < 3) return { status: 'warn', title: 'tmux', detail: `${v}（建議 3.0 以上）`, hint: '升級 tmux' };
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
  const title = `權限 ${file}`;
  if (mode & 0o077) {
    return { status: 'fail', title, detail: `${mode.toString(8)}（其他人可讀）`, hint: `chmod ${want.toString(8)} ${file}` };
  }
  return { status: 'ok', title, detail: mode.toString(8) };
}

export function checkSocketPath(sock = paths.sock): Check {
  const len = Buffer.byteLength(sock);
  return len > 100
    ? { status: 'fail', title: 'IPC socket 路徑', detail: `${len} bytes，超過 unix socket 上限`, hint: '設定較短的 TGMUX_SOCK，例如 /tmp/tgmux-$USER.sock' }
    : { status: 'ok', title: 'IPC socket 路徑', detail: `${sock}（${len} bytes）` };
}

function agentChecks(cfg: Config): Check[] {
  const out: Check[] = [];
  const seen = new Map<string, string | undefined>();
  for (const [name, spec] of Object.entries(cfg.agents)) {
    const cmd = spec.command[0];
    const isDefault = name === cfg.defaultAgent;
    const title = `agent ${name}${isDefault ? '（預設）' : ''}`;
    const bin = findExecutable(cmd);
    if (!bin) {
      out.push(
        isDefault
          ? { status: 'fail', title, detail: `找不到 ${cmd}`, hint: `安裝並登入 ${cmd}，或用 tgmux setup 換預設 agent；cron/systemd 下記得把 PATH 寫進 ${path.join(paths.home, 'env')}` }
          : { status: 'info', title, detail: `未安裝（${cmd}）` },
      );
      continue;
    }
    if (!seen.has(bin)) seen.set(bin, versionOf(bin));
    const v = seen.get(bin);
    out.push({ status: v || !isDefault ? 'ok' : 'warn', title, detail: `${bin}${v ? `  ${v}` : '（--version 失敗）'}`, hint: `手動執行 ${cmd} --version 看看錯誤` });
  }
  const sandboxed = Object.entries(cfg.agents).filter(([, s]) => s.sandbox).map(([n]) => n);
  if (sandboxed.length) {
    const sb = sandboxAvailable();
    out.push(
      sb.ok
        ? { status: 'ok', title: '檔案沙箱（bwrap）', detail: `可用；啟用的 agent：${sandboxed.join('、')}` }
        : { status: 'fail', title: '檔案沙箱（bwrap）', detail: sb.error, hint: `${sandboxed.join('、')} 設了 "sandbox": true；裝好 bubblewrap 或關掉這個設定` },
    );
  }
  if (Object.values(cfg.agents).some((s) => s.command[0] === 'agy') && findExecutable('agy')) {
    out.push(
      agyHookInstalled()
        ? { status: 'ok', title: 'Antigravity 提問轉發', detail: `已安裝（${agyHooksPath()}）` }
        : { status: 'info', title: 'Antigravity 提問轉發', detail: '未安裝；執行 tgmux agy-hook install 讓 ask_question 轉到 Telegram' },
    );
  }
  return out;
}

function keepAliveChecks(): Check[] {
  const out: Check[] = [];
  const pid = daemonPid();
  out.push(pid ? { status: 'ok', title: 'daemon', detail: `執行中（pid ${pid}）` } : { status: 'info', title: 'daemon', detail: '未執行', hint: 'tgmux start -d' });
  const sd = systemdUserAvailable();
  if (fs.existsSync(unitPath())) {
    if (!sd) {
      out.push({ status: 'warn', title: 'systemd', detail: `${unitPath()} 存在，但連不到 systemd --user`, hint: '改用 tgmux service install --cron' });
    } else {
      const en = (spawnSync('systemctl', ['--user', 'is-enabled', unitName()], { encoding: 'utf8' }).stdout || '').trim();
      const act = (spawnSync('systemctl', ['--user', 'is-active', unitName()], { encoding: 'utf8' }).stdout || '').trim();
      out.push({ status: en === 'enabled' ? 'ok' : 'warn', title: 'systemd', detail: `${unitName()} ${en}/${act}`, hint: `systemctl --user enable ${unitName()}` });
      const linger = (spawnSync('loginctl', ['show-user', os.userInfo().username, '-p', 'Linger', '--value'], { encoding: 'utf8' }).stdout || '').trim();
      if (linger && linger !== 'yes') {
        out.push({ status: 'warn', title: 'systemd linger', detail: '未開啟，登出後服務會停', hint: 'sudo loginctl enable-linger $USER' });
      }
    }
  } else if (cronInstalled()) {
    out.push({ status: 'ok', title: '保活', detail: 'crontab 每 5 分鐘執行 scripts/run.sh' });
  } else {
    out.push({ status: 'warn', title: '保活', detail: '未安裝，daemon 當掉或重開機後不會自動啟動', hint: 'tgmux service install' });
  }
  return out;
}

export async function runDoctor(opts: { offline?: boolean } = {}): Promise<number> {
  const checks: Check[] = [];
  const print = (c: Check) => {
    checks.push(c);
    console.log(formatCheck(c));
  };

  console.log(`tgmux doctor（TGMUX_HOME=${paths.home}）\n`);
  print(checkNode());

  let cfg: Config | undefined;
  try {
    cfg = loadConfig();
    print({ status: fs.existsSync(paths.config) ? 'ok' : 'warn', title: 'config.json', detail: fs.existsSync(paths.config) ? paths.config : '不存在，使用預設值', hint: 'tgmux setup' });
  } catch (e: any) {
    print({ status: 'fail', title: 'config.json', detail: e?.message || String(e), hint: `修正 ${paths.config} 或重跑 tgmux setup` });
  }

  const tmuxNeeded = !!cfg && /tmux|tui/.test(cfg.agents[cfg.defaultAgent]?.driver || '');
  print(checkTmux(tmuxNeeded));

  if (cfg) {
    for (const c of agentChecks(cfg)) print(c);
    print(
      fs.existsSync(cfg.defaultCwd)
        ? { status: 'ok', title: '預設工作目錄', detail: cfg.defaultCwd }
        : { status: 'fail', title: '預設工作目錄', detail: `${cfg.defaultCwd} 不存在`, hint: '建立該目錄，或用 tgmux setup 重新選' },
    );
    print(
      cfg.allowedUsers.length
        ? { status: 'ok', title: 'allowedUsers', detail: `${cfg.allowedUsers.length} 人${cfg.admins.length ? `，管理者 ${cfg.admins.length} 人` : ''}` }
        : {
            status: 'warn',
            title: 'allowedUsers',
            detail: activePairing() ? '空的（有一組配對碼等待使用）' : '空的，bot 會拒絕所有人',
            hint: 'tgmux pair，然後私訊 bot /pair <配對碼>',
          },
    );
  }

  let token: string | undefined;
  try {
    token = loadToken();
    const src = process.env.TGMUX_BOT_TOKEN?.trim() ? '環境變數 TGMUX_BOT_TOKEN' : '本機檔案';
    print(
      looksLikeToken(token)
        ? { status: 'ok', title: 'bot token', detail: `已設定（${src}）` }
        : { status: 'warn', title: 'bot token', detail: `已設定（${src}），但格式看起來不對`, hint: 'tgmux setup 重新輸入' },
    );
  } catch (e: any) {
    print({ status: 'fail', title: 'bot token', detail: (e?.message || String(e)).split(token || '\u0000').join('<token>'), hint: 'tgmux setup' });
  }

  if (token && !opts.offline) {
    const r = await checkBotToken(token, 15);
    if (r.ok) {
      print({ status: 'ok', title: 'Telegram 連線', detail: `@${r.username}（${proxyDescription()}）` });
      print(privacyCheck(r.username, r.canReadAll, cfg));
    }
    else if (r.kind === 'unauthorized') print({ status: 'fail', title: 'Telegram 連線', detail: `token 無效：${r.error}`, hint: '到 @BotFather 用 /token 重新取得，再跑 tgmux setup' });
    else print({ status: 'fail', title: 'Telegram 連線', detail: `${r.error}（${proxyDescription()}）`, hint: '連不到 api.telegram.org：設定 HTTPS_PROXY 或 TGMUX_PROXY（daemon 用的話寫進 TGMUX_HOME/env）' });
  } else if (opts.offline) {
    print({ status: 'info', title: 'Telegram 連線', detail: '已略過（--offline）' });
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

  for (const c of keepAliveChecks()) print(c);

  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  console.log(`\n${fails ? `✗ ${fails} 項失敗` : '✓ 沒有失敗項目'}${warns ? `，${warns} 項警告` : ''}`);
  return fails ? 1 : 0;
}

// ---- multi-bot / group context / schedules

/** Telegram privacy mode: in groups the bot only sees commands, @mentions and replies to it. */
export function privacyCheck(username: string, canReadAll: boolean | undefined, cfg?: Config): Check {
  const title = `群組訊息（@${username}）`;
  if (canReadAll) return { status: 'ok', title, detail: '隱私模式已關閉，看得到群組所有訊息' };
  return {
    status: cfg?.groupContext?.enabled === false ? 'info' : 'warn',
    title,
    detail: '隱私模式開著：群組裡只看得到指令、@它 和回覆它的訊息；群上下文共享和訊息觸發看不到其他訊息（群組管理員例外）',
    hint: PRIVACY_HINT,
  };
}

/** Additional bots (config `bots[1..]`): token present and, online, getMe + privacy mode. */
async function extraBotChecks(cfg: Config, offline: boolean): Promise<Check[]> {
  let specs: BotSpec[];
  try {
    specs = resolveBots(cfg);
  } catch (e: any) {
    return [{ status: 'fail', title: 'bots', detail: e?.message || String(e), hint: `修正 ${paths.config} 的 bots` }];
  }
  const out: Check[] = [];
  for (const sp of specs.filter((s) => !s.primary)) {
    let token: string;
    try {
      token = loadBotToken(sp);
    } catch (e: any) {
      out.push({ status: 'warn', title: `bot ${sp.name}`, detail: e?.message || String(e), hint: `tgmux setup --add-bot ${sp.name}` });
      continue;
    }
    if (offline) {
      out.push({ status: 'ok', title: `bot ${sp.name}`, detail: `token 已設定（${sp.tokenSecret}）` });
      continue;
    }
    const r = await checkBotToken(token, 15);
    if (!r.ok) {
      out.push({ status: 'fail', title: `bot ${sp.name}`, detail: r.error, hint: r.kind === 'unauthorized' ? `到 @BotFather 重新取得 token：tgmux secret set ${sp.tokenSecret}` : undefined });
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
  if (cal.errors.length) return { status: 'warn', title: '工作日曆', detail: `${cal.file}：${cal.errors.join('；')}`, hint: 'tgmux schedule calendars 看格式' };
  return { status: 'ok', title: '工作日曆', detail: `${cal.file}（${cal.names.join(', ') || '沒有日曆'}）` };
}
