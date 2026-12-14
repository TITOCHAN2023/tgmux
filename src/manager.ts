import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { audit } from './audit.js';
import { timingSafeEqualStr } from './secure-fs.js';
import type { AgentSpec, Config } from './config.js';
import { expandHome, paths } from './config.js';
import type { IpcRequest } from './ipc.js';
import { log, warn } from './log.js';
import { escapeHtml, mdToHtml } from './render.js';
import { ReplyStream } from './reply.js';
import { AcpRunner } from './runners/acp.js';
import { CodexAppRunner, CodexTmuxRunner } from './runners/codex.js';
import { StreamRunner } from './runners/stream.js';
import { tmux, TmuxRunner, tmuxHasSession } from './runners/tmux.js';
import { agyProfile, genericProfile, TuiRunner } from './runners/tui.js';
import type { Runner, RunnerEvents } from './runners/types.js';
import { botOf, botOfKey, keyOf, type SessionRec, type Store, type Target } from './store.js';
import type { Transport } from './transport.js';

interface Live {
  rec: SessionRec;
  runner?: Runner;
  starting?: Promise<Runner>;
  reply?: ReplyStream;
  busy: boolean;
  interrupting: boolean;
  stopping: boolean;
  lastActive: number;
}

interface PendingAsk {
  sessionId: string;
  target: Target;
  messageId?: number;
  title: string;
  /** Structured permission request id; undefined for TUI prompts answered with keys. */
  requestId?: string;
  /** Option ids and labels, indexed by the button number. */
  options?: string[];
  labels?: string[];
}

export interface InboundMessage {
  target: Target;
  text: string;
  messageId?: number;
  attachments?: string[];
  /** Automation (schedules / hand-offs): post this notice first; suppress the streamed reply when silent; throw on failure. */
  auto?: { notice?: string; silent?: boolean };
}

const SYSTEM_PROMPT = `You are talking to the user through Telegram via Tgmux.
Your normal text reply is streamed to the Telegram chat automatically; do not call anything to deliver it.
To push an extra message or a file to the same chat, run:
  tgmux send 'text'            (markdown ok; use a quoted heredoc for multi-line text)
  tgmux send --file /abs/path  (repeatable; optional caption as text)
Files the user uploads are saved locally and their absolute paths are given in the message.
To read earlier messages of this chat (Telegram bots cannot fetch history themselves), run:
  tgmux history [--scope session|topic|chat] [--limit N] [--since 2h] [--query text] [--json]
Scheduled / recurring prompts for this chat: tgmux schedule add "<cron | every 2h | 30m | 每天9:00>" "<prompt>" [--until-done] (see tgmux schedule --help).
Other bots of this daemon: tgmux bots lists them; tgmux handoff <bot> 'message' hands the next step to one in this chat/topic.
Keep replies concise; long outputs are split into several Telegram messages.`;

const MAX_UPLOAD = 50 * 1024 * 1024;

/** Sink for silent automated turns: the reply is computed but never posted. */
const NULL_TX: Transport = {
  send: async () => 0,
  edit: async () => {},
  sendFile: async () => {},
  typing: async () => {},
  react: async () => {},
};

export { scrubEnv } from './env.js';
import { scrubEnv } from './env.js';

export class Manager {
  private live = new Map<string, Live>();
  private asks = new Map<string, PendingAsk>();
  private reaper: NodeJS.Timeout;

  constructor(
    private cfg: Config,
    private store: Store,
    private tx: Transport,
    private binDir: string,
  ) {
    this.reaper = setInterval(() => this.reapIdle(), 60_000);
  }

  // ---------------------------------------------------------------- inbound

