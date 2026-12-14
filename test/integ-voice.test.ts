import './fixtures/integ-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setAuditDir } from '../src/audit.ts';
import { events } from '../src/events.ts';
import { applyEnvAndWrapper, AdoptRegistry, RunnerWrap } from '../src/api/runner-wrap.ts';
import { NullTransport, virtualSink, VIRTUAL_CHAT } from '../src/api/virtual.ts';
import { AdoptRunner, cliUnder, listHistory, listPanes, screenDelta } from '../src/runners/adopt.ts';
import { EXTRA_PROFILES } from '../src/runners/profiles-extra.ts';
import { tuiProfile } from '../src/runners/tui.ts';
import { SkillManager } from '../src/skills/index.ts';
import { probeEncoders, toVoiceFile, which } from '../src/voice/encode.ts';
import { asrReady, speakable, synthesize, transcribe, ttsReady } from '../src/voice/engines.ts';
import { VoiceService } from '../src/voice/index.ts';
import type { Target } from '../src/store.ts';
import type { Transport } from '../src/transport.ts';

const tmp = (p = 'tgmux-voice-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
setAuditDir(tmp());
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

class MemTx implements Transport {
  msgs: { t: Target; html: string; id: number }[] = [];
  files: { t: Target; file: string; caption?: string }[] = [];
  n = 0;
  async send(t: Target, html: string) {
    this.msgs.push({ t, html, id: ++this.n });
    return this.n;
  }
  async edit(t: Target, id: number, html: string) {
    const m = this.msgs.find((x) => x.id === id);
    if (m) m.html = html;
  }
  async sendFile(t: Target, file: string, caption?: string) {
    this.files.push({ t, file, caption });
  }
  async typing() {}
  async react() {}
}

// ---------------------------------------------------------------- a fake OpenAI-compatible speech server

let api: http.Server;
let apiBase = '';
const apiCalls: { path: string; auth?: string; body: Buffer }[] = [];
before(async () => {
  api = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      apiCalls.push({ path: req.url || '', auth: req.headers.authorization, body });
      if (req.url === '/v1/audio/transcriptions') {
        if (!body.includes(Buffer.from('whisper-1'))) return void res.writeHead(400).end('{"error":"model"}');
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: '幫我看一下測試為什麼失敗' }));
      }
      if (req.url === '/v1/audio/speech') {
        const j = JSON.parse(body.toString());
        if (!j.input) return void res.writeHead(400).end('no input');
        // Not real audio; the caller only checks size and passes it to the encoder (mocked below).
        return void res.writeHead(200, { 'content-type': 'audio/mpeg' }).end(Buffer.alloc(2048, 1));
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
  apiBase = `http://127.0.0.1:${(api.address() as any).port}/v1`;
});
after(() => {
  api.closeAllConnections();
  api.close();
});

test('voice engines: OpenAI-compatible ASR / TTS against a local mock (key from the secret store)', async () => {
  const dir = tmp();
  const audio = path.join(dir, 'in.ogg');
  fs.writeFileSync(audio, Buffer.alloc(100, 2));
  const secret = (n: string) => (n === 'voice-asr-key' || n === 'voice-tts-key' ? 'sk-test' : undefined);
  assert.match(asrReady(undefined)!, /未設定/);
  const text = await transcribe(audio, { enabled: true, engine: 'openai', baseUrl: apiBase, model: 'whisper-1', language: 'zh' }, { secret });
  assert.equal(text, '幫我看一下測試為什麼失敗');
  assert.equal(apiCalls.at(-1)!.auth, 'Bearer sk-test');
  const out = await synthesize('你好', { engine: 'openai', openai: { baseUrl: apiBase }, speaker: 'nova' }, dir, { secret });
  assert.equal(fs.statSync(out).size, 2048);
  assert.equal(JSON.parse(apiCalls.at(-1)!.body.toString()).voice, 'nova');
  await assert.rejects(transcribe(audio, { enabled: true, engine: 'openai', baseUrl: apiBase, model: 'bad' }, { secret }), /HTTP 400/);
  // Command templates: no shell, placeholders filled per argument.
  const cmdOut = await transcribe(audio, { enabled: true, engine: 'command', command: ['sh', '-c', 'echo "heard $0"', '{file}'] }, { secret });
  assert.equal(cmdOut, `heard ${audio}`);
  const tOut = await synthesize('hi', { engine: 'command', command: ['sh', '-c', 'printf "%s" "$0" > "$1"', '{text}', '{out}'] }, dir, { secret });
  assert.equal(fs.readFileSync(tOut, 'utf8'), 'hi');
  assert.equal(ttsReady({ engine: 'openai' } as any), 'voice.openai.baseUrl 未設定');
});

