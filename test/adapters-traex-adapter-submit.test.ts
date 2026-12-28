// Adapted from botmux (MIT), test/traex-adapter-submit.test.ts (cases for botmux-only features left out). See THIRD_PARTY_NOTICES.md.
import { afterEach, beforeEach, describe, expect, it, vi } from './fixtures/vitest-shim.js';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { openDatabaseSyncNow } from '../src/adapters/services/sqlite-compat.js';
import { discoverRolloutSessions } from '../src/adapters/services/resumable-session-discovery.js';
import { traexRolloutUserInputs, traexSessionIdFromRolloutPath } from '../src/adapters/services/traex-transcript.js';
import { traeSessionsRoot } from '../src/adapters/services/traex-paths.js';
import type { PtyHandle } from '../src/adapters/cli/types.js';
import { traexTerminalSessionIsBound, refreshTraexTerminalSession } from '../src/adapters/services/traex-terminal-session.js';

// TRAE submit verification polls the global submit log history.jsonl (written
// at SUBMIT time), NOT the per-session rollout. This mirrors the codex adapter
// and is the fix for the false "submission couldn't be confirmed" warning that
// fired when a type-ahead follow-up was parked mid-turn.
//
// history.jsonl is a GLOBAL file shared by every TRAE pane under one TRAE_HOME,
// so a sibling pane's identical text (e.g. a bare adopt-mode reply with no
// unique <session_id>) can surface a FOREIGN session id. The adapter therefore
// separates two facts:
//   - the text match CONFIRMS the submit (ownership-independent — always);
//   - the reported session id is only RETURNED when this pid provably holds
//     that rollout open (fail closed otherwise), so persist/attach never binds
//     an unverified id.
// These tests drive a PTY whose Enter appends the pasted text to history.jsonl,
// and — for the ownership path — hold the matching rollout file open in a real
// child process so /proc/<pid>/fd resolves.

const SID_1 = '00000000-0000-7000-8000-000000000001';
const SID_2 = '00000000-0000-7000-8000-000000000002';
let traeHome: string;
let historyPath: string;
let previousTraeHome: string | undefined;
let previousScale: string | undefined;
const holders: ChildProcess[] = [];

function historyLine(sid: string, text: string): string {
  return `${JSON.stringify({ session_id: sid, ts: 1785900000, text })}\n`;
}

function seedHistory(sid: string, text: string): void {
  mkdirSync(join(traeHome, 'cli'), { recursive: true });
  appendFileSync(historyPath, historyLine(sid, text));
}

/** Create the rollout file for `sid` and hold it open in a real child process,
 *  returning that pid. findTraexRolloutSetByPid(pid) then sees the rollout via
 *  /proc/<pid>/fd, so the adapter's ownership gate admits the sid. */