  async onMessage(m: InboundMessage): Promise<void> {
    const key = keyOf(m.target);
    const rec = this.store.activeFor(key) ?? this.createSession(m.target);
    const live = this.liveOf(rec);
    live.lastActive = Date.now();

    let prompt = m.text.trim();
    if (m.attachments?.length) {
      prompt += `\n\n[User attached files]\n${m.attachments.map((p) => `- ${p}`).join('\n')}`;
    }
    if (!prompt) return;

    if (m.auto?.notice) await this.tx.send(m.target, m.auto.notice).catch((e) => warn('auto notice', e?.message));
    if (m.auto?.silent && !live.busy) {
      live.reply = new ReplyStream(NULL_TX, live.rec.target, { intervalMs: this.cfg.editIntervalMs });
      live.busy = true;
    } else if (live.busy) {
      // Claude queues it; the answer lands in the running reply or a new one.
      if (m.messageId) await this.tx.react(m.target, m.messageId, '👀').catch(() => {});
    } else {
      live.reply = this.newReply(live, m.messageId);
      live.busy = true;
      await live.reply.begin();
    }

    try {
      const runner = await this.ensureRunner(live);
      await runner.send(prompt);
    } catch (e: any) {
      warn('send to cli failed', e?.message);
      await this.endTurn(live, 'error', e?.message || String(e));
      if (m.auto) throw e;
    }
  }

  async command(target: Target, cmd: string, arg: string): Promise<string | undefined> {
    const key = keyOf(target);
    const rec = this.store.activeFor(key);
    const live = rec ? this.live.get(rec.id) : undefined;
    switch (cmd) {
      case 'start':
      case 'help':
        return HELP;
      case 'new': {
        if (rec) await this.closeSession(rec);
        const r = this.createSession(target, arg ? this.resolveDir(arg) : undefined);
        return `已開新會話 <code>${r.id.slice(0, 8)}</code>\nAgent：${r.agent}\n目錄：<code>${escapeHtml(r.cwd)}</code>`;
      }
      case 'stop': {
        if (!live?.busy) return '目前沒有執行中的回合。';
        await this.interrupt(live);
        return undefined;
      }
      case 'status':
        return this.status(target);
      case 'cd': {
        if (!arg) return `目前目錄：<code>${escapeHtml(rec?.cwd ?? this.prefCwd(key))}</code>\n用法：/cd &lt;路徑&gt;`;
        const dir = this.resolveDir(arg);
        this.store.setPrefs(key, { cwd: dir });
        if (rec) await this.closeSession(rec);
        const r = this.createSession(target, dir);
        return `已切換到 <code>${escapeHtml(dir)}</code>，並開新會話 <code>${r.id.slice(0, 8)}</code>（多數 CLI 的歷史依目錄保存）。`;
      }
      case 'mode': // v0.1 alias
      case 'cli':
      case 'agent': {
        const want = cmd === 'mode' ? (arg === 'stream' ? 'claude-headless' : arg === 'tmux' ? 'claude' : '') : arg;
        if (!want || !this.cfg.agents[want]) {
          const cur = rec?.agent ?? this.prefAgent(key);
          const list = Object.entries(this.cfg.agents)
            .map(([id, a]) => `${id === cur ? '▸' : '•'} <code>${escapeHtml(id)}</code> ${escapeHtml(a.description ?? a.driver)}`)
            .join('\n');
          return `${want ? `沒有這個 agent：${escapeHtml(want)}\n\n` : ''}目前：<code>${escapeHtml(cur)}</code>\n用法：/agent &lt;id&gt;\n\n${list}`;
        }
        this.store.setPrefs(key, { agent: want });
        if (rec) await this.closeSession(rec);
        const r = this.createSession(target);
        return `已切換為 <code>${escapeHtml(want)}</code>，並開新會話 <code>${r.id.slice(0, 8)}</code>。`;
      }
      case 'attach': {
        if (!rec) return '這裡還沒有會話。';
        if (!isTmuxAgent(this.spec(rec))) return `<code>${escapeHtml(rec.agent)}</code> 是無終端模式，沒有 tmux 可以 attach。用 /agent 換成 tmux 型的 agent。`;
        await this.ensureRunner(this.liveOf(rec));
        return `在主機上執行：\n<code>${escapeHtml(tmuxAttach(rec))}</code>\n離開時按 Ctrl-b d，不要用 Ctrl-c。`;
      }
      case 'term': {
        const l = await this.termLink(target);
        return `可寫網頁終端（${l.minutes} 分鐘內有效，請勿轉傳）：\n${escapeHtml(l.url)}`;
      }
      case 'close': {
        if (!rec) return '這裡沒有會話。';
        await this.closeSession(rec);
        return `已關閉會話 <code>${rec.id.slice(0, 8)}</code>。下一則訊息會開新會話。`;
      }
      default:
        return undefined;
    }
  }

