import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EventBus } from '../events.js';
import { warn } from '../log.js';
import { escapeHtml } from '../render.js';
import type { Target } from '../store.js';
import type { Transport } from '../transport.js';
import { asrReady, speakable, summaryPrompt, synthesize, transcribe, ttsReady, type EngineDeps, type VoiceConfig } from './engines.js';
import { toVoiceFile, type Exec } from './encode.js';
import { t } from '../i18n/index.js';

export type { VoiceConfig } from './engines.js';

/**
 * Voice (botmux: voice.mdx):
 *   - ASR: a voice / audio message is transcribed and the text goes in front of the prompt
 *     (the file path stays attached). Failures are replied and the message is not sent to the CLI.
 *   - TTS: `/tts` turns the session's last reply into ≤ 5 spoken sentences (a one-shot CLI call
 *     summarises it; without one, the first sentences are used) and sends a voice message.
 */

export interface VoiceDeps extends EngineDeps {
  cfg: () => VoiceConfig | undefined;
  tx: Transport;
  /** sendVoice (OGG/Opus or MP3); absent (console) = send the file as a document. */
  sendVoice?: (t: Target, file: string, caption?: string) => Promise<void>;
  /** One-shot summary of a reply for TTS (null = no summariser available). */
  summarize?: (sessionId: string, prompt: string) => Promise<string | null>;
  /** Active session of a target, and whether it is busy. */
  session: (t: Target) => { id: string; busy: boolean } | undefined;
  exec?: Exec;
}

export class VoiceService {
  /** sessionId -> last finished reply */
  private last = new Map<string, { turnId: string; text: string }>();
  private spoken = new Set<string>();
  private unsub?: () => void;

  constructor(private d: VoiceDeps) {}

  attach(bus: EventBus): () => void {
    this.unsub = bus.subscribe('turn.finished', (p) => {
      if (p.sessionId && p.status === 'success' && p.output?.trim()) {
        this.last.set(p.sessionId, { turnId: p.turnId, text: p.output });
        if (this.last.size > 500) this.last.delete(this.last.keys().next().value as string);
      }
    });
    return () => this.unsub?.();
  }

  asrEnabled(): boolean {
    return !asrReady(this.d.cfg()?.asr);
  }

  ttsEnabled(): boolean {
    return !ttsReady(this.d.cfg());
  }

  /** tg.ts `transcribe` hook. */
  transcribeHook = async (m: { target: Target; files: string[]; kind: 'voice' | 'audio'; messageId: number }): Promise<{ text?: string; error?: string }> => {
    const asr = this.d.cfg()?.asr;
    if (asrReady(asr)) return {}; // not configured: keep the old behaviour (the file path goes to the CLI)
    const file = m.files.find((f) => /\.(ogg|oga|opus|mp3|m4a|wav|flac|webm)$/i.test(f)) ?? m.files[0];
    const hold = await this.d.tx.send(m.target, t('core.voice.transcribing'), { replyTo: m.messageId }).catch(() => undefined);
    try {
      const text = await transcribe(file, asr!, this.d);
      if (!text) throw new Error(t('core.voice.noText'));
      if (hold) await this.d.tx.edit(m.target, hold, `🎤 <i>${escapeHtml(text.length > 300 ? `${text.slice(0, 300)}…` : text)}</i>`).catch(() => {});
      return { text };
    } catch (e: any) {
      if (hold) await this.d.tx.edit(m.target, hold, t('core.voice.transcribeFailedShort')).catch(() => {});
      return { error: t('core.voice.transcribeFailed', { error: e?.message || e }) };
    }
  };

  /** `/tts`: voice summary of the last reply. Returns HTML for the chat ('' when the voice was sent). */
  async ttsCommand(target: Target): Promise<string> {
    const cfg = this.d.cfg();
    const bad = ttsReady(cfg);
    if (bad) return escapeHtml(t('core.voice.ttsBad', { reason: bad }));
    const s = this.d.session(target);
    if (!s) return t('core.voice.noSession');
    if (s.busy) return t('core.voice.busy');
    const last = this.last.get(s.id);
    if (!last) return t('core.voice.noReply');
    if (this.spoken.has(last.turnId)) return t('core.voice.alreadySpoken');
    this.spoken.add(last.turnId);
    const dir = fs.mkdtempSync(path.join(this.d.tmpDir ?? os.tmpdir(), 'tgmux-tts-'));
    try {
      let summary: string | null = null;
      if (this.d.summarize) summary = await this.d.summarize(s.id, summaryPrompt(last.text)).catch((e) => (warn('tts summary', e?.message), null));
      const text = speakable(summary?.trim() || last.text);
      if (!text) throw new Error(t('core.voice.nothingSpeakable'));
      const audio = await synthesize(text, cfg!, dir, this.d);
      const voice = await toVoiceFile(audio, path.join(dir, 'voice'), this.d.exec);
      if (this.d.sendVoice) await this.d.sendVoice(target, voice.file, t('core.voice.summaryCaption'));
      else await this.d.tx.sendFile(target, voice.file, t('core.voice.summaryCaption'));
      return '';
    } catch (e: any) {
      this.spoken.delete(last.turnId);
      return escapeHtml(t('core.voice.summaryFailed', { error: e?.message || e }));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
