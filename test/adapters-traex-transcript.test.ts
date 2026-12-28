// Adapted from botmux (MIT), test/traex-transcript.test.ts (cases for botmux-only features left out). See THIRD_PARTY_NOTICES.md.
import { afterEach, beforeEach, describe, expect, it, vi } from './fixtures/vitest-shim.js';
import { appendFileSync, chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CODEX_CONNECTION_ERROR_CODE, CODEX_RATE_LIMIT_ERROR_CODE } from '../src/adapters/services/codex-transcript.js';
import {
  bridgePostText,
  isBridgeNothingToSendFinal,
  shouldEmitEmptyCompletedBridgeFallback,
  structuredFallbackKind,
} from '../src/adapters/services/bridge-fallback-gate.js';
import {
  drainTraexRollout,
  findTraexRolloutSetByPid,
  findTraexRolloutBySessionId,
  findTraexSessionIdByBotmuxSessionId,
  findTraexThreadByPid,
  readLatestTraexRuntime,
  readTraexRolloutEvents,
  traexHistoryMatchDelta,
  createTraexHistoryDeltaCursor,
  traexHistorySize,
  traexHistorySidIsOwned,
  traexSessionIdFromRolloutPath,
  readTraexThreadDetails,
  readTraexThreadIndex,
  readTraexThreadTitle,
} from '../src/adapters/services/traex-transcript.js';
import { openDatabaseSyncNow } from '../src/adapters/services/sqlite-compat.js';

const SID = '00000000-0000-7000-8000-000000000001';
let dir: string;
let path: string;

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function user(
  text: string,
  timestamp = '2000-01-01T00:00:01.000Z',
  turnId?: string,
) {
  return {
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'user_message',
      message: text,
      images: [],
      local_images: [],
      text_elements: [],
      ...(turnId ? { turn_id: turnId } : {}),
    },
  };
}

function itemCompleted(
  item: { type: string; id: string; content: Array<{ type: string; text: string }> },
  turnId = '00000000-0000-7000-8000-000000000010',
  timestamp = '2000-01-01T00:00:01.000Z',
) {
  return {
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      thread_id: SID,
      turn_id: turnId,
      item,
      completed_at_ms: Date.parse(timestamp),
    },
  };
}

function userResponseItem(text: string, timestamp = '2000-01-01T00:00:01.000Z') {
  return {
    timestamp,
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text }],
    },
  };
}

function assistantProgress(text: string) {
  return {
    timestamp: '2000-01-01T00:00:02.000Z',
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'assistant',
      // TRAE rollout shape: no phase. These records are emitted during
      // tool use and therefore must never close a turn.
      content: [{ type: 'output_text', text }],
    },
  };
}

function taskComplete(lastAgentMessage?: string) {
  return {
    timestamp: '2000-01-01T00:00:03.000Z',
    type: 'event_msg',
    payload: {
      type: 'task_complete',
      turn_id: '00000000-0000-7000-8000-000000000010',
      ...(lastAgentMessage === undefined ? {} : { last_agent_message: lastAgentMessage }),
      completed_at: 946_684_803,
      duration_ms: 1_000,
    },
  };
}

function agentMessage(text: string, phase: 'commentary' | 'final_answer' = 'commentary') {
  return {
    timestamp: '2000-01-01T00:00:02.000Z',
    type: 'event_msg',
    payload: {
      type: 'agent_message',
      message: text,
      phase,
      memory_citation: null,
    },
  };
}

function historyAppend(items: unknown[], timestamp = '2000-01-01T00:00:02.000Z') {
  return {
    timestamp,
    type: 'history_mutation',
    payload: {
      version: 1,
      commit_id: 'commit-1',
      turn_id: '00000000-0000-7000-8000-000000000010',
      operation: 'append',
      items,
    },
  };
}

function traexResponseItem(item: object, turnId?: string) {
  return {
    timestamp: '2000-01-01T00:00:02.000Z',
    type: 'response_item',
    payload: {
      ...item,
      ...(turnId ? { internal_chat_message_metadata_passthrough: { turn_id: turnId } } : {}),
    },
  };
}

function canonicalCompletion(item: unknown, timestamp = '2000-01-01T00:00:01.000Z') {
  return {
    ...historyAppend([], timestamp),
    payload: {
      ...historyAppend([]).payload,
      display_completions: [{
        thread_id: SID,
        turn_id: '00000000-0000-7000-8000-000000000010',
        item,
        started_at_ms: Date.parse(timestamp),
        completed_at_ms: Date.parse(timestamp),
      }],
    },
  };
}

// 0.208-shaped mutation that mirrors the UI completion both in
// display_completions AND as a model-visible response item in `items`.
function historyDisplayCompletion(
  item: { type: string; id: string; content: Array<{ type: string; text: string }> },
  turnId = '00000000-0000-7000-8000-000000000010',
  timestamp = '2000-01-01T00:00:01.000Z',
) {
  return {
    timestamp,
    type: 'history_mutation',
    payload: {
      version: 1,
      commit_id: 'commit-display',
      turn_id: turnId,
      operation: 'append',
      display_completions: [{
        thread_id: SID,
        turn_id: turnId,
        item,
        started_at_ms: Date.parse(timestamp),
        completed_at_ms: Date.parse(timestamp),
      }],
      items: [{
        type: 'message',
        id: item.id,
        role: item.type === 'UserMessage' ? 'user' : 'assistant',
        content: item.content.map(block => ({
          type: item.type === 'UserMessage' ? 'input_text' : 'output_text',
          text: block.text,
        })),
        ...(item.type === 'AgentMessage' ? { phase: 'final_answer' } : {}),
      }],
    },
  };
}


// Dialect that dropped the `phase` field (cf. codex >= 0.146): the record
// carries no phase at all, so commentary and final are byte-identical.
function agentMessageNoPhase(text: string) {
  return {
    timestamp: '2000-01-01T00:00:02.000Z',
    type: 'event_msg',
    payload: {
      type: 'agent_message',
      message: text,
      memory_citation: null,
    },
  };
}

function taskCompleteWithError(error: unknown, lastAgentMessage?: string) {
  return {
    timestamp: '2000-01-01T00:00:03.000Z',
    type: 'event_msg',
    payload: {
      type: 'task_complete',
      turn_id: '00000000-0000-7000-8000-000000000010',
      ...(lastAgentMessage === undefined ? {} : { last_agent_message: lastAgentMessage }),
      error,
      completed_at: 946_684_803,
      duration_ms: 1_000,
    },
  };
}

function turnAborted(reason: unknown = 'interrupted') {
  return {
    timestamp: '2000-01-01T00:00:03.000Z',
    type: 'event_msg',
    payload: {
      type: 'turn_aborted',
      turn_id: '00000000-0000-7000-8000-000000000010',
      reason,
      completed_at: 946_684_803,
      duration_ms: 1_000,
    },
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'traex-transcript-'));
  path = join(dir, `rollout-2000-01-01T00-00-00-${SID}.jsonl`);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('findTraexRolloutBySessionId', () => {
  it('extracts the stable session id from legacy and resumed-segment filenames', () => {
    const resumeTurnId = '00000000-0000-7000-8000-000000000099';
    expect(traexSessionIdFromRolloutPath(`rollout-2026-06-04T12-00-00-${SID}.jsonl`)).toBe(SID);
    expect(traexSessionIdFromRolloutPath(
      `rollout-2026-06-04T12-00-00-${SID}_${resumeTurnId}.jsonl`,
    )).toBe(SID);
    expect(traexSessionIdFromRolloutPath('rollout-not-a-session.jsonl')).toBeUndefined();
    expect(traexSessionIdFromRolloutPath(`notes-${SID}.jsonl`)).toBeUndefined();
    expect(traexSessionIdFromRolloutPath(
      `/tmp/.trae/cli/sessions/2026/06/04/rollout-blobs/tool-results/blob-${SID}.jsonl`,
    )).toBeUndefined();
  });

  it('does not resolve rollout-shaped files inside TRAE sidecar directories', () => {
    const previousTraeHome = process.env.TRAE_HOME;
    const traeHome = join(dir, 'trae-home');
    const sidecarDir = join(traeHome, 'cli', 'sessions', '2026', '06', '04', 'rollout-blobs');
    const internalRollout = join(sidecarDir, `rollout-internal-${SID}.jsonl`);
    const dbPath = join(traeHome, 'cli', 'state_5.sqlite');
    mkdirSync(sidecarDir, { recursive: true });
    writeFileSync(internalRollout, line(user('internal sidecar record')));
    const db = openDatabaseSyncNow(dbPath);
    expect(db).not.toBeNull();
    db!.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
    db!.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(SID, internalRollout);
    db!.close();
    process.env.TRAE_HOME = traeHome;

    try {
      expect(findTraexRolloutBySessionId(SID)).toBeUndefined();
    } finally {
      if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previousTraeHome;
    }
  });

  it('resolves a rollout recorded in the TRAE threads index', () => {
    const previousTraeHome = process.env.TRAE_HOME;
    const traeHome = join(dir, 'trae-home');
    const dayDir = join(traeHome, 'cli', 'sessions', '2026', '06', '04');
    const rollout = join(dayDir, `rollout-2026-06-04T12-00-00-${SID}.jsonl`);
    const dbPath = join(traeHome, 'cli', 'state_5.sqlite');
    mkdirSync(dayDir, { recursive: true });
    writeFileSync(rollout, line(user('indexed rollout')));
    const db = openDatabaseSyncNow(dbPath);
    expect(db).not.toBeNull();
    db!.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
    db!.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(SID, rollout);
    db!.close();
    process.env.TRAE_HOME = traeHome;

    try {
      expect(findTraexRolloutBySessionId(SID)).toBe(rollout);
    } finally {
      if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previousTraeHome;
    }
  });

  it('rejects a threads index path owned by another session and falls back to this session', () => {
    const previousTraeHome = process.env.TRAE_HOME;
    const traeHome = join(dir, 'trae-home');
    const dayDir = join(traeHome, 'cli', 'sessions', '2026', '06', '04');
    const foreignSid = 'ffffffff-ffff-7fff-8fff-ffffffffffff';
    const ownRollout = join(dayDir, `rollout-2026-06-04T11-00-00-${SID}.jsonl`);
    const foreignRollout = join(dayDir, `rollout-2026-06-04T12-00-00-${foreignSid}.jsonl`);
    const dbPath = join(traeHome, 'cli', 'state_5.sqlite');
    mkdirSync(dayDir, { recursive: true });
    writeFileSync(ownRollout, line(user('own rollout')));
    writeFileSync(foreignRollout, line(user('foreign rollout')));
    const db = openDatabaseSyncNow(dbPath);
    expect(db).not.toBeNull();
    db!.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
    db!.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(SID, foreignRollout);
    db!.close();
    process.env.TRAE_HOME = traeHome;

    try {
      expect(findTraexRolloutBySessionId(SID)).toBe(ownRollout);
    } finally {
      if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previousTraeHome;
    }
  });

  it('prefers the indexed resume segment over a stale legacy rollout for the same session', () => {
    const previousTraeHome = process.env.TRAE_HOME;
    const traeHome = join(dir, 'trae-home');
    const legacyDayDir = join(traeHome, 'cli', 'sessions', '2026', '06', '03');
    const resumedDayDir = join(traeHome, 'cli', 'sessions', '2026', '06', '04');
    const legacyRollout = join(legacyDayDir, `rollout-2026-06-03T12-00-00-${SID}.jsonl`);
    const resumeTurnId = '00000000-0000-7000-8000-000000000099';
    const resumedRollout = join(
      resumedDayDir,
      `rollout-2026-06-04T12-00-00-${SID}_${resumeTurnId}.jsonl`,
    );
    const dbPath = join(traeHome, 'cli', 'state_5.sqlite');
    mkdirSync(legacyDayDir, { recursive: true });
    mkdirSync(resumedDayDir, { recursive: true });
    writeFileSync(legacyRollout, line(user('stale legacy rollout')));
    writeFileSync(resumedRollout, line(user('active resumed rollout')));
    const db = openDatabaseSyncNow(dbPath);
    expect(db).not.toBeNull();
    db!.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
    db!.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(SID, resumedRollout);
    db!.close();
    process.env.TRAE_HOME = traeHome;

    try {
      expect(findTraexRolloutBySessionId(SID)).toBe(resumedRollout);
    } finally {
      if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previousTraeHome;
    }
  });

  it('falls back to the canonical date tree when an older threads schema has no rollout_path', () => {
    const previousTraeHome = process.env.TRAE_HOME;
    const traeHome = join(dir, 'trae-home');
    const dayDir = join(traeHome, 'cli', 'sessions', '2026', '06', '04');
    const rollout = join(dayDir, `rollout-2026-06-04T12-00-00-${SID}.jsonl`);
    const dbPath = join(traeHome, 'cli', 'state_5.sqlite');
    mkdirSync(dayDir, { recursive: true });
    writeFileSync(rollout, line(user('fallback rollout')));
    const db = openDatabaseSyncNow(dbPath);
    expect(db).not.toBeNull();
    db!.exec('CREATE TABLE threads (id TEXT PRIMARY KEY)');
    db!.close();
    process.env.TRAE_HOME = traeHome;

    try {
      expect(findTraexRolloutBySessionId(SID)).toBe(rollout);
    } finally {
      if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previousTraeHome;
    }
  });

  it('finds the newest resumed segment when the threads schema has no rollout_path', () => {
    const previousTraeHome = process.env.TRAE_HOME;
    const traeHome = join(dir, 'trae-home');
    const dayDir = join(traeHome, 'cli', 'sessions', '2026', '06', '04');
    const resumeTurnId = '00000000-0000-7000-8000-000000000099';
    const legacyRollout = join(dayDir, `rollout-2026-06-04T11-00-00-${SID}.jsonl`);
    const resumedRollout = join(
      dayDir,
      `rollout-2026-06-04T12-00-00-${SID}_${resumeTurnId}.jsonl`,
    );
    const dbPath = join(traeHome, 'cli', 'state_5.sqlite');
    mkdirSync(dayDir, { recursive: true });
    writeFileSync(legacyRollout, line(user('stale legacy rollout')));
    writeFileSync(resumedRollout, line(user('active resumed rollout')));
    const db = openDatabaseSyncNow(dbPath);
    expect(db).not.toBeNull();
    db!.exec('CREATE TABLE threads (id TEXT PRIMARY KEY)');
    db!.close();
    process.env.TRAE_HOME = traeHome;

    try {
      expect(findTraexRolloutBySessionId(SID)).toBe(resumedRollout);
    } finally {
      if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previousTraeHome;
    }
  });

  it('backs off repeated filesystem misses while keeping discovery bounded', () => {
    const previousTraeHome = process.env.TRAE_HOME;
    const traeHome = join(dir, 'trae-home');
    const dayDir = join(traeHome, 'cli', 'sessions', '2026', '06', '04');
    const rollout = join(dayDir, `rollout-2026-06-04T12-00-00-${SID}.jsonl`);
    mkdirSync(dayDir, { recursive: true });
    process.env.TRAE_HOME = traeHome;
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-04T12:00:00.000Z'));

    try {
      expect(findTraexRolloutBySessionId(SID)).toBeUndefined();
      writeFileSync(rollout, line(user('appeared after miss')));

      vi.advanceTimersByTime(1_000);
      expect(findTraexRolloutBySessionId(SID)).toBeUndefined();
      vi.advanceTimersByTime(999);
      expect(findTraexRolloutBySessionId(SID)).toBeUndefined();
      vi.advanceTimersByTime(1);
      expect(findTraexRolloutBySessionId(SID)).toBe(rollout);
    } finally {
      vi.useRealTimers();
      if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previousTraeHome;
    }
  });

  it('observes a newly indexed rollout during filesystem backoff', () => {
    const previousTraeHome = process.env.TRAE_HOME;
    const traeHome = join(dir, 'trae-home');
    const dayDir = join(traeHome, 'cli', 'sessions', '2026', '06', '04');
    const rollout = join(dayDir, `rollout-2026-06-04T12-00-00-${SID}.jsonl`);
    const dbPath = join(traeHome, 'cli', 'state_5.sqlite');
    mkdirSync(dayDir, { recursive: true });
    process.env.TRAE_HOME = traeHome;
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-04T12:00:00.000Z'));

    try {
      expect(findTraexRolloutBySessionId(SID)).toBeUndefined();

      writeFileSync(rollout, line(user('indexed during backoff')));
      const db = openDatabaseSyncNow(dbPath);
      expect(db).not.toBeNull();
      db!.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
      db!.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(SID, rollout);
      db!.close();
      vi.advanceTimersByTime(1_000);

      expect(findTraexRolloutBySessionId(SID)).toBe(rollout);
    } finally {
      vi.useRealTimers();
      if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previousTraeHome;
    }
  });
});