  hasSession(target: Target): boolean {
    return !!this.store.activeFor(keyOf(target));
  }

  /** Inline-button callback. Returns the toast text. */
  async onButton(data: string): Promise<string> {
    const [kind, id, key] = data.split(':');
    if (kind === 'stop') {
      const live = this.live.get(id);
      if (!live?.busy) return '已經結束了';
      await this.interrupt(live);
      return '正在停止…';
    }
    const ask = this.asks.get(id);
    if (!ask) return '這個請求已失效';
    const live = this.live.get(ask.sessionId);
    if (!live?.runner) {
      await this.closeAsk(id, '已失效（行程已結束）');
      return '已失效';
    }
    if (kind === 'pp') {
      const opt = ask.options?.[Number(key)];
      if (opt === undefined) return '';
      live.runner.answerPermission?.(ask.requestId!, opt);
      const label = ask.labels?.[Number(key)] ?? opt;
      await this.closeAsk(id, label);
      return label;
    }
    if (kind === 'tk') {
      const keys = key === 'esc' ? ['Escape'] : key === 'enter' ? ['Enter'] : [key];
      await live.runner.sendKeys?.(...keys);
      await this.closeAsk(id, key === 'esc' ? '❌ 已按 Esc' : `✅ 已選 ${key}`);
      // Rejecting a tool in the TUI ends the turn without a Stop hook.
      if (key === 'esc' && live.busy) await this.endTurn(live, 'interrupted');
      return '已送出';
    }
    return '';
  }

  private async openAsk(
    live: Live,
    title: string,
    body: string,
    buttons: { text: string; data: (tok: string) => string }[],
    perm?: { requestId: string; options: string[]; labels: string[] },
  ) {
    const tok = crypto.randomBytes(5).toString('hex');
    const ask: PendingAsk = { sessionId: live.rec.id, target: live.rec.target, title, ...perm };
    this.asks.set(tok, ask);
    const btns = buttons.map((b) => ({ text: b.text, data: b.data(tok) }));
    ask.messageId = await this.tx.send(live.rec.target, `${title}\n${body}`, {
      buttons: btns.length > 3 ? btns.map((b) => [b]) : [btns],
    });
  }

  private async closeAsk(tok: string, result: string): Promise<void> {
    const ask = this.asks.get(tok);
    if (!ask) return;
    this.asks.delete(tok);
    if (ask.messageId) await this.tx.edit(ask.target, ask.messageId, `${ask.title}\n<i>${escapeHtml(result)}</i>`).catch(() => {});
  }

  private async expireAsks(sessionId: string): Promise<void> {
    for (const [tok, a] of this.asks) if (a.sessionId === sessionId) await this.closeAsk(tok, '已失效');
  }

  // ---------------------------------------------------------------- dashboard / web terminal

  private termLinker?: (sessionId: string) => { url: string; minutes: number };

  /** The dashboard registers how to mint writable terminal links (for /term). */
  setTermLinker(fn: (sessionId: string) => { url: string; minutes: number }): void {
    this.termLinker = fn;
  }

  listSessions(): SessionView[] {
    return this.store.listActive().map((r) => {
      const live = this.live.get(r.id);
      const spec = this.cfg.agents[r.agent];
      return {
        id: r.id,
        agent: r.agent,
        driver: spec?.driver,
        target: r.target,
        cwd: r.cwd,
        status: live?.runner?.alive() ? (live.busy ? 'busy' : 'idle') : 'stopped',
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        tmux: isTmuxAgent(spec),
        attach: isTmuxAgent(spec) ? tmuxAttach(r) : undefined,
      };
    });
  }

  async closeById(id: string): Promise<boolean> {
    const rec = this.store.get(id);
    if (!rec || rec.status !== 'active') return false;
    await this.closeSession(rec);
    void this.tx.send(rec.target, `<i>會話 <code>${rec.id.slice(0, 8)}</code> 已從管理後台關閉。</i>`).catch(() => {});
    return true;
  }

