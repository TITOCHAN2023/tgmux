import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, paths, secrets } from '../config.js';
import { EVENT_NAMES, type EventName } from '../events.js';
import { HookEngine } from '../hooks/index.js';
import { callIpc } from '../ipc.js';
import { exportBundle, importBundle, listSnapshots, promptOverride, resetPrompt, rollback, setPrompt, type PromptKind } from '../skills/prompts.js';
import { SKILL_TARGETS, SkillManager, type SkillTarget } from '../skills/index.js';
import { probeEncoders, which } from '../voice/encode.js';
import { asrReady, synthesize, transcribe, ttsReady, type VoiceConfig } from '../voice/engines.js';
import { ApiTokenStore, readHostToken } from './tokens.js';
import { ConnectorStore, connectorView, readCallLogs, type Connector } from './webhook.js';
import { t } from '../i18n/index.js';

/** `tgmux api|session|webhook|hooks|voice|skills|prompt|upgrade` (package C command line). */

function flags(args: string[], bool: string[] = []): { pos: string[]; f: Record<string, string | true> } {
  const pos: string[] = [];
  const f: Record<string, string | true> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (v !== undefined) f[k] = v;
      else if (bool.includes(k) || i + 1 >= args.length || args[i + 1].startsWith('--')) f[k] = true;
      else f[k] = args[++i];
    } else pos.push(a);
  }
  return { pos, f };
}

const s = (v: string | true | undefined) => (typeof v === 'string' ? v : undefined);
const apiDir = () => path.join(paths.home, 'api');