describe('findTraexThreadByPid', () => {
  it.runIf(process.platform === 'linux')('uses the owned user thread and ignores subagent locks', () => {
    const previousTraeHome = process.env.TRAE_HOME;
    const traeHome = join(dir, 'trae-home');
    const lockDir = join(traeHome, 'cli', 'thread-writer-locks');
    const userId = SID;
    const subagentId = '00000000-0000-7000-8000-000000000002';
    mkdirSync(lockDir, { recursive: true });
    const userLock = join(lockDir, `${userId}.lock`);
    const subagentLock = join(lockDir, `${subagentId}.lock`);
    writeFileSync(userLock, '');
    writeFileSync(subagentLock, '');
    const userFd = openSync(userLock, 'r');
    const subagentFd = openSync(subagentLock, 'r');
    const db = openDatabaseSyncNow(join(traeHome, 'cli', 'state_5.sqlite'))!;
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, first_user_message TEXT, updated_at_ms INTEGER, thread_source TEXT)');
    const userTitle = `${'a'.repeat(77)}\n😀bc`;
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run(userId, userTitle, 'fallback', 1, 'user');
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run(
      subagentId, '内部子任务', 'internal', 2, 'subagent',
    );
    db.close();
    process.env.TRAE_HOME = traeHome;
    let userFdOpen = true;

    try {
      expect(findTraexThreadByPid(process.pid)).toEqual({
        cliSessionId: userId,
        title: `${'a'.repeat(77)} 😀…`,
      });
      closeSync(userFd);
      userFdOpen = false;
      expect(findTraexThreadByPid(process.pid)).toBeUndefined();
    } finally {
      if (userFdOpen) closeSync(userFd);
      closeSync(subagentFd);
      if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previousTraeHome;
    }
  });

  it.runIf(process.platform === 'linux')('strips the bare follow-up formatting block from the DB title (#2716)', () => {
    const previousTraeHome = process.env.TRAE_HOME;
    const traeHome = join(dir, 'trae-home-bare');
    const lockDir = join(traeHome, 'cli', 'thread-writer-locks');
    const userId = '00000000-0000-7000-8000-000000000003';
    mkdirSync(lockDir, { recursive: true });
    const lockPath = join(lockDir, `${userId}.lock`);
    writeFileSync(lockPath, '');
    const fd = openSync(lockPath, 'r');
    const db = openDatabaseSyncNow(join(traeHome, 'cli', 'state_5.sqlite'))!;
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, first_user_message TEXT, updated_at_ms INTEGER, thread_source TEXT)');
    const bareTitle = '继续看一下这个 PR\n\n<botmux_formatting>短进度优先纯文本；强调仅包短词或无中文标点的短语，标点和后文放在 `**` 外。</botmux_formatting>';
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run(userId, bareTitle, 'fallback', 1, 'user');
    db.close();
    process.env.TRAE_HOME = traeHome;
    try {
      expect(findTraexThreadByPid(process.pid)).toEqual({
        cliSessionId: userId,
        title: '继续看一下这个 PR',
      });
    } finally {
      closeSync(fd);
      if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previousTraeHome;
    }
  });
});

