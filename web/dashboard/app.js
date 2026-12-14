'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  let csrf = '';
  let timer = 0;

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      headers: opts.method === 'POST' ? { 'X-Tgmux-Csrf': csrf } : {},
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) { showLogin(); throw new Error('unauthorized'); }
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    return body;
  }

  function el(tag, attrs = {}, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const c of children) if (c != null) e.append(c);
    return e;
  }

  function fmtTime(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function showError(msg) {
    const e = $('error');
    e.textContent = msg || '';
    e.hidden = !msg;
  }

  function showLogin() {
    clearInterval(timer);
    $('login').hidden = false;
    $('nav').hidden = true;
    $('logout').hidden = true;
    for (const t of document.querySelectorAll('.tab')) t.hidden = true;
  }

  const STATUS = { busy: '執行中', idle: '閒置', stopped: '未啟動' };

  async function openWritable(id) {
    // Open synchronously so popup blockers allow it, then point it at the link.
    const w = window.open('about:blank', '_blank');
    try {
      const r = await api(`/api/sessions/${id}/term-link`, { method: 'POST' });
      if (w) w.location.href = r.path; else location.href = r.path;
    } catch (e) {
      if (w) w.close();
      showError(`無法取得可寫連結：${e.message}`);
    }
  }

  async function action(id, what, confirmText) {
    if (confirmText && !confirm(confirmText)) return;
    try {
      const r = await api(`/api/sessions/${id}/${what}`, { method: 'POST' });
      if (!r.ok && what === 'interrupt') showError('這個會話目前沒有執行中的回合。');
      else showError('');
    } catch (e) {
      showError(`操作失敗：${e.message}`);
    }
    loadSessions();
  }

  async function loadSessions() {
    const { sessions } = await api('/api/sessions');
    const tb = $('sessions');
    tb.replaceChildren();
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    for (const s of sessions) {
      const where = (s.target.bot ? `${s.target.bot} · ` : '') + (s.target.threadId ? `${s.target.chatId} / ${s.target.threadId}` : String(s.target.chatId));
      const ops = el('td', { class: 'actions' });
      if (s.tmux) {
        ops.append(
          el('a', { href: `/term/${s.id}`, target: '_blank', rel: 'noopener', text: '唯讀終端' }),
          el('button', { class: 'link', text: '可寫終端', onclick: () => openWritable(s.id) }),
        );
      }
      const stop = el('button', { class: 'link', text: '中斷', title: '中斷目前回合，會話保留', onclick: () => action(s.id, 'interrupt') });
      stop.disabled = s.status !== 'busy';
      ops.append(
        stop,
        el('button', { class: 'link danger', text: '關閉', onclick: () => action(s.id, 'close', `關閉會話 ${s.id.slice(0, 8)}？CLI 行程會結束，聊天室的下一則訊息會開新會話。`) }),
      );
      tb.append(el('tr', {},
        el('td', { class: 'mono' }, s.id.slice(0, 8), s.attach ? el('code', { class: 'attach', text: s.attach, title: '在主機上執行以進入 tmux' }) : null),
        el('td', { text: s.title || '' }),
        el('td', { text: s.agent }),
        el('td', { class: 'mono', text: where }),
        el('td', { class: 'mono path', text: s.cwd }),
        el('td', {}, el('span', { class: `status ${s.status}`, text: STATUS[s.status] || s.status })),
        el('td', { text: fmtTime(s.createdAt) }),
        el('td', { text: fmtTime(s.updatedAt) }),
        ops,
      ));
    }
    $('sessions-empty').hidden = sessions.length > 0;
    $('sessions-meta').textContent = `${sessions.length} 個進行中 · 每 5 秒更新`;
  }

  const SCHED_STATE = { active: '進行中', finished: '已執行完', done: '已完成', expired: '已到期', missed: '已錯過' };

  async function scheduleAction(id, what, confirmText) {
    if (confirmText && !confirm(confirmText)) return;
    try {
      await api(`/api/schedules/${id}/${what}`, { method: 'POST' });
      showError('');
    } catch (e) {
      showError(`操作失敗：${e.message}`);
    }
    loadSchedules();
  }

  async function loadSchedules() {
    const { schedules, tz } = await api('/api/schedules');
    const tb = $('schedules');
    tb.replaceChildren();
    schedules.sort((a, b) => (a.nextRun || Infinity) - (b.nextRun || Infinity));
    for (const s of schedules) {
      const where = `${s.target.bot ? s.target.bot + ' · ' : ''}${s.target.chatId}${s.target.threadId ? ' / ' + s.target.threadId : ''}`;
      const state = s.state !== 'active' ? SCHED_STATE[s.state] || s.state : s.enabled ? '啟用' : '暫停';
      const tags = [s.silent ? '靜默' : '', s.untilDone ? '直到完成' : ''].filter(Boolean).join('、');
      const ops = el('td', { class: 'actions' });
      if (s.state === 'active') {
        const run = el('button', { class: 'link', text: '立即執行', onclick: () => scheduleAction(s.id, 'run') });
        run.disabled = !s.enabled;
        ops.append(
          run,
          s.enabled
            ? el('button', { class: 'link', text: '暫停', onclick: () => scheduleAction(s.id, 'pause') })
            : el('button', { class: 'link', text: '恢復', onclick: () => scheduleAction(s.id, 'resume') }),
        );
      }
      ops.append(el('button', { class: 'link danger', text: '刪除', onclick: () => scheduleAction(s.id, 'remove', `刪除定時任務 ${s.id}？`) }));
      const ledger = `執行 ${s.ledger.runs} · 失敗 ${s.ledger.failures} · 錯過 ${s.ledger.missed}`;
      tb.append(el('tr', {},
        el('td', { class: 'mono', text: s.id }),
        el('td', { class: 'mono', text: s.spec, title: s.rule }),
        el('td', { class: 'path', text: (s.name ? `「${s.name}」 ` : '') + s.prompt, title: s.prompt }),
        el('td', { class: 'mono', text: where }),
        el('td', { text: state + (tags ? `（${tags}）` : ''), title: s.lastError || '' }),
        el('td', { text: s.nextRun ? fmtTime(s.nextRun) : '—' }),
        el('td', { class: 'muted', text: ledger, title: s.lastError || '' }),
        ops,
      ));
    }
    $('schedules-empty').hidden = schedules.length > 0;
    $('schedules-meta').textContent = `${schedules.length} 個 · 時區 ${tz}（下次執行以瀏覽器時區顯示）`;
  }

  async function loadAgents() {
    const { agents } = await api('/api/agents');
    const tb = $('agents');
    tb.replaceChildren();
    for (const a of agents) {
      tb.append(el('tr', {},
        el('td', { class: 'mono', text: a.id + (a.default ? '（預設）' : '') }),
        el('td', { class: 'mono', text: a.driver }),
        el('td', { class: 'mono path', text: a.command }),
        el('td', { class: 'mono path' }, a.path ? document.createTextNode(a.path) : el('span', { class: 'error', text: '找不到' })),
        el('td', { text: a.description || '' }),
      ));
    }
  }

  async function loadConfig() {
    const r = await api('/api/config');
    $('config').textContent = JSON.stringify({ ...r.config, dashboard: r.dashboard }, null, 2);
  }

  async function loadLogs() {
    const { lines } = await api('/api/logs?n=300');
    const pre = $('logs');
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
    pre.textContent = lines.join('\n') || '（沒有紀錄）';
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  }

  function fmtTok(n) {
    if (n < 1000) return String(Math.round(n));
    if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}k`;
    return `${(n / 1e6).toFixed(n < 1e7 ? 2 : 1)}M`;
  }

  async function loadUsage() {
    const since = $('usage-since').value;
    const by = $('usage-by').value;
    const s = await api(`/api/usage?since=${encodeURIComponent(since)}&by=${encodeURIComponent(by)}`);
    const tb = $('usage');
    tb.replaceChildren();
    const row = (r, cls) => el('tr', cls ? { class: cls } : {},
      el('td', { class: 'mono', text: r.key }),
      el('td', { text: String(r.turns) }),
      el('td', { text: String(r.sessions) }),
      el('td', { text: fmtTok(r.inputTokens) }),
      el('td', { text: fmtTok(r.cacheReadTokens) }),
      el('td', { text: fmtTok(r.cacheWriteTokens) }),
      el('td', { text: fmtTok(r.outputTokens) }),
      el('td', { text: r.costUsd != null ? r.costUsd.toFixed(3) : '-' }),
    );
    for (const r of s.rows) tb.append(row(r));
    tb.append(row({ ...s.total, key: '合計' }, 'total'));
    $('usage-meta').textContent = s.rows.length ? (s.invalid ? `${s.invalid} 行格式無效，未計入` : '') : '這段期間沒有用量紀錄';
  }

  const LOADERS = { sessions: loadSessions, schedules: loadSchedules, usage: loadUsage, agents: loadAgents, config: loadConfig, logs: loadLogs };

  function route() {
    const tab = (location.hash || '#sessions').slice(1);
    const name = LOADERS[tab] ? tab : 'sessions';
    for (const t of document.querySelectorAll('.tab')) t.hidden = t.id !== `tab-${name}`;
    for (const a of document.querySelectorAll('nav a')) a.classList.toggle('active', a.dataset.tab === name);
    clearInterval(timer);
    const run = () => LOADERS[name]().then(() => showError(''), (e) => e.message !== 'unauthorized' && showError(e.message));
    run();
    if (name === 'sessions' || name === 'logs' || name === 'schedules') timer = setInterval(run, 5000);
  }

  async function main() {
    const me = await fetch('/api/me', { credentials: 'same-origin' }).then((r) => r.json()).catch(() => ({}));
    if (!me.authed) return showLogin();
    csrf = me.csrf;
    $('nav').hidden = false;
    $('logout').hidden = false;
    $('logout').addEventListener('click', async () => {
      await api('/api/logout', { method: 'POST' }).catch(() => {});
      showLogin();
    });
    $('logs-refresh').addEventListener('click', () => loadLogs());
    for (const id of ['usage-since', 'usage-by']) $(id).addEventListener('change', () => loadUsage().catch((e) => showError(e.message)));
    window.addEventListener('hashchange', route);
    route();
  }

  main();
})();
