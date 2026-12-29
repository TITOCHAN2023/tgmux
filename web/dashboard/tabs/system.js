// 系統: version and quiet update, restart, and the switches of the optional features.
import { api, el, head, act, fmtTime, fmtDur } from '../core.js';
import { restartDaemon, stewardSwitch, boardSwitch, feedbackSwitch } from '../features.js';
import { t } from '../i18n.js';

let ui;
let commits = null;

function versionBox(s, reload) {
  const u = s.update;
  const moving = u && ['building', 'waiting', 'applying'].includes(u.state);
  const auto = el('input', { type: 'checkbox', checked: s.auto, onchange: async (e) => (await act(() => api('/api/system/auto', { method: 'POST', body: { on: e.target.checked } })), reload()) });
  return el('div', { class: 'box' },
    el('h2', { text: t('system.version') }),
    el('p', {}, el('span', { class: 'mono', text: `tgmux ${s.version}${s.commit ? ` · ${s.commit}` : ''}` }), s.commitAt ? el('span', { class: 'muted small', text: ` · ${fmtTime(s.commitAt)}` }) : null),
    u ? el('p', { class: u.state === 'failed' || u.state === 'rolled-back' ? 'error small' : 'muted small', text: `${t(`system.update.${u.state}`, { from: u.from, to: u.to, time: fmtTime(u.at) })}${u.error ? ` ${u.error}` : ''}` }) : null,
    commits ? (commits.length ? el('div', {}, el('p', { text: t('system.behind', { n: commits.length }) }), el('ul', { class: 'plain small' }, ...commits.map((c) => el('li', { text: c })))) : el('p', { class: 'muted small', text: t('system.upToDate') })) : null,
    s.git
      ? el('div', { class: 'buttons' },
          el('button', { text: t('system.check'), onclick: async (e) => {
            e.target.disabled = true;
            const r = await act(() => api('/api/system/check', { method: 'POST' }), null);
            if (r) commits = r.commits;
            reload();
          } }),
          commits?.length && !moving ? el('button', { class: 'primary', text: t('system.updateNow'), onclick: async () => {
            await act(() => api('/api/system/update', { method: 'POST' }), t('system.updateStarted'));
            setTimeout(reload, 1500);
          } }) : null,
          moving && u.state !== 'applying' ? el('button', { class: 'danger', text: t('system.updateCancel'), onclick: async () => (await act(() => api('/api/system/cancel', { method: 'POST' })), reload()) }) : null,
          el('label', { class: 'switch' }, auto, t('system.auto')),
        )
      : el('p', { class: 'muted small', text: t('system.noGit') }),
  );
}

export default {
  id: 'system',
  get title() { return t('nav.system'); },
  group: 'admin',
  role: 'admin',
  interval: 10000,
  mount(root) {
    ui = { h: head(t('nav.system')), version: el('div'), run: el('div'), features: el('div') };
    root.append(ui.h, ui.version, ui.run, ui.features);
  },
  async load() {
    const reload = () => this.load();
    const s = await api('/api/system');
    ui.version.replaceChildren(versionBox(s, reload));
    ui.run.replaceChildren(el('div', { class: 'box' },
      el('h2', { text: t('system.daemon') }),
      el('p', { class: 'muted small', text: t('system.daemonInfo', { uptime: fmtDur(s.uptimeS * 1000), busy: s.busy }) }),
      el('div', { class: 'buttons' }, el('button', { text: t('system.restart'), onclick: () => restartDaemon() })),
    ));
    // Built once: the switches hold input the refresh must not wipe.
    if (!ui.features.firstChild) {
      const boxes = await Promise.all([stewardSwitch(), boardSwitch(), feedbackSwitch()]);
      ui.features.append(el('h2', { text: t('system.features') }), ...boxes);
    }
  },
};
