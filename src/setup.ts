/**
 * `tgmux setup`: interactive onboarding (BotFather token, default agent,
 * working dir, permission mode, pairing code). Every question also has a flag,
 * so `tgmux setup --non-interactive ...` works from scripts.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { ensureHome, expandHome, loadConfig, loadToken, paths, storeBotToken, writeDefaultConfig, type Config } from './config.js';
import { formatCode, mintPairingCode, PAIR_TTL_MS } from './pairing.js';
import { checkBotToken, findExecutable, looksLikeToken, proxyDescription, type TokenCheck } from './probe.js';
import { daemonPid, startDaemon } from './service.js';

export const PERMISSION_MODES: { id: string; desc: string }[] = [
  { id: 'default', desc: '每次要用工具都在 Telegram 問你（最安全）' },
  { id: 'acceptEdits', desc: '自動允許改檔，執行指令仍會問（建議）' },
  { id: 'plan', desc: '只規劃不動手' },
  { id: 'bypassPermissions', desc: '全部自動允許，只建議在隔離環境使用' },
];

export interface SetupFlags {
  nonInteractive: boolean;
  token?: string;
  tokenStdin: boolean;
  keepToken: boolean;
  agent?: string;
  cwd?: string;
  permissionMode?: string;
  allowedUsers?: number[];
  skipVerify: boolean;
  pair: boolean;
  start: boolean;
  help: boolean;
}

export function parseSetupArgs(argv: string[]): SetupFlags {
  const f: SetupFlags = { nonInteractive: false, tokenStdin: false, keepToken: false, skipVerify: false, pair: true, start: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} 需要一個值`);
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
            if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`--allowed-users：${s} 不是 Telegram user id`);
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
      case '-h':
      case '--help':
        f.help = true;
        break;
      default:
        throw new Error(`不認得的參數：${a}（tgmux setup --help）`);
    }
  }
  return f;
}

export const SETUP_HELP = `tgmux setup — 互動式設定（token、預設 agent、工作目錄、權限模式、配對碼）

腳本用法（不問問題）：
  tgmux setup --non-interactive [選項]
    --token-stdin              從 stdin 讀 bot token（建議；也可以用環境變數 TGMUX_BOT_TOKEN）
    --token <token>            直接給 token（會留在 shell 歷史，不建議）
    --keep-token               沿用已儲存的 token
    --agent <名稱>             預設 agent（config.agents 的 key，例如 claude、codex）
    --cwd <路徑>               預設工作目錄（必須已存在）
    --permission-mode <模式>   default | acceptEdits | plan | bypassPermissions
    --allowed-users <id,...>   直接加入白名單（第一位成為管理者）
    --skip-verify              不呼叫 Telegram getMe 驗證 token
    --no-pair                  不產生配對碼
    --start                    完成後在背景啟動 daemon
`;

const BOTFATHER_INTRO = `
═══ tgmux 設定 ═══

第 1 步：建立 Telegram bot
  1. 在 Telegram 搜尋 @BotFather，傳 /newbot
  2. 依提示輸入顯示名稱和 username（必須以 bot 結尾，例如 my_tgmux_bot）
  3. BotFather 會回一串 token，格式像 123456789:AAH...，貼到下面
  要在群組裡用的話，之後再做：
  · /setprivacy → 選你的 bot → Disable：bot 才看得到群組裡沒有 @ 它的訊息
  · 建一個超級群並開啟 Topics（話題），把 bot 加進去；每個話題就是一個獨立會話
  · 私聊也能開話題：BotFather → /mybots → Bot Settings → Threaded Mode（若有此選項）
`;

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
      process.stdout.write('\n已取消。\n');
      process.exit(130);
    });
  }

  private next(): Promise<string> {
    if (this.queue.length) return Promise.resolve(this.queue.shift()!);
    if (this.closed) return Promise.reject(new Error('輸入已結束，設定中止'));
    return new Promise((resolve, reject) => this.waiters.push((l) => (l === null ? reject(new Error('輸入已結束，設定中止')) : resolve(l))));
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
      console.log(`請輸入 1 到 ${items.length} 的數字`);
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

function describeCheck(r: TokenCheck): string {
  if (r.ok) return `✓ token 有效：@${r.username}（id ${r.id}）`;
  if (r.kind === 'unauthorized') return `✗ Telegram 拒絕這個 token（${r.error}）。請確認是完整複製，或到 @BotFather 用 /token 重新產生。`;
  return `✗ 連不到 Telegram：${r.error}\n  目前${proxyDescription()}。若所在網路需要 proxy，設定 HTTPS_PROXY 或 TGMUX_PROXY 後再試。`;
}

export interface SetupDeps {
  checkToken: (token: string) => Promise<TokenCheck>;
  startDaemon: () => Promise<number>;
}

const DEFAULT_DEPS: SetupDeps = { checkToken: (t) => checkBotToken(t, 15), startDaemon };

export async function runSetup(argv: string[], deps: SetupDeps = DEFAULT_DEPS): Promise<number> {
  const f = parseSetupArgs(argv);
  if (f.help) {
    process.stdout.write(SETUP_HELP);
    return 0;
  }
  ensureHome();
  let cfg: Config;
  try {
    cfg = loadConfig();
  } catch (e: any) {
    console.error(`無法讀取 ${paths.config}：${e?.message || e}\n請先修正或移走這個檔案再重跑 tgmux setup。`);
    return 1;
  }
  return f.nonInteractive ? setupNonInteractive(f, cfg, deps) : setupInteractive(f, cfg, deps);
}

async function setupNonInteractive(f: SetupFlags, cfg: Config, deps: SetupDeps): Promise<number> {
  // 1. token
  let token: string | undefined;
  if (f.tokenStdin) token = fs.readFileSync(0, 'utf8').trim();
  else if (f.token) {
    token = f.token.trim();
    console.error('提醒：--token 會留在 shell 歷史和 ps 裡，下次建議改用 --token-stdin。');
  } else if (process.env.TGMUX_BOT_TOKEN?.trim()) token = process.env.TGMUX_BOT_TOKEN.trim();
  else if (f.keepToken || existingToken()) token = undefined; // keep stored one
  else {
    console.error('缺少 token：用 --token-stdin、TGMUX_BOT_TOKEN 或 --keep-token');
    return 1;
  }
  if (token !== undefined) {
    if (!looksLikeToken(token)) {
      console.error('token 格式不對（應該像 123456789:AAH...）');
      return 1;
    }
    if (!f.skipVerify) {
      const r = await deps.checkToken(token);
      console.log(describeCheck(r));
      if (!r.ok) return 1;
    }
    storeBotToken(token);
    console.log('✓ token 已儲存');
  } else if (!existingToken()) {
    console.error('沒有已儲存的 token 可沿用');
    return 1;
  }

  // 2. config
  const patch: Record<string, unknown> = {};
  if (f.agent) {
    if (!cfg.agents[f.agent]) {
      console.error(`沒有這個 agent：${f.agent}（可用：${Object.keys(cfg.agents).join(', ')}）`);
      return 1;
    }
    patch.defaultAgent = f.agent;
  }
  if (f.cwd) {
    if (!fs.existsSync(expandHome(f.cwd))) {
      console.error(`工作目錄不存在：${f.cwd}`);
      return 1;
    }
    patch.defaultCwd = f.cwd;
  }
  if (f.permissionMode) {
    if (!PERMISSION_MODES.some((m) => m.id === f.permissionMode)) {
      console.error(`permissionMode 必須是：${PERMISSION_MODES.map((m) => m.id).join(' | ')}`);
      return 1;
    }
    patch.permissionMode = f.permissionMode;
  }
  if (f.allowedUsers?.length) {
    const users = [...new Set([...cfg.allowedUsers, ...f.allowedUsers])];
    patch.allowedUsers = users;
    patch.admins = cfg.admins.length ? cfg.admins : [users[0]];
  }
  writeConfigPatch(patch);
  console.log(`✓ 已寫入 ${paths.config}`);

  // 3. pairing
  if (f.pair && !cfg.allowedUsers.length && !f.allowedUsers?.length) printPairing();
  if (f.start) return deps.startDaemon();
  return 0;
}

function printPairing(): void {
  const { code, expiresAt } = mintPairingCode();
  console.log(`
═══ 配對 ═══
配對碼：${formatCode(code)}（${Math.round(PAIR_TTL_MS / 60_000)} 分鐘內有效，只能用一次，到 ${new Date(expiresAt).toLocaleTimeString()}）
daemon 啟動後，用你自己的 Telegram 帳號私訊 bot：
  /pair ${formatCode(code)}
配對成功後你會被加進 allowedUsers 並成為管理者。過期的話執行 tgmux pair 重新產生。`);
}

async function setupInteractive(f: SetupFlags, cfg: Config, deps: SetupDeps): Promise<number> {
  const p = new Prompter();
  try {
    console.log(BOTFATHER_INTRO);

    // 1. token
    let haveToken = false;
    const old = existingToken();
    if (old && (f.keepToken || (await p.confirm('已經有儲存的 token，要沿用嗎？', true)))) {
      haveToken = true;
      if (!f.skipVerify) console.log(describeCheck(await deps.checkToken(old)));
    }
    for (let attempt = 0; !haveToken; attempt++) {
      if (attempt >= 5) {
        console.log('嘗試太多次，先結束。準備好 token 後再執行 tgmux setup。');
        return 1;
      }
      const token = f.token?.trim() && attempt === 0 ? f.token.trim() : await p.hidden('貼上 bot token（輸入時不會顯示）');
      if (!looksLikeToken(token)) {
        console.log('格式不對，token 應該像 123456789:AAH...，請重新貼上。');
        continue;
      }
      if (!f.skipVerify) {
        process.stdout.write('驗證中…\n');
        const r = await deps.checkToken(token);
        console.log(describeCheck(r));
        if (!r.ok && r.kind === 'unauthorized') continue;
        if (!r.ok && !(await p.confirm('無法驗證，仍要儲存這個 token 嗎？', false))) continue;
      }
      storeBotToken(token);
      console.log('✓ token 已儲存（權限 600）');
      haveToken = true;
    }

    // 2. agent
    console.log('\n第 2 步：選擇預設 agent（新會話用哪個 AI CLI；之後在聊天裡可以用 /agent 換）');
    const rows = agentRows(cfg);
    const agent = await p.choose(
      '選擇編號',
      rows.map((r) => ({ id: r.id, label: `${r.installed ? '✓' : '✗'} ${r.id.padEnd(15)} ${r.description || r.cmd}${r.installed ? '' : `（找不到 ${r.cmd}）`}` })),
      f.agent && cfg.agents[f.agent] ? f.agent : pickDefaultAgent(cfg, rows),
    );
    if (!rows.find((r) => r.id === agent)?.installed) console.log(`提醒：PATH 上找不到 ${cfg.agents[agent].command[0]}，啟動前記得先安裝並登入。`);

    // 3. cwd
    console.log('\n第 3 步：預設工作目錄（新會話在哪個目錄啟動；聊天裡可以用 /cd 或 /new <路徑> 換）');
    let cwdRaw = '';
    for (;;) {
      cwdRaw = await p.ask('工作目錄', f.cwd || (fs.existsSync(paths.config) ? JSON.parse(fs.readFileSync(paths.config, 'utf8')).defaultCwd : undefined) || '~');
      const abs = path.resolve(expandHome(cwdRaw));
      if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) break;
      if (await p.confirm(`${abs} 不存在，要建立嗎？`, false)) {
        fs.mkdirSync(abs, { recursive: true });
        break;
      }
    }

    // 4. permission mode
    console.log('\n第 4 步：權限模式（傳給 Claude Code 的 --permission-mode）');
    const permissionMode = await p.choose(
      '選擇編號',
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
    console.log(`\n✓ 已寫入 ${paths.config}（權限 600）`);

    // 5. pairing
    const hasUsers = cfg.allowedUsers.length > 0 || !!f.allowedUsers?.length;
    if (f.pair && (!hasUsers || (await p.confirm('要產生配對碼，加入其他 Telegram 使用者嗎？', false)))) printPairing();

    // 6. start
    if (daemonPid()) {
      console.log('\ndaemon 正在執行，執行 tgmux restart 讓新設定生效。');
    } else if (f.start || (await p.confirm('\n現在在背景啟動 tgmux 嗎？', true))) {
      p.close();
      const code = await deps.startDaemon();
      if (code === 0) console.log('\n要開機或當掉後自動啟動：tgmux service install\n檢查環境：tgmux doctor');
      return code;
    } else {
      console.log('\n之後用 tgmux start -d 啟動，tgmux service install 安裝保活，tgmux doctor 檢查環境。');
    }
    return 0;
  } catch (e: any) {
    console.error(`\n${e?.message || e}`);
    return 1;
  } finally {
    p.close();
  }
}
