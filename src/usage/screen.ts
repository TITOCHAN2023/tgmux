/**
 * `/usage`: the CLI's own usage screen (plan limits, session cost). The slash command is typed into
 * an idle tmux session, the pane is captured once it settled, and the screen is closed again.
 */
import type { PaneShot } from '../display.js';

/** Usage command per CLI. Only commands known to open a local screen: anything else would reach the model as a prompt. */
const USAGE_COMMANDS: Record<string, string> = {
  'claude-code': '/usage',
  'claude-tmux': '/usage',
  antigravity: '/usage',
  agy: '/usage',
  codex: '/status',
  'codex-tmux': '/status',
};

/** The agent's usage command; `options.usageCommand` overrides it (false = none). */
export function usageCommandOf(spec: { driver?: string; cli?: string; options?: unknown } | undefined): string | undefined {
  const o = (spec?.options ?? {}) as { usageCommand?: unknown; profile?: string };
  if (o.usageCommand === false) return undefined;
  if (typeof o.usageCommand === 'string' && /^\/\S/.test(o.usageCommand)) return o.usageCommand.trim();
  for (const k of [spec?.cli, spec?.driver === 'tui' ? o.profile : spec?.driver]) if (k && USAGE_COMMANDS[k]) return USAGE_COMMANDS[k];
  return undefined;
}

export interface UsageScreenIo {
  capture(): Promise<PaneShot>;
  type(text: string): Promise<unknown>;
  key(name: string): Promise<unknown>;
  sleep?(ms: number): Promise<unknown>;
}

const plain = (s: PaneShot): string => s.ansi.replace(/\x1b\[[0-9;:?]*[A-Za-z]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
const CLOSABLE = /\besc(?:ape)?\b[^\n]{0,12}\b(?:close|cancel|exit|dismiss|back)\b/i;
const LOADING = /\b(?:loading|fetching|refreshing)\b/i;

/** The input box in the last lines of the screen: what stands before `cmd` where it was typed ("❯", ">", "›"). */
function promptGlyph(typed: string, cmd: string): string | undefined {
  const line = typed.split('\n').reverse().find((l) => l.trimEnd().endsWith(cmd));
  return line?.trimEnd().slice(0, -cmd.length).trim() || undefined;
}

/**
 * Is a screen up in place of the input box? Its "esc to close" line is not enough: a screen taller
 * than the pane has that line cut off, and one left open swallows every later message.
 */
function screenOpen(text: string, glyph: string | undefined): boolean {
  if (CLOSABLE.test(text)) return true;
  if (!glyph) return false;
  const tail = text.split('\n').filter((l) => l.trim()).slice(-10);
  return !tail.some((l) => l.trimStart().replace(/^[│┃|]\s*/, '').startsWith(glyph));
}

/** Type `cmd`, wait until the screen stopped changing, capture it and close it. undefined = nothing opened. */
export async function readUsageScreen(io: UsageScreenIo, cmd: string, maxMs = 12_000): Promise<PaneShot | undefined> {
  const sleep = io.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const step = 500;
  await io.type(cmd);
  await sleep(300);
  const typed = plain(await io.capture());
  const glyph = promptGlyph(typed, cmd);
  await io.key('Enter');
  let shot: PaneShot | undefined;
  try {
    let last = '';
    for (let t = 0; t < maxMs; t += step) {
      await sleep(step);
      const s = await io.capture();
      const text = plain(s);
      if (text === typed) continue; // Enter has not landed yet
      shot = s;
      if (text === last && !LOADING.test(text)) break;
      last = text;
    }
    // Enter was lost: take the command back out, or the next message would be typed behind it.
    if (!shot) await io.key('C-u');
  } finally {
    // Esc only while a screen is up: on Claude's empty prompt a double Esc opens the rewind menu.
    let closed = '';
    for (let i = 0; i < 3; i++) {
      const text = plain(await io.capture());
      if (!screenOpen(text, glyph) || (text === closed && !CLOSABLE.test(text))) break; // an Esc that changed nothing: not a screen
      closed = text;
      await io.key('Escape');
      await sleep(400);
    }
  }
  return shot;
}
