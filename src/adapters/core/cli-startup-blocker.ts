// Ported from botmux (MIT), src/core/cli-startup-blocker.ts. See THIRD_PARTY_NOTICES.md.
/**
 * Recognize screens on which a freshly spawned CLI is waiting for a HUMAN
 * before it will open its composer: folder-trust confirmation, sign-in,
 * update/terms acceptance. Botmux cannot answer these from Lark, and a CLI
 * stuck on one never reaches its readyPattern — until now the only visible
 * symptom was a generic "transcript never showed this turn" notice.
 *
 * Pure: the worker passes its authoritative viewport text while the CLI is
 * still in its startup window and has never been input-ready, and turns a hit
 * into a specific thread notice (and holds queued input so it is never typed
 * into the dialog). Each rule needs the dialog's own option / status lines,
 * anchored at the start of a line (see dialogLine), usually together with its
 * question — prose that merely quotes the dialog does not match.
 *
 * Rules are keyed by exact on-screen text of a known build. When a CLI changes
 * its wording the rule simply stops matching and the worker falls back to the
 * generic "never became input-ready" wording — never a wrong specific claim.
 */

import { stripAnsiScreenText } from '../utils/idle-detector.js';

export type CliStartupBlockerKind = 'folder_trust' | 'login' | 'update' | 'terms' | 'api_key' | 'permission_mode' | 'first_run';

export interface CliStartupBlocker {
  kind: CliStartupBlockerKind;
  /** Stable id of the rule that matched (logs / tests). */
  rule: string;
  /** Folder the trust question is about, when the dialog shows one. */
  folder?: string;
  /** tgmux: the dialog's own text, for blockers whose notice quotes the screen. */
  excerpt?: string;
}

interface StartupBlockerRule {
  rule: string;
  kind: CliStartupBlockerKind;
  /** Every pattern must match somewhere on the screen. */
  all: readonly RegExp[];
  /** Pattern whose line is followed by the folder path, when shown. */
  folderAfter?: RegExp;
  /** tgmux: quote the screen from the line matching this pattern on. */
  excerptFrom?: RegExp;
}

/** One of the dialog's OWN lines (an option or status line): the text must
 *  start the line, after at most a box border, a selection marker and a list
 *  number. Prose that quotes the same words mid-sentence does not count. */
function dialogLine(text: string): RegExp {
  // `[ \t]`, never `\s`: the prefix must not run across a line break.
  return new RegExp(String.raw`^[ \t│┃]*(?:[❯›●○◉][ \t]*)?(?:\d+[.)][ \t]*)?` + text, 'm');
}

