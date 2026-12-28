// tgmux: stub of botmux (MIT) src/core/ask-types.ts: only the question shape the TRAE question page parser names. See THIRD_PARTY_NOTICES.md.
export interface AskOption {
  key: string;
  label: string;
  description?: string;
}

export interface AskQuestion {
  prompt: string;
  options: ReadonlyArray<AskOption>;
  multiSelect: boolean;
}

export type AskResult =
  | { kind: 'answered'; answers: ReadonlyArray<ReadonlyArray<string>>; customAnswers?: ReadonlyArray<string | null>; notes?: ReadonlyArray<string | null>; comment: string | null; by: string; timedOut: false }
  | { kind: 'timedOut' | 'invalid'; timedOut?: boolean };