test('speakable: ≤ 5 sentences, no code / URLs / paths', () => {
  const s = speakable('結論：測試已修好。```js\nconsole.log(1)\n```請看 https://example.com/x 與 /home/u/a.ts。第三句。第四句。第五句。第六句。');
  assert.ok(!/console|https|\/home/.test(s));
  assert.equal(s.split(/[。]/).filter((x) => x.trim()).length, 5);
});

test('encoder: probes ffmpeg; OGG/Opus when available, else MP3 (real ffmpeg when installed)', async (t) => {
  if (!which('ffmpeg')) return t.skip('no ffmpeg here');
  const caps = await probeEncoders(undefined, true);
  const dir = tmp();
  const wav = path.join(dir, 'tone.wav');
  // 0.3 s of a 440 Hz tone (16-bit mono PCM) written by hand.
  const rate = 16000;
  const n = Math.floor(rate * 0.3);
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), i * 2);
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0);
  hdr.writeUInt32LE(36 + pcm.length, 4);
  hdr.write('WAVEfmt ', 8);
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(1, 22);
  hdr.writeUInt32LE(rate, 24);
  hdr.writeUInt32LE(rate * 2, 28);
  hdr.writeUInt16LE(2, 32);
  hdr.writeUInt16LE(16, 34);
  hdr.write('data', 36);
  hdr.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(wav, Buffer.concat([hdr, pcm]));
  const v = await toVoiceFile(wav, path.join(dir, 'voice'));
  assert.equal(v.format, caps.opus || caps.opusenc ? 'ogg' : 'mp3');
  const head = fs.readFileSync(v.file).subarray(0, 4);
  if (v.format === 'ogg') assert.equal(head.toString('latin1'), 'OggS');
  else assert.ok(head.toString('latin1').startsWith('ID3') || head[0] === 0xff, 'MP3 header');
  // A missing encoder is reported, not crashed on.
  await assert.rejects(toVoiceFile(wav, path.join(dir, 'x'), undefined, {}), /編碼器/);
});