describe('drainTraexRollout', () => {
  it('tags events from a resumed segment with the stable session id', () => {
    const turnId = '00000000-0000-7000-8000-000000000099';
    path = join(dir, `rollout-2000-01-01T00-00-00-${SID}_${turnId}.jsonl`);
    writeFileSync(path, [
      line(user('segmented input', '2000-01-01T00:00:01.000Z', turnId)),
      line({
        ...taskComplete('segmented final'),
        payload: { ...taskComplete('segmented final').payload, turn_id: turnId },
      }),
    ].join(''));

    expect(drainTraexRollout(path, 0).events).toEqual([
      expect.objectContaining({ kind: 'user', sourceSessionId: SID, sourceTurnId: turnId }),
      expect.objectContaining({
        kind: 'assistant_final', text: 'segmented final', sourceSessionId: SID, sourceTurnId: turnId,
      }),
    ]);
  });

  it('does not recover completion text from another thread inside a resumed segment', () => {
    const turnId = '00000000-0000-7000-8000-000000000099';
    const foreignSid = 'ffffffff-ffff-7fff-8fff-ffffffffffff';
    path = join(dir, `rollout-2000-01-01T00-00-00-${SID}_${turnId}.jsonl`);
    const foreignCompletion = historyDisplayCompletion({
      type: 'AgentMessage',
      id: 'foreign-agent',
      content: [{ type: 'Text', text: 'must not escape from the foreign thread' }],
    }, turnId, '2000-01-01T00:00:02.000Z');
    foreignCompletion.payload.display_completions[0].thread_id = foreignSid;
    writeFileSync(path, [
      line(user('segmented input', '2000-01-01T00:00:01.000Z', turnId)),
      line(foreignCompletion),
      line({
        ...taskComplete(),
        payload: { ...taskComplete().payload, turn_id: turnId },
      }),
    ].join(''));

    const events = drainTraexRollout(path, 0).events;
    expect(events.some(event => event.text.includes('must not escape'))).toBe(false);
    expect(events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final', text: '', sourceSessionId: SID, sourceTurnId: turnId,
    }));
  });

  it('does not surface a nested task_started as a turn start', () => {
    writeFileSync(path, line({
      timestamp: '2000-01-01T00:00:01.000Z',
      type: 'event_msg',
      payload: {
        type: 'task_started',
        turn_id: '00000000-0000-7000-8000-000000000011',
        root_turn_id: '00000000-0000-7000-8000-000000000010',
      },
    }));
    expect(drainTraexRollout(path, 0).events).toEqual([]);
  });

  it('does not recover another turn from a replayed canonical final', () => {
    const firstTurnId = '00000000-0000-7000-8000-000000000010';
    const secondTurnId = '00000000-0000-7000-8000-000000000011';
    const answer = canonicalCompletion({
      type: 'AgentMessage', id: 'replayed-answer', phase: 'final_answer',
      content: [{ type: 'Text', text: 'first answer' }],
    }, '2000-01-01T00:00:02.000Z');
    writeFileSync(path, line(user('first', undefined, firstTurnId))
      + line(answer) + line(taskComplete()));
    const first = drainTraexRollout(path, 0);
    expect(first.events.at(-1)).toEqual(expect.objectContaining({ text: 'first answer' }));
    appendFileSync(path, line(user('second', '2000-01-01T00:00:04.000Z', secondTurnId))
      + line({ ...answer, timestamp: '2000-01-01T00:00:05.000Z' })
      + line({
        ...taskComplete(),
        timestamp: '2000-01-01T00:00:06.000Z',
        payload: { ...taskComplete().payload, turn_id: secondTurnId },
      }));
    expect(drainTraexRollout(path, first.newOffset).events.at(-1)).toEqual(
      expect.objectContaining({ sourceTurnId: secondTurnId, text: '' }),
    );
  });

  it.each(['canonical-first', 'legacy-first'])(
    'keeps canonical commentary out of final recovery across assistant mirrors: %s', (order) => {
      const agent = {
        type: 'AgentMessage', id: 'mirrored-commentary', phase: 'commentary',
        content: [{ type: 'Text', text: 'still working' }],
      };
      const canonical = canonicalCompletion(agent);
      const legacy = itemCompleted(agent);
      const records = order === 'canonical-first' ? [canonical, legacy] : [legacy, canonical];
      writeFileSync(path, line(user('work')) + records.map(line).join('') + line(taskComplete()));
      expect(drainTraexRollout(path, 0).events.at(-1)).toEqual(
        expect.objectContaining({ kind: 'assistant_final', text: '' }),
      );
    },
  );

  it('preserves canonical final recovery when a delayed user mirror binds the turn', () => {
    writeFileSync(path, line(user('delayed input'))
      + line(canonicalCompletion({
        type: 'AgentMessage', id: 'answer-before-mirror', phase: 'final_answer',
        content: [{ type: 'Text', text: 'preserved answer' }],
      }, '2000-01-01T00:00:02.000Z')));
    const first = drainTraexRollout(path, 0);
    appendFileSync(path, line(canonicalCompletion({
      type: 'UserMessage', id: 'delayed-user-mirror',
      content: [{ type: 'text', text: 'delayed input' }],
    }, '2000-01-01T00:00:02.500Z')) + line(taskComplete()));
    const second = drainTraexRollout(path, first.newOffset);
    expect(second.events).toEqual([
      expect.objectContaining({ kind: 'turn_bind' }),
      expect.objectContaining({ kind: 'assistant_final', text: 'preserved answer' }),
    ]);
  });

  it('does not let a replayed terminal consume the next legacy answer', () => {
    const firstTurnId = '00000000-0000-7000-8000-000000000010';
    const secondTurnId = '00000000-0000-7000-8000-000000000012';
    writeFileSync(path, line(user('first', undefined, firstTurnId)) + line(taskComplete('first answer')));
    const first = drainTraexRollout(path, 0);
    appendFileSync(path, line(user('second', '2000-01-01T00:00:04.000Z'))
      + line(agentMessage('second answer', 'final_answer')));
    const second = drainTraexRollout(path, first.newOffset);
    appendFileSync(path, line(taskComplete())
      + line({ ...taskComplete(), payload: { ...taskComplete().payload, turn_id: secondTurnId } }));
    const finals = drainTraexRollout(path, second.newOffset).events;
    expect(finals).toEqual([
      expect.objectContaining({ sourceTurnId: firstTurnId, text: '' }),
      expect.objectContaining({ sourceTurnId: secondTurnId, text: 'second answer' }),
    ]);
  });

  it('attributes idless assistant messages to the latest accepted native input', () => {
    const firstTurnId = '00000000-0000-7000-8000-000000000010';
    const secondTurnId = '00000000-0000-7000-8000-000000000013';
    writeFileSync(path, line(user('first', undefined, firstTurnId))
      + line(user('second', '2000-01-01T00:00:02.000Z', secondTurnId))
      + line(agentMessageNoPhase('second answer'))
      + line(taskComplete())
      + line({ ...taskComplete(), payload: { ...taskComplete().payload, turn_id: secondTurnId } }));
    expect(drainTraexRollout(path, 0).events.filter(event => event.kind === 'assistant_final')).toEqual([
      expect.objectContaining({ sourceTurnId: firstTurnId, text: '' }),
      expect.objectContaining({ sourceTurnId: secondTurnId, text: 'second answer' }),
    ]);
  });

  it.each(['canonical-first', 'legacy-first'])(
    'keeps canonical phase authority over a phase-less same-ID mirror: %s', (order) => {
      const agent = {
        type: 'AgentMessage', id: 'phase-authority', phase: 'commentary',
        content: [{ type: 'Text', text: 'still working' }],
      };
      const { phase, ...phaseLessAgent } = agent;
      const canonical = canonicalCompletion(agent);
      const legacy = itemCompleted(phaseLessAgent);
      const records = order === 'canonical-first' ? [canonical, legacy] : [legacy, canonical];
      writeFileSync(path, line(user('work')) + line(records[0]));
      const first = drainTraexRollout(path, 0);
      appendFileSync(path, line(records[1]) + line(taskComplete()));
      expect(drainTraexRollout(path, first.newOffset).events.at(-1)).toEqual(
        expect.objectContaining({ kind: 'assistant_final', text: '' }),
      );
    },
  );

  it('retains unrelated phase-less answers when a commentary mirror is classified', () => {
    const candidate = itemCompleted({
      type: 'AgentMessage', id: 'real-candidate',
      content: [{ type: 'Text', text: 'candidate answer' }],
    });
    const mirror = itemCompleted({
      type: 'AgentMessage', id: 'commentary-candidate',
      content: [{ type: 'Text', text: 'still working' }],
    });
    const canonical = canonicalCompletion({ ...mirror.payload.item, phase: 'commentary' });
    writeFileSync(path, line(user('work')) + line(candidate) + line(mirror)
      + line(canonical) + line(taskComplete()));
    expect(drainTraexRollout(path, 0).events.at(-1)).toEqual(
      expect.objectContaining({ text: 'candidate answer' }),
    );
  });

  it('preserves same-message phase classification while binding assistant buckets', () => {
    const agent = {
      type: 'AgentMessage', id: 'bound-commentary',
      content: [{ type: 'Text', text: 'still working' }],
    };
    const legacyAgent = {
      ...itemCompleted({ ...agent, phase: 'commentary' }),
      payload: { ...itemCompleted(agent).payload, turn_id: undefined, item: { ...agent, phase: 'commentary' } },
    };
    writeFileSync(path, line(user('bind work'))
      + line(itemCompleted(agent)) + line(legacyAgent));
    const first = drainTraexRollout(path, 0);
    appendFileSync(path, line(canonicalCompletion({
      type: 'UserMessage', id: 'bound-user',
      content: [{ type: 'text', text: 'bind work' }],
    })) + line(taskComplete()));
    expect(drainTraexRollout(path, first.newOffset).events.at(-1)).toEqual(
      expect.objectContaining({ text: '' }),
    );
  });

  it('ingests TraeX 0.208 display_completions as user and agent item mirrors', () => {
    const turnId = '00000000-0000-7000-8000-000000000208';
    writeFileSync(path, [
      line(historyDisplayCompletion({
        type: 'UserMessage',
        id: 'msg-user-208',
        content: [{ type: 'text', text: '0.208 submitted prompt' }],
      }, turnId)),
      line(historyDisplayCompletion({
        type: 'AgentMessage',
        id: 'msg-agent-208',
        content: [{ type: 'Text', text: 'BOTMUX_NOTHING_TO_SEND' }],
      }, turnId, '2000-01-01T00:00:02.000Z')),
      line({
        ...taskComplete(),
        payload: { ...taskComplete().payload, turn_id: turnId },
      }),
    ].join(''));

    expect(drainTraexRollout(path, 0).events).toEqual([
      expect.objectContaining({
        kind: 'user',
        text: '0.208 submitted prompt',
        sourceTurnId: turnId,
      }),
      expect.objectContaining({
        kind: 'assistant_final',
        text: 'BOTMUX_NOTHING_TO_SEND',
        sourceTurnId: turnId,
      }),
    ]);
  });

  it('does not double-count a 0.208 display completion and legacy item mirror', () => {
    const turnId = '00000000-0000-7000-8000-000000000209';
    const item = {
      type: 'UserMessage',
      id: 'msg-user-209',
      content: [{ type: 'text', text: 'same 0.208 turn' }],
    };
    writeFileSync(path, [
      line(historyDisplayCompletion(item, turnId)),
      line(itemCompleted(item, turnId, '2000-01-01T00:00:01.001Z')),
      line({
        ...taskComplete('done'),
        payload: { ...taskComplete('done').payload, turn_id: turnId },
      }),
    ].join(''));

    const events = drainTraexRollout(path, 0).events;
    expect(events.filter(event => event.kind === 'user')).toHaveLength(1);
    expect(events.filter(event => event.kind === 'assistant_final')).toHaveLength(1);
  });

  it.each(['wrong-thread', 'wrong-turn', 'non-append', 'unknown-item'])(
    'rejects unrelated canonical display completions: %s', (invalid) => {
      const mutation = canonicalCompletion({
        type: invalid === 'unknown-item' ? 'Reasoning' : 'UserMessage',
        id: 'unrelated',
        content: [{ type: 'text', text: 'must not start a turn' }],
      });
      const completion = mutation.payload.display_completions[0];
      if (invalid === 'wrong-thread') completion.thread_id = 'other-session';
      if (invalid === 'wrong-turn') completion.turn_id = 'other-turn';
      if (invalid === 'non-append') mutation.payload.operation = 'replace';
      writeFileSync(path, line(mutation));
      expect(drainTraexRollout(path, 0).events.filter(event => event.kind === 'user')).toEqual([]);
    },
  );

  it('does not parse a partially persisted canonical completion', () => {
    const mutation = line(canonicalCompletion({
      type: 'UserMessage', id: 'partial-user',
      content: [{ type: 'text', text: 'complete input' }],
    }));
    writeFileSync(path, mutation.slice(0, -1));
    const incomplete = drainTraexRollout(path, 0);
    expect(incomplete.events).toEqual([]);
    expect(incomplete.newOffset).toBe(0);
    appendFileSync(path, '\n');
    expect(drainTraexRollout(path, incomplete.newOffset).events).toEqual([
      expect.objectContaining({ kind: 'user', text: 'complete input' }),
    ]);
  });

  it('deduplicates both TraeX CoT formats across drains and preserves native turn ownership', () => {
    const turnId = taskComplete().payload.turn_id;
    const nextTurnId = '00000000-0000-7000-8000-000000000011';
    const reasoning = {
      type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Inspect the input' }],
    };
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'exec', arguments: '{}' };
    const result = { type: 'function_call_output', call_id: 'call_1', output: 'ok' };
    writeFileSync(path, line(historyAppend([reasoning])) + line(traexResponseItem(call, turnId)));
    const first = drainTraexRollout(path, 0);
    expect(first.events.flatMap(event => event.cotEntries ?? []).map(entry => entry.kind))
      .toEqual(['thinking', 'tool_call']);

    appendFileSync(path, [
      line(traexResponseItem(reasoning, turnId)),
      line(historyAppend([call, result])),
      line(traexResponseItem(result, turnId)),
      line(taskComplete('done')),
      line(traexResponseItem(reasoning, nextTurnId)),
      line(traexResponseItem(call, nextTurnId)),
    ].join(''));
    const next = drainTraexRollout(path, first.newOffset);
    expect(next.events.map(event => [event.kind, event.sourceTurnId, event.cotEntries?.map(entry => entry.kind)]))
      .toEqual([
        ['cot', turnId, ['tool_result']],
        ['assistant_final', turnId, undefined],
        ['cot', nextTurnId, ['thinking']],
        ['cot', nextTurnId, ['tool_call']],
      ]);
  });

  it('pairs TraeX statuses by turn and call across reads without adding diagnostic timeline entries', () => {
    const turn = historyAppend([]).payload.turn_id;
    const done = (id: string, code: number, turn_id = turn) => line({ type: 'event_msg', payload: {
      type: 'item_completed', turn_id, item: { type: 'CommandExecution', id, exit_code: code },
    } });
    writeFileSync(path, done('test', 1) + done('ok', 0) + done('other', 1, 'foreign')
      + done('code-mode-1:0:wrap:exec-1', 2) + done('code-mode-1:1:wrap:exec-2', 0));
    const first = drainTraexRollout(path, 0);
    expect(first.events).toEqual([]);
    const results = ['ok', 'test', 'other', 'wrap'].map(call_id => ({ type: 'function_call_output', call_id,
      output: [{ type: 'input_text', text: 'output' }] }));
    appendFileSync(path, line(historyAppend(results)) + line(historyAppend(results)));
    const second = drainTraexRollout(path, first.newOffset);
    expect(second.events).toHaveLength(1);
    expect(second.events[0].cotExitCode).toEqual({ ok: 0, test: 1, wrap: 2 });
    expect(second.events[0].cotEntries).toEqual(results.map(r => ({ kind: 'tool_result', id: r.call_id, result: 'output' })));
  });

  it('keeps a failed edit attached to its response item even with empty output', () => {
    const turn_id = historyAppend([]).payload.turn_id;
    writeFileSync(path, line({ type: 'event_msg', payload: {
      type: 'item_completed', turn_id, item: { type: 'FileChange', id: 'edit', status: 'failed' },
    } }) + line({ type: 'response_item', payload: {
      type: 'function_call_output', call_id: 'edit', output: [],
      internal_chat_message_metadata_passthrough: { turn_id },
    } }));
    expect(drainTraexRollout(path, 0).events).toMatchObject([{
      cotEntries: [{ kind: 'tool_result', id: 'edit', result: '' }], cotExitCode: { edit: 1 },
    }]);
  });

  it('emits TraeX reasoning and tool calls/results as ordered CoT events', () => {
    const longOutput = `done\n${'x'.repeat(900)}`;
    writeFileSync(path, [
      line(user('inspect it')),
      line(historyAppend([
        {
          type: 'reasoning',
          id: 'rs_1',
          summary: [{ type: 'summary_text', text: 'Inspect the repository' }],
          content: [{ type: 'reasoning_text', text: 'private raw fallback' }],
        },
        {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'exec',
          arguments: JSON.stringify({ command: ['bash', '-lc', 'rg --files src'] }),
        },
        {
          type: 'function_call_output',
          id: 'fco_1',
          call_id: 'call_1',
          output: [
            { type: 'input_text', text: 'Script completed\n' },
            { type: 'input_text', text: longOutput },
            { type: 'image_url', image_url: 'data:image/png;base64,ignored' },
          ],
        },
        {
          type: 'custom_tool_call',
          id: 'fc_2',
          call_id: 'call_2',
          name: 'apply_patch',
          input: '*** Begin Patch\n*** Update File: src/a.ts\n',
        },
        {
          type: 'custom_tool_call_output',
          id: 'fco_2',
          call_id: 'call_2',
          output: [{ type: 'output_text', text: 'Done!' }],
        },
      ])),
      line(taskComplete('done')),
    ].join(''));

    const result = drainTraexRollout(path, 0);
    expect(result.events.map(event => event.kind)).toEqual([
      'user',
      'cot',
      'assistant_final',
    ]);
    expect(result.events[1].cotEntries).toEqual([
      { kind: 'thinking', text: 'Inspect the repository' },
      {
        kind: 'tool_call',
        id: 'call_1',
        name: 'exec',
        args: JSON.stringify({ command: ['bash', '-lc', 'rg --files src'] }),
        subject: 'rg --files src',
      },
      {
        kind: 'tool_result',
        id: 'call_1',
        result: expect.stringMatching(/^Script completed\ndone\n.*…$/),
      },
      {
        kind: 'tool_call',
        id: 'call_2',
        name: 'apply_patch',
        args: '*** Begin Patch\n*** Update File: src/a.ts\n',
        subject: 'src/a.ts',
      },
      { kind: 'tool_result', id: 'call_2', result: 'Done!' },
    ]);
    expect(result.events[1].cotEntries?.[2]).toMatchObject({
      kind: 'tool_result',
      result: expect.stringMatching(/^.{800}…$/s),
    });
  });

  it('accepts display-only thinking without duplicating its raw mirror', () => {
    const display = {
      type: 'Reasoning', id: 'display-thinking', summary_text: ['Visible summary'], raw_content: [],
    };
    const mutation = canonicalCompletion(display);
    writeFileSync(path, line(mutation));
    expect(drainTraexRollout(path, 0).events.flatMap(event => event.cotEntries ?? [])).toEqual([
      { kind: 'thinking', text: 'Visible summary' },
    ]);
    const mirrored = {
      ...mutation,
      payload: {
        ...mutation.payload,
        items: [{
          type: 'reasoning', id: display.id,
          summary: [{ type: 'summary_text', text: 'Visible summary' }],
        }],
      },
    };
    writeFileSync(path, line(mirrored));
    expect(drainTraexRollout(path, 0).events.flatMap(event => event.cotEntries ?? [])).toEqual([
      { kind: 'thinking', text: 'Visible summary' },
    ]);
  });

  it.each([
    { ids: ['first'], expected: ['First', 'Second', 'Third', 'tool_call'] },
    { ids: ['second'], expected: ['First', 'Second', 'Third', 'tool_call'] },
    { ids: ['first', 'third'], expected: ['First', 'Second', 'Third', 'tool_call'] },
    { ids: [], expected: ['First', 'Second', 'Third', 'tool_call'] },
  ])('preserves mixed reasoning order with model anchors $ids', ({ ids, expected }) => {
    const summaries = [
      { id: 'first', text: 'First' },
      { id: 'second', text: 'Second' },
      { id: 'third', text: 'Third' },
    ];
    const mutation = canonicalCompletion({
      type: 'Reasoning', id: 'first', summary_text: ['First'], raw_content: [],
    });
    writeFileSync(path, line({
      ...mutation,
      payload: {
        ...mutation.payload,
        display_completions: summaries.map(({ id, text }) => ({
          ...mutation.payload.display_completions[0],
          item: { type: 'Reasoning', id, summary_text: [text], raw_content: [] },
        })),
        items: [
          ...ids.map(id => ({ type: 'reasoning', id, summary: [] })),
          { type: 'function_call', call_id: 'ordered-tool', name: 'exec_command', arguments: '{}' },
        ],
      },
    }));
    const entries = drainTraexRollout(path, 0).events.flatMap(event => event.cotEntries ?? []);
    expect(entries.map(entry => entry.kind === 'thinking' ? entry.text : entry.kind)).toEqual(expected);
  });

  it('preserves a legacy reasoning summary when its canonical mirror has only raw content', () => {
    const mutation = canonicalCompletion({
      type: 'Reasoning', id: 'summary-priority', summary_text: [], raw_content: ['Raw fallback'],
    });
    writeFileSync(path, line({
      ...mutation,
      payload: {
        ...mutation.payload,
        items: [{
          type: 'reasoning', id: 'summary-priority',
          summary: [{ type: 'summary_text', text: 'Visible summary' }],
          content: [{ type: 'reasoning_text', text: 'Raw fallback' }],
        }],
      },
    }));
    expect(drainTraexRollout(path, 0).events.flatMap(event => event.cotEntries ?? [])).toEqual([
      { kind: 'thinking', text: 'Visible summary' },
    ]);
  });

  it('reads canonical reasoning when the mutation contains no model items', () => {
    const mutation = canonicalCompletion({
      type: 'Reasoning', id: 'no-model-items', summary_text: ['Visible summary'], raw_content: [],
    });
    const { items, ...payload } = mutation.payload;
    writeFileSync(path, line({ ...mutation, payload }));
    expect(drainTraexRollout(path, 0).events.flatMap(event => event.cotEntries ?? [])).toEqual([
      { kind: 'thinking', text: 'Visible summary' },
    ]);
  });

  it.each(['foreign-session', 'foreign-turn'])('keeps unrelated display reasoning out of tool output: %s', invalid => {
    const mutation = canonicalCompletion({
      type: 'Reasoning', id: 'unrelated-summary', summary_text: ['Unrelated summary'], raw_content: [],
    });
    const completion = mutation.payload.display_completions[0];
    if (invalid === 'foreign-session') completion.thread_id = 'other-session';
    else completion.turn_id = 'other-turn';
    writeFileSync(path, line(mutation));
    expect(drainTraexRollout(path, 0).events).toEqual([]);
  });

  it('prefers canonical summary text and keeps reasoning probes side-effect free', () => {
    const mutation = canonicalCompletion({
      type: 'Reasoning', id: 'summary-blocks',
      summary_text: ['Visible summary', null, 123, '', 'Second paragraph'],
      raw_content: ['Raw fallback'],
    });
    writeFileSync(path, line(mutation));
    expect(drainTraexRollout(path, 0, { probe: true }).events).toEqual([]);
    const result = drainTraexRollout(path, 0);
    expect(result.events.flatMap(event => event.cotEntries ?? [])).toEqual([
      { kind: 'thinking', text: 'Visible summary\n\nSecond paragraph' },
    ]);
    expect(drainTraexRollout(path, result.newOffset).events).toEqual([]);
  });

  it('closes tool calls whose output has no displayable text', () => {
    writeFileSync(path, line(historyAppend([
      { type: 'function_call_output', call_id: 'image', output: [{ type: 'input_image', image_url: 'data:image/png;base64,hidden' }] },
      { type: 'function_call_output', call_id: 'unknown', output: [{ type: 'future_block', value: 'hidden' }] },
      { type: 'function_call_output', call_id: 'empty-array', output: [] },
      { type: 'function_call_output', call_id: 'scalar', output: 'plain text' },
    ])));

    expect(drainTraexRollout(path, 0).events[0].cotEntries).toEqual([
      { kind: 'tool_result', id: 'image', result: '' },
      { kind: 'tool_result', id: 'unknown', result: '' },
      { kind: 'tool_result', id: 'empty-array', result: '' },
      { kind: 'tool_result', id: 'scalar', result: 'plain text' },
    ]);
  });

  it('ignores replacement history and diagnostic mirrors to avoid replaying or duplicating CoT', () => {
    const reasoning = {
      type: 'reasoning',
      id: 'rs_old',
      summary: [],
      content: [{ type: 'reasoning_text', text: 'historical reasoning' }],
    };
    writeFileSync(path, [
      line(user('inspect it')),
      line({
        ...historyAppend([reasoning]),
        payload: { ...historyAppend([reasoning]).payload, operation: 'replace' },
      }),
      line({
        timestamp: '2000-01-01T00:00:02.000Z',
        type: 'event_msg',
        payload: { type: 'agent_reasoning_raw_content', text: 'diagnostic mirror' },
      }),
      line({
        timestamp: '2000-01-01T00:00:02.500Z',
        type: 'event_msg',
        payload: { type: 'exec_command_end', call_id: 'call_1', command: ['pwd'], status: 'completed' },
      }),
      line(taskComplete('done')),
    ].join(''));

    const result = drainTraexRollout(path, 0);
    expect(result.events.map(event => event.kind)).toEqual(['user', 'assistant_final']);
  });

  it('keeps submit-confirmation probes free of cosmetic CoT events', () => {
    writeFileSync(path, [
      line(historyAppend([{
        type: 'reasoning',
        id: 'rs_1',
        summary: [],
        content: [{ type: 'reasoning_text', text: 'not needed by the probe' }],
      }])),
      line(user('confirm me')),
    ].join(''));

    expect(drainTraexRollout(path, 0, { probe: true }).events).toEqual([
      expect.objectContaining({ kind: 'user', text: 'confirm me' }),
    ]);
  });

  it('reports the latest complete turn_context model and reasoning effort', () => {
    writeFileSync(path, [
      line({
        type: 'turn_context',
        payload: {
          model: 'GPT-5.5',
          collaboration_mode: { settings: { reasoning_effort: 'high' } },
        },
      }),
      line(user('switch model')),
      line({
        type: 'turn_context',
        payload: {
          model: 'GPT-5.6-Sol',
          collaboration_mode: { settings: { reasoning_effort: 'xhigh' } },
        },
      }),
      line(taskComplete('done')),
    ].join(''));

    const result = drainTraexRollout(path, 0);
    expect(result.latestModel).toBe('GPT-5.6-Sol');
    expect(result.latestReasoningEffort).toBe('xhigh');
    expect(readLatestTraexRuntime(path)).toEqual({
      model: 'GPT-5.6-Sol',
      reasoningEffort: 'xhigh',
    });
  });

  it('ignores model-like non-turn_context records during incremental drain', () => {
    writeFileSync(path, [
      line({
        type: 'turn_context',
        payload: { model: 'parent-model', reasoning_effort: 'ultra' },
      }),
      line({
        type: 'event_msg',
        payload: {
          type: 'collab_agent_spawn_end',
          model: 'subagent-model',
          reasoning_effort: 'medium',
        },
      }),
      line({
        type: 'response_item',
        payload: {
          type: 'message',
          model: 'message-model',
          effort: 'low',
        },
      }),
    ].join(''));

    const result = drainTraexRollout(path, 0);
    expect(result.latestModel).toBe('parent-model');
    expect(result.latestReasoningEffort).toBe('ultra');
  });

  it('ignores model-like non-turn_context records during backward runtime scan', () => {
    writeFileSync(path, [
      line({
        type: 'turn_context',
        payload: { model: 'parent-model', reasoning_effort: 'ultra' },
      }),
      line({
        type: 'event_msg',
        payload: {
          type: 'collab_agent_spawn_end',
          model: 'subagent-model',
          reasoning_effort: 'medium',
        },
      }),
      line({
        type: 'response_item',
        payload: {
          type: 'message',
          model: 'message-model',
          effort: 'low',
        },
      }),
    ].join(''));

    expect(readLatestTraexRuntime(path)).toEqual({
      model: 'parent-model',
      reasoningEffort: 'ultra',
    });
  });

  it('ignores a partial trailing model record until it is complete', () => {
    writeFileSync(path, line({ type: 'turn_context', payload: { model: 'stable-model' } }));
    appendFileSync(path, JSON.stringify({
      type: 'turn_context',
      payload: { model: 'partial-model' },
    }).slice(0, -4));

    expect(drainTraexRollout(path, 0).latestModel).toBe('stable-model');
    expect(readLatestTraexRuntime(path)).toEqual({ model: 'stable-model' });
  });

  it('readLatestTraexRuntime resolves model and effort from independent latest records (backward scan)', () => {
    // /model then /effort switched in separate turns — each field is
    // latest-wins independently, so the newest of EACH must win even though
    // they live on different lines.
    writeFileSync(path, [
      line({ type: 'turn_context', payload: { model: 'old-model', reasoning_effort: 'low' } }),
      line(user('/model new')),
      line({ type: 'turn_context', payload: { model: 'new-model' } }),
      line(user('/effort high')),
      line({ type: 'turn_context', payload: { reasoning_effort: 'high' } }),
      line(taskComplete('done')),
    ].join(''));

    expect(readLatestTraexRuntime(path)).toEqual({
      model: 'new-model',
      reasoningEffort: 'high',
    });
  });

  it('readLatestTraexRuntime finds the runtime when the only record is the first line (offset 0)', () => {
    writeFileSync(path, line({ type: 'turn_context', payload: { model: 'solo-model' } }));
    expect(readLatestTraexRuntime(path)).toEqual({ model: 'solo-model' });
  });

  it('readLatestTraexRuntime scans back across a large transcript to the newest tail record', () => {
    const filler = Array.from({ length: 2000 }, (_, i) =>
      line(assistantProgress(`tool commentary chunk ${i} ${'x'.repeat(200)}`)),
    ).join('');
    writeFileSync(path, [
      line({ type: 'turn_context', payload: { model: 'stale', reasoning_effort: 'low' } }),
      filler,
      line({ type: 'turn_context', payload: { model: 'fresh-tail', reasoning_effort: 'xhigh' } }),
      line(taskComplete('done')),
    ].join(''));

    expect(readLatestTraexRuntime(path)).toEqual({
      model: 'fresh-tail',
      reasoningEffort: 'xhigh',
    });
  });

  it('uses task_complete as the terminal and ignores phase-less assistant progress', () => {
    writeFileSync(path, [
      line(user('do the work')),
      line(assistantProgress('intermediate tool commentary')),
      line(assistantProgress('final-looking but still not a boundary')),
      line(taskComplete('durable final answer')),
    ].join(''));

    const result = drainTraexRollout(path, 0);
    expect(result.events).toEqual([
      expect.objectContaining({
        kind: 'user',
        text: 'do the work',
        sourceSessionId: SID,
      }),
      expect.objectContaining({
        kind: 'assistant_final',
        text: 'durable final answer',
        sourceSessionId: SID,
      }),
    ]);
  });

  it('does not double-count mixed user_message and item_completed dialects for one turn', () => {
    const turnId = '00000000-0000-7000-8000-000000000112';
    writeFileSync(path, [
      line({
        timestamp: '2000-01-01T00:00:01.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', turn_id: turnId, message: 'same turn' },
      }),
      line(itemCompleted({
        type: 'UserMessage',
        id: 'msg-user',
        content: [{ type: 'text', text: 'same turn' }],
      }, turnId, '2000-01-01T00:00:01.001Z')),
      line(taskComplete('done')),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.filter(event => event.kind === 'user')).toHaveLength(1);
  });

  it('does not double-count a legacy user_message without turn_id before its item_completed mirror', () => {
    const turnId = '00000000-0000-7000-8000-000000000116';
    writeFileSync(path, [
      line({
        timestamp: '2000-01-01T00:00:01.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'legacy mirror has no turn id' },
      }),
      line(itemCompleted({
        type: 'UserMessage',
        id: 'msg-user',
        content: [{ type: 'text', text: 'legacy mirror has no turn id' }],
      }, turnId, '2000-01-01T00:00:01.001Z')),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.filter(event => event.kind === 'user')).toHaveLength(1);
  });

  it('keeps a same-text item as a new turn when the legacy mirror window elapsed', () => {
    const turnId = '00000000-0000-7000-8000-000000000124';
    writeFileSync(path, [
      line(user('repeat after window', '2000-01-01T00:00:01.000Z')),
      line(itemCompleted({
        type: 'UserMessage', id: 'msg-later', content: [{ type: 'text', text: 'repeat after window' }],
      }, turnId, '2000-01-01T00:00:07.000Z')),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.filter(event => event.kind === 'user')).toEqual([
      expect.objectContaining({ text: 'repeat after window' }),
      expect.objectContaining({ text: 'repeat after window', sourceTurnId: turnId }),
    ]);
  });

  it('does not suppress a later identical prompt when the expected legacy mirror never arrives', () => {
    const firstTurnId = '00000000-0000-7000-8000-000000000119';
    writeFileSync(path, line(itemCompleted({
      type: 'UserMessage', id: 'msg-first', content: [{ type: 'text', text: 'repeat later' }],
    }, firstTurnId)));
    const first = drainTraexRollout(path, 0);

    appendFileSync(path, line(user('repeat later', '2000-01-01T00:00:10.000Z')));
    expect(drainTraexRollout(path, first.newOffset).events).toEqual([
      expect.objectContaining({ kind: 'user', text: 'repeat later' }),
    ]);
  });

  it('keeps identical item_completed prompts from separate turns', () => {
    const firstTurnId = '00000000-0000-7000-8000-000000000113';
    const secondTurnId = '00000000-0000-7000-8000-000000000114';
    writeFileSync(path, [
      line(itemCompleted({
        type: 'UserMessage', id: 'msg-first', content: [{ type: 'text', text: 'repeat prompt' }],
      }, firstTurnId)),
      line(itemCompleted({
        type: 'UserMessage', id: 'msg-second', content: [{ type: 'text', text: 'repeat prompt' }],
      }, secondTurnId, '2000-01-01T00:00:02.000Z')),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.filter(event => event.kind === 'user'))
      .toEqual([
        expect.objectContaining({ text: 'repeat prompt' }),
        expect.objectContaining({ text: 'repeat prompt' }),
      ]);
  });

  it('ignores internal role=user injections without a user_message event', () => {
    writeFileSync(path, [
      line(userResponseItem('<environment_context>runtime context</environment_context>')),
      line(userResponseItem('Warning: runtime-generated process limit notice')),
      line(userResponseItem('real terminal input')),
      line(user('real terminal input')),
      line(taskComplete('done')),
    ].join(''));

    expect(drainTraexRollout(path, 0).events).toEqual([
      expect.objectContaining({
        kind: 'user',
        text: 'real terminal input',
      }),
      expect.objectContaining({
        kind: 'assistant_final',
        text: 'done',
      }),
    ]);
  });

  it('emits an empty task_complete so a silent durable turn can settle', () => {
    writeFileSync(path, line(user('finish silently')) + line(taskComplete()));
    const result = drainTraexRollout(path, 0);
    expect(result.events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: '',
    }));
  });

  it('does not advance over or emit a crash-partial terminal tail', () => {
    const first = line(user('partial-tail test'));
    const terminal = JSON.stringify(taskComplete('done'));
    writeFileSync(path, first + terminal.slice(0, -8));

    const beforeComplete = drainTraexRollout(path, 0);
    expect(beforeComplete.events.map(event => event.kind)).toEqual(['user']);
    expect(beforeComplete.newOffset).toBe(Buffer.byteLength(first));
    expect(beforeComplete.pendingTail.length).toBeGreaterThan(0);

    appendFileSync(path, terminal.slice(-8) + '\n');
    const afterComplete = drainTraexRollout(path, beforeComplete.newOffset);
    expect(afterComplete.events).toEqual([
      expect.objectContaining({ kind: 'assistant_final', text: 'done' }),
    ]);
  });

  it.each([
    { message: 'The model is experiencing high traffic, please try again later (3004)', codex_error_info: 'other' },
    { error: { message: 'The model is experiencing high traffic, please try again later (3004)' } },
  ])('classifies native 3004 failures as capacity refusals rather than generic failures', error => {
    writeFileSync(path, line(user('original task')) + line(taskCompleteWithError(error)));
    expect(drainTraexRollout(path, 0).events.at(-1)).toMatchObject({
      terminalStatus: 'failed', terminalErrorCode: 'traex_capacity_exceeded',
    });
  });

  it.each([
    'high traffic', 'Unrelated error (3004)', 'The model is experiencing high traffic (3005)',
    '401 Unauthorized', '429 Too Many Requests', 'upstream 503',
  ])('does not turn unrelated native failures into capacity refusals: %s', message => {
    writeFileSync(path, line(user('original task')) + line(taskCompleteWithError({ message })));
    expect(drainTraexRollout(path, 0).events.at(-1)?.terminalErrorCode).not.toBe('traex_capacity_exceeded');
  });

  it('maps a task_complete error payload to a failed terminal (path A: endpoint failure)', () => {
    // Real shape from rollout-…01a0098a….jsonl: traecli writes task_complete
    // with last_agent_message=null AND error when the model endpoint fails.
    writeFileSync(path, [
      line(user('call the model')),
      line(taskCompleteWithError({
        message: 'model endpoint connection failed before receiving an HTTP response: error sending request for url (https://copilot.byteintl.net/api/ide/v2/llm_raw_chat)',
        codex_error_info: { http_connection_failed: { http_status_code: null } },
      })),
    ].join(''));

    const result = drainTraexRollout(path, 0);
    expect(result.events.at(-1)).toMatchObject({
      kind: 'assistant_final',
      text: '',
      terminalStatus: 'failed',
      terminalErrorCode: CODEX_CONNECTION_ERROR_CODE,
    });
    expect(result.events.at(-1)!.terminalErrorSummary).toContain('model endpoint connection failed');
    // The provider URL must not survive into the user-facing summary.
    expect(result.events.at(-1)!.terminalErrorSummary).not.toContain('copilot.byteintl.net');
  });

  it('classifies as failed even when last_agent_message is present alongside the error', () => {
    writeFileSync(path, line(user('partial turn'))
      + line(taskCompleteWithError({ message: 'connection reset by peer' }, 'partial answer')));

    expect(drainTraexRollout(path, 0).events.at(-1)).toMatchObject({
      kind: 'assistant_final',
      text: 'partial answer',
      terminalStatus: 'failed',
      terminalErrorCode: CODEX_CONNECTION_ERROR_CODE,
    });
  });

  it('maps only the exact output-limit failure to the continuation allowlist code', () => {
    writeFileSync(path, [
      line(user('long task')),
      line(taskCompleteWithError({ message: 'model output limit exceeded: max_output_tokens' })),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.at(-1)).toMatchObject({
      terminalStatus: 'failed',
      terminalErrorCode: 'codex_output_limit_exceeded',
    });
  });

  it.each(['usageLimitExceeded', 'usage_limit_exceeded'])('preserves the explicit quota code %s', code => {
    writeFileSync(path, line(user('continue task')) + line(taskCompleteWithError({ codex_error_info: code })));
    expect(drainTraexRollout(path, 0).events.at(-1)).toMatchObject({
      terminalStatus: 'failed', terminalErrorCode: 'traex_usage_limit_exceeded',
    });
  });

  it('reconstructs the same final on repeated history reads without consuming the live turn', () => {
    const nativeTurnId = '00000000-0000-7000-8000-000000000010';
    writeFileSync(path, line(user('check the deployment', undefined, nativeTurnId))
      + line(agentMessage('deployment matches', 'final_answer')));
    const active = drainTraexRollout(path, 0);
    appendFileSync(path, line(taskComplete()));

    const expected = [
      { kind: 'user', text: 'check the deployment' },
      { kind: 'assistant_final', text: 'deployment matches' },
    ];
    for (const read of [readTraexRolloutEvents(path, 0), readTraexRolloutEvents(path, 0)]) {
      expect(read).toMatchObject(expected);
    }
    expect(drainTraexRollout(path, active.newOffset).events).toMatchObject([expected[1]]);
  });

  it('synthesises the bare sentinel when the last commentary ends with BOTMUX_NO_REPLY (path B: deliberate silence)', () => {
    writeFileSync(path, [
      line(user('do the work')),
      line(agentMessage('进度：CI 已绿', 'commentary')),
      line(agentMessage('我已完成状态回报。BOTMUX_NO_REPLY', 'commentary')),
      line(taskComplete()),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: 'BOTMUX_NO_REPLY',
    }));
  });

  it('retains agent_message state across drain calls (commentary drained before task_complete)', () => {
    // Turns run for minutes while the poller drains on the second scale: the
    // commentary batch and the task_complete almost never share a drain call.
    const firstBatch = line(user('long-running turn'))
      + line(agentMessage('工作中', 'commentary'))
      + line(agentMessage('已通过 botmux send 回报。BOTMUX_NO_REPLY', 'commentary'));
    writeFileSync(path, firstBatch);
    const first = drainTraexRollout(path, 0);
    expect(first.events.map(event => event.kind)).toEqual(['user']);

    appendFileSync(path, line(taskComplete()));
    const second = drainTraexRollout(path, first.newOffset);
    expect(second.events).toEqual([
      expect.objectContaining({ kind: 'assistant_final', text: 'BOTMUX_NO_REPLY' }),
    ]);
  });

  it('does not treat a commentary without a trailing sentinel as silence', () => {
    writeFileSync(path, [
      line(user('do the work')),
      line(agentMessage('随便聊聊，没有结论', 'commentary')),
      line(taskComplete()),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: '',
    }));
  });

  it('reconstructs the final from the last final_answer-phase agent_message (defensive: TRAE dropped the final)', () => {
    writeFileSync(path, [
      line(user('do the work')),
      line(agentMessage('思考中', 'commentary')),
      line(agentMessage('这是最终答案', 'final_answer')),
      line(taskComplete()),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: '这是最终答案',
    }));
  });

  it('prefers a final_answer reconstruction over a commentary sentinel', () => {
    writeFileSync(path, [
      line(user('do the work')),
      line(agentMessage('已回报。BOTMUX_NO_REPLY', 'commentary')),
      line(agentMessage('真正的最终答案', 'final_answer')),
      line(taskComplete()),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: '真正的最终答案',
    }));
  });

  it('resets pending agent state at each user_message so a prior turn cannot leak', () => {
    writeFileSync(path, [
      line(user('first turn')),
      line(agentMessage('第一轮已回报。BOTMUX_NO_REPLY', 'commentary')),
      line(taskComplete()),
      line(user('second turn')),
      line(taskComplete()),
    ].join(''));

    const finals = drainTraexRollout(path, 0).events.filter(event => event.kind === 'assistant_final');
    expect(finals[0]).toEqual(expect.objectContaining({ text: 'BOTMUX_NO_REPLY' }));
    expect(finals[1]).toEqual(expect.objectContaining({ text: '' }));
  });

  it('does not synthesise a bare sentinel in adopt mode (verbatim contract)', () => {
    // adopt posts transcript text verbatim, so a synthesised token would leak
    // the literal sentinel into Lark. Keep the empty final; no alert fires in
    // adopt either (shouldEmitEmptyCompletedBridgeFallback is adopt-gated).
    writeFileSync(path, [
      line(user('do the work')),
      line(agentMessage('已回报。BOTMUX_NO_REPLY', 'commentary')),
      line(taskComplete()),
    ].join(''));

    expect(drainTraexRollout(path, 0, { adoptMode: true }).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: '',
    }));
    // Non-adopt still synthesises (existing behaviour).
    expect(drainTraexRollout(path, 0).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: 'BOTMUX_NO_REPLY',
    }));
  });

  it('reconstructs a final_answer-phase message in adopt mode (real answer, not synthesis)', () => {
    // final_answer reconstruction is safe in BOTH modes: it is the model's
    // real transcript answer (phase-guaranteed, not tool narration), and adopt
    // posts transcript text verbatim anyway. Only the bare-sentinel synthesis
    // is adopt-gated. adopt is in fact the mode where reconstruction matters
    // most — drain is the only channel to Lark there.
    writeFileSync(path, [
      line(user('do the work')),
      line(agentMessage('思考中', 'commentary')),
      line(agentMessage('这是最终答案', 'final_answer')),
      line(taskComplete()),
    ].join(''));

    expect(drainTraexRollout(path, 0, { adoptMode: true }).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: '这是最终答案',
    }));
    // Non-adopt reconstructs identically.
    expect(drainTraexRollout(path, 0).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: '这是最终答案',
    }));
  });

  it('reconstructs the final from the last item_completed AgentMessage item (0.201.4+ assistant dialect)', () => {
    // Symmetric to the UserMessage user dialect: TraeX 0.201.4+ can emit the
    // assistant message as an item_completed AgentMessage item. The LAST one
    // is the final candidate; mid-turn items are overwritten.
    writeFileSync(path, [
      line(user('do the work')),
      line(itemCompleted({
        type: 'AgentMessage',
        id: 'msg-agent-mid',
        content: [{ type: 'Text', text: 'mid-turn progress' }],
      }, undefined, '2000-01-01T00:00:02.000Z')),
      line(itemCompleted({
        type: 'AgentMessage',
        id: 'msg-agent-final',
        content: [{ type: 'Text', text: '这是最终答案' }],
      }, undefined, '2000-01-01T00:00:02.500Z')),
      line(taskComplete()),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: '这是最终答案',
    }));
  });

  it('accepts the output_text block shape in an AgentMessage item (upstream Responses API dialect)', () => {
    writeFileSync(path, [
      line(user('do the work')),
      line(itemCompleted({
        type: 'AgentMessage',
        id: 'msg-agent',
        content: [{ type: 'output_text', text: '这是最终答案' }],
      })),
      line(taskComplete()),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: '这是最终答案',
    }));
  });

  it('reconstructs an AgentMessage item final in adopt mode (real transcript text, not synthesis)', () => {
    // Like the final_answer-phase reconstruction, an AgentMessage item is the
    // model's real transcript answer — safe in BOTH modes. adopt is in fact
    // the mode where it matters most: drain is the only channel to Lark.
    writeFileSync(path, [
      line(user('do the work')),
      line(itemCompleted({
        type: 'AgentMessage',
        id: 'msg-agent',
        content: [{ type: 'Text', text: '这是最终答案' }],
      })),
      line(taskComplete()),
    ].join(''));

    expect(drainTraexRollout(path, 0, { adoptMode: true }).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: '这是最终答案',
    }));
  });

  it('does not treat an item_completed AgentMessage item as a user turn start', () => {
    // Regression guard for the #997 boundary: only UserMessage items start a
    // turn; AgentMessage items are assistant-side and must not emit a user
    // event even when they carry text.
    writeFileSync(path, [
      line(itemCompleted({
        type: 'AgentMessage',
        id: 'msg-agent',
        content: [{ type: 'Text', text: 'assistant text' }],
      })),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.filter(event => event.kind === 'user')).toHaveLength(0);
  });

  it('reconstructs the final from the last phase-less agent_message (phase-dropped dialect, cf. codex >= 0.146)', () => {
    // A dialect that dropped the `phase` field makes commentary and final
    // byte-identical; the last phase-less agent_message is the best final
    // candidate.
    writeFileSync(path, [
      line(user('do the work')),
      line(agentMessageNoPhase('中间 commentary')),
      line(agentMessageNoPhase('这是最终答案')),
      line(taskComplete()),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: '这是最终答案',
    }));
  });

  it('prefers a final_answer-phase agent_message over a phase-less fallback candidate', () => {
    writeFileSync(path, [
      line(user('do the work')),
      line(agentMessageNoPhase('别的候选')),
      line(agentMessage('真正的最终答案', 'final_answer')),
      line(taskComplete()),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: '真正的最终答案',
    }));
  });

  it('prefers an AgentMessage item over a phase-less agent_message candidate', () => {
    writeFileSync(path, [
      line(user('do the work')),
      line(agentMessageNoPhase('phase-less 候选')),
      line(itemCompleted({
        type: 'AgentMessage',
        id: 'msg-agent',
        content: [{ type: 'Text', text: 'item 候选' }],
      })),
      line(taskComplete()),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: 'item 候选',
    }));
  });

  it('recognises deliberate silence in a phase-less agent_message (sentinel, not a false final)', () => {
    writeFileSync(path, [
      line(user('do the work')),
      line(agentMessageNoPhase('已通过 botmux send 回报。BOTMUX_NO_REPLY')),
      line(taskComplete()),
    ].join(''));

    // Non-adopt: synthesise the bare sentinel the fallback gate treats as
    // genuine silence instead of posting the narration as the final.
    expect(drainTraexRollout(path, 0).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: 'BOTMUX_NO_REPLY',
    }));
    // Adopt: no synthesis (verbatim contract) — the empty final stays empty.
    expect(drainTraexRollout(path, 0, { adoptMode: true }).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: '',
    }));
  });

  it('recognises deliberate silence in an item_completed AgentMessage item (sentinel, not a false final)', () => {
    writeFileSync(path, [
      line(user('do the work')),
      line(itemCompleted({
        type: 'AgentMessage',
        id: 'msg-agent',
        content: [{ type: 'Text', text: '已通过 botmux send 回报。BOTMUX_NO_REPLY' }],
      })),
      line(taskComplete()),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: 'BOTMUX_NO_REPLY',
    }));
    expect(drainTraexRollout(path, 0, { adoptMode: true }).events.at(-1)).toEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: '',
    }));
  });

  it('retains the phase-less agent_message candidate across drain calls (drained before task_complete)', () => {
    // Turns run for minutes while the poller drains on the second scale: the
    // phase-less candidate and the task_complete almost never share a drain.
    const firstBatch = line(user('long-running turn'))
      + line(agentMessageNoPhase('这是最终答案'));
    writeFileSync(path, firstBatch);
    const first = drainTraexRollout(path, 0);
    expect(first.events.map(event => event.kind)).toEqual(['user']);

    appendFileSync(path, line(taskComplete()));
    const second = drainTraexRollout(path, first.newOffset);
    expect(second.events).toEqual([
      expect.objectContaining({ kind: 'assistant_final', text: '这是最终答案' }),
    ]);
  });

  it('maps a 429 task_complete error to the rate-limit failure code', () => {
    writeFileSync(path, [
      line(user('hit the limit')),
      line(taskCompleteWithError({ message: '429 Too Many Requests' })),
    ].join(''));

    expect(drainTraexRollout(path, 0).events.at(-1)).toMatchObject({
      kind: 'assistant_final',
      text: '',
      terminalStatus: 'failed',
      terminalErrorCode: CODEX_RATE_LIMIT_ERROR_CODE,
    });
  });
});

