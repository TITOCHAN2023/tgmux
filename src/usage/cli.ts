import path from 'node:path';
import { paths } from '../config.js';
import { parseTime } from '../history/cli.js';
import { formatSummary, summarize, UsageLedger, type UsageGroupBy } from './ledger.js';
import { t } from '../i18n/index.js';

const HELP = `tgmux usage [--since 7d] [--until T] [--by day|agent|chat|session|model] [--json]

Summarise the usage ledger ($TGMUX_HOME/usage/usage-YYYY-MM-DD.jsonl).
Only token counts reported by the agent CLIs are included; nothing is estimated.
  --since / --until   ISO time or a duration ago (30m, 24h, 7d); default --since 7d
  --by                grouping (default day)
  --json              machine-readable summary`;

export const GROUPS: UsageGroupBy[] = ['day', 'agent', 'chat', 'session', 'model'];

export function usageCmd(args: string[], now = Date.now(), dir = path.join(paths.home, 'usage')): number {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    return 0;
  }
  let since = parseTime('7d', now);
  let until: number | undefined;
  let by: UsageGroupBy = 'day';
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const val = () => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--since') since = parseTime(val(), now);
    else if (a === '--until') until = parseTime(val(), now);
    else if (a === '--by') {
      const v = val() as UsageGroupBy;
      if (!GROUPS.includes(v)) throw new Error(`--by must be one of ${GROUPS.join(', ')}`);
      by = v;
    } else if (a === '--json') json = true;
    else throw new Error(`unknown option ${a}\n\n${HELP}`);
  }
  const { records, invalid } = new UsageLedger(dir).read({ since, until });
  const s = summarize(records, by, { since, until, invalid });
  if (json) console.log(JSON.stringify(s, null, 2));
  else {
    console.log(t('integrations.usage.cli.title', { since: new Date(since).toLocaleString(), until: until ? new Date(until).toLocaleString() : t('integrations.usage.cli.now'), by }));
    console.log(formatSummary(s));
  }
  return 0;
}