test('VoiceService: ASR placeholder → transcript; failure drops the message; /tts summary → voice', async () => {
  const tx = new MemTx();
  const T: Target = { chatId: 42 };
  const voiced: { file: string; caption?: string }[] = [];
  const asrCfg = { enabled: true, engine: 'openai' as const, baseUrl: apiBase, model: 'whisper-1' };
  let cfg: any = { asr: asrCfg, engine: 'openai', openai: { baseUrl: apiBase } };
  let busy = false;
  const svc = new VoiceService({
    cfg: () => cfg,
    tx,
    secret: () => 'k',
    session: () => ({ id: 's1', busy }),
    sendVoice: async (_t, file, caption) => void voiced.push({ file, caption }),
    summarize: async (_sid, prompt) => (assert.match(prompt, /不超過 5 句/), '摘要第一句。摘要第二句。'),
    exec: async (bin, args) => {
      // Stand-in encoder: copy input → output (the test does not need real audio here).
      fs.copyFileSync(args[args.indexOf('-i') + 1], args[args.length - 1]);
      return { stdout: '', stderr: '' };
    },
  });
  const off = svc.attach(events);
  const dir = tmp();
  const f = path.join(dir, 'voice.oga');
  fs.writeFileSync(f, Buffer.alloc(10));
  const r = await svc.transcribeHook({ target: T, files: [f], kind: 'voice', messageId: 7 });
  assert.equal(r.text, '幫我看一下測試為什麼失敗');
  assert.match(tx.msgs[0].html, /🎤 <i>幫我看一下/);
  cfg = { ...cfg, asr: { ...asrCfg, model: 'bad' } };
  const bad = await svc.transcribeHook({ target: T, files: [f], kind: 'voice', messageId: 8 });
  assert.match(bad.error!, /語音轉寫失敗/);
  cfg = { ...cfg, asr: undefined };
  assert.deepEqual(await svc.transcribeHook({ target: T, files: [f], kind: 'voice', messageId: 9 }), {}, 'no ASR configured = old behaviour');

  assert.match(await svc.ttsCommand(T), /還沒有可以朗讀/);
  events.emit('turn.finished', { sessionId: 's1', turnId: 'turn_1', status: 'success', terminalStatus: 'completed', output: '很長的回覆……' } as any);
  await tick();
  busy = true;
  assert.match(await svc.ttsCommand(T), /還在執行中/);
  busy = false;
  // Force the MP3 path of the stand-in encoder.
  const { probeEncoders: pe } = await import('../src/voice/encode.ts');
  await pe(async () => ({ stdout: ' A..... libmp3lame\n', stderr: '' }), true);
  assert.equal(await svc.ttsCommand(T), '');
  assert.equal(voiced.length, 1);
  assert.equal(voiced[0].caption, '🔊 語音摘要');
  const speech = apiCalls.filter((c) => c.path === '/v1/audio/speech').at(-1)!;
  assert.equal(JSON.parse(speech.body.toString()).input, '摘要第一句。 摘要第二句。');
  assert.match(await svc.ttsCommand(T), /已經產生過語音/);
  await pe(undefined, true);
  off();
});

// ---------------------------------------------------------------- adopt

function fakeTmux(screens: string[]) {
  const calls: string[][] = [];
  let i = 0;
  const exec = async (args: string[]) => {
    calls.push(args);
    if (args[0] === 'capture-pane') return screens[Math.min(i++, screens.length - 1)];
    if (args[0] === 'display-message') return '%1\n';
    if (args[0] === 'list-panes') return ['work:0.0\t%1\twork\tclaude\t/srv/app\t999999\tmain', 'tgmux-abc:0.0\t%2\ttgmux-abc\tclaude\t/x\t999998\tw', 'misc:1.0\t%3\tmisc\tbash\t/\t999997\tw'].join('\n');
    return '';
  };
  return { exec, calls };
}

test('adopt: pane discovery (tgmux sessions skipped), process tree, screen delta', async () => {
  const t = new Map([
    [10, { ppid: 1, args: '-bash' }],
    [11, { ppid: 10, args: 'node /usr/lib/node_modules/@openai/codex/bin/codex.js' }],
    [12, { ppid: 10, args: '/home/u/.local/bin/claude --resume x' }],
  ]);
  assert.equal(cliUnder(10, new Map([[10, t.get(10)!], [12, t.get(12)!]])), 'claude');
  assert.equal(cliUnder(99, t), undefined);
  const { exec } = fakeTmux(['']);
  const panes = await listPanes(exec);
  assert.deepEqual(panes.map((p) => [p.target, p.cli]), [['work:0.0', 'claude']]);
  assert.equal(screenDelta('a\nb\n> old', 'a\nb\n> old\n> fix it\nDone: 3 files\n────', 'fix it'), 'Done: 3 files');
});

