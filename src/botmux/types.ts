// Ported from botmux (MIT), src/types.ts: the CotEntry shape shared by every CoT reader.
// See THIRD_PARTY_NOTICES.

export type CotEntry =
  | { kind: 'thinking'; text: string }
  /** Assistant narration addressed to the user, mid-turn. Not reasoning —
   *  it is the running commentary a long agentic turn writes between tool
   *  calls, dropped from the final reply card by `trailingAssistantText`. */
  | { kind: 'text'; text: string }
  | {
    kind: 'tool_call'; id: string; name: string; args: string;
    /** One-line subject taken from the untruncated input (command / file_path / …), the preferred
     *  title of the tool node: args are cut to 600 chars. Collapsed to one line, ≤1000 chars. */
    subject?: string;
  }
  | { kind: 'tool_result'; id: string; result: string };
