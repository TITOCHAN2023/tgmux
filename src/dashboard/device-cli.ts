/**
 * `tgmux dashboard otp …`: sets up the login with one-time code and device key (device-login.ts). Runs in
 * the terminal of the host and writes the files itself: the daemon offers nothing that could do it.
 * dashboard/cli.ts has already refused bot sessions, and everything but a real terminal where it matters.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';
import { audit } from '../audit.js';
import { ensureHome, loadConfig, paths, secrets } from '../config.js';
import { t } from '../i18n/index.js';
import { daemonPid } from '../service.js';
import { safeEqual } from './auth.js';
import { ENROLL_MS, hashCode, lastUsed, lockedUntil, LoginFiles, loginSite, newEnrollCode, OTP_SECRET, plain, type Device, type LoginFile, type PendingFile } from './device-login.js';
import { dashboardSettings } from './settings.js';
import { newSecret, otpauthUri, verifyTotp } from './totp.js';

/** Sub-commands that give access, or show the secret: only for a person at a keyboard. */
export const needsTerminal = (sub?: string): boolean => sub === 'setup' || sub === 'add';

export interface OtpDeps {
  files: LoginFiles;
  site: ReturnType<typeof loginSite>;
  secret: { has(): boolean; set(v: string): void; delete(): void };
  running(): boolean;
  say(text: string): void;
  /** undefined: Ctrl-C or Ctrl-D. */
  ask(question: string): Promise<string | undefined>;
  /** Waits; false when the person pressed Ctrl-C meanwhile. */
  sleep(ms: number): Promise<boolean>;
  now?(): number;
}

export async function otpCommand(args: string[]): Promise<number> {
  ensureHome();
  const s = dashboardSettings(loadConfig());
  const tty = needsTerminal(args[0]) ? readline.createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  let gone = false;
  const stopped = new Promise<undefined>((r) => {
    tty?.on('SIGINT', () => tty.close());
    tty?.on('close', () => ((gone = true), r(undefined)));
  });
  try {
    return await runOtp(args, {
      files: new LoginFiles(path.join(paths.home, 'dashboard-login')),
      site: loginSite(s),
      secret: { has: () => secrets().has(OTP_SECRET), set: (v) => secrets().set(OTP_SECRET, v), delete: () => void secrets().delete(OTP_SECRET) },
      running: () => !!daemonPid(),
      say: (x) => console.log(x),
      ask: (q) => (gone ? Promise.resolve(undefined) : Promise.race([new Promise<string>((r) => tty!.question(q, r)), stopped])),
      sleep: async (ms) => {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([new Promise((r) => (timer = setTimeout(r, ms))), stopped]);
        clearTimeout(timer);
        return !gone;
      },
    });
  } finally {
    tty?.close();
  }
}

