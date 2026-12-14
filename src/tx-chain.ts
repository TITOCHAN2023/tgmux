/**
 * The decorators every bot's transport goes through in the daemon (cli.ts):
 * platform transport → history recorder (optional) → outbound observer (message triggers),
 * and then the BotRouter. Kept in one place so a test can build the very same chain and
 * check that every optional method (photos, drafts, deletes) reaches the platform.
 */
import { RecordingTransport, type RecorderOpts } from './history/recorder.js';
import { ObservingTransport, type ObservedMessage } from './schedule/triggers.js';
import type { Transport } from './transport.js';

export function decorateTransport(
  tx: Transport,
  o: { name: string; recorder?: RecorderOpts; onRecorder?: (r: RecordingTransport) => void; observe: (m: ObservedMessage) => void },
): Transport {
  let out: Transport = tx;
  if (o.recorder) {
    const r = new RecordingTransport(tx, o.recorder);
    o.onRecorder?.(r);
    out = r;
  }
  return new ObservingTransport(out, o.name, o.observe);
}
