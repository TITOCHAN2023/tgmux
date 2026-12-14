/**
 * `/g --avatar`: real groups get a chat photo (setChatPhoto), topics an icon.
 *  - `name`: a square picture with the first characters of the title (needs the optional
 *    @napi-rs/canvas, the same module screenshots use);
 *  - a path to a .jpg / .jpeg / .png file on the host (operators only: they can /cd anyway);
 *  - an emoji: a topic icon from getForumTopicIconStickers (topics only).
 */
import fs from 'node:fs';
import path from 'node:path';
import { expandHome } from '../config.js';
import { t } from '../i18n/index.js';
import { loadCanvas } from '../screenshot.js';
import type { GroupBotApi } from './backends.js';

const PALETTE = ['#4f7cff', '#2fb67c', '#f29d38', '#e2557a', '#8b5cf6', '#14a3b8', '#d9534f', '#5b6b82', '#c27c0e', '#3e8e41'];
const MAX_PHOTO = 10 * 1024 * 1024;

/** First one or two visible characters of a title (CJK: one, latin words: initials). */
export function avatarText(title: string): string {
  const clean = title.replace(/^\[[^\]]*\]\s*/, '').trim();
  const chars = Array.from(clean).filter((c) => /[\p{L}\p{N}]/u.test(c));
  if (!chars.length) return '#';
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(chars[0])) return chars[0];
  const words = clean.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  return (words.length > 1 ? Array.from(words[0])[0] + Array.from(words[1])[0] : chars.slice(0, 2).join('')).toUpperCase();
}

/** PNG of the title's initials on a color picked from the seed; undefined without canvas. */
export async function renderNameAvatar(title: string, seed: number): Promise<Buffer | undefined> {
  const c = await loadCanvas();
  if (!c) return undefined;
  const S = 512;
  const canvas = c.createCanvas(S, S);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = PALETTE[Math.abs(Math.trunc(seed)) % PALETTE.length];
  ctx.fillRect(0, 0, S, S);
  const text = avatarText(title);
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `bold ${Array.from(text).length > 1 ? 200 : 260}px sans-serif`;
  ctx.fillText(text, S / 2, S / 2 + 10);
  return canvas.encode('png');
}

/** Read an image file for setChatPhoto; throws a user-facing message. */
export function readAvatarFile(raw: string, base: string): { data: Buffer; name: string } {
  const p = path.resolve(base, expandHome(raw));
  if (!/\.(jpe?g|png)$/i.test(p)) throw new Error(t('automation.group.avatar.badFile', { path: raw }));
  let st: fs.Stats;
  try {
    st = fs.statSync(p);
  } catch {
    throw new Error(t('automation.group.avatar.noFile', { path: raw }));
  }
  if (!st.isFile() || st.size > MAX_PHOTO) throw new Error(t('automation.group.avatar.badFile', { path: raw }));
  return { data: fs.readFileSync(p), name: path.basename(p) };
}

/** Does `--avatar` look like a file path (not `name`, not an emoji)? */
export function isAvatarPath(v: string): boolean {
  return /[/\\.~]/.test(v) && /\.(jpe?g|png)$/i.test(v);
}

/** custom_emoji_id of the topic icon whose emoji matches, from getForumTopicIconStickers. */
export async function topicIconId(api: GroupBotApi, emoji: string): Promise<string | undefined> {
  if (!api.getForumTopicIconStickers) return undefined;
  const want = emoji.trim().replace(/️/g, '');
  const list = await api.getForumTopicIconStickers().catch(() => []);
  return list.find((s) => s.emoji && s.emoji.replace(/️/g, '') === want)?.custom_emoji_id;
}
