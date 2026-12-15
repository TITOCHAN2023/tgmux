// Ported from botmux (MIT), src/utils/terminal-cells.ts: the cell types and screenRowText. The
// @xterm/headless reader is not ported (tgmux does not ship xterm); see THIRD_PARTY_NOTICES.md.

export interface ScreenCell {
  /** The cell's character; ' ' for an empty cell. */
  ch: string;
  dim: boolean;
  /** SGR 7. Claude Code draws its own cursor as one inverse cell. */
  inverse: boolean;
}

/** One rendered row. A wide character is a single entry (its trailing
 * zero-width cell is skipped), so joining `ch` yields the row's text. */
export type ScreenRow = ScreenCell[];

export function screenRowText(row: ScreenRow): string {
  return row.map(cell => cell.ch).join('');
}
