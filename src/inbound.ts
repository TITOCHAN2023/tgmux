/**
 * Inbound Telegram messages → prompt text (chat-core intake):
 *   - entities (text_link, text_mention, code / pre, bold …) rebuilt into Markdown, so hidden URLs
 *     and who was mentioned reach the agent (botmux message-parser keeps a post's links and mentions);
 *   - forwarded messages rendered with their origin as a <forwarded_messages> block;
 *   - albums (media_group_id) and bursts of forwards merged into one turn;
 *   - message types without a file (location, contact, poll, dice …) as text.
 *
 * renderForwardedXml is Ported from botmux (MIT), src/im/lark/forwarded-renderer.ts; the burst
 * buffer follows botmux src/im/lark/forward-followup-buffer.ts (hold a forward for a grace window
 * and take the sender's immediate follow-up with it). Pure apart from the coalescer's timers.
 */
import { t } from './i18n/index.js';

/** The slice of a Telegram MessageEntity this module reads. */
export interface Entity {
  type: string;
  offset: number;
  length: number;
  url?: string;
  user?: { id: number; first_name?: string; last_name?: string; username?: string };
  language?: string;
}

const MD_OPEN: Record<string, string> = { bold: '**', italic: '_', strikethrough: '~~', code: '`' };

/**
 * Text + entities → Markdown. Hidden URLs (`text_link`) become `[text](url)`, `text_mention`
 * `[name](tg://user?id=N)`, `pre` a fenced block, `code` / bold / italic / strike their markers.
 * Nothing is added inside code or pre. Offsets are UTF-16 units, like JavaScript strings.
 */
export function entitiesToMarkdown(text: string, entities: Entity[] | undefined): string {
  if (!text || !entities?.length) return text;
  const code = entities.filter((e) => e.type === 'pre' || e.type === 'code');
  const inCode = (e: Entity) => code.some((c) => c !== e && e.offset >= c.offset && e.offset + e.length <= c.offset + c.length);
  type Mark = { pos: number; len: number; s: string; open: boolean };
  const marks: Mark[] = [];
  for (const e of entities) {
    if (e.length <= 0 || inCode(e)) continue;
    const seg = text.slice(e.offset, e.offset + e.length);
    if (!seg.trim()) continue;
    let open: string | undefined;
    let close: string | undefined;
    if (e.type === 'text_link' && e.url) {
      open = '[';
      close = `](${e.url})`;
    } else if (e.type === 'text_mention' && e.user) {
      open = '[';
      close = `](tg://user?id=${e.user.id})`;
    } else if (e.type === 'pre') {
      const nlBefore = e.offset > 0 && text[e.offset - 1] !== '\n' ? '\n' : '';
      open = `${nlBefore}\`\`\`${e.language ?? ''}\n`;
      close = `${seg.endsWith('\n') ? '' : '\n'}\`\`\`${text[e.offset + e.length] && text[e.offset + e.length] !== '\n' ? '\n' : ''}`;
    } else if (MD_OPEN[e.type]) {
      // Markers must hug the text: "**word** " not "**word **".
      const lead = seg.length - seg.trimStart().length;
      const trail = seg.length - seg.trimEnd().length;
      marks.push({ pos: e.offset + lead, len: e.length, s: MD_OPEN[e.type], open: true });
      marks.push({ pos: e.offset + e.length - trail, len: e.length, s: MD_OPEN[e.type], open: false });
      continue;
    } else continue;
    marks.push({ pos: e.offset, len: e.length, s: open, open: true });
    marks.push({ pos: e.offset + e.length, len: e.length, s: close, open: false });
  }
  if (!marks.length) return text;
  // At one position: closes first (inner = shorter first), then opens (outer = longer first).
  marks.sort((a, b) => a.pos - b.pos || (a.open === b.open ? (a.open ? b.len - a.len : a.len - b.len) : a.open ? 1 : -1));
  let out = '';
  let at = 0;
  for (const m of marks) {
    out += text.slice(at, m.pos) + m.s;
    at = m.pos;
  }
  return out + text.slice(at);
}

/** A Telegram MessageOrigin (forward_origin), reduced to who and when. */
export interface ForwardOrigin {
  type: string;
  date?: number;
  sender_user?: { id: number; first_name?: string; last_name?: string; username?: string; is_bot?: boolean };
  sender_user_name?: string;
  sender_chat?: { id: number; title?: string; username?: string };
  chat?: { id: number; title?: string; username?: string };
  author_signature?: string;
}

function personName(u: { first_name?: string; last_name?: string; username?: string; id?: number }): string {
  return [u.first_name, u.last_name].filter(Boolean).join(' ') || (u.username ? `@${u.username}` : String(u.id ?? ''));
}

