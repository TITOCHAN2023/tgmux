import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execTool, toWav16k, which, type Exec } from './encode.js';

/**
 * Pluggable speech engines.
 *   ASR: openai (any OpenAI-compatible /audio/transcriptions: OpenAI, whisper.cpp server,
 *        faster-whisper…), whisper-cpp (local binary), command (template; stdout = text).
 *   TTS: openai (/audio/speech), edge-tts, piper, espeak (local binaries), command (template).
 * API keys come from the encrypted secret store (names in the config), never from config.json.
 */

export interface AsrConfig {
  enabled?: boolean;
  engine?: 'openai' | 'whisper-cpp' | 'command';
  baseUrl?: string;
  model?: string;
  /** Secret-store name of the API key (default "voice-asr-key"; optional for keyless servers). */
  apiKeySecret?: string;
  language?: string;
  timeoutMs?: number;
  whisperCpp?: { bin?: string; model: string };
  /** argv template: {file} (the original), {wav} (16 kHz WAV), {lang}. */
  command?: string[];
}

export interface TtsConfig {
  engine?: 'openai' | 'edge-tts' | 'piper' | 'espeak' | 'command';
  speaker?: string;
  rate?: number;
  openai?: { baseUrl: string; model?: string; apiKeySecret?: string };
  piper?: { model: string; bin?: string };
  /** argv template: {text}, {out} (write audio here; any format ffmpeg reads), {voice}. */
  command?: string[];
  timeoutMs?: number;
}

export type VoiceConfig = TtsConfig & { asr?: AsrConfig };

export interface EngineDeps {
  secret: (name: string) => string | undefined;
  exec?: Exec;
  fetch?: typeof fetch;
  tmpDir?: string;
}

function fill(tpl: string[], vars: Record<string, string>): string[] {
  return tpl.map((a) => a.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m)));
}

function trimUrl(u: string): string {
  return u.replace(/\/+$/, '');
}

async function withTimeout<T>(p: (signal: AbortSignal) => Promise<T>, ms: number, what: string): Promise<T> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    return await p(ac.signal);
  } catch (e: any) {
    if (ac.signal.aborted) throw new Error(`${what} 逾時（${Math.round(ms / 1000)} 秒）`);
    throw e;
  } finally {
    clearTimeout(t);
  }
}

export function asrReady(c: AsrConfig | undefined): string | undefined {
  if (!c?.enabled) return '未設定語音識別（tgmux voice asr …）';
  const e = c.engine ?? 'openai';
  if (e === 'openai' && (!c.baseUrl || !c.model)) return 'voice.asr 需要 baseUrl 與 model';
  if (e === 'whisper-cpp' && !c.whisperCpp?.model) return 'voice.asr.whisperCpp.model 未設定';
  if (e === 'command' && !c.command?.length) return 'voice.asr.command 未設定';
  return undefined;
}