export async function runOtp(args: string[], d: OtpDeps): Promise<number> {
  const [sub = 'status', ...rest] = args;
  const now = () => d.now?.() ?? Date.now();
  const fail = (text: string) => (d.say(text), 1);
  const f = d.files.login();
  const time = (ms: number) => new Date(ms).toLocaleString('sv-SE').slice(0, 16);
  if (rest.length && sub !== 'add' && !(sub === 'remove' && rest.length === 1)) return fail(t('cli.otp.usage'));

  switch (sub) {
    case 'status': {
      if (!f || !d.secret.has()) return d.say(t('cli.otp.notSetUp')), 0;
      d.say(f.devices.length ? t('cli.otp.on', { origin: f.origin, n: f.devices.length }) : t('cli.otp.noDevices'));
      const url = 'origin' in d.site ? d.site.origin : d.site.url;
      if (url !== f.origin) d.say(t('cli.otp.moved', { old: f.origin, url }));
      const until = lockedUntil(d.files);
      if (until > now()) d.say(t('cli.otp.locked', { time: time(until) }));
      return 0;
    }
    case 'devices': {
      if (!f?.devices.length) return d.say(t(f ? 'cli.otp.noDevices' : 'cli.otp.notSetUp')), 0;
      const used = lastUsed(d.files);
      for (const x of f.devices) d.say(`${x.id}  ${time(x.addedAt)}  ${plain(x.name, 60)}  (${used[x.id] ? t('cli.otp.usedAt', { time: time(used[x.id].at) }) : t('cli.otp.never')})`);
      return 0;
    }
    case 'remove': {
      const x = f?.devices.find((y) => y.id === rest[0]);
      if (!f || !x) return fail(rest[0] ? t('cli.otp.noDevice', { id: rest[0] }) : t('cli.otp.usage'));
      d.files.write('login', { ...f, devices: f.devices.filter((y) => y !== x) });
      audit('dashboard.device_enroll', { action: 'remove', device: x.id, name: x.name, by: 'cli' });
      d.say(t('cli.otp.removed', { id: x.id, name: plain(x.name, 60) }));
      return 0;
    }
    case 'off':
      // First what ends the sessions, then the rest.
      d.files.remove('login', 'enroll', 'pending');
      if (d.secret.has()) d.secret.delete();
      audit('dashboard.device_enroll', { action: 'off', by: 'cli' });
      d.say(t('cli.otp.offDone'));
      return 0;
    case 'setup':
    case 'add':
      break;
    default:
      return fail(t('cli.otp.usage'));
  }

  // ---- setup, add
  if (!('origin' in d.site)) return fail(t(d.site.problem === 'ip' ? 'cli.otp.badIp' : 'cli.otp.badHttp', { url: d.site.url }));
  const site = d.site;
  if (!d.running()) return fail(t('cli.otp.noDaemon'));
  let login: LoginFile;
  if (f && d.secret.has()) {
    if (sub === 'setup' && f.devices.length) return fail(t('cli.otp.already'));
    if (f.origin !== site.origin) return fail(t('cli.otp.moved', { old: f.origin, url: site.origin }));
    login = f; // `setup` cut short after the code: go on with the device
  } else {
    if (sub === 'add') return fail(t('cli.otp.notSetUp'));
    d.say(t('cli.otp.intro', { origin: site.origin }));
    const secret = newSecret();
    d.say(t('cli.otp.secret', { secret: secret.replace(/(.{4})(?=.)/g, '$1 '), uri: otpauthUri(secret, site.rpId) }));
    let step: number | undefined;
    while (step === undefined) {
      const code = await d.ask(t('cli.otp.askCode'));
      if (code === undefined || !code.trim()) return fail(t('cli.otp.cancelled'));
      step = verifyTotp(secret, code.replace(/\s/g, ''), now());
      if (step === undefined) d.say(t('cli.otp.wrongCode'));
    }
    d.secret.set(secret);
    login = { origin: site.origin, rpId: site.rpId, minStep: step, devices: [] };
    d.files.write('login', login);
    audit('dashboard.device_enroll', { action: 'setup', origin: site.origin, by: 'cli' });
    d.say(t('cli.otp.codeOk'));
  }
  return enroll(login, plain(sub === 'add' ? rest.join(' ') : '', 60), d, now);
}

async function enroll(login: LoginFile, name: string, d: OtpDeps, now: () => number): Promise<number> {
  const { files } = d;
  const code = newEnrollCode();
  const hash = hashCode(code);
  const exp = now() + ENROLL_MS;
  let p: PendingFile | undefined;
  // Ctrl-C ends the waits below; a hangup or kill has to take the code back too.
  const cleanup = () => files.remove('enroll', 'pending');
  const onSignal = () => (cleanup(), process.exit(130));
  process.once('SIGTERM', onSignal).once('SIGHUP', onSignal);
  try {
    cleanup();
    files.write('enroll', { hash, exp, ...(name ? { name } : {}) });
    d.say(t('cli.otp.enroll', { minutes: ENROLL_MS / 60_000, url: `${login.origin}/#enroll=${code}`, page: `${login.origin}/#enroll`, code }));
    while (!p) {
      if (now() >= exp) return d.say(t('cli.otp.timeout')), 1;
      if (!(await d.sleep(500))) return d.say(t('cli.otp.cancelled')), 1;
      const x = files.read<PendingFile>('pending');
      if (x && safeEqual(x.hash, hash)) p = x;
    }
    const label = plain(p.name, 60) || '?';
    d.say(t('cli.otp.pending', { name: label, remote: plain(p.remote, 60), check: plain(p.check, 6) }));
    if (p.cred.synced) d.say(t('cli.otp.synced'));
    const yes = /^y(es)?$/i.test((await d.ask(t('cli.otp.confirm')))?.trim() ?? '');
    // Turned off or changed in another terminal meanwhile: nothing to add to.
    const cur = files.login();
    if (!yes || !cur || cur.origin !== login.origin) {
      audit('dashboard.device_enroll', { action: 'rejected', name: label, remote: p.remote, by: 'cli' });
      return d.say(t('cli.otp.rejected')), 1;
    }
    const { credId, alg, spki, signCount, synced } = p.cred;
    const device: Device = { id: crypto.randomBytes(4).toString('hex'), name: label, credId, alg, spki, signCount, synced, addedAt: now() };
    files.write('login', { ...cur, devices: [...cur.devices, device] });
    audit('dashboard.device_enroll', { action: 'add', device: device.id, name: label, remote: p.remote, synced, by: 'cli' });
    d.say(t('cli.otp.added', { id: device.id, name: label, origin: login.origin }));
    return 0;
  } finally {
    cleanup();
    process.off('SIGTERM', onSignal).off('SIGHUP', onSignal);
  }
}
