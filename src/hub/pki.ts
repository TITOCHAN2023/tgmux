import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { readNoFollow, writePrivateFileAtomic } from '../secure-fs.js';

/**
 * A tiny private CA for mutual TLS between daemons ("nodes") and the hub.
 *
 *   <hub dir>/pki/ca.key, ca.crt          the CA (key 0600; never leaves the hub machine)
 *   <hub dir>/pki/server.key, server.crt  the hub's own certificate (serverAuth, SANs)
 *   <hub dir>/pki/index.json              every certificate issued: serial, name, expiry, revokedAt
 *
 * Certificates are made with the `openssl` binary (Node cannot sign X.509); reading them
 * (expiry, serial) uses node:crypto X509Certificate. Client keys are written only to the
 * `--out` directory for the node and are not kept here. Revocation is a list of serials in
 * index.json that the hub re-reads on change / SIGHUP (no CRL distribution needed: the hub
 * is the only relying party).
 */

export interface IssuedCert {
  serial: string;
  name: string;
  kind: 'server' | 'client';
  notAfter: string;
  issuedAt: string;
  revokedAt?: string;
}

interface Index {
  version: 1;
  certs: IssuedCert[];
}

export const pkiDir = (hubDir: string) => path.join(hubDir, 'pki');

export function hasOpenssl(): boolean {
  try {
    return spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}

/** Serial numbers as Node prints them: upper-case hex without leading zeros. */
export const normSerial = (s: string) => s.replace(/^0x/i, '').replace(/:/g, '').toUpperCase().replace(/^0+(?=.)/, '');

/** A self-contained openssl config, so the host's openssl.cnf (extensions, prompts) never interferes. */
const REQ_CNF = '[req]\ndistinguished_name = dn\nprompt = no\n[dn]\nCN = tgmux\n[ca_ext]\nbasicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign,cRLSign\nsubjectKeyIdentifier = hash\n';

function openssl(args: string[], cwd: string): void {
  const cnf = path.join(cwd, 'req.cnf');
  if (!fs.existsSync(cnf)) fs.writeFileSync(cnf, REQ_CNF);
  if (args[0] === 'req') args = [args[0], '-config', cnf, ...args.slice(1)];
  const r = spawnSync('openssl', args, { cwd, encoding: 'utf8', env: { ...process.env, OPENSSL_CONF: cnf } });
  if (r.error) throw new Error(`openssl not available: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`openssl ${args[0]} failed: ${(r.stderr || '').trim().split('\n').slice(-2).join(' ')}`);
}

export function certInfo(pem: string | Buffer): { subject: string; cn: string; serial: string; notAfter: number; notBefore: number; issuer: string } {
  const c = new crypto.X509Certificate(pem);
  const cn = /(?:^|\n)CN=([^\n]*)/.exec(c.subject)?.[1] ?? '';
  return { subject: c.subject, cn, serial: normSerial(c.serialNumber), notAfter: Date.parse(c.validTo), notBefore: Date.parse(c.validFrom), issuer: c.issuer };
}

export class Pki {
  readonly dir: string;

  constructor(hubDir: string) {
    this.dir = pkiDir(hubDir);
  }

  get caCert(): string {
    return path.join(this.dir, 'ca.crt');
  }
  get caKey(): string {
    return path.join(this.dir, 'ca.key');
  }
  get serverCert(): string {
    return path.join(this.dir, 'server.crt');
  }
  get serverKey(): string {
    return path.join(this.dir, 'server.key');
  }
  get indexFile(): string {
    return path.join(this.dir, 'index.json');
  }

  exists(): boolean {
    return fs.existsSync(this.caCert) && fs.existsSync(this.caKey);
  }

  index(): IssuedCert[] {
    try {
      const d = JSON.parse(readNoFollow(this.indexFile) || '{}') as Index;
      return Array.isArray(d.certs) ? d.certs : [];
    } catch {
      return [];
    }
  }

  private saveIndex(certs: IssuedCert[]): void {
    writePrivateFileAtomic(this.indexFile, JSON.stringify({ version: 1, certs } satisfies Index, null, 1) + '\n');
  }

  /** Serials the hub must refuse. */
  revokedSerials(): Set<string> {
    return new Set(this.index().filter((c) => c.revokedAt).map((c) => normSerial(c.serial)));
  }

  /** Create the CA and the hub's server certificate. `sans`: host names / IPs the nodes connect to. */
  init(o: { sans: string[]; days?: number; force?: boolean }): { ca: { serial: string; notAfter: string }; server: IssuedCert } {
    if (this.exists() && !o.force) throw new Error(`a CA already exists in ${this.dir} (use --force to replace it; every issued certificate stops working)`);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.dir, 0o700);
    const work = fs.mkdtempSync(path.join(this.dir, '.work-'));
    try {
      const days = String(o.days ?? 3650);
      openssl(
        ['req', '-x509', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', days, '-subj', '/CN=tgmux hub CA', '-extensions', 'ca_ext', '-set_serial', randSerial()],
        work,
      );
      this.install(work, 'ca.key', this.caKey, 0o600);
      this.install(work, 'ca.crt', this.caCert, 0o644);
      this.saveIndex([]);
      const server = this.sign({ name: 'hub', kind: 'server', sans: o.sans.length ? o.sans : ['localhost', '127.0.0.1'], days: o.days ?? 825, outDir: this.dir, base: 'server' });
      const ci = certInfo(fs.readFileSync(this.caCert));
      return { ca: { serial: ci.serial, notAfter: new Date(ci.notAfter).toISOString() }, server };
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  /** Issue a client certificate for a node into `outDir` (<name>.key, <name>.crt, ca.crt). */
  issue(o: { name: string; outDir: string; days?: number }): IssuedCert & { files: string[] } {
    if (!/^[A-Za-z0-9][\w.@-]{0,63}$/.test(o.name)) throw new Error('name: letters, digits, . _ - @ (max 64)');
    const rec = this.sign({ name: o.name, kind: 'client', days: o.days ?? 365, outDir: o.outDir, base: o.name });
    fs.copyFileSync(this.caCert, path.join(o.outDir, 'ca.crt'));
    return { ...rec, files: [path.join(o.outDir, `${o.name}.key`), path.join(o.outDir, `${o.name}.crt`), path.join(o.outDir, 'ca.crt')] };
  }

  /** Re-issue the hub's server certificate (same CA). The running hub picks it up on change / SIGHUP. */
  renewServer(o: { sans: string[]; days?: number }): IssuedCert {
    const old = fs.existsSync(this.serverCert) ? certInfo(fs.readFileSync(this.serverCert)) : undefined;
    const rec = this.sign({ name: 'hub', kind: 'server', sans: o.sans, days: o.days ?? 825, outDir: this.dir, base: 'server' });
    if (old) this.revoke(old.serial);
    return rec;
  }

  /** Revoke by serial, or every active certificate with this name. Returns what was revoked. */
  revoke(serialOrName: string): IssuedCert[] {
    const certs = this.index();
    const want = normSerial(serialOrName);
    const hit = certs.filter((c) => !c.revokedAt && (c.name === serialOrName || (/^[0-9a-f:x]{4,}$/i.test(serialOrName) && normSerial(c.serial) === want)));
    const at = new Date().toISOString();
    for (const c of hit) c.revokedAt = at;
    if (hit.length) this.saveIndex(certs);
    return hit;
  }

  private install(work: string, name: string, dest: string, mode: number): void {
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.copyFileSync(path.join(work, name), tmp);
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, dest);
  }

  private sign(o: { name: string; kind: 'server' | 'client'; sans?: string[]; days: number; outDir: string; base: string }): IssuedCert {
    if (!this.exists()) throw new Error(`no CA in ${this.dir}: run tgmux hub cert init first`);
    fs.mkdirSync(o.outDir, { recursive: true, mode: 0o700 });
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-pki-'));
    try {
      const serial = randSerial();
      const ext = ['basicConstraints=critical,CA:FALSE', 'keyUsage=critical,digitalSignature,keyEncipherment'];
      if (o.kind === 'server') {
        ext.push('extendedKeyUsage=serverAuth');
        const sans = (o.sans ?? []).map((s) => (net.isIP(s) ? `IP:${s}` : `DNS:${s}`));
        if (sans.length) ext.push(`subjectAltName=${sans.join(',')}`);
      } else ext.push('extendedKeyUsage=clientAuth');
      fs.writeFileSync(path.join(work, 'ext.cnf'), ext.join('\n') + '\n');
      openssl(['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', `/CN=${o.name}`], work);
      openssl(['x509', '-req', '-in', 'leaf.csr', '-CA', this.caCert, '-CAkey', this.caKey, '-set_serial', serial, '-days', String(o.days), '-sha256', '-extfile', 'ext.cnf', '-out', 'leaf.crt'], work);
      this.install(work, 'leaf.key', path.join(o.outDir, `${o.base}.key`), 0o600);
      this.install(work, 'leaf.crt', path.join(o.outDir, `${o.base}.crt`), 0o644);
      const info = certInfo(fs.readFileSync(path.join(o.outDir, `${o.base}.crt`)));
      const rec: IssuedCert = { serial: info.serial, name: o.name, kind: o.kind, notAfter: new Date(info.notAfter).toISOString(), issuedAt: new Date().toISOString() };
      this.saveIndex([...this.index(), rec]);
      return rec;
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
}

/** A positive random 127-bit serial in openssl's 0x form. */
function randSerial(): string {
  const b = crypto.randomBytes(16);
  b[0] = (b[0] & 0x7f) | 0x10;
  return '0x' + b.toString('hex');
}