  async interruptById(id: string): Promise<boolean> {
    const live = this.live.get(id);
    if (!live?.busy || live.rec.status !== 'active') return false;
    await this.interrupt(live);
    return true;
  }

  /** tmux session name of an active tmux-backed session whose pane is alive. */
  terminalOf(id: string): string | undefined {
    const rec = this.store.get(id);
    if (!rec || rec.status !== 'active' || !isTmuxAgent(this.cfg.agents[rec.agent])) return undefined;
    return tmuxHasSession(tmuxName(rec)) ? tmuxName(rec) : undefined;
  }

  isActiveSession(id: string): boolean {
    return this.store.get(id)?.status === 'active';
  }

  /** Writable web-terminal link for the session of this chat (starts the tmux pane if needed). */
  async termLink(target: Target): Promise<{ url: string; minutes: number }> {
    const rec = this.store.activeFor(keyOf(target));
    if (!rec) throw new UserError('這裡還沒有會話。先傳一則訊息開始會話，再用 /term。');
    if (!isTmuxAgent(this.spec(rec))) throw new UserError(`${rec.agent} 是無終端模式，沒有網頁終端。用 /agent 換成 tmux 型的 agent。`);
    if (!this.termLinker) throw new UserError('管理後台未啟用（config.json 的 dashboard.enabled），無法產生終端連結。');
    await this.ensureRunner(this.liveOf(rec));
    return this.termLinker(rec.id);
  }

  // ---------------------------------------------------------------- IPC (tgmux send / hooks)

  async onIpc(req: IpcRequest): Promise<unknown> {
    if (req.op === 'status') {
      return this.store.listActive().map((r) => ({
        id: r.id,
        target: r.target,
        agent: r.agent,
        cwd: r.cwd,
        running: !!this.live.get(r.id)?.runner?.alive(),
        busy: !!this.live.get(r.id)?.busy,
        attach: isTmuxAgent(this.cfg.agents[r.agent]) ? tmuxAttach(r) : undefined,
      }));
    }
    const rec = this.store.get(req.session as string);
    if (!rec || typeof req.secret !== 'string' || !timingSafeEqualStr(rec.secret, req.secret)) {
      audit('ipc.auth_failed', { op: req.op, session: String(req.session).slice(0, 64) });
      throw new Error('unknown session or bad secret');
    }
    if (req.op === 'hook') {
      const live = this.live.get(rec.id);
      if (live?.runner instanceof TmuxRunner) live.runner.onHook(req.event, req.payload as any);
      return {};
    }
    if (req.op === 'send') {
      if (rec.status !== 'active') throw new Error('session is closed');
      if (req.text?.trim() && !req.files?.length) await this.tx.send(rec.target, mdToHtml(req.text), { plain: req.text });
      for (const [i, f] of (req.files || []).entries()) {
        const st = fs.statSync(f);
        if (!st.isFile()) throw new Error(`not a file: ${f}`);
        if (st.size > MAX_UPLOAD) throw new Error(`file too large for Telegram (50MB): ${f}`);
        await this.tx.sendFile(rec.target, f, i === 0 ? req.text : undefined);
      }
      return { sent: true };
    }
    throw new Error('unknown op');
  }

  // ---------------------------------------------------------------- lifecycle

  /** Reconnect to tmux sessions that survived a daemon restart. */
  async restore(): Promise<void> {
    for (const rec of this.store.listActive()) {
      if (isTmuxAgent(this.cfg.agents[rec.agent]) && tmuxHasSession(tmuxName(rec))) {
        await this.ensureRunner(this.liveOf(rec)).catch((e) => warn('restore', rec.id, e.message));
      }
    }
  }

  async shutdown(): Promise<void> {
    clearInterval(this.reaper);
    for (const live of this.live.values()) {
      live.stopping = true;
      // tmux sessions keep running on purpose; headless processes are resumed later.
      if (live.runner && !live.runner.persistent) await live.runner.stop();
    }
    this.store.flush();
  }

  private reapIdle(): void {
    const limit = this.cfg.idleMinutes * 60_000;
    for (const live of this.live.values()) {
      if (live.runner && !live.runner.persistent && !live.busy && Date.now() - live.lastActive > limit) {
        log(`idle: stopping ${live.rec.id.slice(0, 8)}`);
        live.stopping = true;
        void live.runner.stop();
      }
    }
  }

