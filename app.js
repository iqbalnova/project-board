'use strict';
(() => {
  /* ======================= KONSTANTA & STATE ======================= */
  const DAY = 86400000;
  const DEFAULT_COLUMNS = [
    { id: 'backlog', label: 'Backlog', color: 'muted', kind: 'backlog' },
    { id: 'todo', label: 'To Do', color: 'neutral', kind: 'active' },
    { id: 'doing', label: 'In Progress', color: 'blue', kind: 'active' },
    { id: 'review', label: 'Review', color: 'amber', kind: 'active' },
    { id: 'done', label: 'Done', color: 'green', kind: 'done' },
  ];
  const COL_COLOR_OPTS = [
    ['neutral', 'Netral'],
    ['blue', 'Biru'],
    ['violet', 'Ungu'],
    ['amber', 'Kuning'],
    ['green', 'Hijau'],
    ['rose', 'Merah Muda'],
    ['muted', 'Abu'],
  ];
  const COL_PRESETS = [
    { label: 'Design Ready', color: 'rose', afterId: 'todo' },
    { label: 'BE Ready', color: 'violet', afterId: 'doing' },
    { label: 'FE Ready', color: 'blue', afterId: 'doing' },
    { label: 'QA / Testing', color: 'amber', afterId: 'review' },
    { label: 'Staging', color: 'green', afterId: 'review' },
  ];
  const STATUS_SHORT = { backlog: 'Backlog', todo: 'Todo', doing: 'Progress', review: 'Review', done: 'Done' };
  const TIMELINE_SCOPE_LIMIT = 5;
  const TIMELINE_CR_LIMIT = 3;
  const boardCols = () => (Array.isArray(S.columns) && S.columns.length ? S.columns : DEFAULT_COLUMNS);
  const activeCols = () => boardCols().filter((c) => c.id !== 'backlog');
  const colById = (id) => boardCols().find((c) => c.id === id) || null;
  const colLabel = (id) => {
    const c = colById(id);
    return c ? c.label : (id || '');
  };
  const PRIO_OPTIONS = [['low', 'Rendah'], ['medium', 'Sedang'], ['high', 'Tinggi']];
  const PHASE_OPTIONS = [['planned', 'Direncanakan'], ['active', 'Berjalan'], ['done', 'Selesai']];
  const PHASE_LABEL = Object.fromEntries(PHASE_OPTIONS);
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const MON_FULL = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  const DOW = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];

  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* abaikan */ } },
  };

  function parseRouteFromPath() {
    const p = window.location.pathname;
    if (/^\/admin\/?$/.test(p)) return { tenant: null, view: 'admin', cardId: null };
    const legacyCard = p.match(/^\/(?:kanban\/)?card\/([a-zA-Z0-9_-]+)\/?$/);
    if (legacyCard) return { tenant: null, view: 'kanban', cardId: legacyCard[1] };
    if (/^\/kanban\/?$/.test(p)) return { tenant: null, view: 'kanban', cardId: null };
    if (/^\/timeline\/?$/.test(p)) return { tenant: null, view: 'timeline', cardId: null };

    const tm = p.match(/^\/([a-zA-Z0-9_-]+)(?:\/(timeline|kanban|(?:kanban\/)?card\/([a-zA-Z0-9_-]+)))?\/?$/);
    if (tm) {
      const tenant = tm[1].toLowerCase();
      const sub = tm[2] || '';
      const cardId = tm[3] || null;
      if (cardId) return { tenant, view: 'kanban', cardId };
      if (sub === 'kanban') return { tenant, view: 'kanban', cardId: null };
      if (sub === 'timeline') return { tenant, view: 'timeline', cardId: null };
      return { tenant, view: null, cardId: null };
    }
    return { tenant: null, view: null, cardId: null };
  }

  function parseCardIdFromPath() {
    return parseRouteFromPath().cardId;
  }

  const initRoute = parseRouteFromPath();
  let S = {
    rev: 0, phases: [], tasks: [], changes: [], log: [],
    tenant: { slug: 'main', name: 'Project Utama' },
    tenants: [{ slug: 'main', name: 'Project Utama' }],
    storage: 'local-file',
    me: { user: 'admin', role: 'superadmin', isSuperAdmin: true, authRequired: false, users: ['admin'] },
  };
  const ui = {
    tenant: initRoute.tenant || store.get('tenant') || 'main',
    view: initRoute.view || (store.get('view') === 'kanban' ? 'kanban' : 'timeline'),
    phaseId: store.get('phaseId'),
    q: '',
    refocus: null,
    drawerTaskId: null,
    drawerWide: store.get('drawerWide') === '1',
    pendingRouteTaskId: initRoute.cardId,
    drawerRefocusComment: false,
    addingBlocker: false,
    addingLink: false,
    needLogin: false,
    cascade: store.get('cascade') !== '0',
    theme: store.get('theme') === 'dark' ? 'dark' : 'light',
    scaleMode: store.get('scaleMode') || '1d',
    pxPerDay: Number(store.get('pxPerDay')) || 42,
    scrollLeft: 0,
    boardScrollLeft: 0,
    notifEnabled: store.get('notifEnabled') !== '0',
    unreadLogs: 0,
    lastSeenLogTs: '',
    expandedPhases: new Set(),
    inboxOpen: false,
    inboxScope: 'project',
    accountOpen: false,
    returnToInbox: false,
    readNotifKeys: new Set(),
  };
  let dragging = false;
  let dragId = null;
  let activeDrawerEditor = null;

  /* ======================= TEMA & NOTIFIKASI ICON ======================= */
  const SUN_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>';
  const MOON_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
  const BELL_ON_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';
  const BELL_OFF_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M18.63 13A17.89 17.89 0 0 1 18 8"/><path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M18 8a6 6 0 0 0-9.33-5"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

  function applyTheme() {
    document.documentElement.dataset.theme = ui.theme;
    const btn = document.getElementById('btn-theme');
    if (btn) {
      const isDark = ui.theme === 'dark';
      btn.innerHTML = isDark ? SUN_ICON : MOON_ICON;
      btn.title = isDark ? 'Mode Gelap (Klik untuk beralih ke Mode Terang)' : 'Mode Terang (Klik untuk beralih ke Mode Gelap)';
      btn.setAttribute('aria-label', btn.title);
    }
  }

  function updateNotifButton() {
    const btn = document.getElementById('btn-notif');
    if (!btn) return;
    const on = ui.notifEnabled;
    btn.classList.add('notif-top-btn');
    btn.classList.toggle('is-on', on);
    const badgeHtml = ui.unreadLogs > 0 ? `<span class="pill" style="margin-left:0">${ui.unreadLogs}</span>` : '';
    btn.innerHTML = `${on ? BELL_ON_ICON : BELL_OFF_ICON}${badgeHtml}`;
    btn.title = ui.unreadLogs > 0
      ? `Notifikasi & Update (${ui.unreadLogs} baru)`
      : 'Notifikasi & Update Project';
    btn.setAttribute('aria-label', btn.title);
  }

  function playNotifChime() {
    if (!ui.notifEnabled) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(587.33, ctx.currentTime); // D5
      osc.frequency.setValueAtTime(880, ctx.currentTime + 0.08); // A5
      gain.gain.setValueAtTime(0.06, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.29);
    } catch (_) { /* abaikan jika autoplay diblokir browser */ }
  }

  function updateUserButton() {
    const btn = document.getElementById('btn-user');
    const btnNotif = document.getElementById('btn-notif');
    const tabs = document.getElementById('tabs');
    const tabAdmin = document.getElementById('tab-admin');
    const adminTools = document.getElementById('admin-board-tools');
    const tenantSelect = document.getElementById('tenant-select');
    const u = (S.me && S.me.user) || '';
    const isSuper = Boolean((S.me && S.me.isSuperAdmin) || u === 'admin');

    if (ui.needLogin) {
      if (btn) btn.hidden = true;
      if (btnNotif) btnNotif.hidden = true;
      if (tabs) tabs.hidden = true;
      if (adminTools) adminTools.hidden = true;
      if (tenantSelect) tenantSelect.hidden = true;
      return;
    }

    if (btn) {
      btn.hidden = false;
      btn.textContent = u || 'admin';
    }
    if (btnNotif) btnNotif.hidden = false;
    if (tabs) tabs.hidden = false;
    if (tabAdmin) tabAdmin.hidden = !isSuper;

    // Riwayat, Export, Import, Clear DB hanya untuk Admin & hanya saat melihat board project
    if (adminTools) {
      adminTools.hidden = !isSuper || ui.view === 'admin';
    }

    if (tenantSelect) {
      const list = Array.isArray(S.tenants) ? S.tenants : [];
      const curSlug = (S.tenant && S.tenant.slug) || ui.tenant || 'main';
      if (!list.length || ui.view === 'admin') {
        tenantSelect.hidden = true;
      } else {
        tenantSelect.hidden = false;
        tenantSelect.replaceChildren(
          ...list.map((t) => h('option', { value: t.slug, selected: t.slug === curSlug }, t.name)),
        );
      }
    }
  }

  /* ======================= UTIL DOM & SVG ======================= */
  const $ = (sel) => document.querySelector(sel);

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, v);
      }
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  function statusSvg(st) {
    const col = colById(st);
    const clr = col && col.color ? ` col-clr-${col.color}` : '';
    const span = document.createElement('span');
    span.className = 'st-icon' + clr;
    if (st === 'backlog') {
      span.innerHTML = `<svg viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.2" stroke="currentColor" stroke-width="1.4" stroke-dasharray="1.8 2.2"/></svg>`;
    } else if (st === 'todo') {
      span.innerHTML = `<svg viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.2" stroke="currentColor" stroke-width="1.4"/></svg>`;
    } else if (st === 'doing') {
      span.innerHTML = `<svg viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.2" stroke="currentColor" stroke-width="1.4"/><path d="M7 1.8A5.2 5.2 0 0 1 7 12.2Z" fill="currentColor"/></svg>`;
    } else if (st === 'review') {
      span.innerHTML = `<svg viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.2" stroke="currentColor" stroke-width="1.4"/><circle cx="7" cy="7" r="2.6" fill="currentColor"/></svg>`;
    } else if (st === 'done') {
      span.innerHTML = `<svg viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.5" fill="currentColor"/><path d="M4.5 7.1L6.3 8.9L9.6 5.3" stroke="var(--panel)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    } else {
      span.innerHTML = `<svg viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.2" stroke="currentColor" stroke-width="1.5"/><circle cx="7" cy="7" r="2.4" fill="currentColor"/></svg>`;
    }
    return span;
  }

  const badge = (text, cls = '') => h('span', { class: ('badge ' + cls).trim() }, text);
  const mcpBadge = (via, agent = '') => (via === 'mcp'
    ? h('span', { class: 'badge mcp', title: agent ? `Dilakukan via MCP (${agent})` : 'Dilakukan via MCP Agent' }, agent ? `MCP · ${agent}` : 'MCP')
    : null);

  async function copyText(text, okMsg = 'Disalin ke clipboard') {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      toast(okMsg);
      return true;
    } catch (_) {
      toast('Gagal menyalin otomatis, salin manual dari kotak teks', true);
      return false;
    }
  }

  function mentionableDirectory() {
    const dir = (S.me && Array.isArray(S.me.userDirectory) && S.me.userDirectory.length)
      ? S.me.userDirectory
      : envUsers().map((u) => ({ username: u, role: u === 'admin' ? 'superadmin' : 'user' }));
    return dir;
  }

  function renderLinkedText(text) {
    const frag = document.createDocumentFragment();
    const raw = String(text || '');
    const knownUsers = new Set(mentionableDirectory().map((u) => u.username.toLowerCase()));
    const meLower = ((S.me && S.me.user) || '').toLowerCase();
    const re = /(https?:\/\/[^\s<>")]+)|((?:^|[\s(])@[a-zA-Z0-9._-]{1,60})/g;
    let last = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      if (m.index > last) frag.append(document.createTextNode(raw.slice(last, m.index)));
      if (m[1]) {
        const url = m[1];
        let host = url;
        try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (_) { /* ignore */ }
        frag.append(h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', onclick: (e) => e.stopPropagation() }, `${host} ↗`));
      } else if (m[2]) {
        const chunk = m[2];
        const atPos = chunk.indexOf('@');
        const lead = chunk.slice(0, atPos);
        const tag = chunk.slice(atPos);
        const uname = tag.slice(1);
        const unameLower = uname.toLowerCase();
        if (lead) frag.append(document.createTextNode(lead));
        if (unameLower === 'all') {
          frag.append(h('span', { class: 'mention-pill is-all', title: 'Menyebut semua anggota project' }, '@all'));
        } else if (knownUsers.has(unameLower)) {
          const isMe = Boolean(meLower && unameLower === meLower);
          frag.append(h('span', { class: 'mention-pill' + (isMe ? ' is-me' : ''), title: `Menyebut ${uname}` }, tag));
        } else {
          frag.append(document.createTextNode(tag));
        }
      }
      last = re.lastIndex;
    }
    if (last < raw.length) frag.append(document.createTextNode(raw.slice(last)));
    return frag;
  }

  /* ======================= TANGGAL ======================= */
  const T = (s) => Date.parse(s + 'T00:00:00Z');
  const fmt = (s) => new Date(T(s)).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const fmtShort = (s) => new Date(T(s)).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const fmtTime = (ts) => new Date(ts).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  function fmtRelative(ts) {
    if (!ts) return '';
    const diff = Date.now() - Date.parse(ts);
    if (Number.isNaN(diff)) return '';
    const sec = Math.max(0, Math.floor(diff / 1000));
    if (sec < 45) return 'baru saja';
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min} mnt lalu`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr} jam lalu`;
    const d = Math.floor(hr / 24);
    if (d === 1) return 'kemarin';
    if (d < 7) return `${d} hari lalu`;
    return fmtTime(ts);
  }
  function dateGroupLabel(ts) {
    const dt = new Date(ts);
    if (Number.isNaN(dt.getTime())) return 'Lainnya';
    const nowD = new Date();
    const startToday = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate()).getTime();
    const startTarget = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
    const diffDays = Math.round((startToday - startTarget) / DAY);
    if (diffDays <= 0) return 'Hari ini';
    if (diffDays === 1) return 'Kemarin';
    if (diffDays <= 7) return '7 hari terakhir';
    return 'Lebih lama';
  }
  function avatarTone(name) {
    const tones = ['tone-blue', 'tone-violet', 'tone-emerald', 'tone-amber', 'tone-rose', 'tone-slate'];
    let hsh = 0;
    const s = String(name || 'u');
    for (let i = 0; i < s.length; i++) hsh = ((hsh << 5) - hsh + s.charCodeAt(i)) | 0;
    return tones[Math.abs(hsh) % tones.length];
  }
  function getNotifReadTs() {
    const me = (S.me && S.me.user) || 'anon';
    return store.get(`notifReadTs:${me}`) || '';
  }
  function setNotifReadTs(ts) {
    if (!ts) return;
    const me = (S.me && S.me.user) || 'anon';
    const prev = getNotifReadTs();
    if (!prev || ts > prev) store.set(`notifReadTs:${me}`, ts);
  }
  function notifItemKey(it) {
    return `${it.tenantSlug || ''}|${it.ts || ''}|${it.taskId || ''}|${(it.text || '').slice(0, 32)}`;
  }
  function isNotifUnread(it) {
    if (!it || !it.ts) return false;
    if (ui.readNotifKeys.has(notifItemKey(it))) return false;
    const readTs = getNotifReadTs();
    if (!readTs) return false;
    return it.ts > readTs;
  }
  function syncUnreadFromLogs(logs) {
    if (!Array.isArray(logs) || !logs.length) return;
    const readTs = getNotifReadTs();
    if (!readTs) {
      // Kunjungan pertama: anggap riwayat lama sudah terbaca agar tidak banjir badge
      setNotifReadTs(logs[0].ts);
      ui.unreadLogs = 0;
    } else {
      ui.unreadLogs = logs.filter((l) => l.ts > readTs && !ui.readNotifKeys.has(notifItemKey(l))).length;
    }
    updateLogBadge();
  }
  const pad = (n) => String(n).padStart(2, '0');
  const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const addDays = (s, n) => new Date(T(s) + n * DAY).toISOString().slice(0, 10);
  const days = (p) => Math.round((T(p.end) - T(p.start)) / DAY) + 1;

  /* ======================= DATA HELPER ======================= */
  const phases = () => [...S.phases].sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
  const phaseById = (id) => S.phases.find((p) => p.id === id) || null;
  const tasksOf = (pid) => S.tasks.filter((t) => t.phaseId === pid);
  function currentPhase() {
    const ps = phases();
    return ps.find((p) => p.status === 'active') || ps.find((p) => p.status !== 'done') || ps[ps.length - 1] || null;
  }
  function nextPhaseOf(id) {
    const ps = phases();
    const i = ps.findIndex((p) => p.id === id);
    return ps.slice(i + 1).find((p) => p.status !== 'done') || null;
  }
  function stats(p) {
    const all = tasksOf(p.id);
    const backlog = all.filter((t) => t.status === 'backlog').length;
    const active = all.filter((t) => t.status !== 'backlog');
    const done = active.filter((t) => t.status === 'done').length;
    return {
      total: active.length,
      allTotal: all.length,
      backlog,
      done,
      pct: active.length ? Math.round((done / active.length) * 100) : 0,
    };
  }
  const initials = (n) => (n || '?').split(/[\s._-]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
  const blockersOf = (t) => Array.isArray(t.blockers) ? t.blockers : (t.blocker ? [{ id: 'legacy', text: t.blocker, by: 'tim' }] : []);
  const assigneesOf = (t) => {
    if (Array.isArray(t.assignees) && t.assignees.length) return t.assignees.filter(Boolean);
    if (typeof t.assignee === 'string' && t.assignee.trim()) {
      return t.assignee.split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
    }
    return [];
  };

  function envUsers() {
    const list = (S.me && Array.isArray(S.me.users) && S.me.users.length) ? S.me.users : [];
    if (list.length) return list;
    return [(S.me && S.me.user) || 'admin'];
  }

  function picOptions(currentVal = '') {
    const users = envUsers();
    const opts = [['', '— Pilih PIC —'], ...users.map((u) => [u, u])];
    if (currentVal && !users.includes(currentVal)) opts.push([currentVal, currentVal]);
    return opts;
  }

  /* ======================= API ======================= */
  function syncTenantFromState(d) {
    if (d && d.tenant && d.tenant.slug) {
      ui.tenant = d.tenant.slug;
      store.set('tenant', ui.tenant);
    }
  }

  async function api(method, url, body) {
    const activeSlug = ui.tenant || (S.tenant && S.tenant.slug) || 'main';
    const opt = { method, headers: { 'X-Tenant': activeSlug } };
    if (method !== 'GET') { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body ?? {}); }
    const res = await fetch(url, opt);
    let data = null;
    try { data = await res.json(); } catch (_) { /* bukan JSON */ }
    if (res.status === 401 && url !== '/api/login') {
      ui.needLogin = true;
      ui.drawerTaskId = null;
      render();
      throw new Error((data && data.error) || 'Silakan login terlebih dahulu');
    }
    if (!res.ok) throw new Error((data && data.error) || `Gagal (${res.status})`);
    return data;
  }
  async function mutate(method, url, body) {
    const vp = document.querySelector('.g-viewport');
    if (vp) ui.scrollLeft = vp.scrollLeft;
    S = await api(method, url, body);
    syncTenantFromState(S);
    if (S.log && S.log[0]) ui.lastSeenLogTs = S.log[0].ts;
    ui.needLogin = false;
    render();
  }

  let toastTimer;
  function toast(msg, isErr) {
    const el = $('#toast');
    el.textContent = msg;
    el.className = 'show' + (isErr ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = ''; }, 3200);
  }
  const safe = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

  const refreshState = safe(async (showMsg = true) => {
    const vp = document.querySelector('.g-viewport');
    if (vp) ui.scrollLeft = vp.scrollLeft;
    S = await api('GET', '/api/state');
    syncTenantFromState(S);
    if (S.log && S.log[0]) ui.lastSeenLogTs = S.log[0].ts;
    ui.needLogin = false;
    render();
    if (showMsg) toast('Data diperbarui');
  });

  const switchTenant = safe(async (newSlug, pushHistory = true, targetView = null) => {
    if (!newSlug) return;
    ui.tenant = newSlug;
    store.set('tenant', newSlug);
    if (targetView) {
      ui.view = targetView;
      store.set('view', targetView);
    } else if (ui.view === 'admin') {
      ui.view = 'timeline';
      store.set('view', 'timeline');
    }
    ui.drawerTaskId = null;
    ui.phaseId = null;
    ui.expandedPhases.clear();
    S = await api('GET', '/api/state');
    syncTenantFromState(S);
    if (S.log && S.log[0]) ui.lastSeenLogTs = S.log[0].ts;
    ui.unreadLogs = 0;
    syncUrlWithDrawer(null, !pushHistory);
    render();
    if (S.tenant) toast(`Project aktif: ${S.tenant.name}`);
  });

  function updateLogBadge() {
    const lb = document.getElementById('log-badge');
    if (lb) {
      lb.textContent = ui.unreadLogs;
      lb.hidden = !ui.unreadLogs;
    }
    updateNotifButton();
  }

  function kindMiniIcon(kind) {
    const el = document.createElement('span');
    el.className = 'inbox-kind-dot kind-' + (kind || 'system');
    const svgs = {
      comment: '<svg viewBox="0 0 12 12" fill="none"><path d="M2 2.5h8a1 1 0 0 1 1 1v4.2a1 1 0 0 1-1 1H5.2L2.8 10.5V8.7H2a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1Z" fill="currentColor"/></svg>',
      blocker: '<svg viewBox="0 0 12 12" fill="none"><path d="M6 1.5 11 10H1L6 1.5Z" fill="currentColor"/><path d="M6 4.6v2.2M6 8.2v.4" stroke="#fff" stroke-width="1.2" stroke-linecap="round"/></svg>',
      status: '<svg viewBox="0 0 12 12" fill="none"><path d="M2.2 6.2 4.8 8.8 9.8 3.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      phase: '<svg viewBox="0 0 12 12" fill="none"><rect x="1.5" y="2.5" width="9" height="8" rx="1.3" stroke="currentColor" stroke-width="1.3"/><path d="M1.5 5.2h9M4 1.3v2M8 1.3v2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
      cr: '<svg viewBox="0 0 12 12" fill="none"><path d="M3 1.8v8.4M3 2.2h6.2l-1.3 2.2 1.3 2.2H3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      task: '<svg viewBox="0 0 12 12" fill="none"><rect x="2.2" y="1.6" width="7.6" height="8.8" rx="1.2" stroke="currentColor" stroke-width="1.3"/><path d="M4.2 4.5h3.6M4.2 6.8h2.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
      system: '<svg viewBox="0 0 12 12" fill="none"><circle cx="6" cy="6" r="4" stroke="currentColor" stroke-width="1.4"/></svg>',
    };
    el.innerHTML = svgs[kind] || svgs.system;
    return el;
  }

  function showNotifBanner(logItem, count = 1) {
    if (!ui.notifEnabled || !logItem) return;
    const stack = document.getElementById('notif-stack');
    const taskIdKey = logItem.taskId || '';
    const existingCard = stack && taskIdKey
      ? stack.querySelector(`.notif-card[data-task-id="${CSS.escape(taskIdKey)}"]`)
      : null;
    if (!existingCard) playNotifChime();
    const task = logItem.taskId ? S.tasks.find((x) => x.id === logItem.taskId) : null;
    const actor = logItem.by || 'Tim';
    const action = logItem.action || 'memperbarui';
    const target = logItem.target || (task ? task.title : '');
    const detail = logItem.detail || '';

    // 1. Browser Desktop Notification (jika diizinkan, di-coalesce lewat tag per task)
    if ('Notification' in window && Notification.permission === 'granted' && !existingCard) {
      try {
        const bodyTxt = target
          ? `${actor} ${action} "${target}"${detail ? ` — ${detail}` : ''}`
          : logItem.text;
        const n = new Notification(
          count > 1 ? `Project Board (${count} update baru)` : `Project Board · ${actor}`,
          { body: bodyTxt, tag: taskIdKey ? `pb-task-${taskIdKey}` : 'pb-live-notif' },
        );
        n.onclick = () => {
          window.focus();
          if (task) openTaskDrawer(task);
          else openInbox('project');
          n.close();
        };
      } catch (_) { /* abaikan */ }
    }

    // 2. Notion-style In-App Floating Notification Card (replace card untuk task yang sama agar tidak spam)
    if (!stack) return;
    const card = h('div', {
      class: 'notif-card' + (task ? ' is-clickable' : '') + (logItem.kind === 'blocker' ? ' is-blocker' : ''),
      dataset: taskIdKey ? { taskId: taskIdKey } : null,
      onclick: (e) => {
        if (e.target.closest('.notif-close')) return;
        if (task) openTaskDrawer(task);
        else openInbox('project');
        card.remove();
      },
    },
    h('div', { class: 'notif-card-row' },
      h('div', { class: 'inbox-avatar-wrap' },
        h('span', { class: 'inbox-avatar ' + avatarTone(actor) }, initials(actor)),
        kindMiniIcon(logItem.kind || 'task')),
      h('div', { class: 'notif-card-main' },
        h('div', { class: 'notif-head' },
          h('div', { class: 'notif-headline' },
            h('strong', {}, actor),
            h('span', { class: 'muted' }, ` ${action}`),
            mcpBadge(logItem.via, logItem.agent)),
          h('button', {
            type: 'button',
            class: 'notif-close',
            title: 'Tutup notifikasi',
            onclick: (e) => { e.stopPropagation(); card.remove(); },
          }, '×')),
        target && h('div', { class: 'notif-target' }, target),
        detail && h('div', { class: 'notif-quote' + (logItem.kind === 'blocker' ? ' is-blocker' : '') }, detail),
        !target && !detail && h('div', { class: 'notif-body' }, logItem.text),
        h('div', { class: 'notif-foot' },
          count > 1 && h('span', { class: 'muted' }, `+${count - 1} update lainnya`),
          h('span', { class: 'notif-action' }, task ? `Buka card #${task.id} →` : 'Buka Inbox →')))));

    if (existingCard) existingCard.replaceWith(card);
    else stack.prepend(card);
    while (stack.children.length > 3) stack.lastElementChild.remove();
    setTimeout(() => { if (card.parentNode) card.remove(); }, 8000);
  }

  /* ======================= LOGIN & MULTI-USER ======================= */
  function loginView() {
    const err = h('div', { class: 'form-err', role: 'alert', hidden: true });
    const uIn = h('input', { name: 'username', required: true, placeholder: 'Username', autocomplete: 'username' });
    const pIn = h('input', { name: 'password', type: 'password', required: true, placeholder: 'Password', autocomplete: 'current-password' });
    const btn = h('button', { type: 'submit', class: 'btn primary' }, 'Masuk');

    const form = h('form', {
      class: 'form',
      onsubmit: async (e) => {
        e.preventDefault();
        err.hidden = true;
        btn.disabled = true;
        try {
          S = await api('POST', '/api/login', { username: uIn.value.trim(), password: pIn.value });
          syncTenantFromState(S);
          if (S.log && S.log[0]) ui.lastSeenLogTs = S.log[0].ts;
          ui.needLogin = false;
          const isSuper = Boolean(S.me && S.me.isSuperAdmin);
          if (isSuper && !ui.pendingRouteTaskId) {
            ui.view = 'admin';
            store.set('view', 'admin');
            syncUrlWithDrawer(null, true);
          } else {
            if (ui.view === 'admin') { ui.view = 'timeline'; store.set('view', 'timeline'); }
            applyRouteCardIfNeeded();
          }
          render();
          toast(`Masuk sebagai ${S.me.user}`);
        } catch (ex) {
          err.textContent = ex.message;
          err.hidden = false;
        } finally {
          btn.disabled = false;
        }
      },
    },
    h('label', { class: 'field' }, h('span', {}, 'Username'), uIn),
    h('label', { class: 'field' }, h('span', {}, 'Password'), pIn),
    err,
    btn);

    setTimeout(() => uIn.focus(), 0);
    return h('div', { class: 'panel login-wrap' },
      h('h2', {}, 'Login Project Board'),
      h('p', {}, 'Silakan masuk dengan akun Anda untuk mengakses board.'),
      form);
  }

  function closeAccountSheet() {
    ui.accountOpen = false;
    const sheet = $('#account-sheet');
    const bd = $('#account-backdrop');
    if (sheet) {
      sheet.hidden = true;
      sheet.replaceChildren();
    }
    if (bd) bd.hidden = true;
  }

  function openAccountSheet(initialTab = 'mcp') {
    const sheet = $('#account-sheet');
    const bd = $('#account-backdrop');
    if (!sheet || !bd) return;
    closeInbox();
    ui.accountOpen = true;

    const me = (S.me && S.me.user) || 'admin';
    const isSuper = Boolean((S.me && S.me.isSuperAdmin) || me === 'admin');
    const isEnvSuper = Boolean(S.me && S.me.isEnvSuperAdmin);
    const tenantList = Array.isArray(S.tenants) ? S.tenants : [];
    const mcpEndpoint = `${window.location.origin}/mcp`;

    let activeTab = initialTab;
    let activeToken = '';
    let activePromptKey = 'explore';
    let keysCache = null;
    let keysErr = '';
    let newlyCreated = null;

    const buildClientConfig = (token) => JSON.stringify({
      mcpServers: {
        'project-board': {
          url: mcpEndpoint,
          headers: {
            Authorization: `Bearer ${token || '<MCP_API_KEY_ANDA>'}`,
          },
        },
      },
    }, null, 2);

    const PROMPT_PRESETS = [
      {
        key: 'explore',
        label: 'Eksplor & Kenalan',
        desc: 'Minta agent menelusuri isi board & menjelaskan apa saja yang bisa ia bantu.',
        text: `Kamu terhubung ke MCP server "project-board" atas nama akun "${me}".\n1. Panggil list_projects untuk melihat daftar project yang bisa saya akses.\n2. Panggil get_project_summary pada project aktif untuk melihat phase, progres, blocker aktif, dan Change Request.\n3. Rangkum kondisi board saat ini secara singkat, lalu jelaskan daftar aksi yang bisa kamu bantu (kelola Kanban & Backlog ide, update status/PIC, komentar, lapor/selesaikan blocker, atur timeline, ajukan CR, dan pulihkan item dari Sampah).`,
      },
      {
        key: 'mytasks',
        label: 'Cek Tugas Saya',
        desc: 'Tampilkan daftar tugas yang menjadi PIC Anda, blocker, dan prioritas hari ini.',
        text: `Gunakan MCP "project-board" untuk mengecek semua project saya (list_projects), lalu panggil list_tasks dengan filter assignee "${me}". Tampilkan daftar tugas saya yang belum selesai, soroti yang punya blocker atau deadline terdekat, dan bantu saya menentukan urutan prioritas hari ini.`,
      },
      {
        key: 'sync',
        label: 'Sync dengan Kode',
        desc: 'Bandingkan progres di repository lokal dengan card aktif di board.',
        text: `Cek perubahan/progres terbaru di repository ini lalu bandingkan dengan daftar task aktif di MCP "project-board" (panggil list_projects lalu list_tasks). Sarankan card mana yang perlu dipindah statusnya (To Do / In Progress / Review / Done) atau diberi komentar progres, lalu minta konfirmasi saya dulu sebelum mengubah board.`,
      },
    ];

    const bodyEl = h('div', { class: 'acct-body' });

    function renderMcpTab() {
      const mcpErr = h('div', { class: 'form-err', hidden: !keysErr }, keysErr);
      const labelIn = h('input', {
        class: 'acct-input',
        placeholder: 'Label agent (mis: Antigravity Laptop / Cursor)',
        maxlength: 60,
      });
      const createBtn = h('button', { type: 'submit', class: 'btn primary small' }, '+ Buat Key');

      const configStr = buildClientConfig(activeToken);
      const currentPreset = PROMPT_PRESETS.find((p) => p.key === activePromptKey) || PROMPT_PRESETS[0];

      const keysNode = keysCache === null
        ? h('div', { class: 'muted small', style: { padding: '6px 2px' } }, 'Memuat daftar key…')
        : (!keysCache.length
            ? h('div', { class: 'acct-empty-keys' }, 'Belum ada MCP key aktif. Buat 1 key di atas untuk mulai menghubungkan AI agent.')
            : h('div', { class: 'mcp-key-list' },
                keysCache.map((k) => {
                  const usedInfo = k.lastUsedAt
                    ? `Dipakai ${fmtRelative(k.lastUsedAt)}${k.lastAgent ? ` · ${k.lastAgent}` : ''}`
                    : 'Belum dipakai';
                  return h('div', { class: 'mcp-key-row' },
                    h('div', { class: 'mcp-key-main' },
                      h('div', { class: 'mcp-key-title' },
                        h('strong', {}, k.label),
                        h('code', { class: 'mcp-prefix' }, `${k.prefix}…`)),
                      h('div', { class: 'mcp-key-sub' }, `Dibuat ${fmtShort(k.createdAt.slice(0, 10))} · ${usedInfo}`)),
                    h('button', {
                      type: 'button',
                      class: 'btn xs danger',
                      onclick: safe(async () => {
                        if (!confirm(`Cabut MCP key "${k.label}"? Agent yang memakai key ini tidak bisa lagi mengakses board.`)) return;
                        const res = await api('DELETE', `/api/auth/mcp-keys/${k.id}`);
                        keysCache = res.keys;
                        if (newlyCreated && newlyCreated.id === k.id) {
                          newlyCreated = null;
                          activeToken = '';
                        }
                        renderActiveTab();
                        toast(`MCP key "${k.label}" dicabut`);
                      }),
                    }, 'Cabut'));
                })));

      const newKeyNode = newlyCreated && h('div', { class: 'mcp-new-key-box' },
        h('div', { class: 'mcp-new-key-head' },
          h('strong', {}, `Key siap dipakai (${newlyCreated.label})`),
          h('span', { class: 'small' }, 'Hanya tampil 1x · otomatis terisi ke Config di bawah')),
        h('code', { class: 'mcp-token-code' }, newlyCreated.key),
        h('div', { class: 'mcp-new-key-actions' },
          h('button', {
            type: 'button',
            class: 'btn xs primary',
            onclick: () => copyText(newlyCreated.key, 'MCP API Key disalin'),
          }, 'Salin Key'),
          h('button', {
            type: 'button',
            class: 'btn xs',
            onclick: () => copyText(buildClientConfig(newlyCreated.key), 'Config JSON MCP disalin'),
          }, 'Salin Config JSON')));

      const step1 = h('section', { class: 'acct-step' },
        h('div', { class: 'acct-step-head' },
          h('span', { class: 'acct-step-num' }, '1'),
          h('div', {},
            h('h3', {}, 'API Key Pribadi'),
            h('p', { class: 'muted small' }, 'Tiap agent pakai key sendiri. Semua aksi agent otomatis ditandai badge MCP atas nama Anda.'))),
        h('form', {
          class: 'mcp-create-form',
          onsubmit: async (e) => {
            e.preventDefault();
            keysErr = '';
            createBtn.disabled = true;
            try {
              const lbl = labelIn.value.trim() || 'AI Agent';
              const res = await api('POST', '/api/auth/mcp-keys', { label: lbl });
              keysCache = res.keys;
              newlyCreated = { id: res.item.id, label: res.item.label, key: res.key };
              activeToken = res.key;
              renderActiveTab();
              toast('MCP API Key dibuat & diisi ke panduan');
            } catch (ex) {
              keysErr = ex.message;
              renderActiveTab();
            } finally {
              createBtn.disabled = false;
            }
          },
        }, labelIn, createBtn),
        mcpErr,
        newKeyNode,
        keysNode);

      const step2 = h('section', { class: 'acct-step' },
        h('div', { class: 'acct-step-head' },
          h('span', { class: 'acct-step-num' }, '2'),
          h('div', {},
            h('h3', {}, 'Pasang di AI Agent'),
            h('p', { class: 'muted small' }, 'Tempel ke konfigurasi MCP di Antigravity, Cursor, Claude Code, atau Codex.'))),
        h('div', { class: 'mcp-endpoint-row' },
          h('span', { class: 'small muted' }, 'URL'),
          h('code', {}, mcpEndpoint),
          h('button', {
            type: 'button',
            class: 'btn xs',
            onclick: () => copyText(mcpEndpoint, 'Endpoint MCP disalin'),
          }, 'Salin')),
        h('div', { class: 'acct-code-card' },
          h('div', { class: 'acct-code-head' },
            h('span', {}, activeToken ? 'mcp.json (token sudah terisi)' : 'mcp.json (ganti placeholder dengan key Anda)'),
            h('button', {
              type: 'button',
              class: 'btn xs',
              onclick: () => copyText(configStr, 'Config JSON MCP disalin'),
            }, 'Salin JSON')),
          h('pre', { class: 'acct-pre' }, h('code', {}, configStr))));

      const step3 = h('section', { class: 'acct-step' },
        h('div', { class: 'acct-step-head' },
          h('span', { class: 'acct-step-num' }, '3'),
          h('div', {},
            h('h3', {}, 'Prompt Awal untuk Agent'),
            h('p', { class: 'muted small' }, 'Kirim prompt ini di chat agent agar agent langsung menelusuri kegunaan & isi board Anda.'))),
        h('div', { class: 'acct-preset-row' },
          PROMPT_PRESETS.map((p) => h('button', {
            type: 'button',
            class: 'inbox-chip' + (p.key === activePromptKey ? ' on' : ''),
            onclick: () => {
              activePromptKey = p.key;
              renderActiveTab();
            },
          }, p.label))),
        h('div', { class: 'acct-prompt-card' },
          h('div', { class: 'acct-code-head' },
            h('span', {}, currentPreset.desc),
            h('button', {
              type: 'button',
              class: 'btn xs primary',
              onclick: () => copyText(currentPreset.text, 'Prompt agent disalin'),
            }, 'Salin Prompt')),
          h('div', { class: 'acct-prompt-body' }, currentPreset.text)),
        h('details', { class: 'acct-caps' },
          h('summary', {}, 'Lihat 22 kemampuan MCP yang bisa dipakai agent'),
          h('div', { class: 'acct-caps-grid' },
            h('div', { class: 'acct-cap-item' },
              h('strong', {}, 'Pantau & Cari'),
              h('span', {}, 'Daftar project, ringkasan progres, cari task ringkas, detail card, dan feed notifikasi.')),
            h('div', { class: 'acct-cap-item' },
              h('strong', {}, 'Kanban & Backlog Ide'),
              h('span', {}, 'Buat task/ide Backlog, update judul/deskripsi/PIC/deadline, pindah kolom, hingga hapus.')),
            h('div', { class: 'acct-cap-item' },
              h('strong', {}, 'Komentar & Blocker'),
              h('span', {}, 'Tulis update progres di komentar, catat blocker kendala, atau tandai blocker selesai.')),
            h('div', { class: 'acct-cap-item' },
              h('strong', {}, 'Timeline, CR & Sampah'),
              h('span', {}, 'Kelola phase timeline, kunci scope, ajukan/putuskan Change Request, dan pulihkan item terhapus.')))));

      bodyEl.replaceChildren(step1, step2, step3);
    }

    function renderSecurityTab() {
      if (isEnvSuper) {
        bodyEl.replaceChildren(
          h('section', { class: 'acct-step' },
            h('h3', {}, 'Password Super Admin'),
            h('p', { class: 'muted small' }, 'Akun Super Admin utama dikelola melalui environment variable server (`SUPER_ADMIN_PASSWORD`) sehingga tidak dapat diubah dari antarmuka web.')));
        return;
      }
      const oldIn = h('input', { type: 'password', required: true, placeholder: 'Password saat ini', autocomplete: 'current-password' });
      const newIn = h('input', { type: 'password', required: true, placeholder: 'Minimal 3 karakter', minlength: 3, autocomplete: 'new-password' });
      const confirmIn = h('input', { type: 'password', required: true, placeholder: 'Ulangi password baru', minlength: 3, autocomplete: 'new-password' });
      const err = h('div', { class: 'form-err', hidden: true });
      const saveBtn = h('button', { type: 'submit', class: 'btn primary small' }, 'Simpan Password');

      bodyEl.replaceChildren(
        h('section', { class: 'acct-step' },
          h('h3', {}, 'Ganti Password'),
          h('p', { class: 'muted small' }, 'Password disimpan terenkripsi (scrypt). Mengganti password tidak memutus MCP API Key yang sudah aktif.'),
          h('form', {
            class: 'form',
            onsubmit: async (e) => {
              e.preventDefault();
              err.hidden = true;
              if (newIn.value.trim() !== confirmIn.value.trim()) {
                err.textContent = 'Konfirmasi password baru tidak sama';
                err.hidden = false;
                return;
              }
              saveBtn.disabled = true;
              try {
                await api('POST', '/api/auth/password', {
                  currentPassword: oldIn.value,
                  newPassword: newIn.value.trim(),
                });
                oldIn.value = '';
                newIn.value = '';
                confirmIn.value = '';
                toast('Password berhasil diperbarui');
              } catch (ex) {
                err.textContent = ex.message;
                err.hidden = false;
              } finally {
                saveBtn.disabled = false;
              }
            },
          },
          h('label', { class: 'field' }, h('span', {}, 'Password Lama'), oldIn),
          h('label', { class: 'field' }, h('span', {}, 'Password Baru'), newIn),
          h('label', { class: 'field' }, h('span', {}, 'Konfirmasi Password Baru'), confirmIn),
          err,
          h('div', { style: { display: 'flex', justifyContent: 'flex-end' } }, saveBtn))));
    }

    function renderActiveTab() {
      tabBtns.forEach((b) => b.classList.toggle('on', b.dataset.tab === activeTab));
      if (activeTab === 'security') renderSecurityTab();
      else renderMcpTab();
    }

    const tabBtns = [
      ['mcp', 'MCP & AI Agent'],
      ['security', 'Keamanan'],
    ].map(([k, lbl]) => h('button', {
      type: 'button',
      class: 'inbox-tab' + (activeTab === k ? ' on' : ''),
      dataset: { tab: k },
      onclick: () => {
        if (activeTab === k) return;
        activeTab = k;
        renderActiveTab();
      },
    }, lbl));

    const headerEl = h('div', { class: 'acct-head' },
      h('div', { class: 'acct-head-top' },
        h('div', { class: 'acct-identity' },
          h('span', { class: 'acct-avatar ' + avatarTone(me) }, initials(me)),
          h('div', { class: 'acct-id-text' },
            h('div', { class: 'acct-name-row' },
              h('h2', {}, me),
              badge(isSuper ? 'Admin' : 'User', isSuper ? 'st-active' : '')),
            h('div', { class: 'acct-proj-pills' },
              tenantList.length
                ? tenantList.map((t) => h('span', { class: 'acct-proj-pill' }, t.name))
                : h('span', { class: 'muted small' }, 'Belum ada akses project')))),
        h('button', { type: 'button', class: 'btn xs', onclick: closeAccountSheet }, 'Tutup')));

    const footerEl = h('div', { class: 'acct-foot' },
      h('span', { class: 'muted small' }, `Aktif sebagai ${me}`),
      h('button', {
        type: 'button',
        class: 'btn small danger',
        onclick: safe(async () => {
          await api('POST', '/api/logout', {});
          closeAccountSheet();
          ui.needLogin = true;
          ui.drawerTaskId = null;
          ui.adminOverview = null;
          render();
          toast('Logout berhasil');
        }),
      }, 'Logout'));

    sheet.replaceChildren(
      headerEl,
      h('div', { class: 'inbox-tabs' }, tabBtns),
      bodyEl,
      footerEl);

    sheet.hidden = false;
    bd.hidden = false;
    renderActiveTab();

    api('GET', '/api/auth/mcp-keys')
      .then((res) => {
        keysCache = res.keys || [];
        if (ui.accountOpen && activeTab === 'mcp') renderActiveTab();
      })
      .catch((ex) => {
        keysErr = ex.message;
        keysCache = [];
        if (ui.accountOpen && activeTab === 'mcp') renderActiveTab();
      });
  }

  function userDialog() {
    openAccountSheet('mcp');
  }

  /* ======================= NAVIGASI & AKSI ======================= */
  function jumpToPhase(id) {
    const el = document.getElementById('phase-' + id);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1200);
  }

  function openPhaseInKanban(id) {
    ui.phaseId = id;
    ui.view = 'kanban';
    ui.drawerTaskId = null;
    store.set('phaseId', id);
    store.set('view', 'kanban');
    syncUrlWithDrawer(null);
    render();
  }

  const adjustPhaseDates = safe(async (p, deltaStart, deltaEnd) => {
    const newStart = addDays(p.start, deltaStart);
    let newEnd = addDays(p.end, deltaEnd);
    if (newEnd < newStart) newEnd = newStart;
    await mutate('PATCH', `/api/phases/${p.id}`, {
      name: p.name, goal: p.goal, status: p.status,
      start: newStart, end: newEnd, cascade: ui.cascade,
    });
  });

  const deletePhaseDirect = safe(async (p) => {
    const count = tasksOf(p.id).length;
    const msg = count
      ? `Hapus "${p.name}" beserta ${count} item scope di dalamnya?`
      : `Hapus "${p.name}"?`;
    if (!confirm(msg)) return;
    await mutate('DELETE', `/api/phases/${p.id}`);
    toast(`${p.name} dihapus`);
  });

  /* ======================= SIDE-PEEK DETAIL SHEET & DEEP-LINK (/<tenant>/timeline, /<tenant>/kanban, /<tenant>/card/:id) ======================= */
  function currentTenantSlug() {
    return (S.tenant && S.tenant.slug) || ui.tenant || 'main';
  }

  function syncUrlWithDrawer(taskId, replace = false) {
    try {
      const slug = currentTenantSlug();
      let wantPath;
      if (taskId) {
        wantPath = `/${slug}/card/${taskId}`;
      } else if (ui.view === 'admin') {
        wantPath = '/admin';
      } else {
        wantPath = `/${slug}/${ui.view === 'kanban' ? 'kanban' : 'timeline'}`;
      }
      if (window.location.pathname === wantPath) return;
      if (replace) window.history.replaceState({ tenant: slug, view: ui.view, cardId: taskId || null }, '', wantPath);
      else window.history.pushState({ tenant: slug, view: ui.view, cardId: taskId || null }, '', wantPath);
    } catch (_) { /* abaikan jika history API dibatasi */ }
  }

  function scrollSelectedCardIntoView(taskId) {
    setTimeout(() => {
      const el = document.getElementById('card-' + taskId);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
      }
    }, 40);
  }

  function applyRouteCardIfNeeded() {
    const r = parseRouteFromPath();
    const isSuper = Boolean(S.me && S.me.isSuperAdmin);
    if (r.view === 'admin') {
      ui.view = isSuper ? 'admin' : 'timeline';
      store.set('view', ui.view);
    } else if (r.view && !ui.drawerTaskId) {
      ui.view = r.view;
      store.set('view', r.view);
    } else if (!r.tenant && !r.view && !r.cardId && !ui.pendingRouteTaskId) {
      // Halaman depan default setelah login: Admin ke Dashboard Admin, User biasa ke Timeline project-nya
      ui.view = isSuper ? 'admin' : 'timeline';
      store.set('view', ui.view);
    } else if (!isSuper && ui.view === 'admin') {
      ui.view = 'timeline';
      store.set('view', 'timeline');
    }
    const cid = ui.pendingRouteTaskId || r.cardId;
    if (!cid) {
      if (!ui.needLogin) syncUrlWithDrawer(null, true);
      return;
    }
    if (ui.needLogin || !Array.isArray(S.tasks)) return;
    ui.pendingRouteTaskId = null;
    const t = S.tasks.find((x) => x.id === cid);
    if (t) {
      ui.view = 'kanban';
      ui.phaseId = t.phaseId;
      store.set('view', 'kanban');
      store.set('phaseId', t.phaseId);
      ui.drawerTaskId = t.id;
      syncUrlWithDrawer(t.id, true);
      scrollSelectedCardIntoView(t.id);
    } else {
      ui.drawerTaskId = null;
      syncUrlWithDrawer(null, true);
      setTimeout(() => toast(`Card #${cid} tidak ditemukan di project ini`, true), 80);
    }
  }

  async function copyCardLink(t) {
    const slug = currentTenantSlug();
    const url = `${window.location.origin}/${slug}/card/${t.id}`;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        const ta = document.createElement('textarea');
        ta.value = url;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      toast(`Link card disalin: /${slug}/card/${t.id}`);
    } catch (_) {
      toast(`URL: ${url}`);
    }
  }

  function openTaskDrawer(t, pushUrl = true) {
    if (activeDrawerEditor && ui.drawerTaskId !== t.id) {
      activeDrawerEditor.flushSave(false).catch(() => {});
      activeDrawerEditor = null;
    }
    if (ui.drawerTaskId !== t.id) {
      ui.addingBlocker = false;
      ui.addingLink = false;
    }
    const needSwitchToKanban = ui.view !== 'kanban' || ui.phaseId !== t.phaseId;
    ui.view = 'kanban';
    ui.phaseId = t.phaseId;
    store.set('view', 'kanban');
    store.set('phaseId', t.phaseId);
    ui.drawerTaskId = t.id;
    syncUrlWithDrawer(t.id, !pushUrl);
    if (needSwitchToKanban) {
      render();
    } else {
      document.querySelectorAll('.tcard.is-selected').forEach((el) => {
        el.classList.remove('is-selected');
        const tag = el.querySelector('.tcard-active-tag');
        if (tag) tag.remove();
      });
      const cardEl = document.getElementById('card-' + t.id);
      if (cardEl) {
        cardEl.classList.add('is-selected');
        if (!cardEl.querySelector('.tcard-active-tag')) {
          cardEl.prepend(h('div', { class: 'tcard-active-tag' }, `Dibuka · #${t.id}`));
        }
      }
      renderDrawer();
    }
    scrollSelectedCardIntoView(t.id);
  }

  function closeTaskDrawer(pushUrl = true) {
    if (activeDrawerEditor) {
      activeDrawerEditor.flushSave(false).catch(() => {});
      activeDrawerEditor = null;
    }
    ui.drawerTaskId = null;
    ui.addingBlocker = false;
    ui.addingLink = false;
    ui.returnToInbox = false;
    document.querySelectorAll('.tcard.is-selected').forEach((el) => {
      el.classList.remove('is-selected');
      const tag = el.querySelector('.tcard-active-tag');
      if (tag) tag.remove();
    });
    if (pushUrl !== false) syncUrlWithDrawer(null);
    renderDrawer();
  }

  function renderDrawer() {
    const drawer = $('#drawer');
    const backdrop = $('#drawer-backdrop');
    if (!drawer || !backdrop) return;

    if (!ui.drawerTaskId || ui.needLogin) {
      activeDrawerEditor = null;
      drawer.classList.remove('is-wide');
      drawer.hidden = true;
      backdrop.hidden = true;
      drawer.replaceChildren();
      return;
    }

    const t = S.tasks.find((x) => x.id === ui.drawerTaskId);
    if (!t) {
      activeDrawerEditor = null;
      ui.drawerTaskId = null;
      syncUrlWithDrawer(null, true);
      drawer.classList.remove('is-wide');
      drawer.hidden = true;
      backdrop.hidden = true;
      return;
    }

    drawer.classList.toggle('is-wide', !!ui.drawerWide);

    const ph = phaseById(t.phaseId);
    const cr = t.crId ? S.changes.find((c) => c.id === t.crId) : null;
    const links = [...(t.links || [])];
    const blockers = blockersOf(t);
    const comments = t.comments || [];
    const me = (S.me && S.me.user) || 'admin';
    let liveUpdatedAt = t.updatedAt;

    const patchField = safe(async (patch) => {
      await mutate('PATCH', `/api/tasks/${t.id}`, patch);
    });

    // Top bar ala Notion (Breadcrumb + Expand/Collapse Side Peek + Copy Link + Actions)
    const topBar = h('div', { class: 'drawer-top' },
      h('div', { class: 'drawer-top-left' },
        ui.returnToInbox && h('button', {
          type: 'button',
          class: 'btn xs',
          onclick: () => {
            ui.returnToInbox = false;
            closeTaskDrawer();
            openInbox(ui.inboxScope || 'project');
          },
        }, '← Inbox'),
        h('button', {
          type: 'button',
          class: 'btn xs ghost',
          title: ui.drawerWide ? 'Kembali ke tampilan Side Peek' : 'Perluas halaman detail ala Notion',
          onclick: () => {
            ui.drawerWide = !ui.drawerWide;
            store.set('drawerWide', ui.drawerWide ? '1' : '0');
            drawer.classList.toggle('is-wide', ui.drawerWide);
            renderDrawer();
          },
        }, ui.drawerWide ? '⤡ Ringkas' : '⤢ Perluas'),
        h('span', { class: 'nt-crumb-sep' }, '|'),
        h('span', { style: { fontWeight: '600', color: 'var(--text-sec)' } }, ph ? ph.name : 'Phase'),
        h('span', {}, '/'),
        h('button', {
          type: 'button',
          class: 'card-id-pill',
          title: 'Klik untuk salin link card (/card/' + t.id + ')',
          onclick: () => copyCardLink(t),
        }, `#${t.id}`),
        t.origin === 'change' && badge('CR', 'cr')),
      h('div', { class: 'drawer-top-actions' },
        h('button', {
          type: 'button', class: 'btn xs ghost',
          title: 'Salin link card',
          onclick: () => copyCardLink(t),
        }, 'Copy Link'),
        h('button', {
          type: 'button', class: 'btn xs ghost',
          title: 'Refresh data',
          onclick: () => refreshState(true),
        }, 'Refresh'),
        h('button', {
          type: 'button', class: 'btn xs danger',
          onclick: safe(async () => {
            if (!confirm(`Hapus "${t.title}"?`)) return;
            activeDrawerEditor = null;
            await mutate('DELETE', `/api/tasks/${t.id}`);
            closeTaskDrawer();
          }),
        }, 'Hapus'),
        h('button', { type: 'button', class: 'btn xs', onclick: () => closeTaskDrawer() }, 'Tutup')));

    // Notion Page Title (auto-grow textarea)
    const titleIn = h('textarea', {
      class: 'nt-title',
      rows: 1,
      maxlength: 200,
      placeholder: 'Judul Ticket tanpa nama…',
      oninput: () => {
        titleIn.style.height = 'auto';
        titleIn.style.height = titleIn.scrollHeight + 'px';
      },
      onblur: () => {
        const val = titleIn.value.replace(/\s+/g, ' ').trim();
        if (val && val !== t.title) patchField({ title: val, expectedUpdatedAt: liveUpdatedAt });
        else if (!val) titleIn.value = t.title;
      },
      onkeydown: (e) => {
        if (e.key === 'Enter') { e.preventDefault(); titleIn.blur(); }
      },
    }, t.title);
    requestAnimationFrame(() => {
      titleIn.style.height = 'auto';
      titleIn.style.height = titleIn.scrollHeight + 'px';
    });

    // Notion Properties Table (clean 2-column metadata)
    const curAssignees = assigneesOf(t);
    const allUsers = Array.from(new Set([...envUsers(), ...curAssignees]));
    const isDueOrOver = t.due && t.status !== 'done' && t.due <= todayStr();
    const curCol = colById(t.status);

    const picPills = h('div', { class: 'pic-pills-wrap' },
      allUsers.map((u) => {
        const isSelected = curAssignees.includes(u);
        return h('button', {
          type: 'button',
          class: 'pic-pill' + (isSelected ? ' is-active' : ''),
          title: isSelected ? `Klik untuk mencabut ${u}` : `Klik untuk menugaskan ${u}`,
          onclick: () => {
            const next = isSelected
              ? curAssignees.filter((x) => x !== u)
              : [...curAssignees, u];
            patchField({ assignees: next, assignee: next.join(', ') });
          },
        },
        h('span', { class: 'pic-avatar' }, initials(u)),
        h('span', { class: 'pic-name' }, u),
        isSelected && h('span', { class: 'pic-chk' }, '✓'));
      }));

    // Link Doksli inline di properties
    const lTitleIn = h('input', { name: 'ltitle', placeholder: 'Label (Figma / API Spec / PRD)', maxlength: 120 });
    const lUrlIn = h('input', { name: 'lurl', placeholder: 'https://...', maxlength: 1000 });
    const addLinkForm = h('form', {
      class: 'link-add-row nt-link-form',
      onsubmit: safe(async (e) => {
        e.preventDefault();
        let url = lUrlIn.value.trim();
        if (!url) return;
        if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
        links.push({ id: String(Date.now()), title: lTitleIn.value.trim() || url, url });
        ui.addingLink = false;
        await patchField({ links });
      }),
    }, lTitleIn, lUrlIn,
    h('button', { type: 'submit', class: 'btn xs primary' }, 'Simpan'),
    h('button', { type: 'button', class: 'btn xs ghost', onclick: () => { ui.addingLink = false; renderDrawer(); } }, 'Batal'));
    if (ui.addingLink) requestAnimationFrame(() => lTitleIn.focus());

    const propRow = (icon, key, valEl) => h('div', { class: 'nt-prop-row' },
      h('div', { class: 'nt-prop-key' },
        h('span', { class: 'nt-prop-ic', 'aria-hidden': 'true' }, icon),
        h('span', {}, key)),
      h('div', { class: 'nt-prop-val' }, valEl));

    const propsTable = h('div', { class: 'nt-props' },
      propRow('◉', 'Status',
        h('select', {
          class: 'nt-select scope-status-sel' + (curCol && curCol.color ? ' col-clr-' + curCol.color : ''),
          onchange: (e) => patchField({ status: e.target.value }),
        }, boardCols().map((c) => h('option', { value: c.id, selected: c.id === t.status }, c.label)))),
      propRow('⚑', 'Prioritas',
        h('select', {
          class: 'nt-select nt-prio-' + t.priority,
          onchange: (e) => patchField({ priority: e.target.value }),
        }, PRIO_OPTIONS.map(([v, l]) => h('option', { value: v, selected: v === t.priority }, l)))),
      propRow('◫', 'Phase',
        h('select', {
          class: 'nt-select',
          onchange: (e) => patchField({ phaseId: e.target.value }),
        }, phases().map((p) => h('option', { value: p.id, selected: p.id === t.phaseId }, p.name + (p.locked ? ' (Locked)' : ''))))),
      propRow('◷', 'Deadline',
        h('div', { class: 'nt-date-wrap' },
          h('input', {
            type: 'date',
            value: t.due || '',
            class: 'nt-date' + (isDueOrOver ? ' due-over-input' : ''),
            onchange: (e) => patchField({ due: e.target.value }),
          }),
          isDueOrOver && badge('Lewat / Hari H', 'over'))),
      propRow('◎', 'PIC', picPills),
      propRow('↗', 'Link Doksli',
        h('div', { class: 'nt-links-val' },
          h('div', { class: 'links-list' },
            links.map((l, idx) => h('div', { class: 'link-card' },
              h('a', { href: l.url, target: '_blank', rel: 'noopener noreferrer' }, `${l.title} ↗`),
              h('button', {
                type: 'button', title: 'Hapus link',
                onclick: () => { links.splice(idx, 1); patchField({ links }); },
              }, '×'))),
            !ui.addingLink && h('button', {
              type: 'button',
              class: 'nt-inline-add',
              onclick: () => { ui.addingLink = true; renderDrawer(); },
            }, '+ Tambah link')),
          ui.addingLink && addLinkForm)),
      !blockers.length && !ui.addingBlocker && propRow('⚠', 'Blocker',
        h('button', {
          type: 'button',
          class: 'nt-inline-add is-danger',
          onclick: () => { ui.addingBlocker = true; renderDrawer(); },
        }, '+ Laporkan blocker')));

    // Blocker Callout (hanya muncul jika ada blocker aktif atau sedang menambah)
    let blockerSec = null;
    if (blockers.length || ui.addingBlocker) {
      const bIn = h('input', {
        placeholder: 'Tulis kendala / blocker baru… (tekan Enter)',
        maxlength: 500,
      });
      if (ui.addingBlocker) requestAnimationFrame(() => bIn.focus());
      const addBlockerForm = h('form', {
        class: 'comment-form',
        onsubmit: safe(async (e) => {
          e.preventDefault();
          const text = bIn.value.trim();
          if (!text) return;
          ui.addingBlocker = false;
          await mutate('POST', `/api/tasks/${t.id}/blockers`, { text });
        }),
      },
      bIn,
      h('button', { type: 'submit', class: 'btn xs danger' }, 'Simpan'),
      h('button', {
        type: 'button', class: 'btn xs ghost',
        onclick: () => { ui.addingBlocker = false; renderDrawer(); },
      }, 'Batal'));

      blockerSec = h('div', { class: 'ws-section blocker-sec' },
        h('div', { class: 'ws-head' },
          h('span', { style: { color: 'var(--bad)' } }, `⚠ BLOCKER / KENDALA (${blockers.length})`),
          !ui.addingBlocker && h('button', {
            type: 'button', class: 'btn xs danger',
            onclick: () => { ui.addingBlocker = true; renderDrawer(); },
          }, '+ Tambah Blocker')),
        blockers.length > 0 && h('ul', { class: 'blocker-list' },
          blockers.map((b) => h('li', { class: 'blocker-item' },
            h('div', { class: 'blocker-item-main' },
              h('span', {}, b.text),
              b.by && h('span', { class: 'blocker-item-by' }, `· ${b.by}`),
              b.via === 'mcp' && ' ',
              mcpBadge(b.via, b.agent)),
            h('button', {
              type: 'button', class: 'btn xs',
              title: 'Tandai blocker ini selesai',
              onclick: safe(async () => {
                await mutate('DELETE', `/api/tasks/${t.id}/blockers/${b.id}`);
              }),
            }, 'Selesai ✓')))),
        ui.addingBlocker && addBlockerForm);
    }

    // Notion Rich Document Editor (silent auto-save tanpa merusak posisi kursor)
    const NE = window.NotionEditor;
    let docSection;
    if (NE && typeof NE.createNotionEditor === 'function') {
      activeDrawerEditor = NE.createNotionEditor({
        value: t.desc || '',
        tenantSlug: currentTenantSlug(),
        onToast: (msg, isErr) => toast(msg, isErr),
        onSave: async (html) => {
          const nextState = await api('PATCH', `/api/tasks/${t.id}`, {
            desc: html,
            expectedUpdatedAt: liveUpdatedAt,
          });
          S = nextState;
          syncTenantFromState(S);
          if (S.log && S.log[0]) ui.lastSeenLogTs = S.log[0].ts;
          const fresh = S.tasks.find((x) => x.id === t.id);
          if (fresh) {
            liveUpdatedAt = fresh.updatedAt;
            const cardEl = document.getElementById('card-' + t.id);
            if (cardEl) cardEl.dataset.q = taskText(fresh);
          }
        },
      });
      docSection = h('div', { class: 'nt-doc-sec' }, activeDrawerEditor.el);
    } else {
      activeDrawerEditor = null;
      const descIn = h('textarea', {
        rows: 5,
        maxlength: 40000,
        placeholder: 'Tulis deskripsi atau spesifikasi…',
        onblur: () => {
          if (descIn.value !== (t.desc || '')) patchField({ desc: descIn.value, expectedUpdatedAt: liveUpdatedAt });
        },
      }, t.desc || '');
      docSection = h('div', { class: 'nt-doc-sec' }, descIn);
    }

    // Komentar Tim (mendukung paste / upload gambar & lampiran)
    const pendingAtts = [];
    const pendingBar = h('div', { class: 'cmt-pending-bar', hidden: true });
    function renderPendingAtts() {
      if (!pendingAtts.length) {
        pendingBar.hidden = true;
        pendingBar.replaceChildren();
        return;
      }
      pendingBar.hidden = false;
      pendingBar.replaceChildren(
        ...pendingAtts.map((att, idx) => h('div', { class: 'cmt-pending-chip' },
          att.isImage
            ? h('img', { src: att.url, alt: att.name, class: 'cmt-pending-thumb' })
            : h('span', { class: 'cmt-pending-ic' }, '📎'),
          h('span', { class: 'cmt-pending-name' }, att.name),
          h('button', {
            type: 'button',
            title: 'Hapus lampiran dari draft & storage',
            onclick: () => {
              const removed = pendingAtts.splice(idx, 1)[0];
              renderPendingAtts();
              if (removed && removed.url && removed.url.startsWith('/api/files/')) {
                fetch(removed.url, { method: 'DELETE' }).catch(() => {});
              }
            },
          }, '×'))),
      );
    }

    async function handleCommentFiles(fileList) {
      if (!NE || !fileList || !fileList.length) return;
      for (const f of Array.from(fileList)) {
        if (pendingAtts.length >= 6) {
          toast('Maksimal 6 lampiran per komentar', true);
          break;
        }
        try {
          const uploaded = await NE.uploadFileToBoard(f, {
            tenantSlug: currentTenantSlug(),
            onToast: (msg, isErr) => toast(msg, isErr),
          });
          pendingAtts.push({
            id: uploaded.id,
            url: uploaded.url,
            name: uploaded.name,
            mime: uploaded.mime,
            size: uploaded.size,
            isImage: !!uploaded.isImage,
          });
          renderPendingAtts();
        } catch (ex) {
          toast(ex.message, true);
        }
      }
    }

    const cmtFileIn = h('input', {
      type: 'file',
      multiple: true,
      accept: 'image/png,image/jpeg,image/webp,image/gif,.pdf,.txt,.csv,.json,.zip,.doc,.docx,.xls,.xlsx,.ppt,.pptx',
      hidden: true,
      onchange: () => {
        if (cmtFileIn.files && cmtFileIn.files.length) handleCommentFiles(cmtFileIn.files);
        cmtFileIn.value = '';
      },
    });

    // @Mention autocomplete (@all + semua anggota project ini + Super Admin / Administrator)
    const mentionList = [
      { username: 'all', role: 'all', sub: 'Semua anggota project' },
      ...mentionableDirectory(),
    ];
    const mentionMenu = h('div', { class: 'mention-menu', hidden: true });
    let mentionOpen = false;
    let mentionQuery = '';
    let mentionStart = -1;
    let mentionIdx = 0;

    function filteredMentions() {
      const q = mentionQuery.trim().toLowerCase();
      if (!q) return mentionList;
      return mentionList.filter((u) =>
        u.username.toLowerCase().includes(q) ||
        (u.role === 'all' && ('semua'.includes(q) || 'everyone'.includes(q) || 'tim'.includes(q))) ||
        (u.role === 'superadmin' && ('admin'.includes(q) || 'superadmin'.includes(q) || 'administrator'.includes(q))),
      );
    }

    function closeMention() {
      mentionOpen = false;
      mentionQuery = '';
      mentionStart = -1;
      mentionMenu.hidden = true;
    }

    function insertMention(username) {
      const val = commentIn.value;
      const curPos = commentIn.selectionStart != null ? commentIn.selectionStart : val.length;
      const start = mentionStart >= 0 ? mentionStart : curPos;
      const before = val.slice(0, start);
      const after = val.slice(curPos);
      const inserted = `@${username} `;
      commentIn.value = before + inserted + after;
      const nextPos = before.length + inserted.length;
      commentIn.focus();
      commentIn.setSelectionRange(nextPos, nextPos);
      closeMention();
    }

    function renderMentionMenu() {
      const list = filteredMentions();
      if (!list.length) {
        mentionMenu.replaceChildren(h('div', { class: 'mention-empty' }, 'Anggota tidak ditemukan'));
        return;
      }
      if (mentionIdx >= list.length) mentionIdx = 0;
      mentionMenu.replaceChildren(
        h('div', { class: 'mention-head' }, 'Tag anggota project / Admin'),
        ...list.map((u, idx) => h('button', {
          type: 'button',
          class: 'mention-item' + (idx === mentionIdx ? ' is-active' : ''),
          onmousedown: (e) => {
            e.preventDefault();
            insertMention(u.username);
          },
        },
        h('span', { class: 'comment-avatar ' + (u.role === 'all' ? 'tone-amber' : avatarTone(u.username)) }, u.role === 'all' ? '👥' : initials(u.username)),
        h('span', { class: 'mention-uname' },
          `@${u.username}`,
          u.sub && h('small', { class: 'mention-sub' }, ` · ${u.sub}`)),
        u.role === 'all' && h('span', { class: 'mention-role-tag is-all' }, 'Semua'),
        u.role === 'superadmin' && h('span', { class: 'mention-role-tag' }, 'Admin'))),
      );
    }

    function checkMentionTrigger() {
      const pos = commentIn.selectionStart != null ? commentIn.selectionStart : commentIn.value.length;
      const before = commentIn.value.slice(0, pos);
      const m = before.match(/(?:^|[\s(])@([a-zA-Z0-9._-]{0,40})$/);
      if (m) {
        mentionQuery = m[1];
        mentionStart = pos - m[1].length - 1;
        mentionOpen = true;
        mentionIdx = 0;
        renderMentionMenu();
        mentionMenu.hidden = false;
      } else if (mentionOpen) {
        closeMention();
      }
    }

    const commentIn = h('input', {
      placeholder: `Tulis komentar… (ketik @ untuk tag · Ctrl+V screenshot)`,
      maxlength: 1000,
      oninput: () => checkMentionTrigger(),
      onclick: () => checkMentionTrigger(),
      onblur: () => setTimeout(() => closeMention(), 140),
      onkeydown: (e) => {
        if (!mentionOpen) return;
        const list = filteredMentions();
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          mentionIdx = (mentionIdx + 1) % Math.max(1, list.length);
          renderMentionMenu();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          mentionIdx = (mentionIdx - 1 + Math.max(1, list.length)) % Math.max(1, list.length);
          renderMentionMenu();
        } else if ((e.key === 'Enter' || e.key === 'Tab') && list.length) {
          e.preventDefault();
          insertMention(list[mentionIdx].username);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeMention();
        }
      },
      onpaste: (e) => {
        const dt = e.clipboardData;
        if (!dt) return;
        const files = [];
        if (dt.items) {
          for (const it of dt.items) {
            if (it.kind === 'file') {
              const f = it.getAsFile();
              if (f) files.push(f);
            }
          }
        }
        if (files.length) {
          e.preventDefault();
          handleCommentFiles(files);
        }
      },
    });
    if (ui.drawerRefocusComment) {
      ui.drawerRefocusComment = false;
      requestAnimationFrame(() => commentIn.focus());
    }

    const commentForm = h('form', {
      class: 'cmt-composer',
      onsubmit: safe(async (e) => {
        e.preventDefault();
        closeMention();
        const text = commentIn.value.trim();
        if (!text && !pendingAtts.length) return;
        ui.drawerRefocusComment = true;
        await mutate('POST', `/api/tasks/${t.id}/comments`, {
          text,
          attachments: pendingAtts.slice(),
        });
      }),
    },
    mentionMenu,
    pendingBar,
    h('div', { class: 'comment-form' },
      h('button', {
        type: 'button',
        class: 'btn xs ghost cmt-att-btn',
        title: 'Lampirkan gambar (otomatis kompres) atau file',
        onclick: () => cmtFileIn.click(),
      }, '📎'),
      h('button', {
        type: 'button',
        class: 'btn xs ghost cmt-at-btn',
        title: 'Tag anggota project atau Admin (@mention)',
        onmousedown: (e) => e.preventDefault(),
        onclick: () => {
          const pos = commentIn.selectionStart != null ? commentIn.selectionStart : commentIn.value.length;
          const before = commentIn.value.slice(0, pos);
          const needSpace = before.length > 0 && !/[\s(]$/.test(before);
          const ins = (needSpace ? ' ' : '') + '@';
          commentIn.value = before + ins + commentIn.value.slice(pos);
          const nextPos = pos + ins.length;
          commentIn.focus();
          commentIn.setSelectionRange(nextPos, nextPos);
          checkMentionTrigger();
        },
      }, '@'),
      commentIn,
      h('button', { type: 'submit', class: 'btn xs primary' }, 'Kirim')),
    cmtFileIn);

    const renderCommentAtts = (c) => {
      const atts = c && c.attachments;
      if (!Array.isArray(atts) || !atts.length) return null;
      return h('div', { class: 'cmt-att-list' },
        atts.map((att) => h('div', { class: 'cmt-att-item' + (att.isImage ? ' is-img' : '') },
          att.isImage
            ? h('button', {
                type: 'button',
                class: 'cmt-att-img-btn',
                title: `${att.name} — klik untuk perbesar`,
                onclick: () => NE && NE.openLightbox(att.url, att.name),
              }, h('img', { src: att.url, alt: att.name, class: 'cmt-att-img', loading: 'lazy' }))
            : h('a', {
                href: att.url,
                target: '_blank',
                rel: 'noopener noreferrer',
                class: 'cmt-att-file',
              },
              h('span', {}, '📎'),
              h('span', { class: 'cmt-att-fname' }, att.name),
              att.size && NE && h('span', { class: 'muted' }, NE.formatBytes(att.size))),
          h('button', {
            type: 'button',
            class: 'cmt-att-del',
            title: 'Hapus lampiran ini dari komentar & storage',
            onclick: safe(async (e) => {
              e.stopPropagation();
              if (!confirm(`Hapus "${att.name}" dari komentar & storage?`)) return;
              await mutate('DELETE', `/api/tasks/${t.id}/comments/${c.id}/attachments/${att.id}`, {});
              toast('Lampiran dihapus dari komentar & storage');
            }),
          }, '×'))));
    };

    const commentSec = h('div', { class: 'nt-comments' },
      h('div', { class: 'nt-sec-head' },
        h('span', {}, `Komentar (${comments.length})`),
        h('span', { class: 'muted small' }, `Aktif sebagai ${me}`)),
      comments.length > 0
        ? h('ul', { class: 'comment-list' },
            comments.map((c) => h('li', { class: 'comment-item' },
              h('span', { class: 'comment-avatar ' + avatarTone(c.user), title: c.user }, initials(c.user)),
              h('div', { class: 'comment-main' },
                h('div', { class: 'comment-head' },
                  h('span', { class: 'comment-user' }, c.user),
                  mcpBadge(c.via, c.agent),
                  h('time', { class: 'comment-time' }, fmtTime(c.ts)),
                  h('button', {
                    type: 'button',
                    class: 'comment-del',
                    title: (c.attachments && c.attachments.length) ? 'Hapus komentar & lampirannya dari storage' : 'Hapus komentar',
                    onclick: safe(async () => {
                      await mutate('DELETE', `/api/tasks/${t.id}/comments/${c.id}`);
                    }),
                  }, '×')),
                c.text && h('div', { class: 'comment-text' }, renderLinkedText(c.text)),
                renderCommentAtts(c)))))
        : h('div', { class: 'muted small' }, 'Belum ada komentar. Bisa ketik atau langsung Ctrl+V screenshot.'),
      commentForm);

    const page = h('div', { class: 'nt-page' },
      h('div', { class: 'nt-head' },
        titleIn,
        (t.updatedVia === 'mcp' || t.createdVia === 'mcp') && h('div', { class: 'drawer-mcp-note' },
          mcpBadge('mcp', t.updatedVia === 'mcp' ? t.updatedAgent : t.createdAgent),
          h('span', {}, t.updatedVia === 'mcp'
            ? `Update terakhir oleh ${t.updatedBy || 'user'} (${fmtTime(t.updatedAt)})`
            : `Dibuat oleh ${t.createdBy || 'user'} (${fmtTime(t.createdAt)})`)),
        t.origin === 'change' && cr && h('p', { class: 'muted small', style: { marginTop: '6px' } },
          `Masuk lewat Change Request${cr.requestedBy ? ' dari ' + cr.requestedBy : ''}${cr.decisionNote ? ' — ' + cr.decisionNote : ''}.`)),
      propsTable,
      blockerSec,
      h('hr', { class: 'nt-divider' }),
      docSection,
      h('hr', { class: 'nt-divider' }),
      commentSec);

    const body = h('div', { class: 'drawer-body' }, page);
    drawer.replaceChildren(topBar, body);
    drawer.hidden = false;
    backdrop.hidden = false;
  }

  /* ======================= DIALOG FORM STANDAR ======================= */
  function openForm({ title, intro, fields, submit = 'Simpan', onSubmit, extraButtons = [], wide = false }) {
    const dlg = $('#dlg');
    const err = h('div', { class: 'form-err', role: 'alert', hidden: true });
    const inputs = {};
    const showErr = (m) => { err.textContent = m; err.hidden = false; };

    const rows = fields.map((f) => {
      if (f.type === 'custom') return f.render(inputs);
      const common = { name: f.name, id: 'f_' + f.name, required: f.required, placeholder: f.placeholder };
      let input;
      if (f.type === 'textarea') input = h('textarea', { ...common, rows: f.rows || 3, maxlength: f.maxlength }, f.value || '');
      else if (f.type === 'select') input = h('select', common, f.options.map(([v, l]) => h('option', { value: v, selected: v === f.value }, l)));
      else if (f.type === 'checkbox') input = h('input', { ...common, type: 'checkbox', checked: !!f.value });
      else input = h('input', { ...common, type: f.type || 'text', value: f.value ?? '', min: f.min, max: f.max, maxlength: f.maxlength, step: f.step });
      inputs[f.name] = input;
      if (f.type === 'checkbox') return h('label', { class: 'field check' }, input, h('span', {}, f.label));
      return h('label', { class: 'field' }, h('span', {}, f.label), input, f.hint && h('small', {}, f.hint));
    });

    const values = () => Object.fromEntries(fields.filter((f) => f.type !== 'custom').map((f) => {
      const el = inputs[f.name];
      if (f.type === 'checkbox') return [f.name, el.checked];
      if (f.type === 'number') return [f.name, el.value === '' ? 0 : Number(el.value)];
      return [f.name, el.value];
    }));

    const submitBtn = h('button', { class: 'btn primary', type: 'submit' }, submit);
    const extras = extraButtons.map((b) => h('button', {
      type: 'button', class: 'btn ' + (b.danger ? 'danger spacer' : ''),
      onclick: async () => {
        err.hidden = true;
        try { if (await b.onClick()) dlg.close(); } catch (e) { showErr(e.message); }
      },
    }, b.label));

    const form = h('form', {
      class: 'form',
      onsubmit: async (e) => {
        e.preventDefault();
        err.hidden = true;
        submitBtn.disabled = true;
        try { await onSubmit(values()); dlg.close(); } catch (ex) { showErr(ex.message); } finally { submitBtn.disabled = false; }
      },
    }, rows, err, h('div', { class: 'actions-row' }, extras, h('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, 'Batal'), submitBtn));

    dlg.replaceChildren(h('div', { class: 'dlg-in' + (wide ? ' wide' : '') }, h('h2', {}, title), intro && h('p', { class: 'intro' }, intro), form));
    dlg.showModal();
    setTimeout(() => { const f = form.querySelector('input:not([type=checkbox]),textarea,select'); if (f) f.focus(); }, 0);
  }

  function infoDialog(title, content) {
    const dlg = $('#dlg');
    dlg.replaceChildren(h('div', { class: 'dlg-in wide' }, h('h2', {}, title), content, h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: () => dlg.close() }, 'Tutup'))));
    dlg.showModal();
  }

  function resetDialog() {
    const me = (S.me && S.me.user) || '';
    const isSuper = Boolean((S.me && S.me.isSuperAdmin) || me === 'admin');
    if (!isSuper) {
      return toast('Akses ditolak: Hanya Super Admin yang dapat melakukan Clear DB', true);
    }
    const dlg = $('#dlg');
    const tName = (S.tenant && S.tenant.name) || 'Project ini';
    const doReset = safe(async (mode, msg) => {
      closeTaskDrawer();
      await mutate('POST', '/api/reset', { mode });
      dlg.close();
      toast(msg);
    });

    const confirmAction = (mode, actionTitle, warningMsg, btnLabel) => {
      dlg.replaceChildren(
        h('div', { class: 'dlg-in' },
          h('h2', { style: { color: 'var(--bad)', display: 'flex', alignItems: 'center', gap: '8px' } },
            '⚠️ Konfirmasi: ' + actionTitle),
          h('p', { class: 'intro', style: { color: 'var(--text)' } },
            `Target Project: ${tName}. Tindakan ini memerlukan konfirmasi keamanan Super Admin.`),
          h('div', { class: 'form-err', style: { margin: '14px 0', lineHeight: '1.5' } },
            h('strong', {}, warningMsg),
            h('div', { class: 'small', style: { marginTop: '4px' } }, 'Project/Tenant lain tidak akan terpengaruh.')),
          h('div', { class: 'actions' },
            h('button', { type: 'button', class: 'btn', onclick: () => resetDialog() }, 'Batal'),
            h('button', {
              type: 'button',
              class: 'btn danger',
              onclick: () => doReset(mode, actionTitle + ' berhasil'),
            }, btnLabel))));
    };

    dlg.replaceChildren(
      h('div', { class: 'dlg-in' },
        h('h2', {}, `Clear Database · ${tName}`),
        h('p', { class: 'intro' }, `Pilih mode pembersihan untuk project "${tName}". Project/Tenant lain tetap aman.`),
        h('div', { class: 'reset-cards' },
          h('div', { class: 'reset-card' },
            h('div', {},
              h('h4', {}, 'Kosongkan Semua (0 Phase)'),
              h('p', {}, 'Hapus seluruh phase, task, change request, dan riwayat di project ini.')),
            h('button', {
              class: 'btn danger small',
              onclick: () => confirmAction('empty', 'Kosongkan Project', `PERINGATAN: Seluruh phase, ticket/card, komentar, dan riwayat pada "${tName}" akan dihapus total (0 item)!`, 'Ya, Kosongkan Project Ini'),
            }, 'Kosongkan…')),
          h('div', { class: 'reset-card' },
            h('div', {},
              h('h4', {}, 'Reset ke Awal (Phase 1)'),
              h('p', {}, 'Hapus data lama di project ini dan buat Phase 1 baru mulai hari ini.')),
            h('button', {
              class: 'btn primary small',
              onclick: () => confirmAction('seed', 'Reset ke Phase 1', `Data lama pada "${tName}" akan digantikan dengan template default Phase 1.`, 'Ya, Reset ke Phase 1'),
            }, 'Reset Phase 1…'))),
        h('div', { class: 'actions' },
          h('button', { class: 'btn', onclick: () => dlg.close() }, 'Batal'))));
    dlg.showModal();
  }

  /* ======================= HALAMAN ADMIN: CRUD PROJECT & USER (TABLE + SEARCH + PAGINATION) ======================= */
  const ADMIN_PAGE_SIZE = 8;
  ui.projQ = '';
  ui.projPage = 1;
  ui.userQ = '';
  ui.userPage = 1;

  let adminLoading = false;
  async function loadAdminOverview() {
    if (adminLoading) return;
    adminLoading = true;
    try {
      ui.adminOverview = await api('GET', '/api/admin/overview');
      if (ui.view === 'admin') render();
    } catch (e) {
      toast(e.message, true);
    } finally {
      adminLoading = false;
    }
  }

  function applyAdminResp(res, msg) {
    ui.adminOverview = res.overview;
    S = res.state;
    syncTenantFromState(S);
    syncUrlWithDrawer(ui.drawerTaskId, true);
    render();
    if (msg) toast(msg);
  }

  function multiSelectDropdown({ placeholder = 'Pilih…', searchPlaceholder = 'Cari…', items = [], selectedSet = new Set(), emptyText = 'Tidak ada data.' }) {
    let isOpen = false;
    let q = '';

    const triggerText = h('span', { class: 'ms-trigger-text' });
    const caret = h('span', { class: 'ms-caret' }, '▾');
    const triggerBtn = h('button', {
      type: 'button',
      class: 'ms-trigger',
      onclick: () => {
        isOpen = !isOpen;
        menu.hidden = !isOpen;
        caret.textContent = isOpen ? '▴' : '▾';
        if (isOpen) setTimeout(() => searchIn.focus(), 0);
      },
    }, triggerText, caret);

    const searchIn = h('input', {
      type: 'search',
      placeholder: searchPlaceholder,
      oninput: (e) => {
        q = e.target.value.trim().toLowerCase();
        renderList();
      },
    });

    const clearBtn = h('button', {
      type: 'button',
      class: 'btn xs ghost',
      onclick: () => {
        selectedSet.clear();
        updateTrigger();
        renderList();
      },
    }, 'Kosongkan');

    const listWrap = h('div', { class: 'ms-list' });
    const menu = h('div', { class: 'ms-menu', hidden: true },
      h('div', { class: 'ms-head' }, searchIn, clearBtn),
      listWrap);

    function updateTrigger() {
      const chosen = items.filter((it) => selectedSet.has(it.value)).map((it) => it.label);
      if (!chosen.length) {
        triggerText.textContent = placeholder;
        triggerBtn.classList.add('is-placeholder');
        clearBtn.hidden = true;
      } else {
        triggerText.textContent = `${chosen.length} dipilih: ${chosen.join(', ')}`;
        triggerBtn.classList.remove('is-placeholder');
        clearBtn.hidden = false;
      }
    }

    function renderList() {
      const filtered = items.filter((it) => !q || it.label.toLowerCase().includes(q) || it.value.toLowerCase().includes(q));
      if (!filtered.length) {
        listWrap.replaceChildren(h('div', { class: 'ms-empty' }, emptyText));
        return;
      }
      listWrap.replaceChildren(
        ...filtered.map((it) => {
          const checked = selectedSet.has(it.value);
          const cb = h('input', {
            type: 'checkbox',
            checked,
            onchange: (e) => {
              if (e.target.checked) selectedSet.add(it.value);
              else selectedSet.delete(it.value);
              updateTrigger();
            },
          });
          return h('label', { class: 'ms-item' }, cb, h('span', {}, it.label));
        }),
      );
    }

    updateTrigger();
    renderList();
    return h('div', { class: 'ms-dropdown' }, triggerBtn, menu);
  }

  function projectCrudDialog(proj = null) {
    const dlg = $('#dlg');
    const overview = ui.adminOverview || { tenants: S.tenants || [], users: [] };
    const isEdit = Boolean(proj);
    const regularUsers = (overview.users || []).filter((u) => !u.isEnvSuperAdmin && u.role !== 'superadmin');

    const nameIn = h('input', {
      value: proj ? proj.name : '',
      placeholder: 'Nama project',
      required: true,
      maxlength: 80,
    });
    const descIn = h('textarea', {
      rows: 3,
      maxlength: 2000,
      placeholder: 'Deskripsi singkat project (opsional)…',
    }, proj ? (proj.desc || '') : '');

    // Links state
    const links = Array.isArray(proj && proj.links) ? proj.links.map((l) => ({ ...l })) : [];
    const linksWrap = h('div', { class: 'links-list' });
    const lTitleIn = h('input', { name: 'ltitle', placeholder: 'Label (mis: PRD / Figma / Repo)', maxlength: 120 });
    const lUrlIn = h('input', { name: 'lurl', placeholder: 'https://…', maxlength: 1000 });

    const renderLinks = () => {
      linksWrap.replaceChildren(
        ...links.map((l, idx) => h('div', { class: 'link-card' },
          h('a', { href: l.url, target: '_blank', rel: 'noopener noreferrer' }, `${l.title} ↗`),
          h('button', {
            type: 'button',
            title: 'Hapus link',
            onclick: () => { links.splice(idx, 1); renderLinks(); },
          }, '×'))),
      );
    };
    renderLinks();

    const addLinkRow = h('div', { class: 'link-add-row' },
      lTitleIn,
      lUrlIn,
      h('button', {
        type: 'button',
        class: 'btn xs',
        onclick: () => {
          let url = lUrlIn.value.trim();
          if (!url) return;
          if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
          links.push({ id: String(Date.now()), title: lTitleIn.value.trim() || url, url });
          lTitleIn.value = '';
          lUrlIn.value = '';
          renderLinks();
        },
      }, '+ Link'));

    // Default kosong saat tambah project baru; saat edit mengikuti anggota project saat ini
    const selectedMembers = new Set(
      isEdit
        ? (proj.members || []).filter((m) => regularUsers.some((u) => u.username === m))
        : [],
    );
    const memberDropdown = multiSelectDropdown({
      placeholder: 'Pilih user untuk project ini…',
      searchPlaceholder: 'Cari user…',
      items: regularUsers.map((u) => ({ value: u.username, label: u.username })),
      selectedSet: selectedMembers,
      emptyText: 'Tidak ada user ditemukan.',
    });

    const TEAMS_EVENT_OPTS = [
      ['blocker', 'Blocker', 'Blocker baru & selesai'],
      ['comment', 'Komentar', 'Diskusi / komentar di card'],
      ['cr', 'Change Request', 'CR diajukan atau diputuskan'],
      ['status', 'Pindah Kolom (Handoff)', 'Hanya saat masuk kolom yang dipilih di bawah'],
      ['task', 'Task / Ide Baru & Hapus', 'Buat / hapus card & ide Backlog'],
      ['phase', 'Timeline & Phase', 'Tanggal phase digeser, phase baru/hapus, atau scope dikunci'],
    ];
    const projCols = (proj && Array.isArray(proj.columns) && proj.columns.length)
      ? proj.columns
      : (isEdit && S.tenant && S.tenant.slug === proj.slug ? boardCols() : DEFAULT_COLUMNS);
    const silentDef = new Set(['backlog', 'todo', 'doing']);
    const existingTeams = (proj && proj.teamsWebhook) || {};
    const teamsEventsSet = new Set(
      Array.isArray(existingTeams.events) ? existingTeams.events : ['blocker', 'comment', 'cr', 'status'],
    );
    const hasCustomStatusCols = Array.isArray(existingTeams.statusColumns);
    const teamsStatusColsSet = new Set(
      hasCustomStatusCols
        ? existingTeams.statusColumns
        : projCols.filter((c) => !silentDef.has(c.id)).map((c) => c.id),
    );
    let statusColsTouched = hasCustomStatusCols;

    const teamsEnabledIn = h('input', {
      type: 'checkbox',
      checked: Boolean(existingTeams.enabled && existingTeams.url),
    });
    const teamsUrlIn = h('input', {
      type: 'url',
      value: existingTeams.url || '',
      placeholder: 'https://...powerplatform.com/... (URL dari Teams Workflows)',
      maxlength: 2000,
      oninput: () => {
        if (teamsUrlIn.value.trim() && !teamsEnabledIn.checked && !existingTeams.url) {
          teamsEnabledIn.checked = true;
        }
      },
    });
    const curDebounce = Number.isFinite(Number(existingTeams.debounceSec)) ? Number(existingTeams.debounceSec) : 10;
    const teamsDebounceIn = h('select', { class: 'teams-deb-sel', 'aria-label': 'Jeda anti-spam status' },
      [[0, '0 dtk (Langsung)'], [5, '5 detik'], [10, '10 detik (Disarankan)'], [20, '20 detik'], [30, '30 detik']]
        .map(([v, l]) => h('option', { value: String(v), selected: v === curDebounce }, l)));

    const teamsTestMsg = h('div', { class: 'small', hidden: true });
    const teamsTestBtn = isEdit ? h('button', {
      type: 'button',
      class: 'btn xs',
      onclick: async () => {
        const u = teamsUrlIn.value.trim();
        if (!u) {
          teamsTestMsg.textContent = 'Tempel URL Teams Workflows terlebih dahulu.';
          teamsTestMsg.className = 'small teams-test-err';
          teamsTestMsg.hidden = false;
          return;
        }
        teamsTestBtn.disabled = true;
        teamsTestMsg.textContent = 'Mengirim kartu tes ke Microsoft Teams…';
        teamsTestMsg.className = 'small muted';
        teamsTestMsg.hidden = false;
        try {
          const r = await api('POST', `/api/admin/tenants/${proj.slug}/test-teams`, {
            url: u,
            publicUrl: window.location.origin,
          });
          teamsTestMsg.textContent = '✓ ' + (r.message || 'Berhasil dikirim ke Teams!');
          teamsTestMsg.className = 'small teams-test-ok';
        } catch (ex) {
          teamsTestMsg.textContent = '✕ ' + ex.message;
          teamsTestMsg.className = 'small teams-test-err';
        } finally {
          teamsTestBtn.disabled = false;
        }
      },
    }, 'Test Kirim ke Teams') : null;

    const teamsColsSubBox = h('div', { class: 'teams-sub-box', hidden: !teamsEventsSet.has('status') },
      h('div', { class: 'teams-sub-head' },
        h('span', {}, 'Hanya notif saat card masuk kolom:'),
        h('div', { class: 'teams-deb-wrap' },
          h('span', { class: 'muted small' }, 'Debounce:'),
          teamsDebounceIn)),
      h('div', { class: 'teams-col-chips' },
        projCols.map((c) => {
          const cb = h('input', {
            type: 'checkbox',
            checked: teamsStatusColsSet.has(c.id),
            onchange: (e) => {
              statusColsTouched = true;
              if (e.target.checked) teamsStatusColsSet.add(c.id);
              else teamsStatusColsSet.delete(c.id);
            },
          });
          return h('label', { class: 'teams-col-chip' },
            cb,
            h('span', { class: 'col-mgr-dot col-clr-' + (c.color || 'neutral') }),
            h('span', {}, c.label));
        })),
      h('small', { class: 'muted' }, 'Semua notifikasi Teams otomatis di-debounce & digabung menjadi 1 ringkasan jika ada banyak perubahan beruntun (timeline/phase, detail task, maupun geser kolom) agar tidak menimpa chat penting tim.'));

    const teamsEventChecks = h('div', { class: 'teams-events-grid' },
      TEAMS_EVENT_OPTS.map(([evKey, evLbl, evHint]) => {
        const cb = h('input', {
          type: 'checkbox',
          checked: teamsEventsSet.has(evKey),
          onchange: (e) => {
            if (e.target.checked) teamsEventsSet.add(evKey);
            else teamsEventsSet.delete(evKey);
            if (evKey === 'status') teamsColsSubBox.hidden = !e.target.checked;
          },
        });
        return h('label', { class: 'teams-ev-item', title: evHint }, cb, h('span', {}, evLbl));
      }));

    const teamsSection = h('div', { class: 'teams-cfg-box' },
      h('div', { class: 'teams-cfg-head' },
        h('label', { class: 'field check', style: { margin: 0 } },
          teamsEnabledIn,
          h('span', { style: { fontWeight: '600' } }, 'Notifikasi Microsoft Teams (Workflows)')),
        teamsTestBtn),
      h('label', { class: 'field' },
        h('span', {}, 'Webhook URL'),
        teamsUrlIn,
        h('small', {}, 'Tempel URL dari Teams Workflows ("Send webhook alerts to a chat / channel").')),
      h('div', { class: 'field' },
        h('span', {}, 'Kirim notifikasi untuk event:'),
        teamsEventChecks),
      teamsColsSubBox,
      teamsTestMsg);

    const err = h('div', { class: 'form-err', hidden: true });
    const submitBtn = h('button', { type: 'submit', class: 'btn primary' }, isEdit ? 'Simpan' : 'Buat Project');

    const form = h('form', {
      class: 'form',
      onsubmit: async (e) => {
        e.preventDefault();
        err.hidden = true;
        // Jika ada input link yang belum ditekan "+ Link", ikutkan otomatis
        if (lUrlIn.value.trim()) {
          let url = lUrlIn.value.trim();
          if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
          links.push({ id: String(Date.now()), title: lTitleIn.value.trim() || url, url });
        }
        submitBtn.disabled = true;
        try {
          const payload = {
            name: nameIn.value.trim(),
            desc: descIn.value.trim(),
            links,
            members: Array.from(selectedMembers),
            teamsWebhook: {
              enabled: teamsEnabledIn.checked,
              url: teamsUrlIn.value.trim(),
              events: Array.from(teamsEventsSet),
              statusColumns: statusColsTouched ? Array.from(teamsStatusColsSet) : null,
              debounceSec: Number(teamsDebounceIn.value) || 0,
              publicUrl: window.location.origin,
            },
          };
          const res = isEdit
            ? await api('PATCH', `/api/admin/tenants/${proj.slug}`, payload)
            : await api('POST', '/api/admin/tenants', payload);
          dlg.close();
          applyAdminResp(res, isEdit ? 'Project diperbarui' : 'Project dibuat');
        } catch (ex) {
          err.textContent = ex.message;
          err.hidden = false;
        } finally {
          submitBtn.disabled = false;
        }
      },
    },
    h('label', { class: 'field' }, h('span', {}, 'Nama Project'), nameIn),
    h('label', { class: 'field' }, h('span', {}, 'Deskripsi'), descIn),
    h('div', { class: 'field' },
      h('span', {}, 'Link Dokumentasi'),
      linksWrap,
      addLinkRow),
    h('div', { class: 'field' },
      h('span', {}, 'Anggota Project'),
      memberDropdown),
    teamsSection,
    err,
    h('div', { class: 'actions-row' },
      h('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, 'Batal'),
      submitBtn));

    dlg.replaceChildren(
      h('div', { class: 'dlg-in wide' },
        h('h2', {}, isEdit ? `Edit Project · ${proj.name}` : 'Project Baru'),
        form));
    dlg.showModal();
    setTimeout(() => nameIn.focus(), 0);
  }

  function userCrudDialog(userObj = null) {
    const dlg = $('#dlg');
    const overview = ui.adminOverview || { tenants: [], users: [] };
    const isEdit = Boolean(userObj);

    const uNameIn = h('input', {
      value: isEdit ? userObj.username : '',
      placeholder: 'Username (huruf/angka)',
      required: true,
      maxlength: 60,
      readonly: isEdit,
    });
    const uPassIn = h('input', {
      type: 'password',
      placeholder: isEdit ? 'Kosongkan jika tidak diubah' : 'Password',
      required: !isEdit,
      maxlength: 100,
    });
    const uRoleIn = h('select', {},
      h('option', { value: 'user', selected: !isEdit || userObj.role !== 'superadmin' }, 'User'),
      h('option', { value: 'superadmin', selected: isEdit && userObj.role === 'superadmin' }, 'Admin'));

    const selectedProjects = new Set(
      isEdit ? (userObj.tenants || []) : [],
    );
    const projDropdown = multiSelectDropdown({
      placeholder: 'Pilih project…',
      searchPlaceholder: 'Cari project…',
      items: (overview.tenants || []).map((t) => ({ value: t.slug, label: t.name })),
      selectedSet: selectedProjects,
      emptyText: 'Tidak ada project ditemukan.',
    });
    const assignFieldWrap = h('div', { class: 'field' },
      h('span', {}, 'Akses Project'),
      projDropdown);

    const syncRoleVisibility = () => {
      assignFieldWrap.hidden = uRoleIn.value === 'superadmin';
    };
    uRoleIn.addEventListener('change', syncRoleVisibility);
    syncRoleVisibility();

    const err = h('div', { class: 'form-err', hidden: true });
    const submitBtn = h('button', { type: 'submit', class: 'btn primary' }, isEdit ? 'Simpan' : 'Tambah User');

    const form = h('form', {
      class: 'form',
      onsubmit: async (e) => {
        e.preventDefault();
        err.hidden = true;
        submitBtn.disabled = true;
        try {
          const res = await api('POST', '/api/admin/users', {
            username: uNameIn.value.trim(),
            password: uPassIn.value.trim(),
            role: uRoleIn.value,
            tenants: Array.from(selectedProjects),
          });
          dlg.close();
          applyAdminResp(res, isEdit ? 'User diperbarui' : 'User ditambahkan');
        } catch (ex) {
          err.textContent = ex.message;
          err.hidden = false;
        } finally {
          submitBtn.disabled = false;
        }
      },
    },
    h('label', { class: 'field' }, h('span', {}, 'Username'), uNameIn),
    h('label', { class: 'field' }, h('span', {}, isEdit ? 'Password Baru (Opsional)' : 'Password'), uPassIn),
    h('label', { class: 'field' }, h('span', {}, 'Role'), uRoleIn),
    assignFieldWrap,
    err,
    h('div', { class: 'actions-row' },
      h('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, 'Batal'),
      submitBtn));

    dlg.replaceChildren(
      h('div', { class: 'dlg-in' },
        h('h2', {}, isEdit ? `Edit User · ${userObj.username}` : 'User Baru'),
        form));
    dlg.showModal();
    setTimeout(() => (isEdit ? uPassIn : uNameIn).focus(), 0);
  }

  function adminDashboardView() {
    const me = (S.me && S.me.user) || 'admin';
    if (!ui.adminOverview) {
      loadAdminOverview();
      return h('div', { class: 'panel empty' }, 'Memuat…');
    }

    const overview = ui.adminOverview;

    // 1. KOLOM PROJECT (Search + Compact List + Pagination)
    const pq = (ui.projQ || '').trim().toLowerCase();
    const filteredProjects = overview.tenants.filter((t) =>
      !pq || t.name.toLowerCase().includes(pq) || t.slug.toLowerCase().includes(pq) || (t.desc && t.desc.toLowerCase().includes(pq)));
    const totalProjPages = Math.max(1, Math.ceil(filteredProjects.length / ADMIN_PAGE_SIZE));
    if (ui.projPage > totalProjPages) ui.projPage = totalProjPages;
    const projStart = (ui.projPage - 1) * ADMIN_PAGE_SIZE;
    const pagedProjects = filteredProjects.slice(projStart, projStart + ADMIN_PAGE_SIZE);

    const projSearchIn = h('input', {
      type: 'search',
      placeholder: 'Cari project…',
      value: ui.projQ,
      oninput: (e) => {
        ui.projQ = e.target.value;
        ui.projPage = 1;
        const pos = e.target.selectionStart;
        render();
        const el = document.getElementById('admin-proj-search');
        if (el) { el.focus(); el.setSelectionRange(pos, pos); }
      },
      id: 'admin-proj-search',
    });

    const projectRows = pagedProjects.length
      ? h('div', { class: 'data-list' },
          pagedProjects.map((t) => {
            const linksCount = (t.links || []).length;
            const metaParts = [
              `/${t.slug}`,
              `${t.members.length} anggota`,
              `${t.doneCount}/${t.tasksCount} task`,
            ];
            if (linksCount) metaParts.push(`${linksCount} link`);
            if (t.desc) metaParts.push(t.desc);

            return h('div', { class: 'data-row' },
              h('div', { class: 'data-main' },
                h('div', { class: 'data-title' },
                  h('span', {}, t.name),
                  t.teamsWebhook && t.teamsWebhook.enabled && t.teamsWebhook.url && badge('Teams', 'st-active')),
                h('div', { class: 'data-sub' }, metaParts.join(' · '))),
              h('div', { class: 'data-actions' },
                h('button', {
                  type: 'button', class: 'btn xs primary',
                  onclick: () => switchTenant(t.slug, true, 'timeline'),
                }, 'Buka'),
                h('button', {
                  type: 'button', class: 'btn xs',
                  onclick: () => projectCrudDialog(t),
                }, 'Edit'),
                overview.tenants.length > 1 && h('button', {
                  type: 'button', class: 'btn xs danger',
                  onclick: safe(async () => {
                    if (!confirm(`Hapus project "${t.name}"?`)) return;
                    const res = await api('DELETE', `/api/admin/tenants/${t.slug}`);
                    applyAdminResp(res, `Project "${t.name}" dihapus`);
                  }),
                }, 'Hapus')));
          }))
      : h('div', { class: 'empty', style: { padding: '20px 10px' } }, 'Project tidak ditemukan.');

    const projPager = filteredProjects.length > ADMIN_PAGE_SIZE && h('div', { class: 'pager' },
      h('span', {}, `${projStart + 1}–${Math.min(filteredProjects.length, projStart + ADMIN_PAGE_SIZE)} dari ${filteredProjects.length}`),
      h('div', { class: 'pager-btns' },
        h('button', {
          type: 'button', class: 'btn xs', disabled: ui.projPage <= 1,
          onclick: () => { ui.projPage--; render(); },
        }, '←'),
        h('span', {}, `${ui.projPage} / ${totalProjPages}`),
        h('button', {
          type: 'button', class: 'btn xs', disabled: ui.projPage >= totalProjPages,
          onclick: () => { ui.projPage++; render(); },
        }, '→')));

    // 2. KOLOM USER (Search + Compact List + Pagination + Modal CRUD)
    const uq = (ui.userQ || '').trim().toLowerCase();
    const filteredUsers = overview.users.filter((u) =>
      !uq || u.username.toLowerCase().includes(uq) || u.role.toLowerCase().includes(uq));
    const totalUserPages = Math.max(1, Math.ceil(filteredUsers.length / ADMIN_PAGE_SIZE));
    if (ui.userPage > totalUserPages) ui.userPage = totalUserPages;
    const userStart = (ui.userPage - 1) * ADMIN_PAGE_SIZE;
    const pagedUsers = filteredUsers.slice(userStart, userStart + ADMIN_PAGE_SIZE);

    const userSearchIn = h('input', {
      type: 'search',
      placeholder: 'Cari user…',
      value: ui.userQ,
      oninput: (e) => {
        ui.userQ = e.target.value;
        ui.userPage = 1;
        const pos = e.target.selectionStart;
        render();
        const el = document.getElementById('admin-user-search');
        if (el) { el.focus(); el.setSelectionRange(pos, pos); }
      },
      id: 'admin-user-search',
    });

    const userRows = pagedUsers.length
      ? h('div', { class: 'data-list' },
          pagedUsers.map((u) => {
            const isEnvRoot = Boolean(u.isEnvSuperAdmin);
            const isSuperUser = u.role === 'superadmin' || isEnvRoot;
            const subText = (isSuperUser
              ? 'Akses semua project'
              : `${u.tenants.length} project`) + (u.mcpKeysCount > 0 ? ` · ${u.mcpKeysCount} MCP key` : '');

            return h('div', { class: 'data-row' },
              h('div', { class: 'data-main' },
                h('div', { class: 'data-title' },
                  h('span', {}, u.username),
                  badge(isEnvRoot ? 'Super Admin' : (isSuperUser ? 'Admin' : 'User'), isSuperUser ? 'st-active' : '')),
                h('div', { class: 'data-sub' }, subText)),
              !isEnvRoot && h('div', { class: 'data-actions' },
                h('button', {
                  type: 'button', class: 'btn xs',
                  onclick: () => userCrudDialog(u),
                }, 'Edit'),
                u.username !== me && h('button', {
                  type: 'button', class: 'btn xs danger',
                  onclick: safe(async () => {
                    if (!confirm(`Hapus user "${u.username}"?`)) return;
                    const res = await api('DELETE', `/api/admin/users/${u.username}`);
                    applyAdminResp(res, `User "${u.username}" dihapus`);
                  }),
                }, 'Hapus')));
          }))
      : h('div', { class: 'empty', style: { padding: '20px 10px' } }, 'User tidak ditemukan.');

    const userPager = filteredUsers.length > ADMIN_PAGE_SIZE && h('div', { class: 'pager' },
      h('span', {}, `${userStart + 1}–${Math.min(filteredUsers.length, userStart + ADMIN_PAGE_SIZE)} dari ${filteredUsers.length}`),
      h('div', { class: 'pager-btns' },
        h('button', {
          type: 'button', class: 'btn xs', disabled: ui.userPage <= 1,
          onclick: () => { ui.userPage--; render(); },
        }, '←'),
        h('span', {}, `${ui.userPage} / ${totalUserPages}`),
        h('button', {
          type: 'button', class: 'btn xs', disabled: ui.userPage >= totalUserPages,
          onclick: () => { ui.userPage++; render(); },
        }, '→')));

    const mem = overview.memory;
    const storageLabel = overview.storage === 'postgresql' ? 'PostgreSQL' : 'Local File';
    const mediaLabel = overview.mediaStorage === 's3'
      ? `S3 (${overview.s3Bucket || 'bucket'})`
      : 'Local Disk';
    return h('div', { class: 'wrap' },
      overview.storage !== 'postgresql' && h('div', { class: 'form-err' },
        overview.pgConfigured
          ? `PostgreSQL gagal terhubung (${overview.pgError || 'cek konfigurasi DB'}). Saat ini berjalan di Local File sementara (data akan hilang saat container di-redeploy).`
          : 'Database PostgreSQL belum terdeteksi di environment. Saat ini berjalan di Local File sementara (data akan hilang saat container di-redeploy).'),
      mem && h('div', { class: 'admin-sys-bar' },
        h('span', {}, `Storage: ${storageLabel}`),
        h('span', {}, `Media: ${mediaLabel}`),
        h('span', {}, `RAM: ${mem.rssMb} MB (Heap ${mem.heapUsedMb} MB)`),
        h('span', {}, `Endpoint MCP: ${window.location.origin}/mcp`)),
      h('div', { class: 'admin-grid' },
        h('section', { class: 'panel admin-panel' },
          h('div', { class: 'admin-panel-head' },
            h('h3', {}, `Project (${overview.tenants.length})`),
            h('button', { type: 'button', class: 'btn primary small', onclick: () => projectCrudDialog(null) }, '+ Project')),
          h('div', { class: 'admin-toolbar' }, projSearchIn),
          projectRows,
          projPager),
        h('section', { class: 'panel admin-panel' },
          h('div', { class: 'admin-panel-head' },
            h('h3', {}, `User (${overview.users.length})`),
            h('button', { type: 'button', class: 'btn primary small', onclick: () => userCrudDialog(null) }, '+ User')),
          h('div', { class: 'admin-toolbar' }, userSearchIn),
          userRows,
          userPager)));
  }

  function projectInfoBar() {
    const t = S.tenant;
    if (!t) return null;
    const desc = (t.desc || S.projectDesc || '').trim();
    const links = Array.isArray(t.links) && t.links.length ? t.links : (S.projectLinks || []);
    const isSuper = Boolean(S.me && S.me.isSuperAdmin);
    if (!desc && !links.length && !isSuper) return null;

    return h('section', { class: 'panel proj-info-bar' },
      h('div', { class: 'proj-info-main' },
        h('div', { class: 'proj-info-title' },
          h('span', {}, t.name),
          !desc && !links.length && h('span', { class: 'muted small', style: { fontWeight: '400' } }, 'Belum ada deskripsi atau link dokumentasi project.')),
        desc && h('div', { class: 'proj-info-desc' }, renderLinkedText(desc))),
      h('div', { class: 'proj-info-links' },
        links.map((l) => h('div', { class: 'link-card' },
          h('a', { href: l.url, target: '_blank', rel: 'noopener noreferrer' }, `${l.title} ↗`))),
        isSuper && h('button', {
          type: 'button',
          class: 'btn xs',
          onclick: async () => {
            if (!ui.adminOverview) {
              try { ui.adminOverview = await api('GET', '/api/admin/overview'); } catch (_) { /* abaikan */ }
            }
            const found = (ui.adminOverview && ui.adminOverview.tenants || []).find((x) => x.slug === t.slug) || {
              slug: t.slug,
              name: t.name,
              desc,
              links,
              members: (S.me && S.me.users) || [],
            };
            projectCrudDialog(found);
          },
        }, 'Edit Info Project')));
  }

  function phaseDialog(p) {
    const ps = phases();
    const last = ps[ps.length - 1];
    const start = p ? p.start : (last ? addDays(last.end, 1) : todayStr());
    const end = p ? p.end : addDays(start, 13);

    openForm({
      title: p ? `Edit ${p.name}` : 'Buat Phase',
      intro: p && p.locked ? 'Scope terkunci, namun tanggal tetap dapat disesuaikan.' : null,
      fields: [
        { name: 'name', label: 'Nama phase', required: true, maxlength: 80, value: p ? p.name : `Phase ${ps.length + 1}` },
        { name: 'goal', label: 'Tujuan / ringkasan scope', type: 'textarea', maxlength: 500, value: p ? p.goal : '' },
        { name: 'start', label: 'Mulai', type: 'date', required: true, value: start },
        { name: 'end', label: 'Selesai', type: 'date', required: true, value: end },
        {
          type: 'custom',
          render: (inputs) => {
            const setDur = (d) => {
              if (!inputs.start.value) inputs.start.value = todayStr();
              inputs.end.value = addDays(inputs.start.value, d - 1);
            };
            return h('div', { class: 'field' },
              h('span', {}, 'Durasi cepat'),
              h('div', { class: 'preset-row' },
                [[7, '1 Minggu'], [14, '2 Minggu'], [21, '3 Minggu'], [30, '1 Bulan']].map(([d, lbl]) =>
                  h('button', { type: 'button', class: 'btn xs', onclick: () => setDur(d) }, lbl))));
          },
        },
        { name: 'status', label: 'Status', type: 'select', options: PHASE_OPTIONS, value: p ? p.status : (ps.length === 0 ? 'active' : 'planned') },
        ...(p ? [{ name: 'cascade', label: 'Geser phase berikutnya mengikuti perubahan tanggal selesai', type: 'checkbox', value: ui.cascade }] : []),
      ],
      submit: p ? 'Simpan' : 'Buat Phase',
      onSubmit: (v) => (p ? mutate('PATCH', `/api/phases/${p.id}`, v) : mutate('POST', '/api/phases', v)),
      extraButtons: p ? [{
        label: 'Hapus Phase', danger: true,
        onClick: async () => {
          const count = tasksOf(p.id).length;
          if (!confirm(count ? `Hapus ${p.name} beserta ${count} item scope di dalamnya?` : `Hapus ${p.name}?`)) return false;
          await mutate('DELETE', `/api/phases/${p.id}`);
          return true;
        },
      }] : [],
    });
  }

  function taskDialog(ph, status = 'todo') {
    const isBacklog = status === 'backlog';
    if (ph.locked && !isBacklog) return crDialog(ph.id);
    const projectUsers = envUsers();
    const selectedPics = new Set();
    return openForm({
      title: isBacklog ? `Ide Baru (Backlog) · ${ph.name}` : `Task Baru · ${ph.name}`,
      intro: isBacklog ? 'Catat ide atau rencana fitur di kolom Backlog Kanban tanpa mengganggu scope aktif phase.' : null,
      fields: [
        {
          name: 'title',
          label: isBacklog ? 'Judul Ide / Backlog' : 'Judul Scope / Ticket',
          required: true,
          maxlength: 200,
          placeholder: isBacklog ? 'Contoh: Mode offline / integrasi notifikasi WA...' : '',
        },
        { name: 'desc', label: 'Deskripsi', type: 'textarea', maxlength: 4000, placeholder: 'Tulis deskripsi atau catatan spesifikasi...' },
        { name: 'priority', label: 'Prioritas', type: 'select', options: PRIO_OPTIONS, value: isBacklog ? 'low' : 'medium' },
        {
          type: 'custom',
          render: () => h('div', { class: 'field' },
            h('span', {}, 'PIC'),
            multiSelectDropdown({
              placeholder: 'Pilih PIC dari user project ini…',
              searchPlaceholder: 'Cari user…',
              items: projectUsers.map((u) => ({ value: u, label: u })),
              selectedSet: selectedPics,
              emptyText: 'Belum ada user di project ini.',
            })),
        },
        { name: 'due', label: 'Deadline', type: 'date' },
      ],
      submit: isBacklog ? 'Simpan ke Backlog' : 'Tambah',
      onSubmit: (v) => {
        const assignees = Array.from(selectedPics);
        return mutate('POST', '/api/tasks', {
          phaseId: ph.id,
          status,
          ...v,
          assignees,
          assignee: assignees.join(', '),
        });
      },
    });
  }

  function crDialog(phaseId) {
    const cur = phaseById(phaseId) || currentPhase();
    if (!cur) return toast('Buat phase terlebih dahulu', true);
    const me = (S.me && S.me.user) || '';
    return openForm({
      title: 'Ajukan Change Request (Tambahan Scope)',
      intro: 'Gunakan Change Request ketika ada permintaan fitur/perubahan baru di tengah phase agar dampaknya terhadap timeline tercatat jelas.',
      fields: [
        { name: 'title', label: 'Apa perubahan / fitur yang diminta?', required: true, maxlength: 200, placeholder: 'Contoh: Tambah ekspor laporan PDF di halaman transaksi' },
        { name: 'requestedBy', label: 'Diminta oleh (Stakeholder / Divisi)', maxlength: 80, value: me, placeholder: 'Contoh: Tim Finance / Product Owner' },
        { name: 'reason', label: 'Alasan & Dampak ke Timeline', type: 'textarea', maxlength: 1000, placeholder: 'Contoh: Dibutuhkan untuk audit akhir bulan, estimasi +2 hari kerja' },
        { name: 'desc', label: 'Detail spesifikasi / Link dokumen', type: 'textarea', maxlength: 4000, placeholder: 'Catatan detail atau link PRD / Figma...' },
        { name: 'phaseId', label: 'Diajukan pada Phase', type: 'select', options: phases().map((p) => [p.id, p.name + (p.locked ? ' (Scope Terkunci)' : '')]), value: cur.id },
      ],
      submit: 'Simpan ke Antrean CR',
      onSubmit: (v) => mutate('POST', '/api/changes', v),
    });
  }

  function decideDialog(c, decision) {
    const ph = phaseById(c.phaseId);
    const nxt = nextPhaseOf(c.phaseId);
    const cfg = {
      current: {
        title: `Setujui Masuk ${ph ? ph.name : 'Phase Ini'} (Scope Bertambah)`,
        intro: `"${c.title}" akan langsung masuk sebagai task baru berlabel CR di ${ph ? ph.name : 'phase ini'}. Kamu juga bisa memperpanjang durasi phase jika dibutuhkan.`,
        submit: 'Setujui & Masukkan ke Phase Ini',
      },
      next: {
        title: nxt ? `Geser ke ${nxt.name}` : 'Buat Phase Berikutnya & Geser',
        intro: nxt
          ? `"${c.title}" akan dimasukkan ke ${nxt.name} agar jadwal ${ph ? ph.name : 'phase sekarang'} tetap aman.`
          : `Belum ada phase setelah ${ph ? ph.name : 'ini'}. Phase berikutnya akan otomatis dibuatkan dan item "${c.title}" dimasukkan ke sana.`,
        submit: nxt ? `Geser ke ${nxt.name}` : 'Buat Phase Baru & Geser',
      },
      reject: {
        title: 'Tolak Change Request',
        intro: `"${c.title}" tidak akan dikerjakan dan tercatat sebagai ditolak di riwayat keputusan.`,
        submit: 'Tolak Permintaan',
      },
    }[decision];
    const fields = [{
      name: 'note', type: 'textarea', maxlength: 1000, required: decision === 'current',
      label: decision === 'current' ? 'Alasan kenapa wajib masuk di phase berjalan (Wajib)' : 'Catatan keputusan (opsional)',
      placeholder: decision === 'current' ? 'Contoh: Blocker regulasi / disetujui stakeholder dengan tambahan waktu 2 hari' : 'Catatan tambahan...',
    }];
    if (decision !== 'reject') fields.push({ name: 'priority', label: 'Prioritas Task', type: 'select', options: PRIO_OPTIONS, value: decision === 'current' ? 'high' : 'medium' });
    if (decision === 'current') {
      fields.push(
        { name: 'extendDays', label: 'Perpanjang durasi phase ini (hari)', type: 'number', min: 0, max: 365, step: 1, value: 0, hint: 'Isi 0 jika timeline tidak diperpanjang' },
        { name: 'cascade', label: 'Geser phase berikutnya otomatis sesuai perpanjangan', type: 'checkbox', value: true },
      );
    }
    openForm({
      ...cfg,
      fields,
      onSubmit: (v) => mutate('POST', `/api/changes/${c.id}/decide`, { decision, autoCreateNext: true, ...v }),
    });
  }

  const toggleLock = safe(async (p) => {
    if (!p.locked) {
      const n = tasksOf(p.id).length;
      if (!confirm(`Kunci scope ${p.name}?\n\n${n} item saat ini ditetapkan sebagai baseline. Penambahan baru harus melalui Change Request.`)) return;
    } else if (!confirm('Buka kunci scope phase ini?')) return;
    await mutate('POST', `/api/phases/${p.id}/lock`, { locked: !p.locked });
  });

  function logDialog(defaultScope) {
    openInbox(typeof defaultScope === 'string' ? defaultScope : 'project');
  }

  function trashDialog() {
    const dlg = $('#dlg');
    const isSuper = Boolean((S.me && S.me.isSuperAdmin) || (S.me && S.me.user === 'admin'));
    const listEl = h('div', { class: 'notif-feed-list' }, h('div', { class: 'empty', style: { padding: '24px' } }, 'Memuat Sampah…'));

    const loadTrash = async () => {
      try {
        const res = await api('GET', '/api/trash');
        const items = Array.isArray(res.items) ? res.items : [];
        if (!items.length) {
          listEl.replaceChildren(h('div', { class: 'empty', style: { padding: '24px' } }, 'Sampah kosong. Item yang dihapus tersimpan di sini selama 30 hari.'));
          return;
        }
        listEl.replaceChildren(
          ...items.map((it) => {
            const title = it.type === 'phase' ? (it.item && it.item.name) : (it.item && it.item.title);
            const subParts = [
              it.type === 'phase'
                ? `Phase${it.tasks && it.tasks.length ? ` · ${it.tasks.length} item di dalamnya` : ''}`
                : `Task${it.phaseName ? ` · ${it.phaseName}` : ''}`,
              it.deletedBy ? `dihapus oleh ${it.deletedBy}` : '',
              it.deletedAt ? fmtTime(it.deletedAt) : '',
            ].filter(Boolean);
            return h('div', { class: 'data-row' },
              h('div', { class: 'data-main' },
                h('div', { class: 'data-title' },
                  badge(it.type === 'phase' ? 'Phase' : 'Task', it.type === 'phase' ? 'st-active' : ''),
                  h('span', {}, title || '(Tanpa judul)'),
                  mcpBadge(it.deletedVia, it.deletedAgent)),
                h('div', { class: 'data-sub' }, subParts.join(' · '))),
              h('div', { class: 'data-actions' },
                h('button', {
                  type: 'button',
                  class: 'btn xs primary',
                  onclick: safe(async () => {
                    await mutate('POST', `/api/trash/${it.id}/restore`, {});
                    toast(`"${title}" dipulihkan`);
                    await loadTrash();
                  }),
                }, 'Pulihkan'),
                isSuper && h('button', {
                  type: 'button',
                  class: 'btn xs danger',
                  onclick: safe(async () => {
                    if (!confirm(`Hapus permanen "${title}"? Tidak dapat dikembalikan lagi.`)) return;
                    await mutate('DELETE', `/api/trash/${it.id}`);
                    toast('Dihapus permanen');
                    await loadTrash();
                  }),
                }, 'Hapus Permanen')));
          }),
        );
      } catch (e) {
        listEl.replaceChildren(h('div', { class: 'form-err' }, e.message));
      }
    };

    dlg.replaceChildren(
      h('div', { class: 'dlg-in wide' },
        h('h2', {}, 'Sampah (Pemulihan 30 Hari)'),
        h('p', { class: 'intro' }, 'Task atau phase yang terhapus (baik manual maupun lewat MCP) dapat dipulihkan kembali dari sini.'),
        listEl,
        h('div', { class: 'actions' },
          h('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, 'Tutup'))));
    dlg.showModal();
    loadTrash();
  }

  function closeInbox() {
    ui.inboxOpen = false;
    const panel = $('#inbox');
    const bd = $('#inbox-backdrop');
    if (panel) {
      panel.hidden = true;
      panel.replaceChildren();
    }
    if (bd) bd.hidden = true;
  }

  function openInbox(initialScope = 'project') {
    const panel = $('#inbox');
    const bd = $('#inbox-backdrop');
    if (!panel || !bd) return;

    ui.inboxOpen = true;
    ui.inboxScope = initialScope;

    const PAGE_LIMIT = 25;
    const multiProjects = Array.isArray(S.tenants) && S.tenants.length > 1;
    let scope = initialScope;
    let kind = 'all';
    let onlyUnread = false;
    let query = '';
    let currentPage = 1;
    let totalItems = 0;
    let hasMore = false;
    let isLoading = false;
    let latestServerTs = '';
    let loadedItems = [];

    const fmtFullTs = (ts) => new Date(ts).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
    const listEl = h('div', { class: 'inbox-feed' });
    const footEl = h('div', { class: 'inbox-foot' }, h('span', { class: 'muted small' }, 'Memuat…'));

    listEl.addEventListener('scroll', () => {
      if (isLoading || !hasMore || onlyUnread) return;
      if (listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - 60) {
        fetchPage(currentPage + 1, true);
      }
    });

    const markAllRead = () => {
      const ts = latestServerTs || (loadedItems[0] && loadedItems[0].ts) || (S.log && S.log[0] && S.log[0].ts) || nowIso();
      setNotifReadTs(ts);
      ui.unreadLogs = 0;
      updateLogBadge();
      renderItems();
      toast('Semua notifikasi ditandai sudah dibaca');
    };

    const nowIso = () => new Date().toISOString();

    const openFromNotif = async (item) => {
      ui.readNotifKeys.add(notifItemKey(item));
      if (ui.unreadLogs > 0) {
        ui.unreadLogs = Math.max(0, ui.unreadLogs - 1);
        updateLogBadge();
      }
      if (!item.taskId) {
        renderItems();
        return;
      }
      ui.returnToInbox = true;
      closeInbox();
      if (item.tenantSlug && item.tenantSlug !== currentTenantSlug()) {
        ui.pendingRouteTaskId = item.taskId;
        await switchTenant(item.tenantSlug, true, 'kanban');
        const found = (S.tasks || []).find((x) => x.id === item.taskId);
        if (found) openTaskDrawer(found);
      } else {
        const found = (S.tasks || []).find((x) => x.id === item.taskId);
        if (found) openTaskDrawer(found);
        else toast(`Card #${item.taskId} sudah tidak ada (cek Sampah jika terhapus)`, true);
      }
    };

    function renderDetailBlock(it) {
      if (it.kind === 'status' && it.toStatus) {
        return h('div', { class: 'inbox-status-pill st-' + it.toStatus },
          statusSvg(it.toStatus),
          h('span', {}, colLabel(it.toStatus) || it.detail || it.toStatus));
      }
      if (it.kind === 'comment' && it.detail) {
        return h('div', { class: 'inbox-quote' }, renderLinkedText(it.detail));
      }
      if (it.kind === 'blocker' && it.detail) {
        const resolved = it.action && it.action.includes('menyelesaikan');
        return h('div', { class: 'inbox-quote ' + (resolved ? 'is-resolved' : 'is-blocker') },
          h('span', { class: 'inbox-quote-lbl' }, resolved ? '✓ ' : 'Blocker: '),
          renderLinkedText(it.detail));
      }
      if (it.kind === 'cr' && it.detail) {
        return h('div', { class: 'inbox-quote is-cr' }, renderLinkedText(it.detail));
      }
      if (it.detail) {
        return h('div', { class: 'inbox-detail-line' }, renderLinkedText(it.detail));
      }
      return null;
    }

    function renderInboxRow(it) {
      const unread = isNotifUnread(it);
      const actor = it.by || 'Sistem';
      const canOpen = Boolean(it.taskId);
      const targetLabel = it.target || it.taskTitle || '';
      const isTargetTask = Boolean(it.taskId || it.kind === 'comment' || it.kind === 'blocker' || it.kind === 'status' || it.kind === 'task');
      const liveStatus = it.taskStatus && colLabel(it.taskStatus);

      return h('div', {
        class: 'inbox-item' + (unread ? ' is-unread' : '') + (canOpen ? ' is-clickable' : ''),
        onclick: () => openFromNotif(it),
      },
      h('div', { class: 'inbox-unread-col' },
        unread && h('span', { class: 'inbox-unread-dot', title: 'Belum dibaca' })),
      h('div', { class: 'inbox-avatar-wrap' },
        h('span', { class: 'inbox-avatar ' + avatarTone(actor), title: actor }, initials(actor)),
        kindMiniIcon(it.kind)),
      h('div', { class: 'inbox-content' },
        h('div', { class: 'inbox-line-head' },
          h('span', { class: 'inbox-actor' }, actor),
          h('span', { class: 'inbox-verb' }, it.action || 'aktivitas'),
          mcpBadge(it.via, it.agent),
          h('time', { class: 'inbox-time', title: fmtFullTs(it.ts) }, fmtRelative(it.ts))),
        targetLabel && h('div', { class: 'inbox-target-row' },
          h('span', { class: 'inbox-target-title' }, targetLabel),
          it.taskId && h('span', { class: 'inbox-target-id' }, `#${it.taskId}`),
          liveStatus && it.kind !== 'status' && h('span', { class: 'inbox-mini-st st-' + it.taskStatus }, liveStatus),
          it.isMentioned && h('span', { class: 'inbox-mention-tag' }, '@Mention'),
          it.isPic && h('span', { class: 'inbox-pic-tag' }, 'PIC')),
        renderDetailBlock(it),
        (multiProjects || it.phaseName) && h('div', { class: 'inbox-submeta' },
          (scope !== 'project' || multiProjects) && it.tenantName && h('span', {}, it.tenantName),
          it.phaseName && h('span', {}, it.phaseName),
          !canOpen && isTargetTask && h('span', { class: 'muted' }, 'Card sudah dihapus'))));
    }

    function renderItems() {
      const visible = onlyUnread ? loadedItems.filter(isNotifUnread) : loadedItems;
      const unreadCount = loadedItems.filter(isNotifUnread).length;
      unreadChip.textContent = unreadCount > 0 ? `Belum dibaca (${unreadCount})` : 'Belum dibaca';

      if (!visible.length && !isLoading) {
        listEl.replaceChildren(
          h('div', { class: 'inbox-empty' },
            h('div', { class: 'inbox-empty-title' }, onlyUnread ? 'Semua sudah terbaca' : 'Belum ada aktivitas'),
            h('p', { class: 'muted small' },
              onlyUnread
                ? 'Tidak ada notifikasi baru yang belum dibaca.'
                : (scope === 'mine'
                    ? 'Belum ada komentar, blocker, atau tugas yang terkait langsung dengan akun Anda.'
                    : 'Coba ubah filter kategori atau kata kunci pencarian.'))));
      } else {
        const nodes = [];
        let lastGroup = '';
        for (const it of visible) {
          const grp = dateGroupLabel(it.ts);
          if (grp !== lastGroup) {
            lastGroup = grp;
            nodes.push(h('div', { class: 'inbox-date-sep' }, grp));
          }
          nodes.push(renderInboxRow(it));
        }
        if (isLoading) {
          nodes.push(h('div', { class: 'inbox-more' }, 'Memuat…'));
        } else if (hasMore && !onlyUnread) {
          nodes.push(h('button', {
            type: 'button',
            class: 'inbox-more-btn',
            onclick: () => fetchPage(currentPage + 1, true),
          }, 'Muat aktivitas lebih lama ↓'));
        }
        listEl.replaceChildren(...nodes);
      }

      footEl.replaceChildren(
        h('span', { class: 'muted small' }, totalItems ? `${visible.length} dari ${totalItems} aktivitas` : '0 aktivitas'),
        h('span', { class: 'muted small' }, 'Klik item untuk langsung buka card'));
    }

    async function fetchPage(page, append = false) {
      isLoading = true;
      if (!append && !loadedItems.length) {
        listEl.replaceChildren(h('div', { class: 'inbox-more' }, 'Memuat Inbox…'));
      } else if (append) {
        renderItems();
      }
      try {
        const params = new URLSearchParams({
          scope,
          kind,
          page: String(page),
          limit: String(PAGE_LIMIT),
          q: query,
        });
        const res = await api('GET', `/api/notifications?${params.toString()}`);
        currentPage = res.page || 1;
        totalItems = res.total || 0;
        hasMore = Boolean(res.hasMore);
        if (res.latestTs && (!latestServerTs || res.latestTs > latestServerTs)) latestServerTs = res.latestTs;
        const incoming = Array.isArray(res.items) ? res.items : [];
        loadedItems = append ? [...loadedItems, ...incoming] : incoming;
        if (!append) listEl.scrollTop = 0;
      } catch (e) {
        toast(e.message, true);
      } finally {
        isLoading = false;
        renderItems();
      }
    }

    // Scope Tabs (Notion underline tabs)
    const scopeTabs = [
      ['project', 'Project Ini'],
      ['mine', 'Terkait Saya'],
      ...(multiProjects ? [['all', 'Semua Project']] : []),
    ].map(([val, lbl]) => h('button', {
      type: 'button',
      class: 'inbox-tab' + (scope === val ? ' on' : ''),
      dataset: { scope: val },
      onclick: () => {
        if (scope === val) return;
        scope = val;
        ui.inboxScope = val;
        scopeTabs.forEach((b) => b.classList.toggle('on', b.dataset.scope === scope));
        fetchPage(1, false);
      },
    }, lbl));

    // Kind Filter Chips
    const unreadChip = h('button', {
      type: 'button',
      class: 'inbox-chip',
      onclick: () => {
        onlyUnread = !onlyUnread;
        unreadChip.classList.toggle('on', onlyUnread);
        renderItems();
      },
    }, 'Belum dibaca');

    const kindChips = [
      ['all', 'Semua'],
      ['comment', 'Komentar'],
      ['blocker', 'Blocker'],
      ['status', 'Status & Task'],
      ['timeline', 'Timeline & CR'],
    ].map(([val, lbl]) => h('button', {
      type: 'button',
      class: 'inbox-chip' + (kind === val ? ' on' : ''),
      dataset: { kind: val },
      onclick: () => {
        if (kind === val) return;
        kind = val;
        kindChips.forEach((b) => b.classList.toggle('on', b.dataset.kind === kind));
        fetchPage(1, false);
      },
    }, lbl));

    let searchTimer;
    const searchIn = h('input', {
      type: 'search',
      class: 'inbox-search',
      placeholder: 'Cari komentar, blocker, card, atau PIC…',
      oninput: (e) => {
        query = e.target.value.trim();
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => fetchPage(1, false), 180);
      },
    });

    const soundBtn = h('button', {
      type: 'button',
      class: 'btn xs ghost',
      title: ui.notifEnabled ? 'Suara & popup aktif (klik untuk nonaktifkan)' : 'Suara & popup nonaktif (klik untuk aktifkan)',
      onclick: async () => {
        if ('Notification' in window && Notification.permission === 'default') {
          try { await Notification.requestPermission(); } catch (_) { /* abaikan */ }
          ui.notifEnabled = true;
        } else {
          ui.notifEnabled = !ui.notifEnabled;
        }
        store.set('notifEnabled', ui.notifEnabled ? '1' : '0');
        updateNotifButton();
        soundBtn.textContent = ui.notifEnabled ? 'Suara: On' : 'Suara: Off';
      },
    }, ui.notifEnabled ? 'Suara: On' : 'Suara: Off');

    panel.replaceChildren(
      h('div', { class: 'inbox-head' },
        h('div', { class: 'inbox-head-left' },
          h('h2', {}, 'Inbox')),
        h('div', { class: 'inbox-head-actions' },
          h('button', { type: 'button', class: 'btn xs ghost', title: 'Tandai semua sudah dibaca', onclick: markAllRead }, '✓ Tandai dibaca'),
          soundBtn,
          h('button', { type: 'button', class: 'btn xs', onclick: closeInbox }, 'Tutup'))),
      h('div', { class: 'inbox-tabs' }, scopeTabs),
      h('div', { class: 'inbox-filters' },
        searchIn,
        h('div', { class: 'inbox-chips' }, unreadChip, kindChips)),
      listEl,
      footEl);

    panel.hidden = false;
    bd.hidden = false;
    fetchPage(1, false);
  }

  /* ======================= CRYPTO-CHART INTERACTIVE TIMELINE ======================= */
  function setScalePreset(mode, px) {
    ui.scaleMode = mode;
    if (px) ui.pxPerDay = px;
    store.set('scaleMode', mode);
    if (px) store.set('pxPerDay', String(px));
    render();
  }

  function buildTimeAxis(t0, t1, pxPerDay) {
    const daysTotal = Math.round((t1 - t0) / DAY);
    const months = [];
    const ticks = [];
    const weekends = [];
    const nowT = T(todayStr());

    let stepDays = 1;
    if (pxPerDay >= 24) stepDays = 1;
    else if (pxPerDay >= 12) stepDays = 2;
    else if (pxPerDay >= 6) stepDays = 7;
    else stepDays = 30;

    let curMonthKey = '';
    const d = new Date(t0);
    d.setUTCHours(0, 0, 0, 0);

    for (let i = 0; i <= daysTotal; i++) {
      const t = t0 + i * DAY;
      const dt = new Date(t);
      const yr = dt.getUTCFullYear();
      const mo = dt.getUTCMonth();
      const dateNum = dt.getUTCDate();
      const dow = dt.getUTCDay();

      const mKey = `${yr}-${mo}`;
      if (mKey !== curMonthKey) {
        curMonthKey = mKey;
        months.push({ t, label: `${MON_FULL[mo]} ${yr}` });
      }

      if (pxPerDay >= 18 && (dow === 0 || dow === 6)) {
        weekends.push({ t });
      }

      if (stepDays === 1) {
        const lbl = pxPerDay >= 46 ? `${DOW[dow]} ${dateNum}` : `${dateNum}`;
        ticks.push({ t, label: lbl, major: dateNum === 1 || dow === 1, isToday: t === nowT });
      } else if (stepDays === 2) {
        if (i % 2 === 0) {
          ticks.push({ t, label: `${dateNum} ${MON[mo]}`, major: dateNum <= 2, isToday: t === nowT });
        }
      } else if (stepDays === 7) {
        if (dow === 1) {
          ticks.push({ t, label: `${dateNum} ${MON[mo]}`, major: true, isToday: false });
        }
      } else if (dateNum === 1) {
        ticks.push({ t, label: `${MON[mo]} '${String(yr).slice(2)}`, major: true, isToday: false });
      }
    }

    return { months, ticks, weekends, stepDays };
  }

  function attachBarDrag(barEl, canvasEl, p, spanMs) {
    let mode = null;
    let startX = 0;
    let moved = false;
    let deltaDays = 0;
    const origStart = p.start;
    const origEnd = p.end;
    const lblEl = barEl.querySelector('.g-bar-lbl');

    function onDown(e, m) {
      if (e.button !== 0) return;
      e.stopPropagation();
      mode = m;
      startX = e.clientX;
      moved = false;
      deltaDays = 0;
      dragging = true;
      barEl.classList.add('dragging-bar');
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    }

    function computeDates(d) {
      let s = origStart;
      let e = origEnd;
      if (mode === 'move') {
        s = addDays(origStart, d);
        e = addDays(origEnd, d);
      } else if (mode === 'start') {
        s = addDays(origStart, d);
        if (s > e) s = e;
      } else if (mode === 'end') {
        e = addDays(origEnd, d);
        if (e < s) e = s;
      }
      return { s, e };
    }

    function onMove(e) {
      const dx = e.clientX - startX;
      if (Math.abs(dx) > 3) moved = true;
      if (!moved) return;
      const trackWidth = canvasEl.getBoundingClientRect().width || 1;
      const totalDays = spanMs / DAY;
      const pxDay = trackWidth / totalDays;
      deltaDays = Math.round(dx / pxDay);
      const { s, e: endStr } = computeDates(deltaDays);
      const dur = days({ start: s, end: endStr });
      if (lblEl) lblEl.textContent = `${p.name} · ${fmtShort(s)} – ${fmtShort(endStr)} (${dur}h)`;

      if (mode === 'move') {
        barEl.style.transform = `translateX(${deltaDays * pxDay}px)`;
      } else if (mode === 'end') {
        barEl.style.width = `${Math.max(14, dur * pxDay)}px`;
      } else if (mode === 'start') {
        const shift = Math.round((T(s) - T(origStart)) / DAY);
        barEl.style.transform = `translateX(${shift * pxDay}px)`;
        barEl.style.width = `${Math.max(14, dur * pxDay)}px`;
      }
    }

    async function onUp() {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      barEl.classList.remove('dragging-bar');
      barEl.style.transform = '';
      dragging = false;

      if (!moved) {
        jumpToPhase(p.id);
        return;
      }
      const { s, e } = computeDates(deltaDays);
      if (s === origStart && e === origEnd) {
        render();
        return;
      }
      try {
        await mutate('PATCH', `/api/phases/${p.id}`, {
          name: p.name, goal: p.goal, status: p.status,
          start: s, end: e, cascade: ui.cascade,
        });
      } catch (err) {
        toast(err.message, true);
        render();
      }
    }

    barEl.querySelector('.g-handle.left').addEventListener('mousedown', (e) => onDown(e, 'start'));
    barEl.querySelector('.g-handle.right').addEventListener('mousedown', (e) => onDown(e, 'end'));
    barEl.addEventListener('mousedown', (e) => onDown(e, 'move'));
    barEl.addEventListener('dblclick', (e) => { e.stopPropagation(); phaseDialog(p); });
  }

  function ganttChart(ps) {
    const minP = Math.min(...ps.map((p) => T(p.start)));
    const maxP = Math.max(...ps.map((p) => T(p.end)));
    const now = T(todayStr());

    const padBefore = ui.scaleMode === 'fit' ? 2 * DAY : 5 * DAY;
    const padAfter = ui.scaleMode === 'fit' ? 3 * DAY : 10 * DAY;
    const t0 = minP - padBefore;
    const t1 = Math.max(maxP + padAfter, t0 + 14 * DAY);
    const span = t1 - t0;
    const totalDays = Math.round(span / DAY);

    const vpEstWidth = Math.max(520, Math.min(1360, window.innerWidth - 40) - 232);
    const effectivePxPerDay = ui.scaleMode === 'fit'
      ? Math.max(4, vpEstWidth / totalDays)
      : Math.max(4, Math.min(120, ui.pxPerDay));

    const canvasWidthStyle = ui.scaleMode === 'fit'
      ? '100%'
      : `${Math.max(vpEstWidth, Math.round(totalDays * effectivePxPerDay))}px`;

    const pct = (t) => ((t - t0) / span) * 100;
    const dayWidthPct = (DAY / span) * 100;
    const { months, ticks, weekends, stepDays } = buildTimeAxis(t0, t1, effectivePxPerDay);
    const showToday = now >= t0 && now <= t1;

    const timeHead = h('div', {
      class: 'g-time-head',
      title: 'Tarik kiri/kanan (drag) atau scroll untuk stretch skala hari seperti chart',
    },
    h('div', { class: 'g-months' },
      months.map((m) => h('span', { style: { left: pct(m.t) + '%' } }, m.label))),
    h('div', { class: 'g-axis' },
      ticks.map((k) => h('span', {
        class: k.isToday ? 'is-today' : '',
        style: { left: pct(k.t) + '%' },
      }, k.label)),
      showToday && stepDays > 1 && h('span', { class: 'today-flag', style: { left: pct(now) + '%' } }, 'Hari ini')));

    const canvas = h('div', { class: 'g-canvas', style: { width: canvasWidthStyle } },
      timeHead,
      h('div', { class: 'g-grid' },
        weekends.map((w) => h('div', { class: 'wknd', style: { left: pct(w.t) + '%', width: dayWidthPct + '%' } })),
        ticks.map((k) => h('i', { class: k.major ? 'major' : '', style: { left: pct(k.t) + '%' } })),
        showToday && h('div', { class: 'today-line', style: { left: pct(now + DAY * 0.5) + '%' } })));

    const rowsWrap = h('div', { class: 'g-rows' });
    ps.forEach((p) => {
      const st = stats(p);
      const dur = days(p);
      const barEl = h('div', {
        class: 'g-bar ' + p.status + (p.locked ? ' locked' : ''),
        title: `${p.name} (${fmtShort(p.start)} – ${fmtShort(p.end)} · ${dur} hari)\nDrag untuk geser, tarik tepi untuk ubah durasi, klik 2x untuk edit`,
        style: {
          left: pct(T(p.start)) + '%',
          width: Math.max(0.8, ((T(p.end) + DAY - T(p.start)) / span) * 100) + '%',
        },
      },
      h('div', { class: 'g-handle left', title: 'Ubah tanggal mulai' }),
      h('div', { class: 'g-fill', style: { width: st.pct + '%' } }),
      h('span', { class: 'g-bar-lbl' }, `${p.name} · ${fmtShort(p.start)} – ${fmtShort(p.end)} (${dur}h)`),
      h('span', { class: 'g-bar-pct' }, `${st.pct}%`),
      h('div', { class: 'g-handle right', title: 'Ubah tanggal selesai' }));

      attachBarDrag(barEl, canvas, p, span);
      rowsWrap.append(h('div', { class: 'g-track-row' }, barEl));
    });
    canvas.append(rowsWrap);

    const viewport = h('div', { class: 'g-viewport' }, canvas);

    timeHead.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startPx = effectivePxPerDay;
      const anchorRatio = (viewport.scrollLeft + (e.clientX - viewport.getBoundingClientRect().left)) / (canvas.getBoundingClientRect().width || 1);

      function onMove(ev) {
        const dx = ev.clientX - startX;
        const factor = Math.exp(dx * 0.006);
        const nextPx = Math.max(5, Math.min(110, Math.round(startPx * factor)));
        if (nextPx !== ui.pxPerDay || ui.scaleMode === 'fit') {
          ui.scaleMode = 'custom';
          ui.pxPerDay = nextPx;
          const newW = Math.max(vpEstWidth, Math.round(totalDays * nextPx));
          ui.scrollLeft = Math.max(0, anchorRatio * newW - (ev.clientX - viewport.getBoundingClientRect().left));
          render();
        }
      }
      function onUp() {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        store.set('scaleMode', ui.scaleMode);
        store.set('pxPerDay', String(ui.pxPerDay));
      }
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });

    viewport.addEventListener('wheel', (e) => {
      const onAxis = e.target.closest('.g-time-head');
      if (!onAxis && !e.ctrlKey && !e.metaKey && !e.altKey) return;
      if (Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
      e.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const cursorX = e.clientX - rect.left;
      const oldW = canvas.getBoundingClientRect().width || 1;
      const anchorRatio = (viewport.scrollLeft + cursorX) / oldW;

      const factor = e.deltaY < 0 ? 1.15 : 0.87;
      const nextPx = Math.max(5, Math.min(110, Math.round(effectivePxPerDay * factor)));
      ui.scaleMode = 'custom';
      ui.pxPerDay = nextPx;
      store.set('scaleMode', 'custom');
      store.set('pxPerDay', String(nextPx));
      const newW = Math.max(vpEstWidth, Math.round(totalDays * nextPx));
      ui.scrollLeft = Math.max(0, anchorRatio * newW - cursorX);
      render();
    }, { passive: false });

    viewport.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.target.closest('.g-bar') || e.target.closest('.g-time-head')) return;
      const startX = e.clientX;
      const startScroll = viewport.scrollLeft;
      viewport.classList.add('panning');
      function onMove(ev) {
        viewport.scrollLeft = startScroll - (ev.clientX - startX);
        ui.scrollLeft = viewport.scrollLeft;
      }
      function onUp() {
        viewport.classList.remove('panning');
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      }
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });

    requestAnimationFrame(() => {
      if (ui.scrollLeft > 0 && ui.scaleMode !== 'fit') viewport.scrollLeft = ui.scrollLeft;
    });

    const sidebar = h('div', { class: 'g-sidebar' },
      h('div', { class: 'g-sidebar-head' },
        h('span', {}, 'Phase'),
        h('span', {}, `${ps.length}`)),
      ps.map((p) => {
        const dur = days(p);
        return h('div', { class: 'g-side-row', onclick: () => jumpToPhase(p.id) },
          h('div', { class: 'g-side-main' },
            h('div', { class: 'g-side-name' },
              h('span', { class: 'status-dot ' + p.status }),
              h('span', {}, p.name),
              p.locked && h('span', { class: 'muted small', title: 'Scope terkunci' }, '· Locked')),
            h('div', { class: 'g-side-dates' }, `${fmtShort(p.start)} – ${fmtShort(p.end)} · ${dur}h`)),
          h('div', { class: 'g-side-nudge', onclick: (e) => e.stopPropagation() },
            h('button', { class: 'btn xs', title: 'Mundur 1 hari', onclick: () => adjustPhaseDates(p, -1, -1) }, '−1h'),
            h('button', { class: 'btn xs', title: 'Maju 1 hari', onclick: () => adjustPhaseDates(p, 1, 1) }, '+1h')));
      }));

    return h('div', { class: 'gantt-outer' }, sidebar, viewport);
  }

  /* ======================= SCOPE ITEM ======================= */
  const setTaskStatus = safe(async (t, newStatus) => {
    if (t.status === newStatus) return;
    await mutate('POST', `/api/tasks/${t.id}/move`, { status: newStatus });
  });

  const deleteTaskQuick = safe(async (t) => {
    if (!confirm(`Hapus "${t.title}"?`)) return;
    if (ui.drawerTaskId === t.id) ui.drawerTaskId = null;
    await mutate('DELETE', `/api/tasks/${t.id}`);
  });

  function itemRow(t) {
    const over = t.due && t.status !== 'done' && t.due <= todayStr();
    const linksCount = (t.links || []).length;
    const commentsCount = (t.comments || []).length;
    const hasMedia = /<(img|table)\b|ne-file/i.test(t.desc || '') || (t.comments || []).some((c) => Array.isArray(c.attachments) && c.attachments.length > 0);
    const bCount = blockersOf(t).length;
    const pics = assigneesOf(t);
    const cols = activeCols();
    const curCol = colById(t.status);

    const statusControl = cols.length <= 4
      ? h('div', { class: 'state-seg', role: 'group', 'aria-label': 'Status task' },
          cols.map((c) =>
            h('button', {
              type: 'button',
              class: t.status === c.id ? 'on' : '',
              dataset: { st: c.id },
              title: `Ubah ke ${c.label}`,
              onclick: () => setTaskStatus(t, c.id),
            }, statusSvg(c.id), h('span', { class: 'st-txt' }, STATUS_SHORT[c.id] || c.label))))
      : h('select', {
          class: 'scope-status-sel' + (curCol && curCol.color ? ' col-clr-' + curCol.color : ''),
          'aria-label': 'Status task',
          onchange: (e) => setTaskStatus(t, e.target.value),
        }, cols.map((c) => h('option', { value: c.id, selected: c.id === t.status }, c.label)));

    return h('li', { class: 'scope-row' + (t.status === 'done' ? ' is-done' : '') + (bCount ? ' has-blocker' : '') },
      h('div', { class: 'scope-row-main' },
        statusControl,
        h('span', {
          class: 'scope-title',
          onclick: () => openTaskDrawer(t),
          title: 'Klik untuk buka detail ticket, blocker, dokumen & komentar',
        }, t.title),
        h('div', { class: 'scope-meta', onclick: () => openTaskDrawer(t), style: { cursor: 'pointer' } },
          bCount > 0 && badge(bCount > 1 ? `${bCount} Blocker` : 'Blocker', 'over'),
          commentsCount > 0 && badge(`${commentsCount} Komentar`, ''),
          linksCount > 0 && badge(`${linksCount} Link`, ''),
          t.origin === 'change' && badge('CR', 'cr'),
          t.priority === 'high' && badge('High', 'prio-high'),
          t.due && badge(fmtShort(t.due), over ? 'over' : ''),
          pics.length > 0 && h('span', { class: 'scope-assignee', title: `PIC: ${pics.join(', ')}` }, pics.join(', ')),
          h('button', {
            type: 'button', class: 'scope-del', title: 'Hapus item',
            onclick: (e) => { e.stopPropagation(); deleteTaskQuick(t); },
          }, '×'))));
  }

  function addItemComposer(p) {
    const titleIn = h('input', {
      class: 'composer-title',
      name: 'title',
      placeholder: 'Tambah item scope baru… (tekan Enter)',
      maxlength: 200,
      'aria-label': 'Tambah item scope',
    });
    const prioIn = h('select', { class: 'composer-pill', name: 'priority', 'aria-label': 'Prioritas', title: 'Prioritas' },
      PRIO_OPTIONS.map(([v, l]) => h('option', { value: v, selected: v === 'medium' }, l)));
    const picIn = h('select', { class: 'composer-pill', name: 'assignee', 'aria-label': 'PIC', title: 'Pilih PIC' },
      [['', 'PIC'], ...envUsers().map((u) => [u, u])].map(([v, l]) => h('option', { value: v }, l)));
    const dueIn = h('input', { class: 'composer-pill', name: 'due', type: 'date', 'aria-label': 'Deadline', title: 'Deadline' });

    if (ui.refocus === p.id) { ui.refocus = null; requestAnimationFrame(() => titleIn.focus()); }

    return h('form', {
      class: 'scope-composer',
      onsubmit: safe(async (e) => {
        e.preventDefault();
        const title = titleIn.value.trim();
        if (!title) return;
        ui.refocus = p.id;
        await mutate('POST', '/api/tasks', {
          phaseId: p.id,
          title,
          priority: prioIn.value,
          assignee: picIn.value,
          assignees: picIn.value ? [picIn.value] : [],
          due: dueIn.value,
        });
      }),
    },
    h('span', { class: 'composer-plus' }, '+'),
    titleIn,
    h('div', { class: 'composer-extras' },
      prioIn,
      picIn,
      dueIn,
      h('button', { class: 'btn xs', type: 'submit' }, 'Tambah')));
  }

  function phaseCard(p) {
    const st = stats(p);
    const allItems = tasksOf(p.id);
    const backlogItems = allItems.filter((t) => t.status === 'backlog');
    const statusRank = (st) => {
      if (st === 'done') return 3;
      if (st === 'todo') return 2;
      if (st === 'review') return 1;
      return 0; // doing & kolom custom aktif (Design Ready, BE Ready, FE Ready, dll)
    };
    const items = allItems
      .filter((t) => t.status !== 'backlog')
      .sort((a, b) => {
        const aBlk = blockersOf(a).length > 0 ? 0 : 1;
        const bBlk = blockersOf(b).length > 0 ? 0 : 1;
        if (aBlk !== bBlk) return aBlk - bBlk;
        const ra = statusRank(a.status);
        const rb = statusRank(b.status);
        if (ra !== rb) return ra - rb;
        return (b.createdAt || '').localeCompare(a.createdAt || '') || (a.order - b.order);
      });
    const base = items.filter((t) => t.origin !== 'change');
    const chg = items.filter((t) => t.origin === 'change');
    const blockersCount = items.reduce((sum, t) => sum + blockersOf(t).length, 0);

    const isExpanded = ui.expandedPhases.has(p.id);
    const canTruncate = base.length > TIMELINE_SCOPE_LIMIT || chg.length > TIMELINE_CR_LIMIT;
    const shownBase = isExpanded ? base : base.slice(0, TIMELINE_SCOPE_LIMIT);
    const hiddenBase = Math.max(0, base.length - shownBase.length);
    const shownChg = isExpanded ? chg : chg.slice(0, TIMELINE_CR_LIMIT);
    const hiddenChg = Math.max(0, chg.length - shownChg.length);
    const hiddenTotal = hiddenBase + hiddenChg;

    const statusSelect = h('select', {
      class: 'phase-status-sel st-' + p.status,
      'aria-label': 'Status phase',
      onchange: safe(async (e) => {
        await mutate('PATCH', `/api/phases/${p.id}`, { ...p, status: e.target.value, cascade: false });
      }),
    }, PHASE_OPTIONS.map(([v, l]) => h('option', { value: v, selected: v === p.status }, l)));

    const moreParts = [];
    if (hiddenTotal > 0) moreParts.push(`+${hiddenTotal} scope lainnya`);
    if (backlogItems.length > 0) moreParts.push(`${backlogItems.length} ide di Backlog`);
    const showFooterBar = hiddenTotal > 0 || backlogItems.length > 0 || (isExpanded && canTruncate);

    return h('article', { class: 'panel phase ' + p.status, id: 'phase-' + p.id },
      h('div', { class: 'phase-top-bar' }, h('div', { style: { width: st.pct + '%' } })),
      h('div', { class: 'phase-header' },
        h('div', { class: 'phase-title-group' },
          h('h3', {}, p.name),
          statusSelect,
          p.locked && badge('Locked', 'lock'),
          blockersCount > 0 && badge(`${blockersCount} Blocker`, 'over'),
          h('div', { class: 'phase-meta-inline' },
            h('span', {}, `${fmt(p.start)} – ${fmt(p.end)} (${days(p)}h)`),
            h('span', {}, `· ${st.done}/${st.total} selesai (${st.pct}%)`),
            st.backlog > 0 && h('span', {}, `· ${st.backlog} Backlog`))),
        h('div', { class: 'phase-actions' },
          h('button', { class: 'btn xs ghost', onclick: () => adjustPhaseDates(p, 0, -1), title: 'Kurangi durasi 1 hari' }, '−1h'),
          h('button', { class: 'btn xs ghost', onclick: () => adjustPhaseDates(p, 0, 1), title: 'Tambah durasi 1 hari' }, '+1h'),
          h('button', { class: 'btn small', onclick: () => openPhaseInKanban(p.id) }, 'Kanban →'),
          h('button', { class: 'btn small', onclick: () => toggleLock(p) }, p.locked ? 'Buka Kunci' : 'Kunci Scope'),
          h('button', { class: 'btn small ghost', onclick: () => phaseDialog(p) }, 'Edit'),
          h('button', { class: 'btn small ghost danger-text', onclick: () => deletePhaseDirect(p), title: 'Hapus Phase ini' }, 'Hapus'))),
      p.goal && h('div', { class: 'phase-goal' }, renderLinkedText(p.goal)),
      p.locked && h('div', { class: 'phase-lock-banner' },
        h('span', {}, `Baseline terkunci (${p.baselineCount} item · ${fmt(p.approvedAt.slice(0, 10))}). Permintaan baru wajib lewat Change Request.`),
        h('button', { class: 'btn xs', onclick: () => crDialog(p.id) }, '+ Change Request')),
      h('div', { class: 'scope-section-label' },
        h('span', {}, `SCOPE (${base.length})`),
        h('span', {}, hiddenBase > 0 ? `Ringkasan ${shownBase.length} dari ${base.length} · Lengkap di Kanban` : 'Klik item untuk detail & komentar')),
      shownBase.length
        ? h('ul', { class: 'scope-list' }, shownBase.map(itemRow))
        : h('div', { class: 'empty', style: { padding: '14px' } }, backlogItems.length ? 'Belum ada scope aktif (ada ide di Backlog Kanban).' : 'Belum ada item scope.'),
      shownChg.length ? [
        h('div', { class: 'scope-section-label' },
          h('span', {}, `TAMBAHAN DARI CHANGE REQUEST (${chg.length})`),
          hiddenChg > 0 && h('span', {}, `Menampilkan ${shownChg.length} dari ${chg.length}`)),
        h('ul', { class: 'scope-list' }, shownChg.map(itemRow)),
      ] : null,
      showFooterBar && h('div', { class: 'scope-more-bar' },
        h('span', { class: 'scope-more-info' }, moreParts.length ? moreParts.join(' · ') : `Menampilkan semua ${base.length + chg.length} scope`),
        h('div', { class: 'scope-more-actions' },
          canTruncate && h('button', {
            type: 'button',
            class: 'btn xs ghost',
            onclick: () => {
              if (isExpanded) ui.expandedPhases.delete(p.id);
              else ui.expandedPhases.add(p.id);
              render();
            },
          }, isExpanded ? 'Ringkas' : 'Tampilkan semua'),
          h('button', {
            type: 'button',
            class: 'btn xs',
            onclick: () => openPhaseInKanban(p.id),
          }, 'Lihat lengkap di Kanban →'))),
      !p.locked && addItemComposer(p));
  }

  /* ======================= UX-FRIENDLY CHANGE REQUEST PANEL ======================= */
  function crCard(c) {
    const ph = phaseById(c.phaseId);
    const nxt = ph ? nextPhaseOf(ph.id) : null;
    const phName = ph ? ph.name : (c.phaseName || 'Phase');

    return h('div', { class: 'cr' },
      h('div', { class: 'cr-top' },
        badge(`Target: ${phName}`, 'st-active'),
        h('button', {
          class: 'btn xs ghost', title: 'Batalkan / hapus pengajuan ini',
          onclick: safe(async () => { if (confirm('Hapus pengajuan Change Request ini?')) await mutate('DELETE', `/api/changes/${c.id}`); }),
        }, '×')),
      h('h4', {}, c.title),
      h('div', { class: 'meta' },
        c.requestedBy && h('span', {}, `Oleh: ${c.requestedBy}`),
        c.requestedBy && h('span', {}, '·'),
        h('span', {}, `Diajukan ${fmtShort(c.createdAt.slice(0, 10))}`)),
      c.desc && h('p', {}, renderLinkedText(c.desc)),
      c.reason && h('div', { class: 'cr-impact' }, `Alasan / Dampak: ${c.reason}`),
      h('div', { class: 'cr-decision-box' },
        h('span', { class: 'cr-decision-lbl' }, 'Putuskan Tindakan Scope:'),
        h('div', { class: 'btns' },
          ph && h('button', {
            class: 'btn xs primary',
            title: `Masukkan ke ${ph.name} sekarang (bisa disertai perpanjangan hari)`,
            onclick: () => decideDialog(c, 'current'),
          }, `+ Masuk ${ph.name}`),
          h('button', {
            class: 'btn xs',
            title: nxt ? `Jangan ganggu ${phName}, kerjakan di ${nxt.name}` : 'Otomatis buat phase berikutnya dan geser ke sana',
            onclick: () => decideDialog(c, 'next'),
          }, nxt ? `→ Geser ke ${nxt.name}` : '→ Buat Phase Baru & Geser'),
          h('button', {
            class: 'btn xs danger',
            title: 'Tolak permintaan perubahan ini',
            onclick: () => decideDialog(c, 'reject'),
          }, 'Tolak'))));
  }

  function crDone(c) {
    let outcome;
    let badgeCls = '';
    if (c.status === 'rejected') { outcome = 'Ditolak'; badgeCls = 'over'; }
    else if (c.decision === 'current') { outcome = `Masuk ${c.decidedPhaseName}${c.extendDays ? ` (+${c.extendDays}h)` : ''}`; badgeCls = 'st-active'; }
    else { outcome = `Digeser ke ${c.decidedPhaseName}`; badgeCls = 'st-done'; }

    return h('div', { class: 'cr done' },
      h('div', { class: 'cr-top' },
        h('h4', {}, c.title),
        badge(outcome, badgeCls)),
      h('div', { class: 'meta' },
        c.requestedBy && h('span', {}, `Oleh: ${c.requestedBy} · `),
        c.decidedAt && h('span', {}, `Diputuskan ${fmtShort(c.decidedAt.slice(0, 10))}`)),
      c.decisionNote && h('p', { class: 'why muted' }, `Catatan: ${c.decisionNote}`));
  }

  function changePanel() {
    const pending = S.changes.filter((c) => c.status === 'pending');
    const decided = S.changes.filter((c) => c.status !== 'pending').sort((a, b) => (b.decidedAt || '').localeCompare(a.decidedAt || ''));
    return h('aside', { class: 'panel changes' + (pending.length ? ' has-pending' : '') },
      h('div', { class: 'panel-head' },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
          h('h2', {}, 'Change Requests'),
          pending.length > 0 && h('span', { class: 'pill', style: { marginLeft: 0 } }, pending.length)),
        h('button', { class: 'btn xs primary', onclick: () => crDialog() }, '+ Ajukan CR')),
      h('div', { class: 'cr-explainer' },
        'Pintu kendali scope: catat permintaan tambahan fitur dari stakeholder di sini, lalu putuskan apakah wajib masuk phase berjalan, digeser ke phase berikutnya, atau ditolak.'),
      pending.length
        ? pending.map(crCard)
        : h('p', { class: 'empty', style: { padding: '14px 8px' } }, 'Tidak ada pengajuan perubahan yang menunggu keputusan.'),
      decided.length ? h('details', { open: !pending.length }, h('summary', {}, `Riwayat Keputusan (${decided.length})`), decided.map(crDone)) : null);
  }

  function timelineView() {
    const ps = phases();
    const activeTasks = S.tasks.filter((t) => t.status !== 'backlog');
    const backlogTasks = S.tasks.length - activeTasks.length;
    const totalTasks = activeTasks.length;
    const doneTasks = activeTasks.filter((t) => t.status === 'done').length;
    const pct = totalTasks ? Math.round((doneTasks / totalTasks) * 100) : 0;

    return h('div', { class: 'wrap' },
      projectInfoBar(),
      h('section', { class: 'panel chart-panel' },
        h('div', { class: 'chart-toolbar' },
          h('div', { class: 'chart-title-group' },
            h('h2', {}, 'Timeline'),
            ps.length ? h('div', { class: 'chart-metrics' },
              h('span', {}, `${ps.length} Phase`),
              h('span', {}, `${doneTasks}/${totalTasks} selesai (${pct}%)`),
              backlogTasks > 0 && h('span', {}, `${backlogTasks} ide Backlog`),
              h('span', {}, `${days({ start: ps[0].start, end: ps[ps.length - 1].end })} hari total`)) : null),
          h('div', { class: 'chart-controls' },
            h('label', { class: 'cascade-switch', title: 'Geser phase berikutnya otomatis saat jadwal berubah' },
              h('input', {
                type: 'checkbox', checked: ui.cascade,
                onchange: (e) => { ui.cascade = e.target.checked; store.set('cascade', ui.cascade ? '1' : '0'); },
              }),
              'Auto-cascade'),
            h('div', { class: 'seg-group', title: 'Resolusi skala timeline' },
              h('button', { class: ui.scaleMode === '1d' ? 'on' : '', onclick: () => setScalePreset('1d', 44) }, '1H'),
              h('button', { class: ui.scaleMode === '3d' ? 'on' : '', onclick: () => setScalePreset('3d', 20) }, '2H'),
              h('button', { class: ui.scaleMode === '1w' ? 'on' : '', onclick: () => setScalePreset('1w', 10) }, '1M'),
              h('button', { class: ui.scaleMode === 'fit' ? 'on' : '', onclick: () => setScalePreset('fit') }, 'Penuh')),
            S.trashCount > 0 && h('button', { class: 'btn small ghost', onclick: () => trashDialog(), title: 'Pulihkan task/phase yang terhapus' }, `Sampah (${S.trashCount})`),
            h('button', { class: 'btn primary small', onclick: () => phaseDialog() }, '+ Phase'))),
        ps.length ? [
          ganttChart(ps),
          h('div', { class: 'chart-foot' },
            h('span', {}, 'Tarik header tanggal kiri/kanan untuk stretch skala waktu (1 hari penuh s/d bulanan) · Geser bar untuk ubah jadwal'),
            h('span', {}, ui.scaleMode === 'fit' ? 'Skala: Penuh (Fit)' : `Zoom: ${ui.pxPerDay}px / hari`)),
        ] : h('div', { class: 'empty' },
          h('p', { style: { marginBottom: '10px' } }, 'Belum ada phase.'),
          h('button', { class: 'btn primary small', onclick: () => phaseDialog() }, '+ Buat Phase Pertama'))),
      ps.length ? h('div', { class: 'split' }, h('div', { class: 'phases' }, ps.map(phaseCard)), changePanel()) : null);
  }

  /* ======================= KANBAN ======================= */
  const taskText = (t) => `${t.title} ${assigneesOf(t).join(' ')} ${String(t.desc || '').replace(/<[^>]+>/g, ' ')} ${blockersOf(t).map((b) => b.text).join(' ')}`.toLowerCase();
  const moveTask = safe((id, status, index) => mutate('POST', `/api/tasks/${id}/move`, { status, index }));

  function clearDrop() { document.querySelectorAll('.drop-line').forEach((e) => e.remove()); }
  function dropIndex(body, y) {
    const cards = [...body.querySelectorAll('.tcard:not(.dragging)')];
    const i = cards.findIndex((c) => { const r = c.getBoundingClientRect(); return y < r.top + r.height / 2; });
    return { i: i < 0 ? cards.length : i, cards };
  }
  function showDrop(body, y) {
    clearDrop();
    const { i, cards } = dropIndex(body, y);
    const line = h('div', { class: 'drop-line' });
    if (cards[i]) body.insertBefore(line, cards[i]); else body.append(line);
  }

  function columnsDialog() {
    const dlg = $('#dlg');
    let draft = boardCols().map((c) => ({ ...c }));
    let dirty = false;

    const errEl = h('div', { class: 'form-err', hidden: true });
    const listWrap = h('div', { class: 'cols-mgr-list' });
    const presetsWrap = h('div', { class: 'cols-presets-row' });
    const saveOrderBtn = h('button', {
      type: 'button',
      class: 'btn primary small',
      disabled: true,
      onclick: async () => {
        errEl.hidden = true;
        saveOrderBtn.disabled = true;
        try {
          await mutate('PATCH', '/api/columns', { columns: draft });
          draft = boardCols().map((c) => ({ ...c }));
          dirty = false;
          renderModalBody();
          toast('Susunan kolom Kanban disimpan');
        } catch (ex) {
          errEl.textContent = ex.message;
          errEl.hidden = false;
          saveOrderBtn.disabled = false;
        }
      },
    }, 'Simpan Urutan & Nama');

    const newLabelIn = h('input', { placeholder: 'Nama kolom baru (mis: BE Ready / QA / Design Ready)', maxlength: 40 });
    const newColorIn = h('select', { class: 'col-color-sel', 'aria-label': 'Warna kolom' },
      COL_COLOR_OPTS.map(([v, l]) => h('option', { value: v, selected: v === 'violet' }, l)));
    const addBtn = h('button', { type: 'submit', class: 'btn primary small' }, '+ Tambah');

    const quickAdd = async (label, color, afterId = null) => {
      errEl.hidden = true;
      try {
        await mutate('POST', '/api/columns', { label, color, afterId });
        draft = boardCols().map((c) => ({ ...c }));
        dirty = false;
        renderModalBody();
        toast(`Kolom "${label}" ditambahkan`);
      } catch (ex) {
        errEl.textContent = ex.message;
        errEl.hidden = false;
      }
    };

    function renderModalBody() {
      saveOrderBtn.disabled = !dirty;
      const existingNames = new Set(draft.map((c) => c.label.toLowerCase()));

      presetsWrap.replaceChildren(
        ...COL_PRESETS.map((pr) => {
          const exists = existingNames.has(pr.label.toLowerCase());
          return h('button', {
            type: 'button',
            class: 'inbox-chip' + (exists ? ' is-used' : ''),
            disabled: exists,
            title: exists ? 'Sudah ada di board' : `Tambah kolom "${pr.label}"`,
            onclick: () => quickAdd(pr.label, pr.color, pr.afterId),
          }, exists ? `✓ ${pr.label}` : `+ ${pr.label}`);
        }),
      );

      listWrap.replaceChildren(
        ...draft.map((c, idx) => {
          const isCore = c.id === 'backlog' || c.id === 'todo' || c.id === 'done';
          const count = (S.tasks || []).filter((t) => t.status === c.id).length;
          const nameIn = h('input', {
            class: 'col-mgr-name',
            value: c.label,
            maxlength: 40,
            oninput: (e) => {
              c.label = e.target.value;
              dirty = true;
              saveOrderBtn.disabled = false;
            },
          });
          const clrSel = h('select', {
            class: 'col-color-sel',
            'aria-label': 'Warna',
            onchange: (e) => {
              c.color = e.target.value;
              dirty = true;
              saveOrderBtn.disabled = false;
            },
          }, COL_COLOR_OPTS.map(([v, l]) => h('option', { value: v, selected: v === c.color }, l)));

          return h('div', { class: 'col-mgr-row' },
            h('span', { class: 'col-mgr-dot col-clr-' + (c.color || 'neutral') }),
            nameIn,
            clrSel,
            h('span', { class: 'muted small', style: { minWidth: '46px', textAlign: 'right' } }, `${count} card`),
            h('div', { class: 'col-mgr-btns' },
              h('button', {
                type: 'button', class: 'btn xs', title: 'Geser ke kiri / atas',
                disabled: idx === 0,
                onclick: () => {
                  [draft[idx - 1], draft[idx]] = [draft[idx], draft[idx - 1]];
                  dirty = true;
                  renderModalBody();
                },
              }, '↑'),
              h('button', {
                type: 'button', class: 'btn xs', title: 'Geser ke kanan / bawah',
                disabled: idx === draft.length - 1,
                onclick: () => {
                  [draft[idx + 1], draft[idx]] = [draft[idx], draft[idx + 1]];
                  dirty = true;
                  renderModalBody();
                },
              }, '↓'),
              isCore
                ? h('span', { class: 'col-core-tag', title: 'Kolom utama sistem' }, 'Utama')
                : h('button', {
                    type: 'button', class: 'btn xs danger', title: 'Hapus kolom',
                    onclick: async () => {
                      const msg = count
                        ? `Hapus kolom "${c.label}"? ${count} card di dalamnya akan dipindahkan ke To Do.`
                        : `Hapus kolom "${c.label}"?`;
                      if (!confirm(msg)) return;
                      errEl.hidden = true;
                      try {
                        await mutate('DELETE', `/api/columns/${c.id}`, { moveTo: 'todo' });
                        draft = boardCols().map((x) => ({ ...x }));
                        dirty = false;
                        renderModalBody();
                        toast(`Kolom "${c.label}" dihapus`);
                      } catch (ex) {
                        errEl.textContent = ex.message;
                        errEl.hidden = false;
                      }
                    },
                  }, '×')));
        }),
      );
    }

    const addForm = h('form', {
      class: 'col-add-form',
      onsubmit: async (e) => {
        e.preventDefault();
        const lbl = newLabelIn.value.trim();
        if (!lbl) return;
        addBtn.disabled = true;
        await quickAdd(lbl, newColorIn.value);
        newLabelIn.value = '';
        addBtn.disabled = false;
      },
    }, newLabelIn, newColorIn, addBtn);

    dlg.replaceChildren(
      h('div', { class: 'dlg-in wide' },
        h('h2', {}, 'Kelola Kolom Kanban'),
        h('p', { class: 'intro' }, 'Tambahkan kolom khusus untuk project ini (mis. Design Ready, BE Ready, FE Ready) dan atur urutannya. Kolom berlaku per project & otomatis dikenali oleh MCP Agent.'),
        h('div', { class: 'field', style: { marginBottom: '10px' } },
          h('span', {}, 'Tambah Cepat (Preset Tim Dev)'),
          presetsWrap),
        h('div', { class: 'field', style: { marginBottom: '12px' } },
          h('span', {}, 'Atau Buat Kolom Custom'),
          addForm),
        errEl,
        h('div', { class: 'field' },
          h('span', {}, `Kolom Aktif (${boardCols().length}/12)`),
          listWrap),
        h('div', { class: 'actions-row' },
          h('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, 'Tutup'),
          saveOrderBtn)));

    renderModalBody();
    dlg.showModal();
  }

  function taskCard(t) {
    const cols = boardCols();
    const over = t.due && t.status !== 'done' && t.due <= todayStr();
    const idx = cols.findIndex((c) => c.id === t.status);
    const linksCount = (t.links || []).length;
    const commentsCount = (t.comments || []).length;
    const hasMedia = /<(img|table)\b|ne-file/i.test(t.desc || '') || (t.comments || []).some((c) => Array.isArray(c.attachments) && c.attachments.length > 0);
    const bCount = blockersOf(t).length;
    const pics = assigneesOf(t);
    const isSelected = ui.drawerTaskId === t.id;
    const mv = (to, label) => h('button', {
      title: 'Pindah ke ' + cols[to].label, 'aria-label': label,
      onclick: (e) => { e.stopPropagation(); moveTask(t.id, cols[to].id); },
    }, label);

    return h('div', {
      id: 'card-' + t.id,
      class: 'tcard prio-' + t.priority + (bCount ? ' has-blocker' : '') + (isSelected ? ' is-selected' : ''),
      draggable: 'true',
      dataset: { id: t.id, q: taskText(t) },
      onclick: () => openTaskDrawer(t),
      ondragstart: (e) => {
        dragging = true; dragId = t.id;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', t.id);
        e.currentTarget.classList.add('dragging');
      },
      ondragend: (e) => { e.currentTarget.classList.remove('dragging'); dragging = false; dragId = null; clearDrop(); },
    },
    isSelected && h('div', { class: 'tcard-active-tag' }, `Dibuka · #${t.id}`),
    h('div', { class: 'tt' }, t.title),
    h('div', { class: 'tmeta' },
      bCount > 0 && badge(bCount > 1 ? `${bCount} Blocker` : 'Blocker', 'over'),
      hasMedia && badge('📎 Media', ''),
      commentsCount > 0 && badge(`${commentsCount} Komentar`, ''),
      linksCount > 0 && badge(`${linksCount} Link`, ''),
      t.origin === 'change' && badge('CR', 'cr'),
      t.priority === 'high' && badge('High', 'prio-high'),
      t.due && badge(fmtShort(t.due), over ? 'over' : ''),
      pics.length > 0 && h('div', { class: 'card-avatars', title: `PIC: ${pics.join(', ')}` },
        pics.map((p) => h('span', { class: 'avatar', title: `PIC: ${p}` }, initials(p))))),
    h('div', { class: 'mv' }, idx > 0 && mv(idx - 1, '←'), idx >= 0 && idx < cols.length - 1 && mv(idx + 1, '→')));
  }

  function column(ph, col) {
    const sid = col.id;
    const label = col.label;
    const ts = tasksOf(ph.id).filter((t) => t.status === sid).sort((a, b) => a.order - b.order);
    const body = h('div', { class: 'col-body', dataset: { status: sid } }, ts.map(taskCard));
    body.addEventListener('dragover', (e) => {
      if (!dragId) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      showDrop(body, e.clientY);
    });
    body.addEventListener('dragleave', (e) => { if (!body.contains(e.relatedTarget)) clearDrop(); });
    body.addEventListener('drop', (e) => {
      e.preventDefault();
      const id = dragId;
      const { i } = dropIndex(body, e.clientY);
      clearDrop();
      dragging = false; dragId = null;
      if (id) moveTask(id, sid, i);
    });
    const isBacklog = sid === 'backlog';
    return h('section', { class: 'col' + (isBacklog ? ' col-backlog' : '') + ' col-clr-' + (col.color || 'neutral') },
      h('div', { class: 'col-head' },
        statusSvg(sid),
        h('span', { class: 'col-head-lbl' }, label),
        isBacklog && h('span', { class: 'col-tag', title: 'Tempat menampung ide & rencana fitur' }, 'Ide'),
        h('span', { class: 'count' }, ts.length),
        h('button', {
          title: isBacklog ? 'Tambah ide ke Backlog' : (ph.locked ? 'Ajukan perubahan' : `Tambah task ke ${label}`),
          onclick: () => taskDialog(ph, sid),
        }, '+')),
      body);
  }

  function applyFilter() {
    const q = ui.q.trim().toLowerCase();
    document.querySelectorAll('.col').forEach((col) => {
      let n = 0;
      col.querySelectorAll('.tcard').forEach((c) => {
        const show = !q || c.dataset.q.includes(q);
        c.hidden = !show;
        if (show) n++;
      });
      const cnt = col.querySelector('.count');
      if (cnt) cnt.textContent = n;
    });
  }

  function kanbanView() {
    const ps = phases();
    if (!ps.length) {
      return h('div', { class: 'panel empty' },
        h('p', { style: { marginBottom: '10px' } }, 'Belum ada phase.'),
        h('button', { class: 'btn primary small', onclick: () => phaseDialog() }, '+ Buat Phase'));
    }
    const ph = ps.find((p) => p.id === ui.phaseId) || currentPhase();
    const cols = boardCols();
    const boardEl = h('div', { class: 'board' },
      cols.map((c) => column(ph, c)),
      cols.length < 12 && h('button', {
        type: 'button',
        class: 'col-add-ghost',
        title: 'Tambah kolom Kanban baru',
        onclick: () => columnsDialog(),
      }, '+ Tambah Kolom'));

    // Simpan posisi scroll horizontal & dukung drag-to-pan pada area kosong board
    boardEl.addEventListener('scroll', () => { ui.boardScrollLeft = boardEl.scrollLeft; }, { passive: true });
    boardEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.target.closest('.tcard, button, input, select, a, .col-head')) return;
      const startX = e.clientX;
      const startScroll = boardEl.scrollLeft;
      boardEl.classList.add('panning');
      const onMove = (ev) => {
        boardEl.scrollLeft = startScroll - (ev.clientX - startX);
        ui.boardScrollLeft = boardEl.scrollLeft;
      };
      const onUp = () => {
        boardEl.classList.remove('panning');
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
    // Auto-scroll horizontal saat menyeret card mendekati tepi kiri/kanan board
    boardEl.addEventListener('dragover', (e) => {
      if (!dragId) return;
      const rect = boardEl.getBoundingClientRect();
      const edge = 72;
      if (e.clientX < rect.left + edge) boardEl.scrollLeft -= 18;
      else if (e.clientX > rect.right - edge) boardEl.scrollLeft += 18;
    });

    return h('div', { class: 'wrap' },
      projectInfoBar(),
      h('div', { class: 'kanban-section' },
        h('div', { class: 'toolbar' },
        h('select', {
          'aria-label': 'Pilih phase',
          onchange: (e) => { ui.phaseId = e.target.value; store.set('phaseId', ui.phaseId); render(); },
        }, ps.map((p) => h('option', { value: p.id, selected: p.id === ph.id }, p.name + (p.status === 'active' ? ' · Berjalan' : p.status === 'done' ? ' · Selesai' : '')))),
        h('span', { class: 'muted small' }, `${fmt(ph.start)} – ${fmt(ph.end)} (${days(ph)}h)`),
        ph.locked && badge('Locked', 'lock'),
        h('button', { class: 'btn small ghost', onclick: () => { ui.view = 'timeline'; ui.drawerTaskId = null; store.set('view', 'timeline'); syncUrlWithDrawer(null); render(); setTimeout(() => jumpToPhase(ph.id), 40); } }, '← Timeline'),
        h('input', {
          type: 'search', placeholder: 'Filter task / blocker…', value: ui.q, 'aria-label': 'Filter task',
          oninput: (e) => { ui.q = e.target.value; applyFilter(); },
        }),
        S.trashCount > 0 && h('button', { class: 'btn small ghost', onclick: () => trashDialog(), title: 'Pulihkan task/phase yang terhapus' }, `Sampah (${S.trashCount})`),
        h('button', { class: 'btn small', onclick: () => columnsDialog(), title: 'Tambah / atur kolom Kanban (BE Ready, FE Ready, Design Ready, dll)' }, '+ Kolom'),
        ph.locked
          ? h('button', { class: 'btn small', onclick: () => crDialog(ph.id) }, '+ Change Request')
          : h('button', { class: 'btn primary small', onclick: () => taskDialog(ph) }, '+ Task')),
        boardEl));
  }

  /* ======================= RENDER & INIT ======================= */
  function render() {
    const y = window.scrollY;
    const prevBoard = document.querySelector('.board');
    if (prevBoard) ui.boardScrollLeft = prevBoard.scrollLeft;
    const drawerBody = document.querySelector('.drawer-body');
    const dy = drawerBody ? drawerBody.scrollTop : 0;

    updateUserButton();
    updateNotifButton();
    updateLogBadge();
    const appMain = $('#app');
    if (appMain) appMain.classList.toggle('is-kanban', !ui.needLogin && ui.view === 'kanban');
    if (ui.needLogin) {
      closeInbox();
      closeAccountSheet();
      appMain.replaceChildren(loginView());
      renderDrawer();
      return;
    }

    const isSuper = Boolean((S.me && S.me.isSuperAdmin) || (S.me && S.me.user === 'admin'));
    if (ui.view === 'admin' && !isSuper) {
      ui.view = 'timeline';
    }
    if (!isSuper && (!Array.isArray(S.tenants) || !S.tenants.length)) {
      appMain.replaceChildren(
        h('div', { class: 'panel empty', style: { padding: '40px 20px' } },
          h('p', {}, 'Akun Anda belum memiliki akses ke project mana pun.'),
          h('p', { class: 'small muted', style: { marginTop: '6px' } }, 'Hubungi Admin untuk mendapatkan akses project, atau klik nama akun Anda di kanan atas untuk ganti password / logout.')),
      );
      renderDrawer();
      return;
    }
    appMain.replaceChildren(
      ui.view === 'admin'
        ? adminDashboardView()
        : (ui.view === 'kanban' ? kanbanView() : timelineView()),
    );
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.view === ui.view));
    const pend = S.changes.filter((c) => c.status === 'pending').length;
    const pb = $('#pending-badge');
    pb.textContent = pend;
    pb.hidden = !pend;
    if (ui.view === 'kanban') {
      applyFilter();
      const newBoard = document.querySelector('.board');
      if (newBoard && ui.boardScrollLeft) newBoard.scrollLeft = ui.boardScrollLeft;
    }
    renderDrawer();
    const newDrawerBody = document.querySelector('.drawer-body');
    if (newDrawerBody && dy) newDrawerBody.scrollTop = dy;
    window.scrollTo(0, y);
  }

  function init() {
    applyTheme();
    updateNotifButton();
    $('#btn-theme').addEventListener('click', () => {
      ui.theme = ui.theme === 'dark' ? 'light' : 'dark';
      store.set('theme', ui.theme);
      applyTheme();
    });
    const btnNotif = $('#btn-notif');
    if (btnNotif) {
      btnNotif.addEventListener('click', () => {
        if (ui.needLogin) return;
        if (ui.inboxOpen) closeInbox();
        else openInbox('project');
      });
    }
    const tenantSelect = $('#tenant-select');
    if (tenantSelect) {
      tenantSelect.addEventListener('change', (e) => {
        if (e.target.value) switchTenant(e.target.value);
      });
    }
    $('#btn-user').addEventListener('click', () => {
      if (ui.needLogin) return;
      if (ui.accountOpen) closeAccountSheet();
      else openAccountSheet('mcp');
    });
    $('#tabs').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-view]');
      if (!b) return;
      ui.view = b.dataset.view;
      ui.drawerTaskId = null;
      store.set('view', ui.view);
      if (ui.view === 'admin') ui.adminOverview = null;
      syncUrlWithDrawer(null);
      render();
    });
    $('#btn-log').addEventListener('click', logDialog);
    $('#btn-export').addEventListener('click', () => {
      window.location.href = '/api/export?tenant=' + encodeURIComponent(currentTenantSlug());
    });
    $('#btn-reset').addEventListener('click', resetDialog);
    $('#file-import').addEventListener('change', safe(async (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      let data;
      try { data = JSON.parse(await f.text()); } catch (_) { throw new Error('File bukan JSON yang valid'); }
      const tName = (S.tenant && S.tenant.name) || currentTenantSlug();
      if (!confirm(`Semua data pada project "${tName}" saat ini akan diganti dengan isi file backup. Lanjutkan?`)) return;
      await mutate('POST', '/api/import', data);
      toast(`Backup berhasil dipulihkan ke project "${tName}"`);
    }));
    const dlg = $('#dlg');
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    const backdrop = $('#drawer-backdrop');
    if (backdrop) backdrop.addEventListener('click', () => { ui.returnToInbox = false; closeTaskDrawer(); });
    const inboxBackdrop = $('#inbox-backdrop');
    if (inboxBackdrop) inboxBackdrop.addEventListener('click', () => closeInbox());
    const acctBackdrop = $('#account-backdrop');
    if (acctBackdrop) acctBackdrop.addEventListener('click', () => closeAccountSheet());
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !dlg.open) {
        if (document.getElementById('ne-lightbox')) return;
        if (ui.accountOpen) closeAccountSheet();
        else if (ui.inboxOpen) closeInbox();
        else if (ui.drawerTaskId) { ui.returnToInbox = false; closeTaskDrawer(); }
      }
    });
    document.addEventListener('dragend', () => { dragging = false; dragId = null; clearDrop(); }, true);

    window.addEventListener('popstate', async () => {
      const r = parseRouteFromPath();
      if (r.tenant && r.tenant !== currentTenantSlug()) {
        ui.tenant = r.tenant;
        store.set('tenant', r.tenant);
        if (r.view) { ui.view = r.view; store.set('view', r.view); }
        ui.pendingRouteTaskId = r.cardId || null;
        try {
          S = await api('GET', '/api/state');
          syncTenantFromState(S);
          if (S.log && S.log[0]) ui.lastSeenLogTs = S.log[0].ts;
          applyRouteCardIfNeeded();
          render();
        } catch (_) { /* abaikan */ }
        return;
      }
      if (r.cardId) {
        const t = S.tasks.find((x) => x.id === r.cardId);
        if (t) openTaskDrawer(t, false);
      } else {
        if (ui.drawerTaskId) ui.drawerTaskId = null;
        if (r.view && r.view !== ui.view) {
          ui.view = r.view;
          store.set('view', ui.view);
        }
        render();
      }
    });

    // Adaptive polling: 5 detik saat tab aktif, 30 detik saat tab di background (hemat CPU server 0.5 core)
    let pollTimer = null;
    async function pollRev() {
      if (dragging || ui.needLogin) return;
      try {
        const r = await api('GET', '/api/rev');
        if (r.rev !== S.rev) {
          const nextState = await api('GET', '/api/state');
          syncTenantFromState(nextState);
          const newLogs = (nextState.log || []).filter((l) => !ui.lastSeenLogTs || l.ts > ui.lastSeenLogTs);
          if (nextState.log && nextState.log[0]) ui.lastSeenLogTs = nextState.log[0].ts;
          S = nextState;

          const meUser = (nextState.me && nextState.me.user) || (S.me && S.me.user) || '';
          const externalLogs = newLogs.filter((l) => !(l.by && l.by === meUser && !l.via));
          if (externalLogs.length > 0) {
            ui.unreadLogs += externalLogs.length;
            updateLogBadge();
            const top = r.latestLog && !(r.latestLog.by === meUser && !r.latestLog.via)
              ? r.latestLog
              : externalLogs[0];
            showNotifBanner(top, externalLogs.length);
          }

          const a = document.activeElement;
          const isTyping = Boolean(a && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable));
          const hasPendingCmt = Boolean(ui.drawerTaskId && document.querySelector('#drawer .cmt-pending-bar:not([hidden])'));
          if (!dlg.open && !isTyping && !hasPendingCmt) {
            render();
          }
        }
      } catch (_) { /* abaikan */ }
    }
    function schedulePoll() {
      clearTimeout(pollTimer);
      pollTimer = setTimeout(async () => {
        await pollRev();
        schedulePoll();
      }, document.hidden ? 30000 : 5000);
    }
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        pollRev().finally(schedulePoll);
      } else {
        schedulePoll();
      }
    });
    schedulePoll();

    api('GET', '/api/state').then((d) => {
      S = d;
      syncTenantFromState(S);
      if (S.log && S.log[0]) ui.lastSeenLogTs = S.log[0].ts;
      syncUnreadFromLogs(S.log || []);
      applyRouteCardIfNeeded();
      render();
    }).catch((e) => {
      if (!ui.needLogin) {
        $('#app').replaceChildren(h('p', { class: 'empty' }, 'Gagal memuat data: ' + e.message));
      }
    });
  }

  init();
})();