const RULES: readonly StartupBlockerRule[] = [
  {
    // Grok Build ≥1.0.64 (captured on 1.0.67 / 1.0.70):
    //   Do you trust the contents of this directory?
    //   /root/ec-apply-access
    //   Grok Build may run or modify contents in this directory,
    //   posing security risks.
    //   Yes, proceed   y
    //   No, quit       n
    rule: 'grok-folder-trust',
    kind: 'folder_trust',
    all: [
      /Do you trust the contents of this directory\?/,
      dialogLine(String.raw`Yes, proceed\b`),
      dialogLine(String.raw`No, quit\b`),
    ],
    folderAfter: /Do you trust the contents of this directory\?/,
  },
  {
    // Claude Code 2.1.x / other Claude-family forks (wording in the 2.1.310 binary). The
    // worker's TRUST_DIALOG_PATTERN normally accepts it within a second; this
    // only reports one that is still up at the first-prompt timeout.
    rule: 'claude-folder-trust',
    kind: 'folder_trust',
    all: [/Quick safety check: Is this a project you created or one you trust\?/, dialogLine('Yes, I trust this folder')],
    // tgmux: Claude Code 2.1.347 heads the dialog with "Accessing workspace:" and the folder.
    folderAfter: /^\s*Accessing workspace:\s*$/,
  },
  {
    // Antigravity agy 1.4.6 (binary strings).
    rule: 'antigravity-folder-trust',
    kind: 'folder_trust',
    all: [/Trust this folder\?/, dialogLine('Yes, I trust this folder')],
  },
  {
    // Cursor Agent 2026.09 (binary strings; Botmux passes --trust).
    rule: 'cursor-workspace-trust',
    kind: 'folder_trust',
    all: [dialogLine('Workspace Trust Required'), dialogLine('Trust this workspace')],
  },
  {
    // Codex-fork 0.211 and Codex ≥0.156 (binary strings). Same codex_core
    // dialog family; the worker auto-accepts "Yes, continue" / "Trust and continue".
    rule: 'codex-family-folder-trust',
    kind: 'folder_trust',
    all: [/Do you trust the contents of this directory\?/, dialogLine('(?:Yes, continue|Trust and continue)')],
  },
  {
    // Pi 1.3.0, only when the project carries its own .pi config (binary strings).
    rule: 'pi-project-trust',
    kind: 'folder_trust',
    all: [/Trust project folder\?/, dialogLine('Do not trust')],
  },
  {
    // Grok Build 1.0.70 device sign-in (no auth.json / expired session).
    rule: 'grok-browser-sign-in',
    kind: 'login',
    all: [
      dialogLine(String.raw`Approve in your browser to finish signing in\.`),
      dialogLine('Waiting for approval'),
    ],
  },
  {
    // Claude Code 2.1.310 (binary strings).
    rule: 'claude-login-method',
    kind: 'login',
    all: [dialogLine('Select login method:'), dialogLine('Claude account with subscription')],
  },
  {
    // Codex 0.162 (binary strings).
    rule: 'codex-sign-in',
    kind: 'login',
    all: [dialogLine('Sign in with ChatGPT'), dialogLine('Provide your own API key')],
  },
  {
    // Codex-fork 0.211 (binary strings): "Sign in with a Personal Access
    // Token". 0.213.1 (captured): "Sign in to use ..." over the options
    // "1. Company Employee" / "2. Enterprise User — Sign in with email, a
    // custom domain, or a PAT" and "Press Enter to continue" — Enter starts a
    // login, so a queued prompt must never be typed into it.
    rule: 'traex-sign-in',
    kind: 'login',
    all: [
      dialogLine('Welcome to TRAE CLI'),
      dialogLine(String.raw`Sign in with (?:a Personal Access Token|email, a custom domain, or a PAT)`),
    ],
  },
  {
    // Cursor Agent: any key starts a browser login, so never type into it.
    rule: 'cursor-press-any-key-login',
    kind: 'login',
    all: [dialogLine(String.raw`Press any key to log in\.\.\.`)],
  },
  {
    // Kimi Code 0.31 pre-TUI update picker; Enter installs and exits.
    rule: 'kimi-update-picker',
    kind: 'update',
    all: [dialogLine('Kimi Code Update Available'), dialogLine('Install update now'), dialogLine('Continue with current version')],
  },
  {
    // Codex / Codex-fork startup update prompt (binary strings).
    rule: 'codex-family-update-prompt',
    kind: 'update',
    all: [/Update available!/, dialogLine('Skip until next version')],
  },
  {
    // OpenCode 2.5.1 的升级说明会盖在已渲染的输入框上，宽屏下页脚仍可能可见。
    rule: 'opencode2-release-highlights',
    kind: 'update',
    all: [dialogLine(String.raw`What's new in \d+\.\d+\.\d+[ \t]+esc\b`), dialogLine(String.raw`ok[ \t]+enter\b`)],
  },
  {
    // A CLI built on opencode (0.4) modal update dialog (opencode fork) modal update dialog (binary strings).
    rule: 'mtr-update-dialog',
    kind: 'update',
    all: [dialogLine(String.raw`A new release v\S+ is available\.`), /Would you like to update now\?/],
  },
  {
    // Claude Code 2.1.310 (captured): the first start that finds an
    // ANTHROPIC_API_KEY it has neither approved nor rejected asks about it, and
    // runs no SessionStart hook until someone answers. Which key Claude then
    // authenticates with is the user's call, so Botmux never answers it.
    rule: 'claude-custom-api-key',
    kind: 'api_key',
    all: [
      /Detected a custom API key in your environment/,
      /Do you want to use this API key\?/,
      dialogLine(String.raw`No \(recommended\)`),
    ],
  },
  {
    // Claude Code 2.1.310 (captured): offered once per config dir to a session
    // started with bypass permissions — every Botmux spawn. Its default option
    // rewrites the user's default permission mode, so it must never be answered
    // by a queued message's Enter.
    rule: 'claude-auto-mode-default-offer',
    kind: 'permission_mode',
    all: [
      /Make auto mode your default permission mode\?/,
      dialogLine('Yes, set auto mode as my default permission mode'),
      dialogLine('No, keep '),
    ],
  },
  {
    // Claude Code bypass-permissions acceptance (2.1.310 binary strings); the
    // adapter pre-answers it, this reports a build where that stopped working.
    // tgmux: Antigravity CLI first-run onboarding (captured on agy 1.5.30 with a
    // fresh HOME). Page 1 picks a colour scheme next to a sample-session panel:
    //   Welcome to Antigravity CLI!
    //   Choose your color scheme:        ╭──────╮
    //     > terminal                     │ ...  │
    //   [Next]
    //   ↑/↓ Navigate · enter Confirm
    // Page 2:
    //   Terms of Service & Data Use
    //   AI coding agents are known to have certain security risks, ...
    //   > [x] Yes, I agree to help improve Antigravity CLI by allowing ...
    //   [Previous]      [Done]
    // Never answered (botmux reports blockers): it is a one-time consent the
    // user gives by running agy once in a terminal.
    rule: 'antigravity-onboarding-color-scheme',
    kind: 'first_run',
    all: [/Welcome to Antigravity CLI!/, /Choose your color scheme:/],
    excerptFrom: /Welcome to Antigravity CLI!/,
  },
  {
    rule: 'antigravity-onboarding-terms',
    kind: 'first_run',
    all: [/Terms of Service & Data Use/, /Antigravity CLI Terms of Service/, /\[Done\]/],
    excerptFrom: /Terms of Service & Data Use/,
  },
  {
    // Claude Code bypass-permissions acceptance (2.1.310 binary strings); the
    // adapter pre-answers it, this reports a build where that stopped working.
    rule: 'claude-bypass-permissions-accept',
    kind: 'terms',
    all: [/Bypass Permissions mode/, dialogLine('Yes, I accept')],
  },
];

