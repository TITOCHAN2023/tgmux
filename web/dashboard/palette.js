// ⌘K / Ctrl+K global search (botmux command palette): pages, sessions (incl. closed),
// settings fields, bots, schedules. ↑↓ select · Enter open · ⌘/Ctrl+Enter secondary · Tab category · Esc close.
import { api, el, can } from './core.js';
import { t } from './i18n.js';

/** Category ids; items carry the id, the label is looked up when shown. */
const CATS = ['all', 'page', 'session', 'setting', 'bot', 'schedule'];
const catLabel = (c) => ({ all: t('palette.cat.all'), page: t('palette.cat.page'), session: t('palette.cat.session'), setting: t('palette.cat.setting'), bot: t('palette.cat.bot'), schedule: t('palette.cat.schedule') })[c] ?? c;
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
  const groupLabel = (g) => t(`nav.group.${g}`);
  const items = tabs.filter((tab) => !tab.hidden).map((tab) => ({ cat: 'page', title: tab.title, sub: `${groupLabel(tab.group)} · #${tab.id}`, href: `#${tab.id}`, words: `${tab.id} ${tab.title} ${groupLabel(tab.group)}` }));
  const [board, settings, bots, sched] = await Promise.all([
    api('/api/sessions/board').catch(() => null),
    can.admin() ? api('/api/settings').catch(() => null) : null,
    api('/api/bots').catch(() => null),
    api('/api/schedules').catch(() => null),
  ]);
  for (const s of [...(board?.sessions || []), ...(board?.closed || [])]) {
    const closed = s.column === 'closed';
    items.push({ cat: 'session', title: s.title || s.lastPrompt || s.id.slice(0, 8), sub: `${closed ? t('palette.closedPrefix') : ''}${s.agent} · ${s.target.chatId}${s.cwd ? ` · ${s.cwd}` : ''}`, href: closed ? '#closed' : can.admin() ? `#workbench:${s.id}` : '#sessions', alt: s.link, words: `${s.id} ${s.title || ''} ${s.cwd || ''} ${s.target.chatId}` });
  }
  for (const f of settings?.fields || []) {
    const perBot = f.path.startsWith('bots.*.');
    const key = perBot ? f.path.slice(7) : f.path;
    items.push({ cat: 'setting', title: f.label, sub: `${perBot ? t('nav.bot-config') : t('nav.settings')} · ${f.group} · ${f.path}`, href: perBot ? `#bot-config?f=${encodeURIComponent(key)}` : `#settings?f=${encodeURIComponent(key)}`, words: `${f.path} ${f.label} ${f.help || ''}` });
  }
  for (const b of bots?.bots || []) items.push({ cat: 'bot', title: b.name, sub: b.username ? `@${b.username}` : '', href: can.admin() ? `#bot-config:${b.name}` : '#overview', words: `${b.name} ${b.username || ''} ${b.id || ''}` });
  for (const s of sched?.schedules || []) items.push({ cat: 'schedule', title: s.name || s.prompt.slice(0, 40), sub: `${s.id} · ${s.spec || s.rule}`, href: `#runs:${s.id}`, words: `${s.id} ${s.name || ''} ${s.prompt}` });
  return items;
}

export async function openPalette(tabs) {
  if (box) return box.querySelector('input').focus();
  const input = el('input', { type: 'search', placeholder: t('palette.placeholder'), autocomplete: 'off' });
  const catBar = el('div', { class: 'seg' });
  const list = el('div', { class: 'pal-list' });
  let cat = 'all';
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
    for (const b of catBar.children) b.classList.toggle('on', b.dataset.cat === cat);
    const pool = q ? all : recent().length && cat === 'all' ? recent() : all;
    shown = pool.filter((x) => (cat === 'all' || x.cat === cat) && (!q || `${x.title} ${x.sub || ''} ${x.words || ''}`.toLowerCase().includes(q))).slice(0, 50);
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    list.replaceChildren(
      ...(shown.length ? shown : [{ title: q ? t('palette.noResults') : t('palette.typeToSearch'), cat: '' }]).map((x, i) =>
        el('div', { class: `pal-item${i === sel && shown.length ? ' on' : ''}`, onclick: () => go(x) }, el('span', { class: 'muted small pal-cat', text: x.cat ? catLabel(x.cat) : '' }), el('span', { text: x.title }), x.sub ? el('span', { class: 'muted small', text: ` ${x.sub}` }) : null),
      ),
    );
    list.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  };
  for (const c of CATS) catBar.append(el('button', { text: catLabel(c), 'data-cat': c, onclick: () => ((cat = c), render(), input.focus()) }));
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
  box = el('div', { class: 'palette', onclick: (e) => e.target === box && close() }, el('div', { class: 'pal-box' }, input, catBar, list, el('div', { class: 'muted small pal-help', text: t('palette.help') })));
  document.body.append(box);
  input.focus();
  render();
  all = await sources(tabs);
  render();
}