describe('traexHistoryMatchDelta (submit-time history.jsonl verification)', () => {
  let histPath: string;

  function histLine(sessionId: string, text: string): string {
    return `${JSON.stringify({ session_id: sessionId, ts: 1785900000, text })}\n`;
  }

  beforeEach(() => {
    histPath = join(dir, 'history.jsonl');
  });

  it('confirms a submit appended after baseByte and returns its session_id', () => {
    const base = histLine('aaaa1111-0000-7000-8000-000000000001', 'earlier turn');
    writeFileSync(histPath, base);
    const baseByte = Buffer.byteLength(base);
    // The follow-up botmux would paste while a turn is running: parked by TRAE
    // but written to history.jsonl immediately at submit time.
    appendFileSync(histPath, histLine('bbbb2222-0000-7000-8000-000000000002', '<session_id>x</session_id>\n\n<user_message>\nfollow-up while busy\n</user_message>'));

    const match = traexHistoryMatchDelta(histPath, baseByte, '<session_id>x</session_id>\n\n<user_message>\nfollow-up while busy\n</user_message>');
    expect(match.found).toBe(true);
    expect(match.cliSessionId).toBe('bbbb2222-0000-7000-8000-000000000002');
  });

  it('never matches a line at or before baseByte (only the new submit)', () => {
    const base = histLine('aaaa1111-0000-7000-8000-000000000001', 'earlier turn');
    writeFileSync(histPath, base);
    const baseByte = Buffer.byteLength(base);
    expect(traexHistoryMatchDelta(histPath, baseByte, 'earlier turn').found).toBe(false);
  });

  it('returns not-found when the file is absent (lazy-created on first submit)', () => {
    expect(traexHistoryMatchDelta(join(dir, 'nope.jsonl'), 0, 'anything').found).toBe(false);
  });

  it('normalises CRLF/CR so a paste round-tripped through TRAE still matches', () => {
    writeFileSync(histPath, '');
    appendFileSync(histPath, histLine('cccc3333-0000-7000-8000-000000000003', 'line one\nline two'));
    // Expected text arrives with CRLF from the caller; the stored text is LF.
    const match = traexHistoryMatchDelta(histPath, 0, 'line one\r\nline two');
    expect(match.found).toBe(true);
    expect(match.cliSessionId).toBe('cccc3333-0000-7000-8000-000000000003');
  });

  it('ignores a trailing partial (non-newline-terminated) line until it completes', () => {
    writeFileSync(histPath, '');
    // Half-written line — no trailing newline. Must NOT match yet.
    const partial = JSON.stringify({ session_id: 'dddd4444-0000-7000-8000-000000000004', ts: 1785900001, text: 'mid write' });
    writeFileSync(histPath, partial);
    expect(traexHistoryMatchDelta(histPath, 0, 'mid write').found).toBe(false);
    // Completed with a newline on a later poll — now it matches.
    writeFileSync(histPath, partial + '\n');
    expect(traexHistoryMatchDelta(histPath, 0, 'mid write').found).toBe(true);
  });

  it('with an ownership filter, skips a sibling pane\'s identical text and accepts only the owned session', () => {
    writeFileSync(histPath, '');
    const foreignSid = 'ffff0000-0000-7000-8000-00000000000f';
    const ownedSid = '11110000-0000-7000-8000-000000000011';
    // Same exact text submitted by two panes sharing one TRAE_HOME; the
    // sibling's line lands first.
    appendFileSync(histPath, histLine(foreignSid, 'duplicate text'));
    appendFileSync(histPath, histLine(ownedSid, 'duplicate text'));

    const acceptOwned = (sid: string | undefined) => sid?.toLowerCase() === ownedSid.toLowerCase();
    const match = traexHistoryMatchDelta(histPath, 0, 'duplicate text', acceptOwned);
    expect(match.found).toBe(true);
    expect(match.cliSessionId).toBe(ownedSid);

    // If the ONLY line is a foreign pane's, the owned filter rejects it.
    writeFileSync(histPath, histLine(foreignSid, 'only foreign'));
    expect(traexHistoryMatchDelta(histPath, 0, 'only foreign', acceptOwned).found).toBe(false);
  });

  it('traexHistorySize returns 0 for an absent file and the byte size otherwise', () => {
    expect(traexHistorySize(join(dir, 'absent.jsonl'))).toBe(0);
    const body = histLine('eeee5555-0000-7000-8000-000000000055', 'sized');
    writeFileSync(histPath, body);
    expect(traexHistorySize(histPath)).toBe(Buffer.byteLength(body));
  });
});

