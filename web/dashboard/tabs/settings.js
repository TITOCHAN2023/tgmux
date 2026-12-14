// 全域設定: schema-driven editor over config.json (POST /api/settings/patch) + redacted raw view.
import { api, el, head } from '../core.js';
import { settingsForm } from '../forms.js';
import { t } from '../i18n.js';

let ui;

export default {
  id: 'settings',
  get title() { return t('nav.settings'); },
  group: 'admin',
  role: 'admin',
  mount(root) {
    ui = { h: head(t('nav.settings')), form: el('div'), raw: el('pre', { class: 'block' }) };
    ui.h.meta.textContent = t('settings.meta');
    root.append(ui.h, ui.form, el('details', { class: 'raw' }, el('summary', { text: t('settings.raw') }), ui.raw));
  },
  async load(_s, { params }) {
    const [s, cfg] = await Promise.all([api('/api/settings'), api('/api/config')]);
    const fields = s.fields.filter((f) => !f.path.startsWith('bots.*.'));
    ui.form.replaceChildren(settingsForm({ fields, values: s.values.global, pathOf: (f) => f.path, keyOf: (f) => f.path, rev: s.rev, onSaved: () => this.load(_s, { params: new URLSearchParams() }), highlight: params.get('f') }));
    ui.raw.textContent = JSON.stringify({ ...cfg.config, dashboard: cfg.dashboard }, null, 2);
  },
};
