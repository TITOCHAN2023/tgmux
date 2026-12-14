import { format } from 'node:util';

/** Recent log lines kept in memory for the dashboard's log view. */
const RING_MAX = 1000;
const ring: string[] = [];

function remember(line: string): void {
  ring.push(line.length > 4000 ? line.slice(0, 4000) + '…' : line);
  if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
}

export function log(...args: unknown[]): void {
  const ts = new Date().toISOString();
  remember(`${ts} ${format(...args)}`);
  console.log(ts, ...args);
}
export function warn(...args: unknown[]): void {
  const ts = new Date().toISOString();
  remember(`${ts} WARN ${format(...args)}`);
  console.error(ts, 'WARN', ...args);
}

export function recentLogs(n = 200): string[] {
  return ring.slice(-Math.max(0, n));
}
