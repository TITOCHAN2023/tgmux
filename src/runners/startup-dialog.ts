const OPTION_MARK = /^[ \t│┃]*([❯›>●◉])?[ \t]*(?:\d+[.)][ \t]*)?(\S.*)$/;
const YES_OPTION = /^(yes\b|trust\b|i trust\b|proceed\b|i accept\b|accept\b|continue\b)/i;
const NO_OPTION = /^(no\b|exit\b|quit\b|cancel\b|don't\b)/i;

/**
 * Keys that answer a startup dialog (folder trust, bypass-mode warning) affirmatively: move the
 * highlighted option onto the "Yes …" row with Up/Down, then Enter. Falls back to plain Enter when
 * the options can't be located, which is the old behaviour.
 */
export function startupDialogKeys(screen: string): string[] {
  const lines = screen.split('\n');
  let cur = -1;
  let yes = -1;
  const opts: number[] = [];
  lines.forEach((line, i) => {
    const m = OPTION_MARK.exec(line);
    if (!m) return;
    const text = m[2].trim();
    if (!YES_OPTION.test(text) && !NO_OPTION.test(text)) return;
    opts.push(i);
    if (m[1]) cur = opts.length - 1;
    if (yes < 0 && YES_OPTION.test(text)) yes = opts.length - 1;
  });
  if (cur < 0 || yes < 0 || cur === yes) return ['Enter'];
  const key = yes > cur ? 'Down' : 'Up';
  return [...Array(Math.abs(yes - cur)).fill(key), 'Enter'];
}