test('AdoptRunner: send-keys line by line, idle by quiet screen, stop never touches the pane', async () => {
  const { exec, calls } = fakeTmux(['prompt> ', 'prompt> ', 'prompt> line1\nworking', 'prompt> line1\nanswer 42', 'prompt> line1\nanswer 42']);
  const got: string[] = [];
  let ended: any;
  const r = new AdoptRunner('work:0.0', { init() {}, text: (s: string) => void got.push(s), tool() {}, turnEnd: (x: any) => void (ended = x), exit() {} } as any, { quietMs: 30, pollMs: 10, tmux: exec });
  await r.start();
  await r.send('line1\nline2');
  const keys = calls.filter((c) => c[0] === 'send-keys').map((c) => c.slice(3).join(' '));
  assert.deepEqual(keys, ['-l -- line1', 'M-Enter', '-l -- line2', 'Enter']);
  for (let i = 0; i < 100 && !ended; i++) await tick(10);
  assert.deepEqual(ended, { ok: true });
  assert.match(got.join('\n'), /answer 42/);
  assert.equal(r.adoptedFrom, 'work:0.0');
  await r.stop();
  const forbidden = calls.filter((c) => ['kill-pane', 'kill-session', 'kill-window', 'resize-pane', 'respawn-pane'].includes(c[0]));
  assert.deepEqual(forbidden, []);
  assert.ok(calls.every((c) => ['capture-pane', 'display-message', 'send-keys'].includes(c[0])));
});

test('adopt history: Claude projects and Codex rollouts, newest first', () => {
  const home = tmp('tgmux-hist-');
  const p = path.join(home, '.claude', 'projects', '-srv-app');
  fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(p, '11111111-2222-3333-4444-555555555555.jsonl'), JSON.stringify({ type: 'user', cwd: '/srv/app', message: { content: 'fix the flaky test' } }) + '\n');
  const items = listHistory('claude', 10, home);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, '11111111-2222-3333-4444-555555555555');
  assert.equal(items[0].cwd, '/srv/app');
});

// ---------------------------------------------------------------- runner wrap, virtual sink, skills, profiles

