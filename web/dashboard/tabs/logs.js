// 日誌: recent daemon output.
import { api, el, head } from '../core.js';

let pre;

export default {
  id: 'logs',
  title: '日誌',
  group: '管理',
  role: 'admin',
  interval: 5000,
  mount(root) {
    pre = el('pre', { class: 'block' });
    const h = head('日誌', el('button', { class: 'link', text: '重新整理', onclick: () => this.load() }));
    h.meta.textContent = 'daemon 最近的輸出（本次啟動以來）';
    root.append(h, pre);
  },
  async load() {
    const { lines } = await api('/api/logs?n=300');
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
    pre.textContent = lines.join('\n') || '（沒有紀錄）';
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  },
};
