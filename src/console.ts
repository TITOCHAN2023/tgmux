import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { paths } from './config.js';
import type { Target } from './store.js';
import type { PhotoOpts, SendOpts, Transport } from './transport.js';

/** Terminal stand-in for Telegram, for local testing without a bot token. */
export class ConsoleTransport implements Transport {
  private n = 0;
  private texts = new Map<number, string>();

  private show(prefix: string, id: number, html: string, opts?: SendOpts) {
    const text = html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const btn = opts?.buttons ? `  [${opts.buttons.flat().map((b) => `${b.text} → /btn ${b.data}`).join('] [')}]` : '';
    process.stdout.write(`\n── ${prefix} #${id}${btn}\n${text}\n`);
  }

  async send(_t: Target, html: string, opts?: SendOpts): Promise<number> {
    const id = ++this.n;
    this.texts.set(id, html);
    this.show('send', id, html, opts);
    return id;
  }
  async edit(_t: Target, id: number, html: string, opts?: SendOpts): Promise<void> {
    if (this.texts.get(id) === html) return;
    this.texts.set(id, html);
    this.show('edit', id, html, opts);
  }
  async sendFile(_t: Target, file: string, caption?: string): Promise<void> {
    process.stdout.write(`\n── file ${file}${caption ? ' — ' + caption : ''}\n`);
  }
  /** Screenshots are written under TGMUX_HOME/shots/ and the path is printed. */
  private savePhoto(id: number, png: Buffer): string {
    const dir = path.join(paths.home, 'shots');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `msg-${id}.png`);
    fs.writeFileSync(file, png, { mode: 0o600 });
    return file;
  }
  async sendPhoto(_t: Target, png: Buffer, opts?: PhotoOpts): Promise<number> {
    const id = ++this.n;
    this.show('photo', id, `${this.savePhoto(id, png)} (${png.length} bytes)${opts?.caption ? '\n' + opts.caption : ''}`, opts);
    return id;
  }
  async editPhoto(_t: Target, id: number, png: Buffer, opts?: PhotoOpts): Promise<void> {
    this.show('photo edit', id, `${this.savePhoto(id, png)} (${png.length} bytes)${opts?.caption ? '\n' + opts.caption : ''}`, opts);
  }
  async deleteMessage(_t: Target, id: number): Promise<void> {
    this.texts.delete(id);
    process.stdout.write(`\n── delete #${id}\n`);
  }
  async typing(): Promise<void> {}
  async react(_t: Target, id: number, emoji: string): Promise<void> {
    process.stdout.write(`\n── react #${id} ${emoji}\n`);
  }
}

export function readConsoleLines(onLine: (line: string) => void): void {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', onLine);
}
