/**
 * Token usage from model API responses, read while the bytes stream through the proxy.
 *
 *  - Anthropic Messages: JSON `usage`; SSE `message_start` (input / cache) + `message_delta` (output, cumulative).
 *  - OpenAI Chat Completions: JSON `usage`; SSE chunk with `usage` (the proxy asks for it with
 *    stream_options.include_usage).
 *  - OpenAI Responses: JSON `usage`; SSE `response.completed` → response.usage.
 */
import type { UsageDelta } from '../runners/types.js';

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

export function anthropicUsage(u: any, model?: string): UsageDelta | undefined {
  if (!u || typeof u !== 'object') return undefined;
  return {
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    cacheReadTokens: num(u.cache_read_input_tokens),
    cacheWriteTokens: num(u.cache_creation_input_tokens),
    ...(model ? { model } : {}),
  };
}

/** OpenAI chat (`prompt_tokens`) and responses (`input_tokens`) usage; cached input counts as a cache read. */
export function openaiUsage(u: any, model?: string): UsageDelta | undefined {
  if (!u || typeof u !== 'object') return undefined;
  const input = num(u.prompt_tokens ?? u.input_tokens);
  const cached = num(u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens);
  return {
    inputTokens: Math.max(0, input - cached),
    outputTokens: num(u.completion_tokens ?? u.output_tokens),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    ...(model ? { model } : {}),
  };
}

/** Feed response bytes; `result()` gives the usage once the response ended. */
export class UsageTap {
  private sse: boolean;
  private buf = '';
  private json: Buffer[] = [];
  private jsonLen = 0;
  private model?: string;
  private anth?: UsageDelta;
  private oai?: UsageDelta;

  constructor(
    private protocol: 'anthropic' | 'openai',
    contentType: string,
    private maxJson = 32 * 1024 * 1024,
  ) {
    this.sse = /text\/event-stream/i.test(contentType);
  }

  push(chunk: Buffer): void {
    if (!this.sse) {
      if (this.jsonLen + chunk.length <= this.maxJson) {
        this.json.push(chunk);
        this.jsonLen += chunk.length;
      }
      return;
    }
    this.buf += chunk.toString('utf8');
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      if (line.startsWith('data:')) this.onData(line.slice(5).trim());
    }
  }

  private onData(data: string): void {
    if (!data || data === '[DONE]' || data[0] !== '{') return;
    let ev: any;
    try {
      ev = JSON.parse(data);
    } catch {
      return;
    }
    if (this.protocol === 'anthropic') {
      if (ev.type === 'message_start' && ev.message) {
        this.model = ev.message.model ?? this.model;
        this.anth = anthropicUsage(ev.message.usage, this.model);
      } else if (ev.type === 'message_delta' && ev.usage) {
        const d = anthropicUsage(ev.usage, this.model)!;
        // message_delta counts are cumulative; input fields appear there only in newer API versions.
        this.anth = {
          ...(this.anth ?? d),
          outputTokens: d.outputTokens,
          ...(ev.usage.input_tokens !== undefined ? { inputTokens: d.inputTokens } : {}),
          ...(ev.usage.cache_read_input_tokens !== undefined ? { cacheReadTokens: d.cacheReadTokens } : {}),
          ...(ev.usage.cache_creation_input_tokens !== undefined ? { cacheWriteTokens: d.cacheWriteTokens } : {}),
        };
      }
      return;
    }
    if (typeof ev.model === 'string') this.model = ev.model;
    if (ev.usage) this.oai = openaiUsage(ev.usage, this.model);
    if ((ev.type === 'response.completed' || ev.type === 'response.incomplete') && ev.response) this.oai = openaiUsage(ev.response.usage, ev.response.model ?? this.model) ?? this.oai;
  }

  result(): UsageDelta | undefined {
    if (this.sse) return this.protocol === 'anthropic' ? this.anth : this.oai;
    let j: any;
    try {
      j = JSON.parse(Buffer.concat(this.json).toString('utf8'));
    } catch {
      return undefined;
    }
    const model = typeof j?.model === 'string' ? j.model : undefined;
    return this.protocol === 'anthropic' ? anthropicUsage(j?.usage, model) : openaiUsage(j?.usage, model);
  }
}