async function spawnRolloutHolder(sid: string): Promise<number> {
  const dir = join(traeHome, 'cli', 'sessions', '2026', '08', '05');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-2026-08-05T00-00-00-${sid}.jsonl`);
  writeFileSync(path, historyLine(sid, 'rollout seed'));
  // `tail -f` keeps an fd open on the file until we kill it.
  const child = spawn('tail', ['-f', path], { stdio: ['ignore', 'pipe', 'ignore'] });
  holders.push(child);
  // Its initial output proves the file is open; a fixed sleep can expire
  // before the child runs when other regression files start concurrently.
  await once(child.stdout!, 'data');
  return child.pid!;
}

/** A PTY whose first Enter appends the pasted text to history.jsonl under the
 *  given session id — the submit-time write TRAE performs. Optional cliPid wires
 *  the adapter's ownership gate. */
function ptyThatCommits(sid: string, cliPid?: number): PtyHandle & {
  pasteText: ReturnType<typeof vi.fn>;
  sendSpecialKeys: ReturnType<typeof vi.fn>;
} {
  let pasted = '';
  let committed = false;
  return {
    write: vi.fn(),
    cliPid,
    pasteText: vi.fn((text: string) => { pasted = text; }),
    sendSpecialKeys: vi.fn((key: string) => {
      if (key === 'Enter' && !committed) {
        committed = true;
        mkdirSync(join(traeHome, 'cli'), { recursive: true });
        appendFileSync(historyPath, historyLine(sid, pasted));
      }
    }),
  };
}

function ptyThatNeverCommits(cliPid?: number): PtyHandle & {
  pasteText: ReturnType<typeof vi.fn>;
  sendSpecialKeys: ReturnType<typeof vi.fn>;
} {
  return { write: vi.fn(), cliPid, pasteText: vi.fn(), sendSpecialKeys: vi.fn() };
}

/** A PTY whose Enter appends the SAME pasted text TWICE — first under a foreign
 *  sibling's session id, THEN under the owned one (both in the same callback, so
 *  both are present by the adapter's first probe). The adapter must skip the
 *  foreign line and return the owned id. See ptyForeignNowOwnedLater for the
 *  harder async-timing variant. */
function ptyForeignThenOwned(foreignSid: string, ownedSid: string, cliPid?: number): PtyHandle & {
  pasteText: ReturnType<typeof vi.fn>;
  sendSpecialKeys: ReturnType<typeof vi.fn>;
} {
  let pasted = '';
  let committed = false;
  return {
    write: vi.fn(),
    cliPid,
    pasteText: vi.fn((text: string) => { pasted = text; }),
    sendSpecialKeys: vi.fn((key: string) => {
      if (key === 'Enter' && !committed) {
        committed = true;
        mkdirSync(join(traeHome, 'cli'), { recursive: true });
        appendFileSync(historyPath, historyLine(foreignSid, pasted));  // sibling first
        appendFileSync(historyPath, historyLine(ownedSid, pasted));    // ours next
      }
    }),
  };
}

/** The hard async-timing variant: on Enter the FOREIGN line lands immediately,
 *  but the OWNED line is written by a timer strictly AFTER the adapter's first
 *  poll (delayMs). This reproduces Codex's reproduction — a matcher that settles
 *  on the first any-text sighting would return {submitted:true} with no id at
 *  ~200ms and never re-scan for the owned line. The adapter must keep polling
 *  (enumeration available) until the owned line surfaces, then return ownedSid. */
function ptyForeignNowOwnedLater(
  foreignSid: string, ownedSid: string, cliPid: number, delayMs: number,
): PtyHandle & { pasteText: ReturnType<typeof vi.fn>; sendSpecialKeys: ReturnType<typeof vi.fn>; timers: NodeJS.Timeout[] } {
  let pasted = '';
  let committed = false;
  const timers: NodeJS.Timeout[] = [];
  return {
    write: vi.fn(),
    cliPid,
    timers,
    pasteText: vi.fn((text: string) => { pasted = text; }),
    sendSpecialKeys: vi.fn((key: string) => {
      if (key === 'Enter' && !committed) {
        committed = true;
        mkdirSync(join(traeHome, 'cli'), { recursive: true });
        appendFileSync(historyPath, historyLine(foreignSid, pasted));  // foreign lands now
        timers.push(setTimeout(() => {
          appendFileSync(historyPath, historyLine(ownedSid, pasted));   // owned lands later
        }, delayMs));
      }
    }),
  };
}

describe.sequential('TRAE adapter submit verification (history.jsonl)', () => {
  it('binds an adopted shared-daemon input from its unique receipt while rejecting a sibling with the same user text', async () => {
    const pty = ptyThatCommits(SID_1, process.pid);
    const send = pty.sendSpecialKeys.getMockImplementation()!;
    pty.sendSpecialKeys.mockImplementation(key => {
      if (key === 'Enter') seedHistory(SID_2, 'continue');
      send(key);
    });
    const result = await createTraexAdapter().writeInput(pty, 'continue', { correlateTranscript: true });
    expect(result).toMatchObject({ submitted: true, cliSessionId: SID_1, ownershipProven: true });
    expect(traexTerminalSessionIsBound(pty, SID_1)).toBe(true);
    expect(traexTerminalSessionIsBound(pty, SID_2)).toBe(false);
    expect(pty.sendSpecialKeys).toHaveBeenCalledExactlyOnceWith('Enter');
  });

  it('refuses to paste while a native status query is unconfirmed, then accepts input once the composer is clean', async () => {
    const idleViewport = (input: string) => ({
      viewport: `latest answer\n❯ ${input}\n▀▀▀▀▀\n  GPT-6 · ~/work · Context 79% left\n  ? for shortcuts`,
      cursor: { x: 2, y: 1 },
    });
    let state = idleViewport('Implement {feature}');
    const pty: PtyHandle & { pasteText: ReturnType<typeof vi.fn>; sendSpecialKeys: ReturnType<typeof vi.fn> } = {
      cliPid: process.pid,
      write: vi.fn(),
      pasteText: vi.fn(),
      sendText: vi.fn((text: string) => { state = idleViewport(text); }),
      // A failed Enter leaves the /status draft in the composer and the query unconfirmed.
      sendSpecialKeys: vi.fn(() => false),
      captureInputState: () => state,
    };
    const resolution = await refreshTraexTerminalSession(pty);
    expect(resolution).toEqual({ kind: 'unavailable' });

    const blocked = await createTraexAdapter().writeInput(pty, 'queued task');
    expect(blocked).toMatchObject({ submitted: false, submissionDisposition: 'untouched' });
    expect(blocked.failureReason).toContain('status');
    expect(pty.pasteText).not.toHaveBeenCalled();
    expect(pty.write).not.toHaveBeenCalled();

    // A positively empty composer releases the gate; the next write is attempted normally.
    state = idleViewport('Implement {feature}');
    const released = await createTraexAdapter().writeInput(pty, 'queued task');
    expect(released.submitted).toBe(false);
    expect(pty.pasteText).toHaveBeenCalledOnce();
  });

  it('never presses Enter for a correlated write after the frontend PID generation changes', async () => {
    const pty: PtyHandle & { pasteText: ReturnType<typeof vi.fn>; sendSpecialKeys: ReturnType<typeof vi.fn> } = {
      cliPid: process.pid,
      write: vi.fn(),
      // The backend is replaced between paste and submit (cliRestart / rewired leaf).
      pasteText: vi.fn(() => { pty.cliPid = process.pid + 1; }),
      sendSpecialKeys: vi.fn(),
    };
    const result = await createTraexAdapter().writeInput(pty, 'generation guarded', { correlateTranscript: true });
    expect(result.submitted).toBe(false);
    expect(pty.sendSpecialKeys).not.toHaveBeenCalled();
    expect(pty.write).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    previousTraeHome = process.env.TRAE_HOME;
    previousScale = process.env.BOTMUX_TIME_SCALE;
    traeHome = mkdtempSync(join(tmpdir(), 'traex-adapter-'));
    historyPath = join(traeHome, 'cli', 'history.jsonl');
    process.env.TRAE_HOME = traeHome;
    process.env.BOTMUX_TIME_SCALE = '0.01';
  });

  afterEach(() => {
    while (holders.length) { try { holders.pop()!.kill('SIGKILL'); } catch { /* ignore */ } }
    if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
    else process.env.TRAE_HOME = previousTraeHome;
    if (previousScale === undefined) delete process.env.BOTMUX_TIME_SCALE;
    else process.env.BOTMUX_TIME_SCALE = previousScale;
    rmSync(traeHome, { recursive: true, force: true });
  });

  // ── Submit confirmation (ownership-INDEPENDENT — the original bug fix) ──

  it('confirms the first submit even when history.jsonl does not exist yet (lazy-created)', async () => {
    // No history file on disk — TRAE creates it on the first submit. baseByte=0
    // and the appended line matches, so the submit is confirmed (unlike the old
    // SQLite path, which failed closed before writing). No cliPid → no id, but
    // the submit is still confirmed (never a false submit_unconfirmed).
    const adapter = createTraexAdapter('/bin/traex');
    const pty = ptyThatCommits(SID_1);

    const result = await adapter.writeInput(pty, 'the very first prompt');

    expect(result).toEqual({ submitted: true });
    expect(pty.pasteText).toHaveBeenCalledWith('the very first prompt');
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Enter');
  });

  it('preserves @ file mentions in normal user input', async () => {
    const adapter = createTraexAdapter('/bin/traex');
    const prompt = 'inspect @src/index.ts';
    const pty = ptyThatCommits(SID_1);

    const result = await adapter.writeInput(pty, prompt);

    expect(result).toEqual({ submitted: true });
    expect(pty.pasteText).toHaveBeenCalledWith(prompt);
  });

  it('confirms a later turn from the history.jsonl delta, ignoring earlier lines', async () => {
    seedHistory(SID_1, 'the immutable first prompt');
    const adapter = createTraexAdapter('/bin/traex');
    const pty = ptyThatCommits(SID_1);

    const result = await adapter.writeInput(pty, 'a different second prompt');

    expect(result).toEqual({ submitted: true });
    // baseByte was captured after the seeded line, so only the new submit counts.
    expect(pty.sendSpecialKeys).toHaveBeenCalledTimes(1);
  });

  it('confirms a mid-turn type-ahead follow-up (the false-warning regression)', async () => {
    // Simulates the reported bug: a follow-up sent while a turn is running. TRAE
    // parks it but writes history.jsonl immediately, so writeInput confirms it
    // in-band instead of returning { submitted: false } → false warning. Submit
    // confirmation must NOT depend on pid ownership.
    seedHistory(SID_1, '<botmux_routing>opening turn</botmux_routing>');
    const adapter = createTraexAdapter('/bin/traex');
    const followUp = `<session_id>bm</session_id>\n\n<user_message>\nfollow-up while busy\n</user_message>`;
    const pty = ptyThatCommits(SID_1);

    const result = await adapter.writeInput(pty, followUp);

    expect(result).toEqual({ submitted: true });
  });

  it('returns submitted:false + recheck when the submit never reaches history.jsonl', async () => {
    seedHistory(SID_1, 'prior turn');
    const adapter = createTraexAdapter('/bin/traex');
    const pty = ptyThatNeverCommits();

    const result = await adapter.writeInput(pty, 'stuck in composer');

    expect(result).toMatchObject({ submitted: false });
    expect(typeof (result as any).recheck).toBe('function');
    // A recheck once the file finally records it flips to confirmed (no owning
    // pid → confirmed without an id).
    appendFileSync(historyPath, historyLine(SID_1, 'stuck in composer'));
    const late = await (result as any).recheck();
    expect(late).toEqual({ submitted: true });
  });

  it('P2-1: deferred recheck does not confirm a pre-baseByte same-text line after truncation', async () => {
    // The identical text was submitted in an EARLIER turn and already sits in
    // history.jsonl before this write's baseByte, followed by noise.
    const prompt = 'identical prompt from an earlier turn';
    mkdirSync(join(traeHome, 'cli'), { recursive: true });
    writeFileSync(
      historyPath,
      historyLine(SID_1, prompt) + historyLine(SID_2, `noise ${'x'.repeat(120)}`),
    );
    const adapter = createTraexAdapter('/bin/traex');
    const pty = ptyThatNeverCommits();

    const result = await adapter.writeInput(pty, prompt);
    expect(result).toMatchObject({ submitted: false });
    expect(typeof (result as any).recheck).toBe('function');

    // This submit's Enter never wrote a receipt; truncation leaves only the
    // pre-baseByte same-text prefix. The recheck must stay unconfirmed rather
    // than falsely settling the quarantine / suppressing the warning.
    writeFileSync(historyPath, historyLine(SID_1, prompt));
    const late = await (result as any).recheck();
    expect(late).toBe(false);
  });

  it.each(['launcher', 'missing'] as const)('late recheck follows a %s ownership PID rewired after the write', async initial => {
    const ownedPid = await spawnRolloutHolder(SID_1);
    const launcher = initial === 'launcher' ? spawn('sleep', ['60'], { stdio: 'ignore' }) : undefined;
    if (launcher) holders.push(launcher);
    await new Promise(r => setTimeout(r, 150));
    const pty = ptyThatNeverCommits(initial === 'launcher' ? launcher!.pid : undefined);
    const result = await createTraexAdapter('/bin/traex').writeInput(pty, 'late after pid rewire');
    expect(result?.submitted).toBe(false);

    // The worker's asynchronous launcher/late-PID resolver rewires the SAME
    // backend after writeInput returned its receipt closure.
    pty.cliPid = ownedPid;
    seedHistory(SID_1, 'late after pid rewire');
    expect(await result!.recheck!()).toEqual({ submitted: true, cliSessionId: SID_1, ownershipProven: true });
  });

  it('late recovery distinguishes an owned receipt from foreign same-text history', async () => {
    const ownedPid = await spawnRolloutHolder(SID_1);
    await new Promise(r => setTimeout(r, 150));
    const pty = ptyThatNeverCommits(ownedPid);
    const result = await createTraexAdapter('/bin/traex').writeInput(pty, 'late owned receipt');
    expect(result?.submitted).toBe(false);
    expect(result?.recheck).toBeTypeOf('function');
    seedHistory(SID_2, 'late owned receipt');
    expect(await result!.recheck!()).toEqual({ submitted: true });
    seedHistory(SID_1, 'late owned receipt');
    expect(await result!.recheck!()).toEqual({ submitted: true, cliSessionId: SID_1, ownershipProven: true });
    expect(pty.pasteText).toHaveBeenCalledTimes(1);
    const enters = pty.sendSpecialKeys.mock.calls.length;
    await result!.recheck!();
    expect(pty.sendSpecialKeys).toHaveBeenCalledTimes(enters);
  });

  // A tmux send-keys timeout makes sendSpecialKeys return false even though the
  // key may still have reached the pane. writeInput must treat only a thrown
  // error as failure: keep polling history, and still hand back a recheck
  // closure when nothing lands — otherwise the worker's parked-draft recovery
  // chain is skipped (no recheck → attribution mark dropped at the warning).
  it('keeps polling after a false Enter return when the key actually landed', async () => {
    const adapter = createTraexAdapter('/bin/traex');
    let pasted = '';
    const pty: PtyHandle & { pasteText: ReturnType<typeof vi.fn>; sendSpecialKeys: ReturnType<typeof vi.fn> } = {
      write: vi.fn(),
      pasteText: vi.fn((text: string) => { pasted = text; }),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key === 'Enter') {
          mkdirSync(join(traeHome, 'cli'), { recursive: true });
          appendFileSync(historyPath, historyLine(SID_1, pasted));
        }
        return false;
      }),
    };

    const result = await adapter.writeInput(pty, 'enter reported false but landed');

    expect(result).toEqual({ submitted: true });
  });

  it('still returns a recheck closure after a false Enter return with no history line', async () => {
    seedHistory(SID_1, 'prior turn');
    const adapter = createTraexAdapter('/bin/traex');
    const pty: PtyHandle & { pasteText: ReturnType<typeof vi.fn>; sendSpecialKeys: ReturnType<typeof vi.fn> } = {
      write: vi.fn(),
      pasteText: vi.fn(),
      sendSpecialKeys: vi.fn(() => false),
    };

    const result = await adapter.writeInput(pty, 'enter reported false and lost');

    expect(result).toMatchObject({ submitted: false });
    expect(typeof (result as any).recheck).toBe('function');
  });

  it('honors a rejected fallback write for one-shot composer rescue', () => {
    const pty: PtyHandle & { write: ReturnType<typeof vi.fn> } = { write: vi.fn(() => false) };

    expect(createTraexAdapter('/bin/traex').pressComposerSubmit?.(pty)).toBe(false);
    expect(pty.write).toHaveBeenCalledExactlyOnceWith('\r');
  });

  // ── Session-id ownership (only RETURN a pid-owned id) ──

  it('returns the session id when THIS pid provably owns the rollout', async () => {
    const ownedPid = await spawnRolloutHolder(SID_1);
    // Give tail a beat to open the fd.
    await new Promise(r => setTimeout(r, 150));
    const adapter = createTraexAdapter('/bin/traex');
    const pty = ptyThatCommits(SID_1, ownedPid);

    const result = await adapter.writeInput(pty, 'owned submit');

    expect(result).toEqual({ submitted: true, cliSessionId: SID_1, ownershipProven: true });
  });

  it('confirms the submit but WITHHOLDS a foreign sibling id the pid does not own', async () => {
    // The classic collision: our pid owns SID_1's rollout, but a sibling pane
    // wrote the SAME text first under SID_2. The history match may surface
    // SID_2; ownership gating must refuse to return it (would misbind resume /
    // bridge to a foreign session) while still confirming our submit.
    const ownedPid = await spawnRolloutHolder(SID_1);
    await new Promise(r => setTimeout(r, 150));
    const adapter = createTraexAdapter('/bin/traex');
    // PTY commits the text under the FOREIGN SID_2 (sibling won the race).
    const pty = ptyThatCommits(SID_2, ownedPid);

    const result = await adapter.writeInput(pty, 'duplicate text across panes');

    expect(result).toEqual({ submitted: true });
    expect((result as any).cliSessionId).toBeUndefined();
  });

  it('returns the OWNED id when a foreign sibling line is written first, ours later', async () => {
    // Codex regression: an unfiltered matcher returns at the FIRST matching line,
    // so a foreign-first line would mask our owned line and drop the id even
    // though we own a later one. With an enumerable pid, the owned scan skips the
    // foreign line and keeps scanning to ours — returning SID_1, not undefined.
    const ownedPid = await spawnRolloutHolder(SID_1);
    await new Promise(r => setTimeout(r, 150));
    const adapter = createTraexAdapter('/bin/traex');
    const pty = ptyForeignThenOwned(SID_2, SID_1, ownedPid);

    const result = await adapter.writeInput(pty, 'duplicate text foreign-first');

    expect(result).toEqual({ submitted: true, cliSessionId: SID_1, ownershipProven: true });
  });

  it('keeps polling past a foreign-first sighting until the OWNED line lands later (async timing)', async () => {
    // Codex's timing reproduction: on Enter the foreign line lands immediately,
    // the owned line ~400ms later — strictly after the adapter's first probe. A
    // matcher that settled on the first any-text sighting would return
    // {submitted:true} with NO id at ~200ms and never re-scan. Enumeration is
    // available (real owning pid), so the adapter must keep polling until the
    // owned line surfaces and return SID_1. Run at REAL time (no BOTMUX_TIME_SCALE)
    // so the 200ms+800ms cadence spans the 400ms owned-line timer.
    delete process.env.BOTMUX_TIME_SCALE;
    const ownedPid = await spawnRolloutHolder(SID_1);
    await new Promise(r => setTimeout(r, 150));
    const adapter = createTraexAdapter('/bin/traex');
    const pty = ptyForeignNowOwnedLater(SID_2, SID_1, ownedPid, 400);

    const result = await adapter.writeInput(pty, 'duplicate text owned-later');
    for (const t of pty.timers) clearTimeout(t);

    expect(result).toEqual({ submitted: true, cliSessionId: SID_1, ownershipProven: true });
  });

  it('withholds the id when fd enumeration is unavailable (pid not running)', async () => {
    // A pid that isn't a live rollout holder → findTraexRolloutSetByPid returns
    // an empty set (or undefined); either way, fail closed on the id but still
    // confirm the submit.
    const adapter = createTraexAdapter('/bin/traex');
    const pty = ptyThatCommits(SID_1, 2 ** 22); // almost-certainly-dead pid

    const result = await adapter.writeInput(pty, 'no owner submit');

    expect(result).toEqual({ submitted: true });
  });

  it('keeps the botmux-ask fallback skill for non-RPC TraeX sessions', () => {
    const adapter = createTraexAdapter('/bin/traex');

    expect(adapter.asksViaHook).toBe(false);
    expect(adapter.hookInstall).toBeUndefined();
  });

});
