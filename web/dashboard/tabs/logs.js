// 日誌: recent daemon output.
import { api, el, head } from '../core.js';
import { t } from '../i18n.js';

let pre;

export default {
  id: 'logs',
  get title() { return t('nav.logs'); },
  group: 'admin',
  role: 'admin',
  interval: 5000,
  mount(root) {
    pre = el('pre', { class: 'block' });
    const h = head(t('nav.logs'), el('button', { class: 'link', text: t('common.refresh'), onclick: () => this.load() }));
    h.meta.textContent = t('logs.meta');
    root.append(h, pre);
  },
  async load() {
    const { lines } = await api('/api/logs?n=300');
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
    pre.textContent = lines.join('\n') || t('logs.empty');
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  },
};