const PATH_LINE = /^\s*((?:~|\/|[A-Za-z]:[\\/])[^\s].*?)\s*$/;

/** tgmux: the dialog text from `anchor` on, without side panels, blank lines or
 *  the footer status line; at most 14 lines. */
function excerptFrom(screen: string, anchor: RegExp): string | undefined {
  const lines = screen.split(/\r?\n/);
  const at = lines.findIndex(line => anchor.test(line));
  if (at < 0) return undefined;
  const out = lines.slice(at)
    .map(line => line.replace(/\s*[╭│╰].*$/, '').trimEnd())
    .filter(line => line.trim() && !/^[\s─-]+$/.test(line));
  return out.slice(0, 14).join('\n') || undefined;
}

function folderAfter(screen: string, anchor: RegExp): string | undefined {
  const lines = screen.split(/\r?\n/);
  const at = lines.findIndex(line => anchor.test(line));
  if (at < 0) return undefined;
  for (const line of lines.slice(at + 1, at + 4)) {
    if (!line.trim()) continue;
    const m = PATH_LINE.exec(line);
    return m ? m[1] : undefined;
  }
  return undefined;
}

export function detectCliStartupBlocker(rawScreen: string): CliStartupBlocker | null {
  // The default tmux backend captures with `capture-pane -e`: every line can
  // open with SGR colour codes, which would break the line-start anchors and
  // can split a phrase. Rules see the rendered text only.
  const screen = stripAnsiScreenText(rawScreen ?? '');
  if (!screen) return null;
  for (const rule of RULES) {
    if (!rule.all.every(pattern => pattern.test(screen))) continue;
    const folder = rule.folderAfter ? folderAfter(screen, rule.folderAfter) : undefined;
    const excerpt = rule.excerptFrom ? excerptFrom(screen, rule.excerptFrom) : undefined;
    return { kind: rule.kind, rule: rule.rule, ...(folder ? { folder } : {}), ...(excerpt ? { excerpt } : {}) };
  }
  return null;
}

/** Identity of a blocker for "notify once" bookkeeping. */
export function startupBlockerKey(blocker: CliStartupBlocker): string {
  return `${blocker.kind}:${blocker.folder ?? ''}`;
}

/** Sign-in / API-key wording and credential-shaped values, matched anywhere
 *  on the screen. Deliberately broad and OUTBOUND-ONLY: it decides whether a
 *  screen's text may leave the terminal (a stuck card's screen tail, a submit
 *  notice), never whether input is held — a false positive only drops a tail.
 *  Wording from the shipped binaries (strings):
 *   - Claude Code 2.1.318 OAuth: "Browser didn't open? Use the url below to
 *     sign in", "Paste code here if prompted >"
 *   - Codex 0.164.0: "Finish signing in via your browser", "If your browser
 *     did not open, navigate to this URL to authenticate:", "Paste or type
 *     your API key below", device code: "Follow these steps to sign in with
 *     ChatGPT using device code authorization:", "2. Enter this one-time code" */
const CREDENTIAL_SCREEN_TEXT = new RegExp([
  String.raw`Use the url below to sign in`,
  String.raw`Paste code here`,
  String.raw`Finish signing in via your browser`,
  String.raw`navigate to this URL to authenticate`,
  String.raw`one-time code`,
  String.raw`device code`,
  String.raw`Paste or type your API key`,
  // OAuth / PKCE query parameters of a sign-in link.
  String.raw`[?&](?:state|code_challenge|code)=`,
  // Key-shaped values and "api key: …" / "api_key=…" assignments.
  String.raw`\bsk-[A-Za-z0-9_-]{8,}`,
  String.raw`api[_ -]?key\s*[:=]`,
].join('|'), 'i');

/** Whether a screen may show a sign-in link, a device / one-time code or an
 *  API key: a recognised login / API-key startup dialog, or any credential
 *  wording / value (CREDENTIAL_SCREEN_TEXT). Its text must not be forwarded. */
export function screenMayShowCredential(rawScreen: string): boolean {
  const kind = detectCliStartupBlocker(rawScreen)?.kind;
  if (kind === 'login' || kind === 'api_key') return true;
  return CREDENTIAL_SCREEN_TEXT.test(stripAnsiScreenText(rawScreen ?? ''));
}