function readStdin(): string {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------- tgmux api token …

export function apiCmd(args: string[]): number {
  const [sub, sub2, ...rest] = args;
  if (sub !== 'token') {
    console.error('usage: tgmux api token add <name> [--bots a,b|*] [--chats -100…,…|*] [--read-only] [--admin] | list | revoke <id>');
    return sub ? 2 : 0;
  }
  const store = new ApiTokenStore(apiDir());
  if (sub2 === 'add' || sub2 === 'create') {
    const { pos, f } = flags(rest, ['read-only', 'admin']);
    const name = pos[0];
    if (!name) return (console.error('tgmux api token add <name> …'), 2);
    const list = (v: string | true | undefined, def: string) => (s(v) ?? def).split(',').map((x) => x.trim()).filter(Boolean);
    const chats = list(f.chats, '*').map((c) => (c === '*' ? '*' : Number(c)));
    if (chats.some((c) => c !== '*' && !Number.isSafeInteger(c))) return (console.error('--chats: numbers or *'), 2);
    const { token, rec } = store.create(name, { bots: list(f.bots, '*'), chats: chats as (number | '*')[], trigger: !f['read-only'], ...(f.admin ? { admin: true } : {}) });
    console.log(`${t('integrations.api.token.created', { token })}\n\nid ${rec.id}  bots=${rec.scope.bots.join(',')}  chats=${rec.scope.chats.join(',')}${rec.scope.trigger ? '' : '  read-only'}${rec.scope.admin ? '  admin' : ''}`);
    console.log(t('integrations.api.token.usage'));
    return 0;
  }
  if (sub2 === 'list' || sub2 === 'ls' || !sub2) {
    for (const t of store.list()) console.log(`${t.id}  ${t.name}  bots=${t.scope.bots.join(',')}  chats=${t.scope.chats.join(',')}${t.scope.trigger ? '' : '  read-only'}${t.scope.admin ? '  admin' : ''}  ${t.revokedAt ? `revoked ${t.revokedAt}` : `created ${t.createdAt}`}`);
    return 0;
  }
  if (sub2 === 'revoke' || sub2 === 'rm') {
    const ok = rest[0] && store.revoke(rest[0]);
    console.log(ok ? `revoked ${rest[0]}` : 'no such active token');
    return ok ? 0 : 1;
  }
  console.error('usage: tgmux api token add|list|revoke');
  return 2;
}

// ---------------------------------------------------------------- tgmux session … (headless)

const SESSION_USAGE = `tgmux session — headless sessions (no chat), driven from scripts / CI

  tgmux session start [--bot B] [--agent A] [--working-dir DIR] [--model M] [--reasoning-effort E]
                      [--name TITLE] [--prompt T | --prompt-file F | stdin] [--timeout SEC] [--no-wait] [--json]
  tgmux session send <id> [--prompt T | --prompt-file F | stdin] [--wait] [--timeout SEC] [--json]
  tgmux session wait <id> [--trigger-id T] [--timeout SEC] [--json]
  tgmux session result <id> [--trigger-id T] [--json]
  tgmux session list [--bot B] [--json]
  tgmux session close <id>
  tgmux session bind <id> --chat-id <chatId> [--thread-id N | --topic] [--title T] [--replay latest|none]
  tgmux session publish <id> --chat-id <chatId> [--topic] [--name T] [--summary-prompt T | --summary-prompt-file F]

Exit codes: 0 completed (result: also running), 1 failed / interrupted / not found / timeout, 2 usage.`;

const defaultSummary = () => t('integrations.api.session.defaultSummary');

async function hostCall(req: Record<string, unknown>, timeoutMs = 60_000): Promise<any> {
  const host = readHostToken(paths.run);
  if (!host) throw new Error('tgmux daemon is not running (no host credential under run/)');
  return callIpc(paths.sock, { op: 'api', host, ...req } as any, timeoutMs);
}

function promptOf(f: Record<string, string | true>): string {
  const pf = s(f['prompt-file']);
  if (typeof f.prompt === 'string') return f.prompt;
  if (pf && pf !== '-') return fs.readFileSync(pf, 'utf8');
  return readStdin();
}

function printResult(r: any, json: boolean, sessionId?: string): number {
  const done = r.state === 'completed';
  if (json) console.log(JSON.stringify({ ok: done, sessionId: sessionId ?? r.target?.sessionId, triggerId: r.triggerId, state: r.state, ...(r.output ? { output: r.output } : {}), ...(r.timedOut ? { timedOut: true } : {}), ...(r.error ? { error: r.error, errorCode: r.errorCode } : {}), raw: r }, null, 2));
  else if (done) console.log(r.output?.content ?? '');
  else console.log(r.state ?? r.error ?? 'unknown');
  return done ? 0 : 1;
}

export async function sessionCmd(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const { pos, f } = flags(rest, ['json', 'wait', 'no-wait', 'topic']);
  const json = !!f.json;
  const timeoutMs = (Number(s(f.timeout)) || 300) * 1000;
  if (!(timeoutMs >= 1000 && timeoutMs <= 86_400_000)) return (console.error('--timeout: 1–86400 seconds'), 2);
  try {
    switch (sub) {
      case 'start': {
        const prompt = promptOf(f);
        if (!prompt.trim()) return (console.error('empty prompt (--prompt, --prompt-file or stdin)'), 2);
        const body = {
          source: { type: 'headless' },
          target: { kind: 'turn', ...(s(f.bot) ? { botId: s(f.bot) } : {}) },
          instruction: prompt,
          presentation: { title: s(f.name) ?? prompt.trim().split('\n')[0].slice(0, 50) },
          options: { asyncReturnSessionId: true, ...(s(f.agent) ? { agent: s(f.agent) } : {}), ...(s(f['working-dir']) ?? s(f.cwd) ? { workingDir: path.resolve(s(f['working-dir']) ?? s(f.cwd)!) } : {}), ...(s(f.model) ? { model: s(f.model) } : {}), ...(s(f['reasoning-effort']) ? { reasoningEffort: s(f['reasoning-effort']) } : {}) },
        };
        const r = await hostCall({ action: 'trigger', body });
        if (!r.ok) return (console.error(r.error ?? JSON.stringify(r)), 1);
        const sid = r.target.sessionId;
        if (f['no-wait']) {
          if (json) console.log(JSON.stringify({ ok: true, sessionId: sid, triggerId: r.triggerId, state: 'running', raw: r }, null, 2));
          else console.log(sid);
          return 0;
        }
        const w = await hostCall({ action: 'wait', sessionId: sid, triggerId: r.triggerId, timeoutMs }, timeoutMs + 10_000);
        if (!json) console.log(sid);
        return printResult(w, json, sid);
      }
      case 'send': {
        const sid = pos[0];
        if (!sid) return (console.error('tgmux session send <id> …'), 2);
        const prompt = promptOf(f);
        if (!prompt.trim()) return (console.error('empty prompt'), 2);
        const r = await hostCall({ action: 'trigger', body: { source: { type: 'headless' }, target: { kind: 'turn', sessionId: sid }, instruction: prompt, options: { asyncReturnSessionId: true } } });
        if (!r.ok) return (console.error(r.error ?? JSON.stringify(r)), 1);
        if (!f.wait) {
          console.log(json ? JSON.stringify({ ok: true, sessionId: r.target.sessionId, triggerId: r.triggerId, state: 'running' }, null, 2) : r.triggerId);
          return 0;
        }
        const w = await hostCall({ action: 'wait', sessionId: r.target.sessionId, triggerId: r.triggerId, timeoutMs }, timeoutMs + 10_000);
        return printResult(w, json, r.target.sessionId);
      }
      case 'wait':
      case 'result': {
        const sid = pos[0];
        if (!sid) return (console.error(`tgmux session ${sub} <id>`), 2);
        const full = sid.length === 36 ? sid : (await hostCall({ action: 'session', sessionId: sid }).catch(() => undefined))?.session?.id ?? sid;
        const r = sub === 'wait' ? await hostCall({ action: 'wait', sessionId: full, triggerId: s(f['trigger-id']), timeoutMs }, timeoutMs + 10_000) : await hostCall({ action: 'result', sessionId: full, triggerId: s(f['trigger-id']) });
        const code = printResult(r, json, full);
        return sub === 'result' && r.state === 'running' ? 0 : code;
      }
      case 'list':
      case 'ls': {
        const r = await hostCall({ action: 'list', bot: s(f.bot) });
        if (json) console.log(JSON.stringify(r, null, 2));
        else for (const x of r.sessions ?? []) console.log(`${x.sessionId}  ${x.busy ? 'busy' : 'idle'}  ${x.last ?? '-'}  ${x.agent}  ${x.title ?? ''}`);
        return r.ok === false ? 1 : 0;
      }
      case 'close': {
        const r = await hostCall({ action: 'close', sessionId: pos[0] });
        console.log(r.ok ? `closed ${pos[0]}` : r.error);
        return r.ok ? 0 : 1;
      }
      case 'bind':
      case 'publish': {
        const sid = pos[0];
        const chatId = Number(s(f['chat-id']) ?? s(f.chat));
        if (!sid || !Number.isSafeInteger(chatId)) return (console.error(`tgmux session ${sub} <id> --chat-id <chatId> …`), 2);
        const summary = sub === 'publish' ? (s(f['summary-prompt-file']) ? fs.readFileSync(s(f['summary-prompt-file'])!, 'utf8') : (s(f['summary-prompt']) ?? defaultSummary())) : undefined;
        const threadId = s(f['thread-id']) ? Number(s(f['thread-id'])) : undefined;
        const r = await hostCall({ action: 'bind', sessionId: sid, bind: { chatId, threadId, topic: !!f.topic || (sub === 'publish' && !threadId && !!s(f.name)), title: s(f.title) ?? s(f.name), replay: s(f.replay) === 'none' ? 'none' : 'latest', ...(summary !== undefined ? { summary } : {}) } });
        if (json) console.log(JSON.stringify(r, null, 2));
        else console.log(r.ok ? `${r.chatId}${r.threadId ? ` (topic ${r.threadId})` : ''}` : r.error);
        return r.ok ? 0 : 1;
      }
      default:
        console.log(SESSION_USAGE);
        return sub ? 2 : 0;
    }
  } catch (e: any) {
    console.error(e?.message || e);
    return 1;
  }
}

// ---------------------------------------------------------------- tgmux webhook …

const WEBHOOK_USAGE = `tgmux webhook — inbound webhook connectors (served by the dashboard at /webhook/<id>/<token>)

  tgmux webhook add <name> (--chat-id <id> [--thread-id N] | --request [--allow-chats a,b] | --new-topic --chat-id <id> [--dedup-path alert.id] [--topic-name TPL])
                    [--bot B] [--hmac] [--instruction T | --instruction-file F] [--topic-message T | --no-topic-message]
                    [--trust-payload] [--rate 30/60] [--agent A]
  tgmux webhook list
  tgmux webhook rm <id>
  tgmux webhook rotate <id>          new token / HMAC key (shown once)
  tgmux webhook enable|disable <id>
  tgmux webhook logs [<id>] [--failed] [--since 24h|7d|30d] [-n N] [--json]`;

export function webhookCmd(args: string[]): number {
  const [sub, ...rest] = args;
  const store = new ConnectorStore(apiDir());
  const setSecret = (n: string, v: string) => secrets().set(n, v);
  const { pos, f } = flags(rest, ['request', 'new-topic', 'hmac', 'trust-payload', 'no-topic-message', 'failed', 'json']);
  try {
    switch (sub) {
      case 'add': {
        const name = pos[0];
        if (!name) return (console.error(WEBHOOK_USAGE), 2);
        const mode: Connector['delivery']['mode'] = f.request ? 'request' : f['new-topic'] ? 'new_topic' : 'fixed';
        const num = (v: string | true | undefined) => (s(v) !== undefined ? Number(s(v)) : undefined);
        const [rmax, rwin] = (s(f.rate) ?? '').split('/').map(Number);
        const { connector, secret } = store.create(
          {
            name,
            bot: s(f.bot),
            verify: { mode: f.hmac ? 'hmac' : 'token' },
            delivery: { mode, chatId: num(f['chat-id']), threadId: num(f['thread-id']), allowChats: s(f['allow-chats'])?.split(',').map(Number), dedupKeyPath: s(f['dedup-path']), topicName: s(f['topic-name']) },
            instruction: s(f['instruction-file']) ? fs.readFileSync(s(f['instruction-file'])!, 'utf8').trim() : s(f.instruction),
            ...(f['no-topic-message'] ? { topicMessage: null } : s(f['topic-message']) ? { topicMessage: s(f['topic-message']) } : {}),
            ...(f['trust-payload'] ? { trustPayload: true } : {}),
            ...(rmax && rwin ? { rateLimit: { maxRequests: rmax, windowSeconds: rwin } } : {}),
            ...(s(f.agent) ? { agent: s(f.agent) } : {}),
          },
          setSecret,
        );
        console.log(t('integrations.api.webhook.created', { id: connector.id, name: connector.name }));
        if (connector.verify.mode === 'token') console.log(t('integrations.api.webhook.tokenUrl', { id: connector.id, secret }));
        else console.log(t('integrations.api.webhook.hmac', { id: connector.id, secret }));
        return 0;
      }
      case 'list':
      case 'ls':
      case undefined: {
        for (const c of store.list()) {
          const v = connectorView(c) as any;
          console.log(`${c.id}  ${c.enabled ? 'on ' : 'off'}  ${c.verify.mode}  ${c.delivery.mode}${c.delivery.chatId !== undefined ? ` chat=${c.delivery.chatId}` : ''}  ${c.name}${c.trustPayload ? '  [trust-payload]' : ''}  ${v.url}`);
        }
        return 0;
      }
      case 'rm':
      case 'remove':
        return store.remove(pos[0]) ? (console.log(`removed ${pos[0]}`), 0) : (console.error('no such connector'), 1);
      case 'rotate': {
        const { connector, secret } = store.update(pos[0], { rotateSecret: true }, setSecret);
        console.log(connector.verify.mode === 'token' ? t('integrations.api.webhook.newUrl', { id: connector.id, secret }) : t('integrations.api.webhook.newHmac', { secret }));
        return 0;
      }
      case 'enable':
      case 'disable':
        store.update(pos[0], { enabled: sub === 'enable' }, setSecret);
        console.log(`${pos[0]} ${sub}d`);
        return 0;
      case 'logs': {
        const since = s(f.since) === '7d' ? Date.now() - 7 * 864e5 : s(f.since) === '30d' ? Date.now() - 30 * 864e5 : s(f.since) === '24h' ? Date.now() - 864e5 : undefined;
        const r = readCallLogs(path.join(apiDir(), 'webhook-logs'), { id: pos[0], ok: f.failed ? false : undefined, since, limit: Number(s(f.n)) || 50 });
        if (f.json) console.log(JSON.stringify(r, null, 2));
        else {
          console.log(t('integrations.api.webhook.stats', { total: r.stats.total, ok: r.stats.ok, p95: r.stats.p95Ms !== undefined ? t('integrations.api.webhook.p95', { ms: r.stats.p95Ms }) : '' }));
          for (const l of r.logs) console.log(`${l.at}  ${l.connectorId}  ${l.status}  ${l.ms}ms  ${l.errorCode ?? ''}  ${l.triggerId ?? ''}`);
        }
        return 0;
      }
      default:
        console.log(WEBHOOK_USAGE);
        return 2;
    }
  } catch (e: any) {
    console.error(e?.message || e);
    return 1;
  }
}

// ---------------------------------------------------------------- tgmux hooks …

export async function hooksCmd(args: string[]): Promise<number> {
  const [sub, ev] = args;
  const cfg = (() => {
    try {
      return loadConfig() as any;
    } catch {
      return {};
    }
  })();
  const engine = new HookEngine({ file: path.join(paths.home, 'hooks.json'), inline: cfg.hooks });
  const hooks = engine.reload();
  if (sub === 'test') {
    const name = ev as EventName;
    if (!EVENT_NAMES.includes(name)) return (console.error(`event: ${EVENT_NAMES.join(' | ')}`), 2);
    const payload = { event: name, emittedAt: new Date().toISOString(), test: true, bot: 'main', chatId: -100, sessionId: '00000000-0000-0000-0000-000000000000', content: 'hook test' };
    let n = 0;
    for (const h of hooks.filter((x) => x.spec.event === name)) {
      n++;
      const r = await engine.run(h, JSON.stringify(payload), name);
      console.log(`${h.sync ? 'sync ' : 'async'} ${h.kind === 'http' ? h.spec.url : h.argv.join(' ')} → ${r.spawnError ?? (r.timedOut ? 'timeout' : `exit ${r.code}`)} (${r.ms} ms)${r.stdout.trim() ? `\n  stdout: ${r.stdout.trim().slice(0, 300)}` : ''}${r.stderr.trim() ? `\n  stderr: ${r.stderr.trim().slice(0, 300)}` : ''}`);
    }
    if (!n) console.log(t('integrations.api.hooks.none', { name }));
    return 0;
  }
  if (sub && sub !== 'list') {
    console.error('usage: tgmux hooks list | tgmux hooks test <event>');
    return 2;
  }
  console.log(`events: ${EVENT_NAMES.join(', ')}`);
  for (const h of hooks) console.log(`${h.id}  ${h.spec.event}  ${h.spec.enabled === false ? 'off  ' : ''}${h.sync ? `sync(onError=${h.spec.onError ?? 'allow'})` : 'async'}  ${h.timeoutMs}ms  ${h.kind === 'http' ? h.spec.url : h.argv.join(' ')}`);
  if (!hooks.length) console.log(t('integrations.api.hooks.empty', { file: path.join(paths.home, 'hooks.json') }));
  return 0;
}

// ---------------------------------------------------------------- tgmux voice …

const VOICE_USAGE = `tgmux voice — speech to text (voice messages) and /tts voice summaries

  tgmux voice status
  tgmux voice tts --engine openai --base-url URL [--model tts-1] [--voice alloy] [--rate 1] [--key-stdin]
  tgmux voice tts --engine edge-tts|espeak [--voice V] | --engine piper --model FILE.onnx | --engine command --command 'cmd {text} {out}'
  tgmux voice asr --engine openai --base-url URL --model whisper-1 [--language zh] [--key-stdin]
  tgmux voice asr --engine whisper-cpp --model ggml-base.bin [--bin whisper-cli] | --engine command --command 'cmd {wav}'
  tgmux voice disable [asr]
  tgmux voice test-tts "text" --out FILE   |   tgmux voice test-asr FILE
Keys are kept in the encrypted secret store (voice-tts-key / voice-asr-key). Restart the daemon after changes.`;

function writeConfigKey(key: string, value: unknown): void {
  const raw = fs.existsSync(paths.config) ? JSON.parse(fs.readFileSync(paths.config, 'utf8')) : {};
  if (value === undefined) delete raw[key];
  else raw[key] = value;
  const tmp = `${paths.config}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, paths.config);
}

export async function voiceCmd(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const { pos, f } = flags(rest, ['key-stdin']);
  const cfg = (() => {
    try {
      return (loadConfig() as any).voice as VoiceConfig | undefined;
    } catch {
      return undefined;
    }
  })();
  const secret = (n: string) => {
    try {
      return secrets().get(n);
    } catch {
      return undefined;
    }
  };
  const cmdArgv = (v: string | undefined) => (v ? v.split(/\s+/).filter(Boolean) : undefined);
  try {
    switch (sub) {
      case 'status':
      case undefined: {
        const caps = await probeEncoders();
        const line = (name: string, value: string) => console.log(t('integrations.api.voice.line', { name, value }));
        const nf = t('integrations.api.voice.notFound');
        const isSet = (k: string) => t(secret(k) ? 'integrations.api.voice.set' : 'integrations.api.voice.unset');
        line('TTS', ttsReady(cfg) ?? t('integrations.api.voice.ttsReady', { engine: cfg!.engine }));
        line('ASR', asrReady(cfg?.asr) ?? `${cfg!.asr!.engine ?? 'openai'}`);
        line(
          'ffmpeg',
          `${caps.ffmpeg ?? nf}${caps.ffmpeg ? t('integrations.api.voice.ffmpegDetail', { opus: caps.opus ?? t('integrations.api.voice.noOpus'), mp3: t(caps.mp3 ? 'integrations.api.voice.yes' : 'integrations.api.voice.no') }) : ''}`,
        );
        line('opusenc', caps.opusenc ?? nf);
        for (const b of ['edge-tts', 'piper', 'espeak-ng', 'whisper-cli']) line(b, which(b) ?? nf);
        console.log(t('integrations.api.voice.keys', { tts: isSet('voice-tts-key'), asr: isSet('voice-asr-key') }));
        return 0;
      }
      case 'tts': {
        const engine = s(f.engine) as VoiceConfig['engine'];
        if (!engine) return (console.log(VOICE_USAGE), 2);
        const next: VoiceConfig = { ...(cfg?.asr ? { asr: cfg.asr } : {}), engine, ...(s(f.voice) ? { speaker: s(f.voice) } : {}), ...(s(f.rate) ? { rate: Number(s(f.rate)) } : {}) };
        if (engine === 'openai') next.openai = { baseUrl: s(f['base-url']) ?? '', model: s(f.model) ?? 'tts-1' };
        if (engine === 'piper') next.piper = { model: s(f.model) ?? '', ...(s(f.bin) ? { bin: s(f.bin) } : {}) };
        if (engine === 'command') next.command = cmdArgv(s(f.command));
        if (f['key-stdin']) secrets().set('voice-tts-key', readStdin().trim());
        writeConfigKey('voice', next);
        console.log(t('integrations.api.voice.ttsWritten', { engine, status: ttsReady(next) ?? t('integrations.api.voice.ready') }));
        return 0;
      }
      case 'asr': {
        if (pos[0] === 'disable') {
          writeConfigKey('voice', cfg ? { ...cfg, asr: undefined } : undefined);
          console.log(t('integrations.api.voice.asrDisabled'));
          return 0;
        }
        const engine = (s(f.engine) ?? 'openai') as NonNullable<VoiceConfig['asr']>['engine'];
        const asr: NonNullable<VoiceConfig['asr']> = { enabled: true, engine, ...(s(f.language) ? { language: s(f.language) } : {}) };
        if (engine === 'openai') Object.assign(asr, { baseUrl: s(f['base-url']), model: s(f.model) ?? 'whisper-1' });
        if (engine === 'whisper-cpp') asr.whisperCpp = { model: s(f.model) ?? '', ...(s(f.bin) ? { bin: s(f.bin) } : {}) };
        if (engine === 'command') asr.command = cmdArgv(s(f.command));
        if (f['key-stdin']) secrets().set('voice-asr-key', readStdin().trim());
        writeConfigKey('voice', { ...(cfg ?? {}), asr });
        console.log(t('integrations.api.voice.asrWritten', { engine, status: asrReady(asr) ?? t('integrations.api.voice.ready') }));
        return 0;
      }
      case 'disable':
        if (pos[0] === 'asr') writeConfigKey('voice', cfg ? { ...cfg, asr: undefined } : undefined);
        else writeConfigKey('voice', undefined);
        console.log(t(pos[0] === 'asr' ? 'integrations.api.voice.asrDisabled' : 'integrations.api.voice.removed'));
        return 0;
      case 'test-tts': {
        const out = s(f.out);
        if (!pos[0] || !out || !cfg) return (console.error(t('integrations.api.voice.testTtsUsage')), 2);
        const dir = fs.mkdtempSync(path.join(paths.run, 'tts-'));
        const audio = await synthesize(pos[0], cfg, dir, { secret });
        const { toVoiceFile } = await import('../voice/encode.js');
        const v = await toVoiceFile(audio, path.join(dir, 'voice'));
        fs.copyFileSync(v.file, out);
        fs.rmSync(dir, { recursive: true, force: true });
        console.log(`wrote ${out} (${v.format})`);
        return 0;
      }
      case 'test-asr': {
        if (!pos[0] || !cfg?.asr) return (console.error(t('integrations.api.voice.testAsrUsage')), 2);
        console.log(await transcribe(pos[0], cfg.asr, { secret }));
        return 0;
      }
      default:
        console.log(VOICE_USAGE);
        return 2;
    }
  } catch (e: any) {
    console.error(e?.message || e);
    return 1;
  }
}

// ---------------------------------------------------------------- tgmux skills … / tgmux prompt …

export function skillsCmd(args: string[]): number {
  const [sub, ...rest] = args;
  const { pos, f } = flags(rest, ['force', 'json']);
  const m = new SkillManager(paths.home);
  try {
    switch (sub) {
      case 'add':
      case 'install': {
        if (!pos[0]) return (console.error('tgmux skills add <dir | git URL[#subdir]> [--agent claude,codex,agents|all] [--name N] [--force]'), 2);
        const a = s(f.agent);
        const targets = (a === 'all' ? [...SKILL_TARGETS] : (a ?? 'claude').split(',')) as SkillTarget[];
        if (targets.some((t) => !SKILL_TARGETS.includes(t))) return (console.error(`--agent: ${SKILL_TARGETS.join(', ')} or all`), 2);
        const r = m.add(pos[0], { targets, name: s(f.name), force: !!f.force });
        console.log(`installed ${r.name} → ${r.targets.join(', ')}`);
        return 0;
      }
      case 'update': {
        const r = m.update(pos[0]);
        console.log(`updated ${r.name}`);
        return 0;
      }
      case 'rm':
      case 'remove':
        return m.remove(pos[0]) ? (console.log(`removed ${pos[0]}`), 0) : (console.error('not installed by tgmux'), 1);
      case 'show':
        console.log(m.show(pos[0]));
        return 0;
      case 'list':
      case 'ls':
      case undefined:
        if (f.json) console.log(JSON.stringify(m.list(), null, 2));
        else for (const r of m.list()) console.log(`${r.name}\t${r.targets.join(',')}\t${r.source}`);
        return 0;
      default:
        console.error('usage: tgmux skills add|list|update|rm|show');
        return 2;
    }
  } catch (e: any) {
    console.error(e?.message || e);
    return 1;
  }
}

export function promptCmd(args: string[]): number {
  const [sub, a1] = args;
  const kind: PromptKind = args.includes('--append') ? 'system.append' : 'system';
  try {
    switch (sub) {
      case 'show':
      case undefined: {
        const o = promptOverride(paths.home, '(built-in tgmux prompt)');
        console.log(o ?? '(built-in tgmux prompt; no override)');
        return 0;
      }
      case 'set': {
        if (!a1) return (console.error('tgmux prompt set <file | -> [--append]'), 2);
        const text = a1 === '-' ? readStdin() : fs.readFileSync(a1, 'utf8');
        const r = setPrompt(paths.home, kind, text);
        console.log(`wrote ${r.file} (snapshot ${r.snapshot}); new CLI launches use it`);
        return 0;
      }
      case 'reset':
        console.log(resetPrompt(paths.home, kind) ? `removed the ${kind} override (snapshot kept)` : 'no override');
        return 0;
      case 'history':
        for (const h of listSnapshots(paths.home)) console.log(`${h.id}  ${new Date(h.at).toISOString()}  ${h.by ?? ''}  ${h.note ?? ''}`);
        return 0;
      case 'rollback':
        if (!a1) return (console.error('tgmux prompt rollback <snapshot id>'), 2);
        rollback(paths.home, a1, 'cli');
        console.log(`restored snapshot ${a1}`);
        return 0;
      case 'export':
        console.log(JSON.stringify(exportBundle(paths.home), null, 2));
        return 0;
      case 'import':
        importBundle(paths.home, JSON.parse(a1 && a1 !== '-' ? fs.readFileSync(a1, 'utf8') : readStdin()), 'cli');
        console.log('imported (previous state kept as a snapshot)');
        return 0;
      default:
        console.error('usage: tgmux prompt show | set <file|-> [--append] | reset [--append] | history | rollback <id> | export | import <file|->');
        return 2;
    }
  } catch (e: any) {
    console.error(e?.message || e);
    return 1;
  }
}

// ---------------------------------------------------------------- tgmux upgrade

export function upgradeCmd(args: string[], root: string): number {
  const { f } = flags(args, ['check', 'dry-run']);
  const git = fs.existsSync(path.join(root, '.git'));
  const plan: string[][] = git
    ? [['git', '-C', root, 'pull', '--ff-only'], ['npm', '--prefix', root, 'ci'], ['npm', '--prefix', root, 'run', 'build']]
    : [['npm', 'install', '-g', 'tgmux@latest']];
  if (f.check) {
    try {
      if (git) {
        execFileSync('git', ['-C', root, 'fetch', '--quiet'], { stdio: 'ignore', timeout: 60_000 });
        const behind = execFileSync('git', ['-C', root, 'rev-list', '--count', 'HEAD..@{u}'], { encoding: 'utf8' }).trim();
        console.log(Number(behind) ? t('integrations.api.upgrade.behind', { n: Number(behind) }) : t('integrations.api.upgrade.upToDate'));
      } else {
        const cur = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
        const latest = execFileSync('npm', ['view', 'tgmux', 'version'], { encoding: 'utf8', timeout: 60_000 }).trim();
        console.log(latest && latest !== cur ? t('integrations.api.upgrade.newer', { cur, latest }) : t('integrations.api.upgrade.upToDateVersion', { cur }));
      }
      return 0;
    } catch (e: any) {
      console.error(t('integrations.api.upgrade.checkFailed', { error: e?.message || e }));
      return 1;
    }
  }
  if (f['dry-run']) {
    for (const c of plan) console.log(c.join(' '));
    console.log('then: tgmux restart');
    return 0;
  }
  for (const c of plan) {
    console.log(`$ ${c.join(' ')}`);
    const r = spawnSync(c[0], c.slice(1), { stdio: 'inherit' });
    if (r.status !== 0) return (console.error(`failed: ${c.join(' ')}`), 1);
  }
  console.log(t('integrations.api.upgrade.done'));
  return 0;
}