test('runner wrap: per-agent env / wrapper, trigger env, prompt override, guards, adopted panes', () => {
  assert.deepEqual(applyEnvAndWrapper(['claude', '-p'], { A: '1', 'bad-key': 'x' }, ['nice', '-n', '5']), ['env', 'A=1', 'nice', '-n', '5', 'claude', '-p']);
  const home = tmp();
  fs.mkdirSync(path.join(home, 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(home, 'prompts', 'system.append.md'), 'Be brief.\n');
  const reg = new AdoptRegistry(home);
  reg.set('adopted-1', 'work:0.0', 'claude');
  assert.equal(new AdoptRegistry(home).get('adopted-1'), 'work:0.0', 'persisted');
  let mem = 4096 * 1024 * 1024;
  const w = new RunnerWrap({ home, resources: { maxLiveRunners: 2, minFreeMemoryMB: 1024 }, adoptedPane: (s) => reg.get(s), freeMem: () => mem });
  w.setSessionEnv('s1', { JOB: '7' });
  const seen: any[] = [];
  const inner = (_spec: any, opts: any) => (seen.push(opts), { alive: () => true } as any);
  const f = w.wrap(inner);
  const base = { env: { TGMUX_SESSION: 's1' }, command: ['codex'], systemPrompt: 'BASE' } as any;
  f({ driver: 'tui', command: ['codex'], env: { HTTPS_PROXY: 'http://p' }, wrapper: ['nice'] } as any, base, {} as any);
  assert.deepEqual(seen[0].command, ['env', 'HTTPS_PROXY=http://p', 'JOB=7', 'nice', 'codex']);
  assert.equal(seen[0].env.JOB, '7');
  assert.equal(seen[0].systemPrompt, 'BASE\n\nBe brief.');
  f({ driver: 'tui', command: ['x'] } as any, { ...base, env: { TGMUX_SESSION: 's2' } }, {} as any);
  assert.throws(() => f({ driver: 'tui', command: ['x'] } as any, { ...base, env: { TGMUX_SESSION: 's3' } }, {} as any), /上限/);
  const w2 = new RunnerWrap({ home, resources: { minFreeMemoryMB: 1024 }, adoptedPane: () => undefined, freeMem: () => mem });
  mem = 100 * 1024 * 1024;
  assert.throws(() => w2.wrap(inner)({ driver: 'tui', command: ['x'] } as any, base, {} as any), /記憶體/);
  const ad = w.wrap(inner)({ driver: 'tui', command: ['x'] } as any, { ...base, env: { TGMUX_SESSION: 'adopted-1' } }, {} as any);
  assert.ok(ad instanceof AdoptRunner);
});

test('virtualSink: virtual targets are swallowed; real sends emit outbound.send; NullTransport refuses chats', async () => {
  const tx = new MemTx();
  const sink = virtualSink(tx, () => 'sess');
  const out: any[] = [];
  const off = events.subscribe('outbound.send', (p) => void out.push(p));
  const id = await sink.send({ chatId: VIRTUAL_CHAT, threadId: 5 }, 'secret');
  assert.ok(id > 0);
  await sink.sendFile({ chatId: VIRTUAL_CHAT, threadId: 5 }, '/etc/hosts');
  assert.equal(tx.msgs.length, 0);
  assert.equal(tx.files.length, 0);
  await sink.send({ chatId: -100 }, '<b>hi</b> &amp; bye');
  await tick();
  assert.equal(tx.msgs.length, 1);
  assert.equal(out.at(-1).content, 'hi & bye');
  assert.equal(out.at(-1).sessionId, 'sess');
  off();
  await assert.rejects(new NullTransport().send(), /API-only/);
});

test('skills: install from a directory into the CLI skill dirs, refuse foreign dirs, remove', () => {
  const home = tmp();
  const user = tmp('tgmux-user-');
  const src = tmp('tgmux-sk-');
  fs.writeFileSync(path.join(src, 'SKILL.md'), '---\nname: lint-fix\ndescription: Fix lint\n---\nRun the linter.\n');
  fs.mkdirSync(path.join(src, 'scripts'));
  fs.writeFileSync(path.join(src, 'scripts', 'a.sh'), 'echo');
  fs.symlinkSync('/etc/passwd', path.join(src, 'leak'));
  const m = new SkillManager(home, user);
  const r = m.add(src, { targets: ['claude', 'codex'] });
  assert.equal(r.name, 'lint-fix');
  assert.ok(fs.existsSync(path.join(user, '.codex', 'skills', 'lint-fix', 'scripts', 'a.sh')));
  assert.ok(!fs.existsSync(path.join(user, '.claude', 'skills', 'lint-fix', 'leak')), 'symlinks are not copied');
  fs.mkdirSync(path.join(user, '.agents', 'skills', 'lint-fix'), { recursive: true });
  const m2 = new SkillManager(tmp(), user);
  assert.throws(() => m2.add(src, { targets: ['agents'] }), /already exists/);
  assert.match(m.show('lint-fix'), /Run the linter/);
  assert.equal(m.remove('lint-fix'), true);
  assert.ok(!fs.existsSync(path.join(user, '.claude', 'skills', 'lint-fix')));
});

test('extra TUI profiles: argv per CLI; unknown profile = generic', () => {
  const o: any = { command: ['grok'], agentOptions: { model: 'grok-4', effort: 'high' }, resumeId: 'abc' };
  assert.deepEqual(tuiProfile('grok').argv(o), ['grok', '--no-alt-screen', '-m', 'grok-4', '--reasoning-effort', 'high', '--resume', 'abc']);
  assert.deepEqual(tuiProfile('qwen').argv({ command: ['qwen'], agentOptions: { yolo: true } } as any), ['qwen', '--yolo']);
  assert.deepEqual(tuiProfile('kiro').argv({ command: ['kiro-cli'], agentOptions: {} } as any), ['kiro-cli', 'chat']);
  for (const k of Object.keys(EXTRA_PROFILES)) assert.ok(tuiProfile(k).input);
});

// ---------------------------------------------------------------- Telegram: voice ASR + my_chat_member via the fake Bot API

test('telegram: voice message → transcribe hook → prompt; my_chat_member → chat.bot_added gate → leaveChat', async () => {
  for (const k of ['TGMUX_PROXY', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'HTTP_PROXY', 'http_proxy']) delete process.env[k];
  const calls: { method: string; body: any }[] = [];
  const queue: any[] = [];
  let updateId = 1;
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if ((req.url || '').startsWith('/file/')) return void res.writeHead(200).end(Buffer.alloc(64, 3));
      const m = /^\/bot([^/]+)\/(\w+)/.exec(req.url || '');
      if (!m) return void res.writeHead(404).end();
      const json = body ? JSON.parse(body) : {};
      calls.push({ method: m[2], body: json });
      const reply = (result: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
      switch (m[2]) {
        case 'getMe':
          return reply({ id: 555, is_bot: true, first_name: 'b', username: 'bot555' });
        case 'getUpdates': {
          const q = queue.splice(0);
          return q.length ? reply(q) : setTimeout(() => reply([]), 30);
        }
        case 'getFile':
          return reply({ file_id: json.file_id, file_path: 'voice/file_1.oga', file_size: 64 });
        case 'sendMessage':
          return reply({ message_id: calls.length, date: 0, chat: { id: json.chat_id, type: 'private' }, text: json.text });
        default:
          return reply(true);
      }
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
  process.env.TGMUX_TELEGRAM_API = `http://127.0.0.1:${(fake.address() as any).port}`;
  try {
    const { runTelegram } = await import('../src/tg.ts');
    const inbound: any[] = [];
    const manager: any = { hasSession: () => false, onMessage: async (m: any) => void inbound.push(m), command: async () => undefined, onButton: async () => '', onDraftStopped: async () => {}, localeFor: () => 'zh-TW' };
    const trans: any[] = [];
    const stop = await runTelegram({ allowedUsers: [7], agents: {}, defaultAgent: 'x' } as any, '555:TOKEN', () => manager, {
      bot: { name: 'main', ownIds: () => new Set([555]) },
      transcribe: async (m) => (trans.push(m), { text: '語音的內容' }),
      lifecycle: false,
    });
    const gateOff = events.addGate('chat.bot_added', async (p: any) => ({ allow: p.chatId !== -666, reason: 'not here' }));
    const added: any[] = [];
    const off = events.subscribe('chat.bot_added', (p) => void added.push(p));
    try {
      queue.push({ update_id: updateId++, message: { message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: 7, type: 'private', first_name: 'u' }, from: { id: 7, is_bot: false, first_name: 'u' }, voice: { file_id: 'V1', file_unique_id: 'u1', duration: 2, mime_type: 'audio/ogg' } } });
      for (const chatId of [-555, -666])
        queue.push({ update_id: updateId++, my_chat_member: { chat: { id: chatId, type: 'supergroup', title: 'G' }, from: { id: 7, is_bot: false, first_name: 'u' }, date: 0, old_chat_member: { status: 'left', user: { id: 555, is_bot: true, first_name: 'b' } }, new_chat_member: { status: 'member', user: { id: 555, is_bot: true, first_name: 'b' } } } });
      for (let i = 0; i < 200 && (!inbound.length || added.length < 2 || !calls.some((c) => c.method === 'leaveChat')); i++) await tick(20);
      assert.equal(trans.length, 1);
      assert.equal(trans[0].kind, 'voice');
      assert.match(inbound[0].text, /語音的內容/);
      assert.ok(inbound[0].attachments?.length, 'the audio file is still attached');
      assert.ok(inbound[0].attachments[0].startsWith(process.env.TGMUX_HOME!), 'downloaded under the test home');
      assert.deepEqual(added.map((a) => a.chatId), [-555, -666]);
      const leaves = calls.filter((c) => c.method === 'leaveChat');
      assert.deepEqual(leaves.map((c) => c.body.chat_id), [-666]);
      const getUpdates = calls.find((c) => c.method === 'getUpdates')!;
      assert.ok(getUpdates.body.allowed_updates.includes('my_chat_member'));
    } finally {
      off();
      gateOff();
      await stop();
    }
  } finally {
    delete process.env.TGMUX_TELEGRAM_API;
    fake.closeAllConnections();
    fake.close();
  }
});
