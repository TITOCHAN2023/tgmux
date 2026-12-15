// tgmux: stub of botmux (MIT) src/setup/cli-availability.ts: only the names the ported adapters import (botmux's setup
// wizard is not ported). See THIRD_PARTY_NOTICES.md.
import { locateExecutable } from '../utils/executable.js';
import { resolveCommand } from '../cli/registry.js';
import type { CliId } from '../cli/types.js';

export interface CliAvailability { status: 'available' | 'missing' }

/** Whether the CLI's executable can be found (botmux also probes wrappers and versions). */
export async function checkCliAvailabilityAsync(input: { cliId: CliId | string; cliPathOverride?: string }, opts: { env?: NodeJS.ProcessEnv } = {}): Promise<CliAvailability> {
  const bin = input.cliPathOverride ?? resolveCommand(input.cliId);
  return { status: locateExecutable(bin, opts.env ?? process.env) ? 'available' : 'missing' };
}
