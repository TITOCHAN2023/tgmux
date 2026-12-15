// tgmux: stub of botmux (MIT) src/core/cli-launch-mode.ts (the launch-mode parts are for internal-only
// CLIs and are not ported; only the shell quoting the adapters use). See THIRD_PARTY_NOTICES.md.
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function shellJoin(args: ReadonlyArray<string>): string {
  return args.map(shellQuote).join(' ');
}