/** Who a forwarded message came from, as a ForwardedNode sender. */
export function originSender(o: ForwardOrigin): Pick<ForwardedNode, 'senderId' | 'senderType' | 'senderName'> {
  if (o.type === 'user' && o.sender_user) return { senderId: String(o.sender_user.id), senderType: o.sender_user.is_bot ? 'bot' : 'user', senderName: personName(o.sender_user) };
  if (o.type === 'hidden_user') return { senderId: '', senderType: 'user', senderName: o.sender_user_name };
  const c = o.type === 'chat' ? o.sender_chat : o.chat;
  if (c) {
    const name = [c.title || (c.username ? `@${c.username}` : ''), o.author_signature].filter(Boolean).join(' / ');
    return { senderId: String(c.id), senderType: o.type === 'channel' ? 'channel' : 'chat', senderName: name || undefined };
  }
  return { senderId: '', senderType: 'unknown' };
}

// ─── forwarded messages (Ported from botmux (MIT), src/im/lark/forwarded-renderer.ts) ────────

export interface ForwardedNode {
  /** Telegram user / chat id of the original sender ('' when hidden). */
  senderId: string;
  senderType: 'user' | 'bot' | 'chat' | 'channel' | 'unknown';
  senderName?: string;
  /** Original send time (seconds since epoch), when Telegram gives it. */
  date?: number;
  content?: string;
  children?: ForwardedNode[];
}

