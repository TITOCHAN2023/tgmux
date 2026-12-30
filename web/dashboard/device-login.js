// Login page: one-time code + device key (passkey), and the page where a device makes its key
// (#enroll, opened with the one-time code from `tgmux dashboard otp`). Server: src/dashboard/device-login.ts.
import { $ } from './core.js';
import { t, locale } from './i18n.js';

const usable = () => window.isSecureContext && !!window.PublicKeyCredential && !!navigator.credentials;

const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const text = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function post(path, body) {
  const res = await fetch(`/api/auth/device/${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Tgmux-Lang': locale },
    body: JSON.stringify(body),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
  return out;
}

/** Runs `fn` for a form: one at a time, errors below the fields. */
function onSubmit(form, error, fn) {
  const button = form.querySelector('button');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (button.disabled) return;
    error.textContent = '';
    button.disabled = true;
    const label = button.textContent;
    button.textContent = t('login.device.wait');
    try {
      await fn();
    } catch (err) {
      error.textContent = err.message;
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  });
}

let ready = false;
/** Shows the form when the host has set this login up. Not in the Telegram Mini App. */
export async function offerDeviceLogin() {
  if (document.body.classList.contains('miniapp')) return;
  const me = await fetch('/api/me', { credentials: 'same-origin' }).then((r) => r.json()).catch(() => ({}));
  $('device-login').hidden = !me.deviceLogin;
  if (!me.deviceLogin || ready) return;
  ready = true;
  if (!usable()) {
    $('device-login-error').textContent = t('login.device.unsupported');
    $('device-login-fields').hidden = true;
    return;
  }
  const input = $('device-code');
  onSubmit($('device-login'), $('device-login-error'), async () => {
    const code = input.value.replace(/\s/g, '');
    if (!/^\d{6}$/.test(code)) throw new Error(t('login.device.badCode'));
    const o = await post('start', {});
    const cred = await navigator.credentials
      .get({ publicKey: { challenge: bytes(o.challenge), rpId: o.rpId, timeout: o.timeout, userVerification: 'required' } })
      .catch(() => null);
    if (!cred) throw new Error(t('login.device.cancelled'));
    const r = cred.response;
    try {
      await post('login', { id: o.id, code, credential: { id: cred.id, authenticatorData: text(r.authenticatorData), clientDataJSON: text(r.clientDataJSON), signature: text(r.signature) } });
    } catch (e) {
      input.value = '';
      input.focus();
      throw e;
    }
    location.reload();
  });
}

/** #enroll or #enroll=<code>: true when this page is for enrolling. */
export function enrollPage() {
  const m = /^#enroll(?:=([\w-]*))?$/.exec(location.hash);
  if (!m) return false;
  // The code works once, but it need not stay in the history either.
  history.replaceState(null, '', location.pathname);
  $('enroll').hidden = false;
  const input = $('enroll-code');
  input.value = m[1] || '';
  $('enroll-login').addEventListener('click', () => location.reload());
  if (!usable()) {
    $('enroll-error').textContent = t('login.device.unsupported');
    $('enroll-fields').hidden = true;
    return true;
  }
  onSubmit($('enroll-form'), $('enroll-error'), async () => {
    const o = await post('enroll/start', { code: input.value });
    const cred = await navigator.credentials
      .create({
        publicKey: {
          challenge: bytes(o.challenge),
          rp: o.rp,
          user: { ...o.user, id: bytes(o.user.id) },
          pubKeyCredParams: o.algs.map((alg) => ({ type: 'public-key', alg })),
          excludeCredentials: o.exclude.map((id) => ({ type: 'public-key', id: bytes(id) })),
          authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
          attestation: 'none',
          timeout: o.timeout,
        },
      })
      .catch((e) => {
        throw new Error(t(e.name === 'InvalidStateError' ? 'enroll.exists' : 'enroll.cancelled'));
      });
    const r = cred.response;
    const { check } = await post('enroll/finish', { id: o.id, credential: { clientDataJSON: text(r.clientDataJSON), attestationObject: text(r.attestationObject) } });
    $('enroll-form').hidden = true;
    $('enroll-check').textContent = check;
    $('enroll-done').hidden = false;
  });
  return true;
}