  // ---------------------------------------------------------------- internals

  private createSession(target: Target, cwd?: string): SessionRec {
    const key = keyOf(target);
    const rec = this.store.create(target, cwd ?? this.prefCwd(key), this.prefAgent(key));
    log(`session ${rec.id.slice(0, 8)} created for ${key} (${rec.agent}, ${rec.cwd})`);
    audit('session.create', { session: rec.id, chatId: target.chatId, threadId: target.threadId ?? 0, agent: rec.agent, cwd: rec.cwd });
    return rec;
  }

  private prefCwd(key: string): string {
    return this.store.prefs(key).cwd ?? this.botDefaults(botOfKey(key)).defaultCwd ?? this.cfg.defaultCwd;
  }

  private prefAgent(key: string): string {
    const a = this.store.prefs(key).agent;
    if (a && this.cfg.agents[a]) return a;
    const b = this.botDefaults(botOfKey(key)).defaultAgent;
    return b && this.cfg.agents[b] ? b : this.cfg.defaultAgent;
  }

  // ---- multi-bot: per-bot defaults (src/bots.ts)
  private botDefaults: (bot: string) => { defaultAgent?: string; defaultCwd?: string } = () => ({});

  setBotDefaults(fn: (bot: string) => { defaultAgent?: string; defaultCwd?: string }): void {
    this.botDefaults = fn;
  }

  private spec(rec: SessionRec): AgentSpec {
    const s = this.cfg.agents[rec.agent];
    if (!s) throw new UserError(`agent「${rec.agent}」已不在設定中，請用 /agent 換一個。`);
    return s;
  }

  private resolveDir(arg: string): string {
    const dir = path.resolve(expandHome(arg.trim()));
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new UserError(`目錄不存在：${dir}`);
    return dir;
  }

  private liveOf(rec: SessionRec): Live {
    let l = this.live.get(rec.id);
    if (!l) {
      l = { rec, busy: false, interrupting: false, stopping: false, lastActive: Date.now() };
      this.live.set(rec.id, l);
    }
    return l;
  }

  private async closeSession(rec: SessionRec): Promise<void> {
    audit('session.close', { session: rec.id, chatId: rec.target.chatId, threadId: rec.target.threadId ?? 0 });
    const live = this.live.get(rec.id);
    if (live) {
      live.stopping = true;
      if (live.reply?.running) await live.reply.finish('interrupted', '會話已關閉');
      await live.runner?.stop();
      this.live.delete(rec.id);
    } else if (tmuxHasSession(tmuxName(rec))) {
      await tmux(['kill-session', '-t', `=${tmuxName(rec)}`]).catch(() => {});
    }
    this.store.close(rec);
  }

  private newReply(live: Live, replyTo?: number): ReplyStream {
    return new ReplyStream(this.tx, live.rec.target, {
      intervalMs: this.cfg.editIntervalMs,
      stopData: `stop:${live.rec.id}`,
      replyTo,
    });
  }

  /** Output with no open reply (queued message, or typed directly into the attached TUI). */
  private replyFor(live: Live): ReplyStream {
    if (!live.reply || !live.reply.running) {
      live.reply = this.newReply(live);
      live.busy = true;
    }
    return live.reply;
  }

  private async endTurn(live: Live, state: 'done' | 'error' | 'interrupted', note?: string): Promise<void> {
    void this.expireAsks(live.rec.id);
    const reply = live.reply;
    live.reply = undefined;
    live.busy = false;
    live.interrupting = false;
    live.lastActive = Date.now();
    if (reply?.running) await reply.finish(state, note);
  }

  private async interrupt(live: Live): Promise<void> {
    live.interrupting = true;
    const selfEnds = await live.runner?.interrupt();
    if (!selfEnds) await this.endTurn(live, 'interrupted');
  }

  runnerOptsPublic(rec: SessionRec) {
    return this.runnerOpts(rec);
  }

