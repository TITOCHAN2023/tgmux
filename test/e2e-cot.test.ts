/**
 * End to end: the send-mode CoT side channel. The fake Claude TUI writes a transcript JSONL (thinking,
 * a Bash tool_use and its result, narration text, model and usage) the way Claude Code does, then
 * answers with `tgmux send`. The native rich draft must show the thinking in a <tg-thinking> block
 * and the tool step; the reply must be exactly what `tgmux send` sent (no transcript text); the card
 * shows the observed model. See test/fixtures/e2e.ts.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { E2E, OWNER, FRIEND, waitFor } from './fixtures/e2e.ts';

const e = new E2E('cot');
before(() => e.start());
after(async () => {
  if (process.env.E2E_DEBUG) console.log(e.out);
  await e.close();
});

const drafts = () => e.tg.calls.filter((c) => c.method === 'sendRichMessageDraft').map((c) => JSON.stringify(c.body));

test('send mode: thinking and tool steps from the transcript reach the rich draft; the reply is only tgmux send', async () => {
  const before = e.tg.calls.length;
  e.say('think alpha-42');
  const withThinking = await waitFor(() => e.tg.calls.slice(before).filter((c) => c.method === 'sendRichMessageDraft').map((c) => JSON.stringify(c.body)).find((d) => /<tg-thinking>[^<]*FAKE(&#95;|_)THINKING pondering alpha-42/.test(d)), 30000, `a draft with the thinking; drafts:\n${drafts().slice(-5).join('\n')}\nlog:\n${e.out.slice(-3000)}`);
  assert.ok(withThinking);
  await waitFor(() => drafts().find((d) => /Bash: ls -la fake(&#95;|\\*_)dir/.test(d)), 20000, 'the tool step in a draft');
  const final = await e.waitMsg(/🟢 完成[\s\S]*alpha-42/, { timeout: 30000 });
  // The answer body is what `tgmux send` sent; transcript narration never becomes (part of) the reply.
  const all = e.visible().map((m) => m.text).join('\n');
  assert.doesNotMatch(all, /TRANSCRIPT_NARRATION/);
  assert.ok(!drafts().some((d) => d.includes('TRANSCRIPT_NARRATION')), 'narration is not shown in the CoT either');
  // The finished card keeps the thinking (folded) and names the model the transcript reported.
  assert.match(final.text, /💭 FAKE(&#95;|_)THINKING pondering alpha-42/);
  // The model arrives with the turn's usage, when the CLI goes idle after its final: the card is
  // edited then (like botmux's live runtime header).
  const withModel = await waitFor(() => e.visible().find((m) => m.id === final.id && /claude-opus-4-5-20251101/.test(m.text)), 20000, 'the observed model on the card');
  assert.ok(withModel);
  assert.match(final.text, /Bash: ls -la fake(&#95;|_)dir/);
});

test('/cot off hides thinking from the next turn; /cot show brings it back once; /cot on restores it', async () => {
  let after = e.lastId();
  e.say('/cot off');
  await e.waitMsg(/已關閉/, { after });
  after = e.lastId();
  e.say('think beta-7');
  const card = await e.waitMsg(/🟢 完成[\s\S]*beta-7/, { after, timeout: 30000 });
  assert.doesNotMatch(card.text, /pondering/);
  assert.doesNotMatch(card.text, /ls -la/);

  after = e.lastId();
  e.say('/cot show');
  await e.waitMsg(/臨時顯示/, { after });
  after = e.lastId();
  e.say('think gamma-8');
  const shown = await e.waitMsg(/🟢 完成[\s\S]*gamma-8/, { after, timeout: 30000 });
  assert.match(shown.text, /pondering gamma-8/);

  after = e.lastId();
  e.say('/cot');
  await e.waitMsg(/目前已隱藏/, { after });
  after = e.lastId();
  e.say('/cot on');
  await e.waitMsg(/已開啟/, { after });
  void OWNER;
  void FRIEND;
});
