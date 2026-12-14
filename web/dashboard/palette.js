// ⌘K / Ctrl+K global search (botmux command palette): pages, sessions (incl. closed),
// settings fields, bots, schedules. ↑↓ select · Enter open · ⌘/Ctrl+Enter secondary · Tab category · Esc close.
import { api, el, can } from './core.js';

const CATS = ['全部', '頁面', '會話', '設定', 'Bot', '定時任務'];
const RECENT = 'tgmux-palette-recent';
let box;

function recent() {
  try {
    return JSON.parse(localStorage.getItem(RECENT) || '[]');
  } catch {
    return [];
  }
}

function remember(item) {
  const list = [{ cat: item.cat, title: item.title, sub: item.sub, href: item.href }, ...recent().filter((x) => x.href !== item.href)].slice(0, 8);
  localStorage.setItem(RECENT, JSON.stringify(list));
}

async function sources(tabs) {
  const items = tabs.filter((t) => !t.hidden).map((t) => ({ cat: '頁面', title: t.title, sub: `${t.group} · #${t.id}`, href: `#${t.id}`, words: `${t.id} ${t.title} ${t.group}` }));
  const [board, settings, bots, sched] = await Promise.all([
    api('/api/sessions/board').catch(() => null),
    can.admin() ? api('/api/settings').catch(() => null) : null,
    api('/api/bots').catch(() => null),
    api('/api/schedules').catch(() => null),
  ]);
  for (const s of [...(board?.sessions || []), ...(board?.closed || [])]) {
    const closed = s.column === 'closed';
    items.push({ cat: '會話', title: s.title || s.lastPrompt || s.id.slice(0, 8), sub: `${closed ? '已關閉 · ' : ''}${s.agent} · ${s.target.chatId}${s.cwd ? ` · ${s.cwd}` : ''}`, href: closed ? '#closed' : can.admin() ? `#workbench:${s.id}` : '#sessions', alt: s.link, words: `${s.id} ${s.title || ''} ${s.cwd || ''} ${s.target.chatId}` });
  }
  for (const f of settings?.fields || []) {
    const perBot = f.path.startsWith('bots.*.');
    const key = perBot ? f.path.slice(7) : f.path;
    items.push({ cat: '設定', title: f.label, sub: `${perBot ? 'Bot 設定' : '全域設定'} · ${f.group} · ${f.path}`, href: perBot ? `#bot-config?f=${encodeURIComponent(key)}` : `#settings?f=${encodeURIComponent(key)}`, words: `${f.path} ${f.label} ${f.help || ''}` });
  }
  for (const b of bots?.bots || []) items.push({ cat: 'Bot', title: b.name, sub: b.username ? `@${b.username}` : '', href: can.admin() ? `#bot-config:${b.name}` : '#overview', words: `${b.name} ${b.username || ''} ${b.id || ''}` });
  for (const s of sched?.schedules || []) items.push({ cat: '定時任務', title: s.name || s.prompt.slice(0, 40), sub: `${s.id} · ${s.spec || s.rule}`, href: `#runs:${s.id}`, words: `${s.id} ${s.name || ''} ${s.prompt}` });
  return items;
}

export async function openPalette(tabs) {
  if (box) return box.querySelector('input').focus();
  const input = el('input', { type: 'search', placeholder: '搜尋頁面、會話、設定、bot、定時任務…', autocomplete: 'off' });
  const catBar = el('div', { class: 'seg' });
  const list = el('div', { class: 'pal-list' });
  let cat = '全部';
  let all = [];
  let shown = [];
  let sel = 0;
  const close = () => {
    box?.remove();
    box = undefined;
  };
  const go = (item, alt) => {
    if (!item) return;
    remember(item);
    close();
    if (alt && item.alt) window.open(item.alt, '_blank', 'noopener');
    else location.hash = item.href;
  };
  const render = () => {
    const q = input.value.trim().toLowerCase();
    for (const b of catBar.children) b.classList.toggle('on', b.textContent === cat);
    const pool = q ? all : recent().length && cat === '全部' ? recent() : all;
    shown = pool.filter((x) => (cat === '全部' || x.cat === cat) && (!q || `${x.title} ${x.sub || ''} ${x.words || ''}`.toLowerCase().includes(q))).slice(0, 50);
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    list.replaceChildren(
      ...(shown.length ? shown : [{ title: q ? '沒有結果' : '輸入關鍵字', cat: '' }]).map((x, i) =>
        el('div', { class: `pal-item${i === sel && shown.length ? ' on' : ''}`, onclick: () => go(x) }, el('span', { class: 'muted small pal-cat', text: x.cat }), el('span', { text: x.title }), x.sub ? el('span', { class: 'muted small', text: ` ${x.sub}` }) : null),
      ),
    );
    list.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  };
  for (const c of CATS) catBar.append(el('button', { text: c, onclick: () => ((cat = c), render(), input.focus()) }));
  input.addEventListener('input', () => ((sel = 0), render()));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowDown') (e.preventDefault(), (sel = Math.min(shown.length - 1, sel + 1)), render());
    else if (e.key === 'ArrowUp') (e.preventDefault(), (sel = Math.max(0, sel - 1)), render());
    else if (e.key === 'Enter') (e.preventDefault(), go(shown[sel], e.metaKey || e.ctrlKey));
    else if (e.key === 'Tab') {
      e.preventDefault();
      cat = CATS[(CATS.indexOf(cat) + (e.shiftKey ? CATS.length - 1 : 1)) % CATS.length];
      render();
    }
  });
  box = el('div', { class: 'palette', onclick: (e) => e.target === box && close() }, el('div', { class: 'pal-box' }, input, catBar, list, el('div', { class: 'muted small pal-help', text: '↑↓ 選擇 · Enter 開啟 · ⌘/Ctrl+Enter 開啟聊天 · Tab 切換分類 · Esc 關閉' })));
  document.body.append(box);
  input.focus();
  render();
  all = await sources(tabs);
  render();
}
