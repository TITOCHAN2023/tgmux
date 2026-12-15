# Third-party notices

## botmux

tgmux reimplements [botmux](https://github.com/deepcoldy/botmux) for Telegram. The files under
`src/botmux/` are ported from botmux (CLI transcript / protocol parsing for the thinking side
channel and the runtime labels); each file names the botmux source it comes from. Lark-specific
code and botmux daemon globals were removed; the parsing logic is kept.

- `src/botmux/antigravity-cot.ts` ← `src/services/antigravity-cot.ts`
- `src/botmux/antigravity-transcript.ts` ← `src/services/antigravity-transcript.ts`
- `src/botmux/antigravity-usage.ts` ← `src/services/antigravity-usage.ts` (subset)
- `src/botmux/claude-transcript.ts` ← `src/services/claude-transcript.ts` (subset: CoT reader, serving model, submit-fingerprint search)
- `src/botmux/codex-app-cot.ts` ← `src/services/codex-app-cot.ts`
- `src/botmux/cot-subject.ts` ← `src/services/cot-subject.ts`
- `src/botmux/jsonl-cursor.ts` ← `src/services/jsonl-cursor.ts`
- `src/botmux/md-card.ts` ← `src/im/lark/md-card.ts` (subset)
- `src/botmux/types.ts` ← `src/types.ts` (subset)

```
MIT License

Copyright (c) 2026 botmux contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
