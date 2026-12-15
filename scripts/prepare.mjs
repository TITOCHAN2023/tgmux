// `npm run prepare`: build dist/. npm runs it for `npm install` in a checkout and for git installs
// (`npm install -g github:TITOCHAN2023/tgmux`). In a global git install npm prepares the clone with
// the global flags inherited, so the devDependencies (TypeScript) land elsewhere; install them
// into the clone first in that case.
import { execSync } from 'node:child_process';
import fs from 'node:fs';

const tsc = 'node_modules/.bin/tsc';
if (!fs.existsSync(tsc)) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^npm_config_(global|prefix|location)$/i.test(k)) delete env[k];
  execSync('npm install --no-save --no-audit --no-fund --ignore-scripts --include=dev --include=optional', { stdio: 'inherit', env });
}
execSync(`${tsc} -p .`, { stdio: 'inherit' });
