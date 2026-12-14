// 全域設定: schema-driven editor over config.json (POST /api/settings/patch) + redacted raw view.
import { api, el, head } from '../core.js';
import { settingsForm } from '../forms.js';

let ui;

export default {
  id: 'settings',
  title: '全域設定',
  group: '管理',
  role: 'admin',
  mount(root) {
    ui = { h: head('全域設定'), form: el('div'), raw: el('pre', { class: 'block' }) };
    ui.h.meta.textContent = '寫入 config.json（原子寫入、驗證、稽核）；標示「立即生效」的不用重啟。';
    root.append(ui.h, ui.form, el('details', { class: 'raw' }, el('summary', { text: '目前的完整設定（唯讀，機敏欄位已遮蔽）' }), ui.raw));
  },
  async load(_s, { params }) {
    const [s, cfg] = await Promise.all([api('/api/settings'), api('/api/config')]);
    const fields = s.fields.filter((f) => !f.path.startsWith('bots.*.'));
    ui.form.replaceChildren(settingsForm({ fields, values: s.values.global, pathOf: (f) => f.path, keyOf: (f) => f.path, rev: s.rev, onSaved: () => this.load(_s, { params: new URLSearchParams() }), highlight: params.get('f') }));
    ui.raw.textContent = JSON.stringify({ ...cfg.config, dashboard: cfg.dashboard }, null, 2);
  },
};
