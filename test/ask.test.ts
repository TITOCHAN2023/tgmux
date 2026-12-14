import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  agyAskFromHook,
  agyHookOutput,
  claudeAskFromHook,
  claudeHookOutput,
  codexAnswer,
  codexAskFromParams,
  describeAnswers,
} from '../src/runners/ask.ts';

const claudePayload = {
  hook_event_name: 'PreToolUse',
  tool_name: 'AskUserQuestion',
  tool_input: {
    questions: [
      { question: 'Which DB?', header: 'DB', multiSelect: false, options: [{ label: 'SQLite', description: 'file' }, { label: 'Postgres' }] },
      { question: 'Features?', header: 'Feat', multiSelect: true, options: [{ label: 'Auth' }, { label: 'Search' }] },
    ],
  },
};

test('claude hook: parses AskUserQuestion and ignores other tools', () => {
  const req = claudeAskFromHook(claudePayload)!;
  assert.equal(req.questions.length, 2);
  assert.equal(req.questions[0].options[0].description, 'file');
  assert.equal(req.questions[1].multiSelect, true);
  assert.equal(req.questions[0].allowOther, true);
  assert.equal(claudeAskFromHook({ ...claudePayload, tool_name: 'Bash' }), null);
  assert.equal(claudeAskFromHook({ ...claudePayload, hook_event_name: 'PostToolUse' }), null);
});

test('claude hook: answers become allow + updatedInput.answers keyed by question text', () => {
  const req = claudeAskFromHook(claudePayload)!;
  const out = JSON.parse(claudeHookOutput(claudePayload, req, [['Postgres'], ['Auth', 'Search']]));
  assert.equal(out.hookSpecificOutput.permissionDecision, 'allow');
  assert.deepEqual(out.hookSpecificOutput.updatedInput.answers, { 'Which DB?': 'Postgres', 'Features?': 'Auth, Search' });
  assert.deepEqual(out.hookSpecificOutput.updatedInput.questions, claudePayload.tool_input.questions);
  const denied = JSON.parse(claudeHookOutput(claudePayload, req, undefined, 'timed out'));
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(denied.hookSpecificOutput.permissionDecisionReason, 'timed out');
});

test('agy hook: ask_question answer travels as a deny reason with A1/A2 lines', () => {
  const payload = { hookEventName: 'PreToolUse', toolCall: { name: 'ask_question', args: { questions: [{ question: 'Q1', options: ['a', 'b'] }, { question: 'Q2', options: ['x', 'y'], is_multi_select: true }] } } };
  const req = agyAskFromHook(payload)!;
  assert.equal(req.questions[1].multiSelect, true);
  const out = JSON.parse(agyHookOutput(req, [['b'], []]));
  assert.equal(out.decision, 'deny');
  assert.match(out.reason, /A1: b\nA2: User Skipped$/);
  assert.equal(agyAskFromHook({ toolCall: { name: 'run_command', args: {} } }), null);
  assert.equal(JSON.parse(agyHookOutput(req, undefined)).decision, 'deny');
});

test('codex requestUserInput: ids preserved, free text question, secret refused', () => {
  const ask = codexAskFromParams({ questions: [
    { id: 'db', header: 'DB', question: 'Which?', isOther: true, options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] },
    { id: 'name', header: 'Name', question: 'Name?', options: null },
  ] });
  assert.deepEqual(ask.ids, ['db', 'name']);
  assert.equal(ask.req.questions[0].allowOther, true);
  assert.equal(ask.req.questions[1].options.length, 0);
  assert.equal(ask.req.questions[1].allowOther, true);
  assert.deepEqual(codexAnswer(ask, [['B'], ['proj']]), { answers: { db: { answers: ['B'] }, name: { answers: ['proj'] } } });
  assert.throws(() => codexAskFromParams({ questions: [{ id: 'p', question: 'pw', isSecret: true }] }), /secret/);
});

test('describeAnswers', () => {
  const req = claudeAskFromHook(claudePayload)!;
  assert.equal(describeAnswers(req, [['SQLite'], []]), 'DB: SQLite\nFeat: （略過）');
  assert.equal(describeAnswers(req, undefined), '（未回答）');
});
