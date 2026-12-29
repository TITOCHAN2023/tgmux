// Switches of the optional features, shown on the 系統 page and on each feature's own page.
import { api, el, act, toast, chatPicker, state } from './core.js';
import { t } from './i18n.js';

const patch = (ops) => api('/api/settings/patch', { method: 'POST', body: { ops } });

function box({ title, help, on, set, extra }) {
  const input = el('input', { type: 'checkbox', checked: on, onchange: async () => {
    input.disabled = true;
    const ok = await act(() => set(input.checked), input.checked ? t('common.enabled') : t('common.disabled'));
    if (ok === undefined) input.checked = !input.checked;
    input.disabled = false;
    if (extra) more.hidden = !input.checked;
  } });
  const more = el('div', { class: 'feature-more', hidden: !on }, extra);
  return el('div', { class: 'box feature' }, el('label', { class: 'switch' }, input, el('b', { text: title })), el('p', { class: 'muted small', text: help }), extra ? more : null);
}

/** Decision board: on/off and the chat its cards go to (default: the private chat of the person here, else the first admin). */
export async function stewardSwitch(changed) {
  const { values } = await api('/api/settings');
  const g = values.global;
  const me = state.userId || g.admins?.[0] || g.allowedUsers?.[0];
  // A steward section without `enabled` counts as on.
  const on = g['steward.enabled'] ?? (g['steward.chatId'] !== undefined || g['steward.bot'] !== undefined);
  const where = chatPicker({ value: { bot: g['steward.bot'], chatId: g['steward.chatId'] ?? me }, change: async (v) => {
    if (v) await act(() => patch([{ path: 'steward.chatId', value: v.chatId }, { path: 'steward.bot', value: v.bot }]), t('common.saved'));
  } });
  return box({
    title: t('nav.decisions'), help: t('features.steward.help'), on,
    set: async (v) => {
      const ops = [{ path: 'steward.enabled', value: v }];
      if (v && g['steward.chatId'] === undefined && me) ops.push({ path: 'steward.chatId', value: me });
      await patch(ops);
      changed?.();
      return true;
    },
    extra: el('label', { class: 'field' }, el('span', { class: 'lbl', text: t('features.steward.where') }), where),
  });
}

export async function boardSwitch(changed) {
  const { enabled } = await api('/api/whiteboards');
  return box({ title: t('nav.whiteboards'), help: t('features.board.help'), on: enabled, set: async (on) => {
    await api('/api/whiteboards/enabled', { method: 'POST', body: { on } });
    changed?.();
    return true;
  } });
}

/** Rating buttons under final answers, for every bot at once (one bot: Bot 設定 → 訊息). */
export async function feedbackSwitch(changed) {
  const { values } = await api('/api/settings');
  const bots = Object.entries(values.bots);
  return box({ title: t('features.feedback.title'), help: t('features.feedback.help'), on: bots.some(([, v]) => v.feedback?.enabled), set: async (on) => {
    await patch(bots.map(([name, v]) => ({ path: `bots.${name}.feedback`, value: { ...v.feedback, enabled: on } })));
    changed?.();
    return true;
  } });
}

/** Restart the daemon and wait until the new one answers. */
export async function restartDaemon() {
  const before = await act(() => api('/api/system'), null);
  if (!before || !confirm(before.busy ? t('system.restartConfirmBusy', { n: before.busy }) : t('system.restartConfirm'))) return;
  if (!(await act(() => api('/api/system/restart', { method: 'POST' }), t('system.restarting')))) return;
  state.restarting = true;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const now = await api('/api/system').catch(() => null);
    if (now && now.pid !== before.pid) return location.reload();
  }
  state.restarting = false;
  toast(t('system.restartSlow'), 'error');
}
