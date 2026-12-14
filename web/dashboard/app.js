'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  let csrf = '';
  let timer = 0;

  async function api(path, opts = {}) {
    const headers = opts.method === 'POST' ? { 'X-Tgmux-Csrf': csrf } : {};
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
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
      } else {
        ops.append(el('span', { class: 'muted', text: '無終端（協定模式）', title: '這個 agent 透過協定溝通，沒有終端畫面' }));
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

  function where(t) {
    return (t.bot ? `${t.bot} · ` : '') + (t.threadId ? `${t.chatId} / ${t.threadId}` : String(t.chatId));
  }

  async function resume(s) {
    const warn = s.replaces ? `\n那個聊天／話題目前的會話 ${s.replaces.slice(0, 8)} 會先被關閉。` : '';
    if (!confirm(`恢復會話 ${s.id.slice(0, 8)}？${warn}`)) return;
    try {
      await api(`/api/sessions/${s.id}/resume`, { method: 'POST' });
      showError('');
      location.hash = '#sessions';
    } catch (e) {
      showError(`恢復失敗：${e.message}`);
      loadClosed();
    }
  }

  async function loadClosed() {
    const { sessions } = await api('/api/sessions/closed');
    const tb = $('closed');
    tb.replaceChildren();
    for (const s of sessions) {
      const ops = el('td', { class: 'actions' });
      const b = el('button', { class: 'link', text: '恢復', onclick: () => resume(s) });
      if (!s.resumable) {
        b.disabled = true;
        b.title = `agent「${s.agent}」已不在設定中`;
      }
      ops.append(b);
      tb.append(el('tr', {},
        el('td', { class: 'mono', text: s.id.slice(0, 8) }),
        el('td', {}, s.title ? el('div', { text: s.title }) : null, s.lastPrompt ? el('div', { class: 'muted small', text: s.lastPrompt }) : null),
        el('td', { text: s.agent + (s.cliSession ? '' : '（未開始）') }),
        el('td', { class: 'mono', text: where(s.target) }),
        el('td', { class: 'mono path', text: s.cwd }),
        el('td', { text: fmtTime(s.closedAt) }),
        ops,
      ));
    }
    $('closed-empty').hidden = sessions.length > 0;
    $('closed-meta').textContent = `${sessions.length} 個（保留最近關閉的會話）`;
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
    const { schedules, tz, meta } = await api('/api/schedules');
    schedMeta = meta || schedMeta;
    schedById = new Map(schedules.map((s) => [s.id, s]));
    const tb = $('schedules');
    tb.replaceChildren();
    schedules.sort((a, b) => (a.nextRun || Infinity) - (b.nextRun || Infinity));
    for (const s of schedules) {
      const where = `${s.target.bot ? s.target.bot + ' · ' : ''}${s.target.chatId}${s.target.threadId ? ' / ' + s.target.threadId : ''}`;
      const state = s.state !== 'active' ? SCHED_STATE[s.state] || s.state : s.enabled ? '啟用' : '暫停';
      const tags = [s.silent ? '靜默' : '', s.untilDone ? '直到完成' : '', s.workdays ? '工作日' : '', s.newTopic ? '新話題' : '', s.precondition ? '前置條件' : '', s.onMessage ? '訊息觸發' : '', s.agent || '', s.model || ''].filter(Boolean).join('、');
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
      if (s.state === 'active') ops.append(el('button', { class: 'link', text: '編輯', onclick: () => openForm(s) }));
      ops.append(el('a', { href: `#runs:${s.id}`, text: '紀錄' }));
      ops.append(el('button', { class: 'link danger', text: '刪除', onclick: () => scheduleAction(s.id, 'remove', `刪除定時任務 ${s.id}？`) }));
      const ledger = `執行 ${s.ledger.runs} · 失敗 ${s.ledger.failures} · 錯過 ${s.ledger.missed}${s.ledger.skipped ? ` · 跳過 ${s.ledger.skipped}` : ''}`;

      tb.append(el('tr', {},
        el('td', { class: 'mono', text: s.id }),
        el('td', { class: 'mono', text: s.spec || s.rule, title: s.rule }),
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

  // ---------------------------------------------------------------- schedule form (create / edit)

  let schedMeta = { bots: [], agents: [], calendars: { names: [], exists: false, file: '', errors: [] } };
  let schedById = new Map();
  let editing = null;
  let previewTimer = 0;
  let previewSeq = 0;

  function setOptions(sel, items, value) {
    sel.replaceChildren(...items.map(([v, label]) => el('option', { value: v, text: label })));
    sel.value = value;
  }

  function openForm(s) {
    editing = s ? s.id : null;
    const f = $('sched-form');
    f.hidden = false;
    f.classList.toggle('editing', !!s);
    $('sched-form-title').textContent = s ? `編輯定時任務 ${s.id}` : '新增定時任務';
    setOptions($('f-bot'), schedMeta.bots.map((b) => [b, b]), s ? s.target.bot || schedMeta.bots[0] : schedMeta.bots[0]);
    setOptions($('f-agent'), [['', '跟隨聊天室的設定'], ...schedMeta.agents.map((a) => [a, a])], s?.agent || '');
    const set = (id, v) => ($(id).value = v == null ? '' : String(v));
    for (const id of ['f-bot', 'f-chat', 'f-thread']) $(id).disabled = !!s;
    set('f-chat', s?.target.chatId);
    set('f-thread', s?.target.threadId);
    set('f-name', s?.name);
    set('f-spec', s?.spec);
    set('f-prompt', s?.prompt);
    set('f-calendar', s?.workdays && s.workdays !== 'default' ? s.workdays : '');
    set('f-deadline', '');
    set('f-if', s?.precondition);
    set('f-iftimeout', s?.ifTimeoutMs ? `${Math.round(s.ifTimeoutMs / 1000)}s` : '');
    set('f-model', s?.model);
    set('f-notify', s ? s.notifyAfter : '');
    set('f-creator', s?.createdBy?.userId);
    set('f-onmsg', s?.onMessage?.pattern);
    set('f-frombot', s?.onMessage?.fromBot);
    set('f-perhour', s?.onMessage?.maxPerHour);
    set('f-debounce', s?.onMessage ? `${Math.round((s.onMessage.debounceMs ?? 30000) / 1000)}s` : '');
    $('f-silent').checked = !!s?.silent;
    $('f-newtopic').checked = !!s?.newTopic;
    $('f-workdays').checked = !!s?.workdays;
    $('f-untildone').checked = false;
    const c = schedMeta.calendars;
    $('f-calendars').textContent = c.exists
      ? `日曆檔 ${c.file}：${c.names.length ? c.names.join('、') : '沒有可用的日曆'}${c.errors.length ? `（問題：${c.errors.join('；')}）` : ''}`
      : `沒有日曆檔（${c.file}）：「只在工作日」會只按週一到週五判斷，格式見 tgmux schedule calendars。`;
    formError('');
    for (const e of f.querySelectorAll('.invalid')) e.classList.remove('invalid');
    schedulePreview();
    $('f-spec').focus();
  }

  function closeForm() {
    $('sched-form').hidden = true;
    editing = null;
  }

  function formError(msg, field) {
    $('f-error').textContent = msg;
    $('f-error').hidden = !msg;
    if (field) {
      $(field).classList.add('invalid');
      $(field).focus();
    }
  }

  /** Client-side checks; the server validates everything again. */
  function readForm() {
    for (const e of $('sched-form').querySelectorAll('.invalid')) e.classList.remove('invalid');
    const v = (id) => $(id).value.trim();
    const int = (id, label, lo, hi) => {
      const raw = v(id);
      if (!raw) return undefined;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < lo || n > hi) throw [`${label}要是 ${lo} 到 ${hi} 的整數`, id];
      return n;
    };
    const body = {
      name: v('f-name'),
      spec: v('f-spec'),
      prompt: $('f-prompt').value.trim(),
      silent: $('f-silent').checked,
      newTopic: $('f-newtopic').checked,
      workdays: $('f-workdays').checked,
      calendar: v('f-calendar'),
      precondition: v('f-if'),
      ifTimeout: v('f-iftimeout'),
      agent: $('f-agent').value,
      model: v('f-model'),
      onMessage: v('f-onmsg'),
      fromBot: v('f-frombot'),
      debounce: v('f-debounce'),
    };
    if (!editing) {
      const chat = Number(v('f-chat'));
      if (!v('f-chat') || !Number.isSafeInteger(chat) || chat === 0) throw ['聊天 ID 要是整數（群組是負數）', 'f-chat'];
      body.bot = $('f-bot').value;
      body.chatId = chat;
      body.threadId = int('f-thread', '話題 ID ', 1, Number.MAX_SAFE_INTEGER);
      body.untilDone = $('f-untildone').checked;
      body.deadline = v('f-deadline');
    }
    if (!body.prompt) throw ['內容不能是空的', 'f-prompt'];
    if (!body.spec && !body.onMessage) throw ['要填時間，或設定訊息觸發', 'f-spec'];
    if (body.onMessage) {
      try {
        new RegExp(body.onMessage, 'i');
      } catch (e) {
        throw [`訊息觸發不是合法的正規表示式：${e.message}`, 'f-onmsg'];
      }
      if (!v('f-creator')) throw ['訊息觸發需要建立者的 Telegram user id', 'f-creator'];
    }
    if (body.ifTimeout && !body.precondition) throw ['逾時要和前置條件一起用', 'f-iftimeout'];
    const notify = int('f-notify', '通知次數', 0, 100);
    if (notify !== undefined) body.notifyAfter = notify;
    const creator = int('f-creator', '建立者 ', 1, Number.MAX_SAFE_INTEGER);
    if (creator !== undefined) body.creatorId = creator;
    const perHour = int('f-perhour', '每小時上限', 1, 60);
    if (perHour !== undefined) body.maxPerHour = perHour;
    return body;
  }

  async function saveForm(ev) {
    ev.preventDefault();
    let body;
    try {
      body = readForm();
    } catch (e) {
      return Array.isArray(e) ? formError(e[0], e[1]) : formError(String(e));
    }
    $('f-save').disabled = true;
    try {
      if (editing) await api(`/api/schedules/${editing}/update`, { method: 'POST', body });
      else await api('/api/schedules', { method: 'POST', body });
      closeForm();
      loadSchedules();
    } catch (e) {
      formError(e.message);
    } finally {
      $('f-save').disabled = false;
    }
  }

  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      const spec = $('f-spec').value.trim();
      const out = $('f-preview');
      const seq = ++previewSeq;
      if (!spec) {
        out.textContent = $('f-onmsg').value.trim() ? '只由訊息觸發（沒有定時）' : '';
        return;
      }
      try {
        const r = await api('/api/schedules/preview', { method: 'POST', body: { spec, workdays: $('f-workdays').checked, calendar: $('f-calendar').value.trim() } });
        if (seq !== previewSeq) return;
        $('f-spec').classList.remove('invalid');
        const times = r.times.map((t) => `  ${new Date(t).toLocaleString()}`).join('\n');
        out.textContent = `${r.rule}（任務時區 ${r.tz}，以下以瀏覽器時區顯示）接下來 ${r.times.length} 次：\n${times || '  （沒有）'}${r.skipped ? `\n  已略過 ${r.skipped} 個非工作日` : ''}${r.note ? `\n  ${r.note}` : ''}`;
      } catch (e) {
        if (seq !== previewSeq) return;
        $('f-spec').classList.add('invalid');
        out.textContent = e.message;
      }
    }, 300);
  }

  // ---------------------------------------------------------------- run history

  const RUN_STATUS = { running: '執行中', ok: '完成', error: '失敗', skipped: '跳過', interrupted: '中斷' };
  const RUN_TRIGGER = { schedule: '排程', catchup: '補跑', manual: '手動', message: '訊息觸發' };
  let runsId = '';

  function fmtDur(ms) {
    if (ms == null) return '';
    if (ms < 60000) return `${Math.round(ms / 1000)} 秒`;
    return `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`;
  }

  async function loadRuns() {
    const { runs, tz } = await api(`/api/schedules/${runsId}/runs`);
    const s = schedById.get(runsId);
    const tb = $('runs');
    tb.replaceChildren();
    for (const r of runs) {
      tb.append(el('tr', {},
        el('td', { text: fmtTime(r.at) }),
        el('td', { text: RUN_TRIGGER[r.trigger] || r.trigger }),
        el('td', {}, el('span', { class: `run ${r.status}`, text: RUN_STATUS[r.status] || r.status })),
        el('td', { text: fmtDur(r.durationMs) }),
        el('td', { class: 'mono', text: r.chatId != null ? `${r.chatId}${r.threadId ? ' / ' + r.threadId : ''}` : '' }),
        el('td', { class: 'path', text: [r.reason, r.precondition ? `前置條件 exit ${r.precondition.code ?? '—'}${r.precondition.output ? `：${r.precondition.output}` : ''}` : ''].filter(Boolean).join('；') }),
        el('td', {}, r.link ? el('a', { href: r.link, target: '_blank', rel: 'noopener noreferrer', text: '開啟' }) : document.createTextNode(r.messageId ? `#${r.messageId}` : '')),
      ));
    }
    $('runs-empty').hidden = runs.length > 0;
    $('runs-meta').textContent = `${runsId}${s?.name ? `「${s.name}」` : ''} · 最近 ${runs.length} 筆（最多保留 50 筆）· 任務時區 ${tz}，時間以瀏覽器時區顯示`;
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

  const LOADERS = { sessions: loadSessions, closed: loadClosed, schedules: loadSchedules, runs: loadRuns, usage: loadUsage, agents: loadAgents, config: loadConfig, logs: loadLogs };

  function route() {
    let tab = (location.hash || '#sessions').slice(1);
    const runs = /^runs:([0-9a-f]{8})$/.exec(tab);
    if (runs) {
      runsId = runs[1];
      tab = 'runs';
    }
    const name = LOADERS[tab] && tab !== 'runs' ? tab : runs ? 'runs' : 'sessions';
    for (const t of document.querySelectorAll('.tab')) t.hidden = t.id !== `tab-${name}`;
    const navTab = name === 'runs' ? 'schedules' : name;
    for (const a of document.querySelectorAll('nav a')) a.classList.toggle('active', a.dataset.tab === navTab);
    clearInterval(timer);
    const run = () => LOADERS[name]().then(() => showError(''), (e) => e.message !== 'unauthorized' && showError(e.message));
    run();
    // The schedules list does not auto-refresh while the form is open (it would not lose input, but keeps the page calm).
    if (name === 'sessions' || name === 'logs' || name === 'schedules' || name === 'runs') timer = setInterval(() => (name === 'schedules' && !$('sched-form').hidden ? undefined : run()), 5000);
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
    $('sched-new').addEventListener('click', () => openForm(null));
    $('f-cancel').addEventListener('click', closeForm);
    $('sched-form').addEventListener('submit', saveForm);
    for (const id of ['f-spec', 'f-calendar', 'f-onmsg']) $(id).addEventListener('input', schedulePreview);
    $('f-workdays').addEventListener('change', schedulePreview);
    window.addEventListener('hashchange', route);
    route();
  }

  main();
})();
