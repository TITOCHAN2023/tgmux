import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { t } from '../i18n/index.js';

/**
 * Audio conversion with ffmpeg (and opusenc from opus-tools as a second choice).
 * Telegram `sendVoice` takes OGG/Opus (best: shows as a voice note with waveform), MP3 or M4A.
 * Old ffmpeg builds without an Opus encoder fall back to MP3.
 */

export type Exec = (bin: string, args: string[], o?: { input?: string; timeoutMs?: number }) => Promise<{ stdout: string; stderr: string }>;

export const execTool: Exec = (bin, args, o = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile(bin, args, { timeout: o.timeoutMs ?? 120_000, maxBuffer: 16 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG } }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${path.basename(bin)}: ${String(stderr || err.message).trim().split('\n').slice(-1)[0]?.slice(0, 300)}`));
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
    if (o.input !== undefined) child.stdin?.end(o.input);
    else child.stdin?.end();
  });

/** First directory on PATH holding `bin` (absolute paths are checked as is). */
export function which(bin: string, envPath = process.env.PATH ?? ''): string | undefined {
  if (bin.includes('/')) return fs.existsSync(bin) ? bin : undefined;
  for (const d of envPath.split(path.delimiter)) {
    const p = path.join(d, bin);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return undefined;
}

export interface EncoderCaps {
  ffmpeg?: string;
  opusenc?: string;
  /** ffmpeg encoder for Opus: libopus, opus (native, needs -strict -2 on old builds), or none. */
  opus?: 'libopus' | 'opus';
  mp3?: boolean;
}

let cached: EncoderCaps | undefined;

export async function probeEncoders(exec: Exec = execTool, refresh = false): Promise<EncoderCaps> {
  if (cached && !refresh) return cached;
  const caps: EncoderCaps = { ffmpeg: which('ffmpeg'), opusenc: which('opusenc') };
  if (caps.ffmpeg) {
    const out = await exec(caps.ffmpeg, ['-hide_banner', '-encoders']).then((r) => r.stdout, () => '');
    if (/\blibopus\b/.test(out)) caps.opus = 'libopus';
    else if (/^\s*A\S*\s+opus\s/m.test(out)) caps.opus = 'opus';
    caps.mp3 = /\blibmp3lame\b/.test(out);
  }
  cached = caps;
  return caps;
}

/** Convert any audio file to something sendVoice accepts. Returns the new file and its kind. */
export async function toVoiceFile(input: string, outBase: string, exec: Exec = execTool, caps?: EncoderCaps): Promise<{ file: string; format: 'ogg' | 'mp3' }> {
  const c = caps ?? (await probeEncoders(exec));
  if (c.ffmpeg && c.opus) {
    const file = `${outBase}.ogg`;
    await exec(c.ffmpeg, ['-y', '-loglevel', 'error', '-i', input, '-vn', '-ac', '1', '-ar', '48000', '-c:a', c.opus, ...(c.opus === 'opus' ? ['-strict', '-2'] : []), '-b:a', '32k', file]);
    return { file, format: 'ogg' };
  }
  if (c.opusenc) {
    let wav = input;
    if (!/\.wav$/i.test(input)) {
      if (!c.ffmpeg) throw new Error('opusenc needs WAV input and ffmpeg is missing');
      wav = `${outBase}.src.wav`;
      await exec(c.ffmpeg, ['-y', '-loglevel', 'error', '-i', input, '-ac', '1', '-ar', '48000', wav]);
    }
    const file = `${outBase}.ogg`;
    await exec(c.opusenc, ['--quiet', '--bitrate', '32', wav, file]);
    return { file, format: 'ogg' };
  }
  if (c.ffmpeg && c.mp3) {
    const file = `${outBase}.mp3`;
    await exec(c.ffmpeg, ['-y', '-loglevel', 'error', '-i', input, '-vn', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '64k', file]);
    return { file, format: 'mp3' };
  }
  throw new Error(t('core.voice.noEncoder'));
}

/** 16 kHz mono WAV for local speech recognisers (whisper.cpp). */
export async function toWav16k(input: string, out: string, exec: Exec = execTool): Promise<string> {
  const ff = which('ffmpeg');
  if (!ff) throw new Error(t('core.voice.needFfmpeg'));
  await exec(ff, ['-y', '-loglevel', 'error', '-i', input, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', out]);
  return out;
}
