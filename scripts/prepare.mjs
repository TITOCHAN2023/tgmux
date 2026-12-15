// `npm run prepare`: build dist/. npm runs it for `npm install` in a checkout and for git installs
// (`npm install -g github:TITOCHAN2023/tgmux`).
//
// Global git installs need two workarounds (npm 10 / 11): npm prepares the temporary clone with
// the outer command's global flags, so (1) the devDependencies (TypeScript) are not installed in
// the clone, and (2) npm links the temporary clone into the global node_modules; the real
// package is then unpacked through that link and disappears with the temp dir. We install the
// build tools locally and remove that link, so the real install lands in a normal directory.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const localEnv = () => {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^npm_config_(global|prefix|location)$/i.test(k)) delete env[k];
  return env;
};

const globalMode = process.env.npm_config_global === 'true' || process.env.npm_config_location === 'global';
if (globalMode) {
  try {
    const prefix = execSync('npm prefix -g', { encoding: 'utf8' }).trim();
    const link = path.join(prefix, process.platform === 'win32' ? '' : 'lib', 'node_modules', 'tgmux');
    if (fs.lstatSync(link).isSymbolicLink() && fs.realpathSync(link) === fs.realpathSync(process.cwd())) fs.unlinkSync(link);
  } catch {}
}

const tsc = path.join('node_modules', '.bin', 'tsc');
if (!fs.existsSync(tsc)) {
  execSync('npm install --no-save --no-audit --no-fund --ignore-scripts --include=dev --include=optional', { stdio: 'inherit', env: localEnv() });
}
execSync(`"${tsc}" -p .`, { stdio: 'inherit' });