  private runnerOpts(rec: SessionRec) {
    const env = scrubEnv(process.env);
    env.TGMUX_SESSION = rec.id;
    env.TGMUX_SECRET = rec.secret;
    env.TGMUX_SOCK = paths.sock;
    env.TGMUX_BOT = botOf(rec.target);
    if (process.env.TGMUX_HOME) env.TGMUX_HOME = process.env.TGMUX_HOME;
    env.PATH = `${this.binDir}${path.delimiter}${env.PATH ?? ''}`;
    return {
      command: this.cfg.agents[rec.agent]?.command ?? [],
      agentOptions: this.cfg.agents[rec.agent]?.options ?? {},
      cwd: rec.cwd,
      permissionMode: this.cfg.permissionMode,
      extraArgs: this.cfg.extraArgs,
      resumeId: rec.cliSessionId,
      systemPrompt: SYSTEM_PROMPT,
      env,
      sessionName: tmuxName(rec),
      hookCommand: `${shq(process.execPath)} ${shq(path.join(this.binDir, '..', 'dist', 'cli.js'))} hook`,
      transcriptPath: rec.transcriptPath,
    };
  }

  private ensureRunner(live: Live): Promise<Runner> {
    if (live.runner?.alive()) return Promise.resolve(live.runner);
    if (live.starting) return live.starting;
    live.starting = (async () => {
      const rec = live.rec;
      const ev = this.events(live);
      const opts = this.runnerOpts(rec);
      const runner = makeRunner(this.spec(rec), opts, ev);
      live.stopping = false;
      await runner.start();
      live.runner = runner;
      return runner;
    })().finally(() => {
      live.starting = undefined;
    });
    return live.starting;
  }

  private events(live: Live): RunnerEvents {
    return {
      init: (cliSessionId, transcriptPath) => {
        if (cliSessionId !== live.rec.cliSessionId || (transcriptPath && transcriptPath !== live.rec.transcriptPath)) {
          this.store.update(live.rec, { cliSessionId, ...(transcriptPath ? { transcriptPath } : {}) });
        }
      },
      text: (d) => this.replyFor(live).text(d),
      textBreak: () => live.reply?.breakText(),
      tool: (s) => this.replyFor(live).tool(s),
      turnEnd: (info) => {
        const state = live.interrupting ? 'interrupted' : info.ok ? 'done' : 'error';
        const note = info.ok ? (info.costUsd ? `累計 $${info.costUsd.toFixed(3)}` : undefined) : state === 'error' ? info.error : undefined;
        void this.endTurn(live, state, note);
      },
      permission: (req) => {
        void this.openAsk(
          live,
          `🔐 <b>${escapeHtml(live.rec.agent)} 要求權限</b>`,
          `<code>${escapeHtml(req.title)}</code>`,
          req.options.map((o, i) => ({ text: o.label, data: (t: string) => `pp:${t}:${i}` })),
          { requestId: req.id, options: req.options.map((o) => o.id), labels: req.options.map((o) => o.label) },
        );
      },
      prompt: (message) => {
        void (async () => {
          const raw = (await live.runner?.capture?.(30).catch(() => '')) || '';
          // Drop divider lines; keep the question and its numbered options.
          const lines = raw.split('\n').filter((l) => l.trim() && !/^[\s─╌━═-]+$/.test(l));
          const options = lines
            .map((l) => l.match(/^\s*(?:❯\s*)?(\d)\.\s+(.+?)\s*$/))
            .filter((m): m is RegExpMatchArray => !!m)
            .slice(0, 6);
          const buttons = options.length
            ? options.map((m) => ({ text: `${m[1]}. ${m[2].slice(0, 28)}`, data: (t: string) => `tk:${t}:${m[1]}` }))
            : [{ text: 'Enter', data: (t: string) => `tk:${t}:enter` }];
          buttons.push({ text: 'Esc 取消', data: (t: string) => `tk:${t}:esc` });
          await this.openAsk(
            live,
            `🔐 <b>${escapeHtml(message)}</b>`,
            `<pre>${escapeHtml(lines.slice(-14).join('\n').slice(-2500))}</pre>`,
            buttons,
          );
        })().catch((e) => warn('prompt forward', e?.message));
      },
      exit: (code, detail) => {
        live.runner = undefined;
        const expected = live.stopping || live.interrupting;
        if (live.busy) void this.endTurn(live, live.interrupting ? 'interrupted' : 'error', expected ? undefined : `CLI 結束 (${code ?? '?'})`);
        if (!expected) {
          warn(`cli exited for ${live.rec.id.slice(0, 8)}: ${code}`, (detail || '').slice(-500));
          if (isTmuxAgent(this.cfg.agents[live.rec.agent])) {
            void this.tx.send(live.rec.target, '<i>tmux 裡的 CLI 已結束；下一則訊息會接續原會話重新啟動。</i>').catch(() => {});
          }
        }
      },
    };
  }