export async function transcribe(file: string, c: AsrConfig, d: EngineDeps): Promise<string> {
  const bad = asrReady(c);
  if (bad) throw new Error(bad);
  const exec = d.exec ?? execTool;
  const timeoutMs = c.timeoutMs ?? 120_000;
  const tmp = fs.mkdtempSync(path.join(d.tmpDir ?? os.tmpdir(), 'tgmux-asr-'));
  try {
    const engine = c.engine ?? 'openai';
    if (engine === 'openai') {
      const key = d.secret(c.apiKeySecret ?? 'voice-asr-key');
      const form = new FormData();
      form.append('file', new Blob([fs.readFileSync(file)]), path.basename(file));
      form.append('model', c.model!);
      if (c.language) form.append('language', c.language);
      form.append('response_format', 'json');
      const f = d.fetch ?? fetch;
      const res = await withTimeout((signal) => f(`${trimUrl(c.baseUrl!)}/audio/transcriptions`, { method: 'POST', body: form, headers: key ? { authorization: `Bearer ${key}` } : {}, signal, redirect: 'error' }), timeoutMs, '語音識別');
      const body = await res.text();
      if (!res.ok) throw new Error(`語音識別服務回應 HTTP ${res.status}：${body.slice(0, 200)}`);
      try {
        return String(JSON.parse(body).text ?? '').trim();
      } catch {
        return body.trim();
      }
    }
    const wav = path.join(tmp, 'in.wav');
    if (engine === 'whisper-cpp') {
      const bin = c.whisperCpp?.bin ?? which('whisper-cli') ?? which('whisper-cpp') ?? which('whisper');
      if (!bin) throw new Error('找不到 whisper.cpp（whisper-cli）');
      await toWav16k(file, wav, exec);
      const r = await exec(bin, ['-m', c.whisperCpp!.model, '-f', wav, '-nt', '-np', ...(c.language ? ['-l', c.language] : [])], { timeoutMs });
      return r.stdout.replace(/\s+/g, ' ').trim();
    }
    const needsWav = c.command!.some((a) => a.includes('{wav}'));
    if (needsWav) await toWav16k(file, wav, exec);
    const argv = fill(c.command!, { file, wav, lang: c.language ?? '' });
    const r = await exec(argv[0], argv.slice(1), { timeoutMs });
    return r.stdout.trim();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function ttsReady(c: TtsConfig | undefined): string | undefined {
  if (!c?.engine) return '未設定語音引擎（tgmux voice tts …）';
  if (c.engine === 'openai' && !c.openai?.baseUrl) return 'voice.openai.baseUrl 未設定';
  if (c.engine === 'piper' && !c.piper?.model) return 'voice.piper.model 未設定';
  if (c.engine === 'command' && !c.command?.length) return 'voice.command 未設定';
  if (c.engine === 'edge-tts' && !which('edge-tts')) return '找不到 edge-tts（pip install edge-tts）';
  if (c.engine === 'espeak' && !which('espeak-ng') && !which('espeak')) return '找不到 espeak-ng';
  if (c.engine === 'piper' && !which(c.piper!.bin ?? 'piper')) return '找不到 piper';
  return undefined;
}

/** Synthesize `text` into an audio file under `dir`; returns its path (format depends on the engine). */
export async function synthesize(text: string, c: TtsConfig, dir: string, d: EngineDeps): Promise<string> {
  const bad = ttsReady(c);
  if (bad) throw new Error(bad);
  const exec = d.exec ?? execTool;
  const timeoutMs = c.timeoutMs ?? 60_000;
  const rate = c.rate ?? 1;
  switch (c.engine) {
    case 'openai': {
      const o = c.openai!;
      const key = d.secret(o.apiKeySecret ?? 'voice-tts-key');
      const f = d.fetch ?? fetch;
      const res = await withTimeout(
        (signal) =>
          f(`${trimUrl(o.baseUrl)}/audio/speech`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
            body: JSON.stringify({ model: o.model ?? 'tts-1', input: text, voice: c.speaker ?? 'alloy', speed: Math.min(4, Math.max(0.25, rate)), response_format: 'mp3' }),
            signal,
            redirect: 'error',
          }),
        timeoutMs,
        '語音合成',
      );
      if (!res.ok) throw new Error(`語音合成服務回應 HTTP ${res.status}：${(await res.text()).slice(0, 200)}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 64 || buf.length > 25 * 1024 * 1024) throw new Error(`語音合成回傳的資料大小不對（${buf.length} bytes）`);
      const out = path.join(dir, 'tts.mp3');
      fs.writeFileSync(out, buf, { mode: 0o600 });
      return out;
    }
    case 'edge-tts': {
      const out = path.join(dir, 'tts.mp3');
      const pct = Math.round((Math.min(2, Math.max(0.5, rate)) - 1) * 100);
      await exec(which('edge-tts')!, ['--voice', c.speaker ?? 'zh-TW-HsiaoChenNeural', `--rate=${pct >= 0 ? '+' : ''}${pct}%`, '--text', text, '--write-media', out], { timeoutMs });
      return out;
    }
    case 'piper': {
      const out = path.join(dir, 'tts.wav');
      await exec(which(c.piper!.bin ?? 'piper')!, ['--model', c.piper!.model, '--output_file', out, ...(rate !== 1 ? ['--length_scale', String(1 / rate)] : [])], { input: text, timeoutMs });
      return out;
    }
    case 'espeak': {
      const out = path.join(dir, 'tts.wav');
      await exec(which('espeak-ng') ?? which('espeak')!, ['-v', c.speaker ?? 'cmn', '-s', String(Math.round(175 * rate)), '-w', out, text], { timeoutMs });
      return out;
    }
    default: {
      const out = path.join(dir, 'tts.audio');
      const argv = fill(c.command!, { text, out, voice: c.speaker ?? '' });
      await exec(argv[0], argv.slice(1), { timeoutMs });
      if (!fs.existsSync(out)) throw new Error('TTS 指令沒有寫出 {out}');
      return out;
    }
  }
}

/** Speakable text: no code blocks, URLs, paths, markup; at most `n` sentences. */
export function speakable(text: string, n = 5): string {
  const t = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/(?:^|\s)(?:~|\.{1,2})?\/[\w./-]+/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[*_#>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const parts = t.match(/[^。！？!?.]+[。！？!?.]?/g) ?? [];
  return parts.map((s) => s.trim()).filter(Boolean).slice(0, n).join(' ');
}

export function summaryPrompt(text: string): string {
  return `把下面這則 AI 回覆壓成不超過 5 句、適合朗讀的口語摘要，只講結論。不要包含程式碼、指令、檔案路徑、網址或表格。用回覆本身的語言（中文用繁體）。只輸出摘要本身：\n\n${text.slice(0, 6000)}`;
}