describe('traexHistorySidIsOwned (ownership gate predicate)', () => {
  const OWNED = 'aaaa1111-0000-7000-8000-000000000001';
  const FOREIGN = 'ffff0000-0000-7000-8000-00000000000f';

  it('accepts an id present in the owned set (case-insensitive)', () => {
    const owned = new Set([OWNED.toLowerCase()]);
    expect(traexHistorySidIsOwned(OWNED, owned)).toBe(true);
    expect(traexHistorySidIsOwned(OWNED.toUpperCase(), owned)).toBe(true);
  });

  it('rejects an id NOT in the owned set (foreign sibling pane)', () => {
    const owned = new Set([OWNED.toLowerCase()]);
    expect(traexHistorySidIsOwned(FOREIGN, owned)).toBe(false);
  });

  it('fails closed when the set is undefined (fd enumeration unavailable)', () => {
    expect(traexHistorySidIsOwned(OWNED, undefined)).toBe(false);
  });

  it('fails closed on an empty set (pid holds no TRAE rollout)', () => {
    expect(traexHistorySidIsOwned(OWNED, new Set())).toBe(false);
  });
});

describe('TRAE pid ownership probe on macOS/BSD', () => {
  it.skipIf(process.platform !== 'darwin')('kills a stalled lsof probe within the bounded deadline', () => {
    const fakeLsof = join(dir, 'lsof');
    writeFileSync(fakeLsof, '#!/bin/sh\nsleep 10\n');
    chmodSync(fakeLsof, 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${dir}:${originalPath ?? ''}`;
    const startedAt = Date.now();
    try {
      expect(findTraexRolloutSetByPid(process.pid)).toBeUndefined();
    } finally {
      process.env.PATH = originalPath;
    }
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });
});

describe('TraeX native thread metadata', () => {
  it('reads authoritative titles and normalises second timestamps to milliseconds', () => {
    const dbPath = join(dir, 'state_5.sqlite');
    const db = openDatabaseSyncNow(dbPath)!;
    db.exec([
      'CREATE TABLE threads (',
      '  id TEXT PRIMARY KEY,',
      '  title TEXT NOT NULL,',
      '  first_user_message TEXT NOT NULL,',
      '  cwd TEXT NOT NULL,',
      '  rollout_path TEXT NOT NULL,',
      '  updated_at INTEGER NOT NULL',
      ');',
      "INSERT INTO threads VALUES ('traex-native-id', 'Native renamed title', 'original prompt', '/root/current', '/root/rollout.jsonl', 1787900000);",
    ].join('\n'));
    db.close();

    expect(readTraexThreadIndex(dbPath).get('traex-native-id')).toEqual({
      id: 'traex-native-id',
      cwd: '/root/current',
      rolloutPath: '/root/rollout.jsonl',
      updatedAtMs: 1_787_900_000_000,
    });
    // No `preview` column: first_user_message is mutable (0.210 rewrites it),
    // so it is not origin evidence — the rollout's first-turn rule decides.
    expect(readTraexThreadDetails(['traex-native-id'], dbPath).get('traex-native-id')).toEqual({
      id: 'traex-native-id',
      title: 'Native renamed title',
    });
    expect(readTraexThreadTitle('traex-native-id', dbPath)).toBe('Native renamed title');
  });

  it('returns empty metadata when the state DB is absent', () => {
    const dbPath = join(dir, 'missing-state.sqlite');
    expect(readTraexThreadIndex(dbPath).size).toBe(0);
    expect(readTraexThreadDetails(['missing'], dbPath).size).toBe(0);
    expect(readTraexThreadTitle('missing', dbPath)).toBeUndefined();
  });

  /** TraeX 0.208+ `threads` subset: `name` holds the display name (/rename or
   *  TraeX auto-naming), `title` only mirrors the first prompt (0.209) or stays
   *  empty (0.210, which fills `preview` instead of `first_user_message`). */
  function writeModernThreads(dbPath: string, rows: Array<{
    id: string; name: string | null; title: string; firstUserMessage: string; preview: string; createdAt?: number;
  }>): void {
    const db = openDatabaseSyncNow(dbPath)!;
    db.exec([
      'CREATE TABLE threads (',
      '  id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER NOT NULL,',
      '  updated_at INTEGER NOT NULL, cwd TEXT NOT NULL, title TEXT NOT NULL,',
      "  first_user_message TEXT NOT NULL DEFAULT '', preview TEXT NOT NULL DEFAULT '', name TEXT",
      ');',
    ].join('\n'));
    const insert = db.prepare(
      'INSERT INTO threads (id, rollout_path, created_at, updated_at, cwd, title, first_user_message, preview, name) '
      + 'VALUES (?, ?, ?, 1792249771, ?, ?, ?, ?, ?)',
    );
    for (const row of rows) {
      insert.run(row.id, `/root/.trae/cli/sessions/rollout-${row.id}.jsonl`, row.createdAt ?? 1792249700, '/root/project', row.title, row.firstUserMessage, row.preview, row.name);
    }
    db.close();
  }

  const BOTMUX_ENVELOPE = '<session_id>4f6c2e1a-1111-4222-8333-944455556666</session_id>\n<user_message>\n请只回复两个字：收到。\n</user_message>';

  it('prefers the 0.208+ name column and falls back to preview for the first prompt', () => {
    const dbPath = join(dir, 'state_5.sqlite');
    writeModernThreads(dbPath, [
      // 0.210.1 shape: title / first_user_message empty, prompt only in preview.
      { id: 'native-0210', name: '回复确认收到', title: '', firstUserMessage: '', preview: '请只回复两个字：收到。' },
      // 0.209.1 shape: title mirrors the first prompt, name is the display name.
      { id: 'native-0209', name: 'Fix TraeX terminal fence wedge', title: 'hi', firstUserMessage: 'hi', preview: 'hi' },
      // name not assigned yet → the legacy title column still shows.
      { id: 'native-unnamed', name: null, title: 'Legacy display title', firstUserMessage: '', preview: '' },
    ]);

    const index = readTraexThreadDetails(['native-0210', 'native-0209', 'native-unnamed'], dbPath);
    expect(index.get('native-0210')).toMatchObject({ title: '回复确认收到', firstUserMessage: '请只回复两个字：收到。' });
    expect(index.get('native-0210')?.botmuxOrigin).toBeUndefined();
    expect(index.get('native-0209')).toMatchObject({ title: 'Fix TraeX terminal fence wedge', firstUserMessage: 'hi' });
    expect(readTraexThreadTitle('native-0210', dbPath)).toBe('回复确认收到');
    expect(readTraexThreadTitle('native-0209', dbPath)).toBe('Fix TraeX terminal fence wedge');
    expect(readTraexThreadTitle('native-unnamed', dbPath)).toBe('Legacy display title');
  });

  it('strips the bare follow-up formatting block from ≤0.207 defaulted titles', () => {
    const dbPath = join(dir, 'state_5.sqlite');
    const BARE_TITLE = '继续看一下这个 PR\n\n<botmux_formatting>短进度优先纯文本；强调仅包短词或无中文标点的短语，标点和后文放在 `**` 外。</botmux_formatting>';
    writeModernThreads(dbPath, [
      // ≤0.207 shape: no name/preview, title defaulted to the first prompt —
      // which is the envelope-less bare (transcript + solo) follow-up. The
      // structural origin filter can't see that shape; the display title must
      // still drop the internal formatting block (#2716).
      { id: 'bare-title', name: null, title: BARE_TITLE, firstUserMessage: '', preview: '' },
      // Clean display name wins over a block-polluted legacy title.
      { id: 'bare-named', name: '人工改的标题', title: BARE_TITLE, firstUserMessage: '', preview: '' },
      // Title consisting solely of the internal block behaves like an empty title.
      { id: 'bare-only', name: null, title: '<botmux_formatting>短进度优先纯文本。</botmux_formatting>', firstUserMessage: '', preview: '' },
    ]);

    const details = readTraexThreadDetails(['bare-title', 'bare-named', 'bare-only'], dbPath);
    expect(details.get('bare-title')?.title).toBe('继续看一下这个 PR\n\n ');
    expect(details.get('bare-named')?.title).toBe('人工改的标题');
    expect(details.get('bare-only')).toEqual({ id: 'bare-only' });
    expect(readTraexThreadTitle('bare-title', dbPath)).toBe('继续看一下这个 PR');
    expect(readTraexThreadTitle('bare-named', dbPath)).toBe('人工改的标题');
    expect(readTraexThreadTitle('bare-only', dbPath)).toBeUndefined();
  });

  it('falls back to immutable preview when TraeX 0.210 rewrites first_user_message without a session id', () => {
    const dbPath = join(dir, 'state_5.sqlite');
    writeModernThreads(dbPath, [
      { id: 'botmux-laundered', name: 'Totally normal name', title: 'plain follow-up', firstUserMessage: 'plain follow-up', preview: BOTMUX_ENVELOPE },
    ]);

    expect(findTraexSessionIdByBotmuxSessionId('4f6c2e1a-1111-4222-8333-944455556666', dbPath))
      .toBe('botmux-laundered');
  });

  it('keeps newest-first when an older preview and a newer first message share the same botmux id', () => {
    const dbPath = join(dir, 'state_5.sqlite');
    writeModernThreads(dbPath, [
      {
        id: 'older-preview', createdAt: 100, name: null, title: '', firstUserMessage: '', preview: BOTMUX_ENVELOPE,
      },
      {
        id: 'newer-first-message', createdAt: 200, name: null, title: '', firstUserMessage: BOTMUX_ENVELOPE, preview: 'external opening',
      },
    ]);

    expect(findTraexSessionIdByBotmuxSessionId('4f6c2e1a-1111-4222-8333-944455556666', dbPath))
      .toBe('newer-first-message');
  });

  it('reads only identity columns for the index and prompt columns only for requested ids', () => {
    const dbPath = join(dir, 'state_5.sqlite');
    writeModernThreads(dbPath, Array.from({ length: 450 }, (_, i) => ({
      id: `t-${i}`, name: `Name ${i}`, title: `prompt ${i}`, firstUserMessage: `prompt ${i}`, preview: `prompt ${i}`,
    })));

    const index = readTraexThreadIndex(dbPath);
    expect(index.size).toBe(450);
    expect(Object.keys(index.get('t-1')!).sort()).toEqual(['cwd', 'id', 'rolloutPath', 'updatedAtMs']);
    // More ids than one IN (...) batch, plus unknown / duplicate ids.
    const ids = [...Array.from({ length: 450 }, (_, i) => `t-${i}`), 't-3', 'nope'];
    const details = readTraexThreadDetails(ids, dbPath);
    expect(details.size).toBe(450);
    expect(details.get('t-449')).toEqual({ id: 't-449', title: 'Name 449', firstUserMessage: 'prompt 449' });
    expect(readTraexThreadDetails(['t-7'], dbPath).size).toBe(1);
  });

});


describe('createTraexHistoryDeltaCursor (polled history.jsonl receipt, #3583)', () => {
  let histPath: string;

  function histLine(sessionId: string | undefined, text: string): string {
    const record: Record<string, unknown> = { ts: 1785900000, text };
    if (sessionId !== undefined) record.session_id = sessionId;
    return `${JSON.stringify(record)}\n`;
  }

  function noiseLine(i: number, bytes = 220): string {
    return histLine(`noise-${(i % 9000) + 1}`, `unrelated turn ${i} ${'x'.repeat(bytes)}`);
  }

  beforeEach(() => {
    histPath = join(dir, 'history.jsonl');
  });

  it('never matches at or before baseByte, and reads each appended byte exactly once across polls', () => {
    const target = 'parked while busy';
    // The baseline already contains our text (an earlier turn): it must never match.
    writeFileSync(histPath, histLine('sid-base', target) + noiseLine(0));
    const baseByte = statSync(histPath).size;

    const cursor = createTraexHistoryDeltaCursor(histPath, baseByte);
    expect(cursor.match(target).found).toBe(false);
    expect(cursor.bytesRead()).toBe(0);

    // 30 receipt polls while the GLOBAL submit log keeps growing from other panes.
    let appended = 0;
    for (let i = 1; i <= 30; i++) {
      const chunk = noiseLine(i) + noiseLine(i + 100);
      appendFileSync(histPath, chunk);
      appended += Buffer.byteLength(chunk);
      // The worker fires the owned and the any-text closure on the same tick;
      // the second call must not touch the disk while nothing settles.
      expect(cursor.match(target, () => false).found).toBe(false);
      expect(cursor.match(target).found).toBe(false);
    }
    expect(cursor.bytesRead()).toBe(appended);

    // Our receipt finally lands: only this poll's new bytes are read.
    const receipt = histLine('sid-owned', target);
    appendFileSync(histPath, receipt);
    appended += Buffer.byteLength(receipt);
    expect(cursor.match(target, (sid) => sid === 'sid-owned')).toEqual({
      found: true,
      cliSessionId: 'sid-owned',
    });
    expect(cursor.bytesRead()).toBe(appended);

    // No growth afterwards: no more disk reads.
    expect(cursor.match(target, () => true).found).toBe(true);
    expect(cursor.bytesRead()).toBe(appended);
  });

  it('re-probes an earlier foreign same-text line after ownership flips, with no new bytes', () => {
    const target = 'duplicate text';
    const cursor = createTraexHistoryDeltaCursor(histPath, 0);
    const foreignSid = 'sid-foreign';

    appendFileSync(histPath, histLine(foreignSid, target));
    // Ownership enumeration does not know this rollout yet (lazy fd, #3444).
    expect(cursor.match(target, (sid) => sid === 'sid-owned').found).toBe(false);
    const bytesAfterFirst = cursor.bytesRead();

    // Next poll: no file growth, but the pane's rollout fd is now open.
    expect(cursor.match(target, (sid) => sid === foreignSid)).toEqual({
      found: true,
      cliSessionId: foreignSid,
    });
    expect(cursor.bytesRead()).toBe(bytesAfterFirst);
  });

  it('keeps earliest-wins ordering: foreign-first rejected for owned, any-text sees the earliest', () => {
    const target = 'duplicate text';
    const cursor = createTraexHistoryDeltaCursor(histPath, 0);
    appendFileSync(histPath, histLine('sid-foreign', target));
    appendFileSync(histPath, histLine('sid-owned', target));

    expect(cursor.match(target, (sid) => sid === 'sid-owned')).toEqual({
      found: true,
      cliSessionId: 'sid-owned',
    });

    const anyCursor = createTraexHistoryDeltaCursor(histPath, 0);
    expect(anyCursor.match(target)).toEqual({ found: true, cliSessionId: 'sid-foreign' });
  });

  it('carries a half-written line across polls, including a multibyte char split mid-UTF8', () => {
    const target = '中文 parked 🚀 message';
    const fullBytes = Buffer.from(histLine('sid-mb', target), 'utf8');

    const cursor = createTraexHistoryDeltaCursor(histPath, 0);
    // Cut one byte into the 3-byte UTF-8 sequence of 中 (e5 90 ad).
    const charOffset = fullBytes.indexOf(0xe5);
    const cutBytes = charOffset + 1;
    appendFileSync(histPath, fullBytes.subarray(0, cutBytes));
    expect(cursor.match(target).found).toBe(false);

    appendFileSync(histPath, fullBytes.subarray(cutBytes));
    expect(cursor.match(target)).toEqual({ found: true, cliSessionId: 'sid-mb' });

    // A second line under a NEW cursor (one cursor per submit), also split mid-byte.
    const cursor2 = createTraexHistoryDeltaCursor(histPath, statSync(histPath).size);
    const second = Buffer.from(histLine('sid-mb2', '第二条'), 'utf8');
    appendFileSync(histPath, second.subarray(0, 5));
    expect(cursor2.match('第二条').found).toBe(false);
    appendFileSync(histPath, second.subarray(5));
    expect(cursor2.match('第二条')).toEqual({ found: true, cliSessionId: 'sid-mb2' });
  });

  it('treats an absent file as not-found and starts scanning once it appears', () => {
    const cursor = createTraexHistoryDeltaCursor(histPath, 0);
    expect(cursor.match('anything').found).toBe(false);
    appendFileSync(histPath, histLine('sid-new', 'first ever submit'));
    expect(cursor.match('first ever submit')).toEqual({
      found: true,
      cliSessionId: 'sid-new',
    });
  });

  it('rescans a rotated/truncated file from byte 0 and keeps probing earlier candidates', () => {
    const target = 'parked message';
    const cursor = createTraexHistoryDeltaCursor(histPath, 0);

    appendFileSync(histPath, histLine('sid-foreign', target));
    expect(cursor.match(target, (sid) => sid === 'sid-owned').found).toBe(false);

    // Rotation replaces the file with a SMALLER file (size < cursor position).
    writeFileSync(histPath, histLine('sid-owned', target));
    expect(cursor.match(target, (sid) => sid === 'sid-owned')).toEqual({
      found: true,
      cliSessionId: 'sid-owned',
    });

    // Rotation whose replacement lacks our receipt: observed evidence keeps the
    // now-passing filter confirmed; a non-owner filter rescans the new file from 0.
    const cursor2 = createTraexHistoryDeltaCursor(histPath, 0);
    expect(cursor2.match(target).found).toBe(true);
    writeFileSync(histPath, histLine('sid-other', 'rotated unrelated'));
    expect(cursor2.match(target, () => true).found).toBe(true);
    expect(cursor2.match(target, (sid) => sid === 'sid-other').found).toBe(false);
    appendFileSync(histPath, histLine('sid-other', target));
    expect(cursor2.match(target, (sid) => sid === 'sid-other')).toEqual({
      found: true,
      cliSessionId: 'sid-other',
    });
  });

  it('normalises CRLF/CR the same way as the stateless matcher', () => {
    const cursor = createTraexHistoryDeltaCursor(histPath, 0);
    appendFileSync(histPath, histLine('sid-crlf', 'line one\nline two'));
    expect(cursor.match('line one\r\nline two')).toEqual({
      found: true,
      cliSessionId: 'sid-crlf',
    });
  });

  it('differential: poll-by-poll results equal fresh stateless scans under evolving ownership', () => {
    const target = 'the parked differential message';
    const sids = ['sid-a', 'sid-b', 'sid-c', 'sid-d', 'sid-e'];
    writeFileSync(histPath, histLine('sid-prefix', target) + noiseLine(77));
    const baseByte = statSync(histPath).size;

    const cursor = createTraexHistoryDeltaCursor(histPath, baseByte);
    const owned = new Set<string>();

    // Deterministic LCG so failures are reproducible.
    let seed = 0x1234abcd;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };

    let lineNo = 0;
    for (let poll = 0; poll < 80; poll++) {
      // A lazily-opened rollout fd may make a previously foreign sid owned.
      if (rand() < 0.08 && owned.size < sids.length) owned.add(sids[owned.size]);

      const chunks = Math.floor(rand() * 4);
      for (let c = 0; c < chunks; c++) {
        if (rand() < 0.18) {
          const sid = sids[Math.floor(rand() * sids.length)];
          const line = histLine(sid, target);
          if (rand() < 0.5) {
            // Fragment the receipt line across two appends (no newline first).
            const at = Math.max(1, Math.floor(rand() * (line.length - 1)));
            appendFileSync(histPath, line.slice(0, at));
            appendFileSync(histPath, line.slice(at));
          } else {
            appendFileSync(histPath, line);
          }
        } else {
          appendFileSync(histPath, noiseLine(lineNo++));
        }
      }

      const filter = (sid: string | undefined) => sid !== undefined && owned.has(sid);
      // Stateless reference: a fresh full-delta scan on every poll.
      expect(cursor.match(target, filter)).toEqual(
        traexHistoryMatchDelta(histPath, baseByte, target, filter),
      );
      // The any-text closure fires on the same tick and shares the cursor.
      expect(cursor.match(target)).toEqual(
        traexHistoryMatchDelta(histPath, baseByte, target),
      );
    }

    // Incremental read bound: the cursor can never read more bytes than were
    // appended (it settles as soon as evidence is found, so it usually reads
    // far less than the final size), whereas N stateless scans re-read the
    // whole delta every poll (triangular volume).
    const finalSize = statSync(histPath).size;
    expect(finalSize).toBeGreaterThan(baseByte);
    expect(cursor.bytesRead()).toBeGreaterThan(0);
    expect(cursor.bytesRead()).toBeLessThanOrEqual(finalSize - baseByte);
  });

  it('P2-1: a same-inode truncate must not confirm a same-text line at or before baseByte', () => {
    const target = 'duplicate text from an earlier turn';
    const oldLine = histLine('sid-before-base', target);
    const noise = histLine('sid-noise', `unrelated ${'x'.repeat(120)}`);
    writeFileSync(histPath, oldLine + noise);
    const baseByte = statSync(histPath).size;
    const cursor = createTraexHistoryDeltaCursor(histPath, baseByte);
    expect(cursor.match(target).found).toBe(false);

    // The submit's own Enter never writes a receipt; truncation leaves only the
    // pre-baseByte same-text prefix. Rescanning from 0 would falsely confirm
    // the earlier turn's line as this submit's receipt.
    writeFileSync(histPath, oldLine);
    expect(statSync(histPath).size).toBeLessThan(baseByte);
    expect(cursor.match(target)).toEqual({ found: false });
    expect(cursor.match(target, (sid) => sid === 'sid-before-base').found).toBe(false);
    // The stateless reference shares the fixed-baseByte boundary.
    expect(traexHistoryMatchDelta(histPath, baseByte, target).found).toBe(false);
  });

  it('P2-2: an atomic same-size rename replacement is rescanned from baseByte', () => {
    const target = 'rename replacement receipt';
    const basePrefix = 'p'.repeat(62);
    writeFileSync(histPath, basePrefix);
    const baseByte = statSync(histPath).size;
    const cursor = createTraexHistoryDeltaCursor(histPath, baseByte);
    // Advance the cursor past baseByte to POS with unrelated appended bytes.
    appendFileSync(histPath, 'n'.repeat(109));
    const pos = statSync(histPath).size;
    cursor.match(target);
    expect(pos).toBeGreaterThan(baseByte);

    // Atomic replace via temp file + rename: new inode, same size as `pos`,
    // receipt starts exactly at baseByte (inside the window the oracle scans).
    const receipt = histLine('owned-sid', target);
    let replacement = 'q'.repeat(baseByte) + receipt;
    replacement += 'd'.repeat(Math.max(0, pos - Buffer.byteLength(replacement)));
    const tmp = `${histPath}.new`;
    writeFileSync(tmp, replacement);
    renameSync(tmp, histPath);
    expect(statSync(histPath).size).toBe(pos);

    expect(cursor.match(target, (sid) => sid === 'owned-sid')).toEqual({
      found: true,
      cliSessionId: 'owned-sid',
    });
    expect(
      traexHistoryMatchDelta(histPath, baseByte, target, (sid) => sid === 'owned-sid'),
    ).toEqual({ found: true, cliSessionId: 'owned-sid' });
  });

  it('P2-2: a larger rename replacement still surfaces a receipt in [baseByte,pos)', () => {
    const target = 'larger rename replacement receipt';
    writeFileSync(histPath, 'p'.repeat(62));
    const baseByte = statSync(histPath).size;
    const cursor = createTraexHistoryDeltaCursor(histPath, baseByte);
    appendFileSync(histPath, 'n'.repeat(97));
    cursor.match(target);

    const receipt = histLine('owned-sid', target);
    const newSize = 216;
    let replacement = 'q'.repeat(baseByte) + receipt;
    replacement += 'd'.repeat(Math.max(0, newSize - Buffer.byteLength(replacement)));
    const tmp = `${histPath}.new`;
    writeFileSync(tmp, replacement);
    renameSync(tmp, histPath);

    expect(cursor.match(target, (sid) => sid === 'owned-sid')).toEqual({
      found: true,
      cliSessionId: 'owned-sid',
    });
  });

  it('P2-1 boundary: a renamed replacement whose only same-text line is below baseByte does not match', () => {
    const target = 'below base in replacement';
    writeFileSync(histPath, 'p'.repeat(80));
    const baseByte = statSync(histPath).size;
    const cursor = createTraexHistoryDeltaCursor(histPath, baseByte);
    appendFileSync(histPath, 'n'.repeat(40));
    cursor.match(target);

    // New inode replacement: same-text line lives in the excluded prefix, plus
    // an unrelated tail that pushes the file past baseByte.
    const tmp = `${histPath}.new`;
    writeFileSync(tmp, histLine('old-sid', target) + 't'.repeat(baseByte + 20));
    renameSync(tmp, histPath);
    expect(cursor.match(target).found).toBe(false);
  });

  it('cap overflow: a dropped 65th sid is still found by the owned query after late ownership', () => {
    const target = 'cap overflow identical text';
    const cursor = createTraexHistoryDeltaCursor(histPath, 0);
    // 65 distinct sibling sessions submit the identical text; cache keeps 64.
    for (let i = 0; i < 65; i++) appendFileSync(histPath, histLine(`sid-${i}`, target));
    // First owned query: nobody owned yet.
    expect(cursor.match(target, () => false).found).toBe(false);
    // Any-text still confirms from the earliest retained candidate.
    expect(cursor.match(target).found).toBe(true);
    // The dropped last sid (sid-64) gains its rollout fd late; the owned query
    // falls back to the authoritative full scan and must find it.
    expect(cursor.match(target, (sid) => sid === 'sid-64')).toEqual({
      found: true,
      cliSessionId: 'sid-64',
    });
  });

  it('R2-A: same-inode truncate-and-regrow to the same size is detected by the content anchor', () => {
    const target = 'copytruncate same-size receipt';
    const receipt = histLine('owned-sid', target);
    const basePrefix = 'p'.repeat(62);
    writeFileSync(histPath, basePrefix);
    const baseByte = statSync(histPath).size;
    const cursor = createTraexHistoryDeltaCursor(histPath, baseByte);
    // Advance the frontier to a position POS with unrelated bytes, then poll so
    // the cursor records the tail anchor and pos == POS.
    appendFileSync(histPath, 'n'.repeat(113));
    const pos = statSync(histPath).size;
    expect(pos).toBe(175);
    cursor.match(target);
    const inoBefore = statSync(histPath).ino;

    // copytruncate-shaped rewrite: same path, same inode, regrown to exactly
    // POS before the next poll, with the receipt inside [baseByte, POS).
    let rewritten = 'q'.repeat(baseByte) + receipt;
    rewritten += 'd'.repeat(Math.max(0, pos - Buffer.byteLength(rewritten)));
    writeFileSync(histPath, rewritten);
    const st = statSync(histPath);
    expect(st.ino).toBe(inoBefore);
    expect(st.size).toBe(pos);

    expect(cursor.match(target, (sid) => sid === 'owned-sid')).toEqual({
      found: true,
      cliSessionId: 'owned-sid',
    });
    expect(
      traexHistoryMatchDelta(histPath, baseByte, target, (sid) => sid === 'owned-sid'),
    ).toEqual({ found: true, cliSessionId: 'owned-sid' });
  });

  it('R2-B: unlink/recreate (even with inode reuse) still surfaces the new receipt', () => {
    const target = 'recreated file receipt';
    const receipt = histLine('new-sid', target);
    writeFileSync(histPath, 'p'.repeat(40));
    const baseByte = statSync(histPath).size;
    const cursor = createTraexHistoryDeltaCursor(histPath, baseByte);
    appendFileSync(histPath, histLine('old-noise', 'z'.repeat(60)));
    const oldSize = statSync(histPath).size;
    cursor.match(target);

    unlinkSync(histPath);
    let recreated = 'q'.repeat(baseByte) + receipt;
    recreated += 'd'.repeat(Math.max(0, oldSize - Buffer.byteLength(recreated)));
    writeFileSync(histPath, recreated);
    expect(statSync(histPath).size).toBe(oldSize);

    expect(cursor.match(target, (sid) => sid === 'new-sid')).toEqual({
      found: true,
      cliSessionId: 'new-sid',
    });
  });
});
