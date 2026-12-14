import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execTool, toWav16k, which, type Exec } from './encode.js';
import { t } from '../i18n/index.js';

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
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    return await p(ac.signal);
  } catch (e: any) {
    if (ac.signal.aborted) throw new Error(t('core.voice.timeout', { what, s: Math.round(ms / 1000) }));
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export function asrReady(c: AsrConfig | undefined): string | undefined {
  if (!c?.enabled) return t('core.voice.asrNotSet');
  const e = c.engine ?? 'openai';
  if (e === 'openai' && (!c.baseUrl || !c.model)) return t('core.voice.asrNeedsModel');
  if (e === 'whisper-cpp' && !c.whisperCpp?.model) return t('core.voice.whisperModelNotSet');
  if (e === 'command' && !c.command?.length) return t('core.voice.asrCommandNotSet');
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
      const res = await withTimeout((signal) => f(`${trimUrl(c.baseUrl!)}/audio/transcriptions`, { method: 'POST', body: form, headers: key ? { authorization: `Bearer ${key}` } : {}, signal, redirect: 'error' }), timeoutMs, t('core.voice.asr'));
      const body = await res.text();
      if (!res.ok) throw new Error(t('core.voice.asrHttp', { status: res.status, body: body.slice(0, 200) }));
      try {
        return String(JSON.parse(body).text ?? '').trim();
      } catch {
        return body.trim();
      }
    }
    const wav = path.join(tmp, 'in.wav');
    if (engine === 'whisper-cpp') {
      const bin = c.whisperCpp?.bin ?? which('whisper-cli') ?? which('whisper-cpp') ?? which('whisper');
      if (!bin) throw new Error(t('core.voice.noWhisper'));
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
  if (!c?.engine) return t('core.voice.ttsNotSet');
  if (c.engine === 'openai' && !c.openai?.baseUrl) return t('core.voice.openaiUrlNotSet');
  if (c.engine === 'piper' && !c.piper?.model) return t('core.voice.piperModelNotSet');
  if (c.engine === 'command' && !c.command?.length) return t('core.voice.commandNotSet');
  if (c.engine === 'edge-tts' && !which('edge-tts')) return t('core.voice.noEdgeTts');
  if (c.engine === 'espeak' && !which('espeak-ng') && !which('espeak')) return t('core.voice.noEspeak');
  if (c.engine === 'piper' && !which(c.piper!.bin ?? 'piper')) return t('core.voice.noPiper');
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
        t('core.voice.tts'),
      );
      if (!res.ok) throw new Error(t('core.voice.ttsHttp', { status: res.status, body: (await res.text()).slice(0, 200) }));
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 64 || buf.length > 25 * 1024 * 1024) throw new Error(t('core.voice.ttsBadSize', { n: buf.length }));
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
      if (!fs.existsSync(out)) throw new Error(t('core.voice.ttsNoOut'));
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
  return t('core.voice.summaryPrompt', { text: text.slice(0, 6000) });
}