interface ParticipantInfo {
  alias: string;
  type: ForwardedNode['senderType'];
  name?: string;
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** A → Z → AA → AB → ... so participant indexing never runs out. */
function aliasFor(index: number): string {
  let n = index;
  let s = '';
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

function collectParticipants(nodes: ForwardedNode[], map: Map<string, ParticipantInfo> = new Map(), unknownCounter: { n: number } = { n: 0 }): Map<string, ParticipantInfo> {
  for (const node of nodes) {
    const key = node.senderId || `__unknown_${unknownCounter.n++}__`;
    if (!map.has(key)) {
      const info: ParticipantInfo = { alias: aliasFor(map.size), type: node.senderType };
      if (node.senderName) info.name = node.senderName;
      map.set(key, info);
    } else if (node.senderName && !map.get(key)!.name) {
      map.get(key)!.name = node.senderName;
    }
    if (node.children) collectParticipants(node.children, map, unknownCounter);
  }
  return map;
}

const BASE_INDENT = '  ';

function renderParticipants(map: Map<string, ParticipantInfo>): string {
  const items: string[] = [];
  for (const [key, info] of map) {
    const idAttr = key.startsWith('__unknown_') ? '' : ` id="${xmlEscape(key)}"`;
    const nameAttr = info.name ? ` name="${xmlEscape(info.name)}"` : '';
    items.push(`${BASE_INDENT}  <p id_alias="${info.alias}"${idAttr} type="${info.type}"${nameAttr} />`);
  }
  return `${BASE_INDENT}<participants>\n${items.join('\n')}\n${BASE_INDENT}</participants>`;
}

function isoDate(sec: number | undefined): string {
  return sec ? ` date="${new Date(sec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')}"` : '';
}

function renderNodes(nodes: ForwardedNode[], map: Map<string, ParticipantInfo>, unknownCounter: { n: number }, indent = ''): string {
  const lines: string[] = [];
  for (const node of nodes) {
    const key = node.senderId || `__unknown_${unknownCounter.n++}__`;
    const alias = map.get(key)?.alias ?? '?';
    if (node.children) {
      lines.push(`${indent}<msg from="${alias}" type="merged_forward">`);
      lines.push(renderNodes(node.children, map, unknownCounter, indent + '  '));
      lines.push(`${indent}</msg>`);
    } else {
      const text = node.content ?? '';
      // User content is not escaped (it would corrupt code blocks); the model is tolerant.
      if (text.includes('\n')) {
        lines.push(`${indent}<msg from="${alias}"${isoDate(node.date)}>`);
        lines.push(text.split('\n').map((l) => `${indent}  ${l}`).join('\n'));
        lines.push(`${indent}</msg>`);
      } else {
        lines.push(`${indent}<msg from="${alias}"${isoDate(node.date)}>${text}</msg>`);
      }
    }
  }
  return lines.join('\n');
}

/** Render forwarded messages as a single XML block with deduplicated participants. */
export function renderForwardedXml(nodes: ForwardedNode[]): string {
  if (nodes.length === 0) return '<forwarded_messages />';
  const participants = collectParticipants(nodes, new Map(), { n: 0 });
  const body = renderNodes(nodes, participants, { n: 0 }, BASE_INDENT);
  return ['<forwarded_messages>', renderParticipants(participants), body, '</forwarded_messages>'].join('\n');
}

// ─── messages without a file ──────────────────────────────────────────────────

/** The slice of a Telegram Message read here (structural, so grammY's types fit). */
export interface InMsg {
  message_id: number;
  date: number;
  chat: { id: number };
  from?: { id: number };
  message_thread_id?: number;
  media_group_id?: string;
  text?: string;
  caption?: string;
  entities?: Entity[];
  caption_entities?: Entity[];
  forward_origin?: ForwardOrigin;
  location?: { latitude: number; longitude: number };
  venue?: { title: string; address: string; location: { latitude: number; longitude: number } };
  contact?: { phone_number: string; first_name: string; last_name?: string; user_id?: number };
  poll?: { question: string; options: { text: string }[]; type?: string; allows_multiple_answers?: boolean };
  dice?: { emoji: string; value: number };
  sticker?: { emoji?: string; set_name?: string; is_animated?: boolean; is_video?: boolean };
  story?: unknown;
  game?: { title: string };
}

/** Text a message without a downloadable file stands for ('' when it has none). */
export function describeNonFile(m: InMsg): string {
  if (m.venue) return t('turn.inbound.venue', { title: m.venue.title, address: m.venue.address, lat: m.venue.location.latitude, lon: m.venue.location.longitude });
  if (m.location) return t('turn.inbound.location', { lat: m.location.latitude, lon: m.location.longitude });
  if (m.contact) return t('turn.inbound.contact', { name: [m.contact.first_name, m.contact.last_name].filter(Boolean).join(' '), phone: m.contact.phone_number, id: m.contact.user_id ?? '-' });
  if (m.poll) return t('turn.inbound.poll', { question: m.poll.question, options: m.poll.options.map((o) => o.text).join(' | ') });
  if (m.dice) return t('turn.inbound.dice', { emoji: m.dice.emoji, value: m.dice.value });
  if (m.sticker) return t('turn.inbound.sticker', { emoji: m.sticker.emoji ?? '', set: m.sticker.set_name ?? '-' });
  if (m.game) return t('turn.inbound.game', { title: m.game.title });
  return '';
}

/** Markdown of one message's own text (entities rebuilt), plus what a file-less message stands for. */
export function messageMarkdown(m: InMsg): string {
  const own = m.text !== undefined ? entitiesToMarkdown(m.text, m.entities) : m.caption !== undefined ? entitiesToMarkdown(m.caption, m.caption_entities) : '';
  const extra = describeNonFile(m);
  return [own, extra].filter(Boolean).join('\n');
}

/**
 * Prompt body of a message or a merged batch (album, forwards + the sender's comment): own text of
 * the non-forwarded items first, then every forwarded item in one <forwarded_messages> block.
 */
export function batchMarkdown(items: InMsg[]): string {
  const own: string[] = [];
  const fwd: ForwardedNode[] = [];
  for (const m of items) {
    const body = messageMarkdown(m);
    if (m.forward_origin) fwd.push({ ...originSender(m.forward_origin), date: m.forward_origin.date, content: body || t('turn.inbound.forwardNoText') });
    else if (body) own.push(body);
  }
  return [...own, ...(fwd.length ? [renderForwardedXml(fwd)] : [])].join('\n\n');
}

// ─── albums and forward bursts ────────────────────────────────────────────────

/** Telegram sends an album as one update per item, and a multi-forward as one per message. */
export const COALESCE_MS = 1200;

interface Pending<T extends InMsg> {
  items: T[];
  timer: NodeJS.Timeout;
  kind: 'album' | 'forward';
}

/**
 * Collects the updates of one album (same media_group_id) or one burst of forwards (same sender
 * and chat / topic, each within COALESCE_MS of the previous), plus the sender's own message that
 * follows a forward burst within the window (botmux ForwardFollowupBuffer), and hands the batch
 * over once nothing new arrived for COALESCE_MS.
 */
export class InboundCoalescer<T extends InMsg> {
  private pending = new Map<string, Pending<T>>();

  constructor(
    private flush: (items: T[]) => void,
    private waitMs = COALESCE_MS,
  ) {}

  private static place(m: InMsg): string {
    return `${m.chat.id}:${m.message_thread_id ?? 0}:${m.from?.id ?? 0}`;
  }

  /** true = held (delivered later with its batch); false = handle it now. */
  offer(m: T): boolean {
    if (this.waitMs <= 0) return false;
    const place = InboundCoalescer.place(m);
    const key = m.media_group_id ? `mg:${m.chat.id}:${m.media_group_id}` : m.forward_origin ? `fw:${place}` : undefined;
    if (!key) {
      // The sender's comment right after a forward burst belongs to it.
      const p = this.pending.get(`fw:${place}`);
      if (!p) return false;
      p.items.push(m);
      this.fire(`fw:${place}`);
      return true;
    }
    const p = this.pending.get(key);
    if (p) {
      clearTimeout(p.timer);
      p.items.push(m);
      p.timer = this.arm(key);
      return true;
    }
    this.pending.set(key, { items: [m], timer: this.arm(key), kind: m.media_group_id ? 'album' : 'forward' });
    return true;
  }

  private arm(key: string): NodeJS.Timeout {
    const timer = setTimeout(() => this.fire(key), this.waitMs);
    timer.unref?.();
    return timer;
  }

  private fire(key: string): void {
    const p = this.pending.get(key);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(key);
    this.flush([...p.items].sort((a, b) => a.message_id - b.message_id));
  }

  /** Deliver everything still held (shutdown). */
  drain(): void {
    for (const key of [...this.pending.keys()]) this.fire(key);
  }

  get size(): number {
    return this.pending.size;
  }
}