  private status(target: Target): string {
    const rec = this.store.activeFor(keyOf(target));
    if (!rec) return `這裡還沒有會話。\n下一則訊息會用 <code>${escapeHtml(this.prefAgent(keyOf(target)))}</code>，在 <code>${escapeHtml(this.prefCwd(keyOf(target)))}</code> 開新會話。`;
    const live = this.live.get(rec.id);
    const lines = [
      `會話 <code>${rec.id.slice(0, 8)}</code>`,
      `Agent：<code>${escapeHtml(rec.agent)}</code>`,
      `目錄：<code>${escapeHtml(rec.cwd)}</code>`,
      `CLI 會話：<code>${rec.cliSessionId ? rec.cliSessionId.slice(0, 8) : '（尚未開始）'}</code>`,
      `行程：${live?.runner?.alive() ? (live.busy ? '執行中' : '閒置') : '未啟動'}`,
    ];
    if (isTmuxAgent(this.cfg.agents[rec.agent])) lines.push(`attach：<code>${escapeHtml(tmuxAttach(rec))}</code>`);
    return lines.join('\n');
  }
}

export class UserError extends Error {}

export interface SessionView {
  id: string;
  agent: string;
  driver?: string;
  target: Target;
  cwd: string;
  status: 'busy' | 'idle' | 'stopped';
  createdAt: number;
  updatedAt: number;
  /** tmux-backed: has a web terminal / attach command. */
  tmux: boolean;
  attach?: string;
}

function isTmuxAgent(spec: AgentSpec | undefined): boolean {
  return !!spec && (spec.driver === 'claude-tmux' || spec.driver === 'codex-tmux' || spec.driver === 'tui');
}

function makeRunner(spec: AgentSpec, opts: ReturnType<Manager['runnerOptsPublic']>, ev: RunnerEvents): Runner {
  switch (spec.driver) {
    case 'claude-tmux':
      return new TmuxRunner(opts, ev);
    case 'codex-tmux':
      return new CodexTmuxRunner(opts, ev);
    case 'tui': {
      const profile = spec.options?.profile === 'agy' ? agyProfile() : genericProfile();
      if (typeof spec.options?.readyPattern === 'string') profile.readyPattern = new RegExp(spec.options.readyPattern, 'm');
      return new TuiRunner(opts, profile, ev);
    }
    case 'claude-stream':
      return new StreamRunner(opts, ev);
    case 'codex-app':
      return new CodexAppRunner(opts, ev);
    case 'acp':
      return new AcpRunner(opts, ev);
    default:
      throw new UserError(`unknown driver: ${(spec as AgentSpec).driver}`);
  }
}

function tmuxName(rec: SessionRec): string {
  return `tgmux-${rec.id.slice(0, 8)}`;
}

function tmuxAttach(rec: SessionRec): string {
  return `tmux -L tgmux attach -t ${tmuxName(rec)}`;
}

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export const HELP = `<b>Tgmux</b>：在 Telegram 裡用 AI 編程 CLI（Claude Code、Codex、Antigravity…）。一個聊天（或一個 Forum 話題）對應一個 CLI 會話。

/new [路徑] 開新會話
/stop 中斷目前回合
/status 查看會話狀態
/cd &lt;路徑&gt; 切換工作目錄（會開新會話）
/agent [id] 切換 CLI（Claude、Codex、Antigravity…）
/attach 顯示 tmux attach 指令
/term 取得可寫網頁終端連結（私訊給你）
/close 關閉會話

直接傳文字、圖片或檔案就會交給 CLI。`;
