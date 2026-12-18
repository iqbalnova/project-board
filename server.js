'use strict';
/*
 * Kanban + Timeline Phase
 * Tanpa dependency: hanya modul bawaan Node. Data disimpan di satu file JSON.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const createStorageClient = require('./s3');

// Muat file .env lokal secara otomatis jika ada (tanpa dependency dotenv)
const ENV_FILE = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE)) {
  for (const line of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

const PORT = parseInt(process.env.PORT, 10) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const DB_FILE = path.join(DATA_DIR, 'db.json');
const MULTI_FILE = path.join(DATA_DIR, 'multi_db.json');
const MAX_BODY = 5 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_UPLOAD_BYTES = 3.5 * 1024 * 1024;
const MAX_DESC_LEN = 40000;
const LOG_LIMIT = 2000;
const TRASH_LIMIT = 100;
const TRASH_TTL_MS = 30 * 86400000;
const LOGIN_RATE_LIMIT = parseInt(process.env.LOGIN_RATE_LIMIT, 10) || 15;
const MCP_RATE_LIMIT = parseInt(process.env.MCP_RATE_LIMIT, 10) || 120;
const DAY = 86400000;

let Pool = null;
try { ({ Pool } = require('pg')); } catch (_) { /* fallback file lokal jika pg belum terpasang */ }

/* ---------- Super Admin & initial seed dari environment variable ---------- */
const SUPER_ADMIN_USER = (process.env.SUPER_ADMIN_USER || process.env.ADMIN_USER || process.env.APP_USER || 'admin').trim().toLowerCase() || 'admin';
const SUPER_ADMIN_PASSWORD = (process.env.SUPER_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD || process.env.APP_PASSWORD || 'admin123').trim();

function loadUsersFromEnv() {
  const map = new Map();
  map.set(SUPER_ADMIN_USER, SUPER_ADMIN_PASSWORD);
  const rawList = process.env.APP_USERS || '';
  for (const part of rawList.split(/[,;\r\n]+/)) {
    const item = part.trim();
    if (!item) continue;
    const idx = item.indexOf(':');
    if (idx <= 0) continue;
    const u = item.slice(0, idx).trim().toLowerCase();
    const p = item.slice(idx + 1).trim();
    if (u && p) map.set(u, p);
  }
  return map;
}

const USERS = loadUsersFromEnv();
const AUTH_REQUIRED = true;
const SECRET_SEED = [
  process.env.TOKEN_SECRET || '',
  process.env.DATABASE_URL || '',
  process.env.DB_HOST || '',
  process.env.DB_PASSWORD || '',
  `${SUPER_ADMIN_USER}:${SUPER_ADMIN_PASSWORD}`,
].join('::');
const TOKEN_SECRET = crypto.createHash('sha256').update(SECRET_SEED).digest();

const TASK_STATUS = ['backlog', 'todo', 'doing', 'review', 'done'];
const COLUMN_COLORS = ['muted', 'neutral', 'blue', 'violet', 'amber', 'green', 'rose'];
const MAX_COLUMNS = 12;
const DEFAULT_COLUMNS = [
  { id: 'backlog', label: 'Backlog', color: 'muted', kind: 'backlog' },
  { id: 'todo', label: 'To Do', color: 'neutral', kind: 'active' },
  { id: 'doing', label: 'In Progress', color: 'blue', kind: 'active' },
  { id: 'review', label: 'Review', color: 'amber', kind: 'active' },
  { id: 'done', label: 'Done', color: 'green', kind: 'done' },
];
const PRIORITY = ['low', 'medium', 'high'];
const PHASE_STATUS = ['planned', 'active', 'done'];

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (m) => new HttpError(400, m);
const conflict = (m) => new HttpError(409, m);
const notFound = (m) => new HttpError(404, m);
const forbidden = (m) => new HttpError(403, m);

/* ---------- util ---------- */
const uid = () => crypto.randomBytes(4).toString('hex');
const now = () => new Date().toISOString();
const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));
const addDays = (s, n) => new Date(Date.parse(s + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const diffDays = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY);
const todayStr = () => new Date().toISOString().slice(0, 10);

const mediaStore = createStorageClient({ dataDir: DATA_DIR });

const ALLOWED_UPLOAD_MIMES = {
  'image/webp': { ext: 'webp', isImage: true },
  'image/jpeg': { ext: 'jpg', isImage: true },
  'image/png': { ext: 'png', isImage: true },
  'image/gif': { ext: 'gif', isImage: true },
  'application/pdf': { ext: 'pdf', isImage: false },
  'text/plain': { ext: 'txt', isImage: false },
  'text/csv': { ext: 'csv', isImage: false },
  'application/json': { ext: 'json', isImage: false },
  'application/zip': { ext: 'zip', isImage: false },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': { ext: 'docx', isImage: false },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { ext: 'xlsx', isImage: false },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': { ext: 'pptx', isImage: false },
  'application/msword': { ext: 'doc', isImage: false },
  'application/vnd.ms-excel': { ext: 'xls', isImage: false },
};

function verifyImageMagicBytes(mime, buf) {
  if (!buf || buf.length < 12) return false;
  if (mime === 'image/webp') {
    return buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP';
  }
  if (mime === 'image/jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === 'image/png') {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (mime === 'image/gif') {
    const hdr = buf.slice(0, 6).toString('ascii');
    return hdr === 'GIF87a' || hdr === 'GIF89a';
  }
  return true;
}

function sanitizeRichDesc(v) {
  if (typeof v !== 'string') return '';
  let s = v.trim().slice(0, MAX_DESC_LEN);
  // Buang tag berbahaya & event handler inline agar aman dari XSS sambil mempertahankan format Notion
  s = s.replace(/<\s*(script|iframe|object|embed|style|svg|math|form|meta|link|base)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '');
  s = s.replace(/<\s*(script|iframe|object|embed|style|svg|math|form|meta|link|base)\b[^>]*\/?>/gi, '');
  s = s.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  s = s.replace(/(href|src)\s*=\s*(["'])\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"']*\2/gi, '$1=$2#$2');
  // Izinkan hanya style width aman (mis. hasil resize gambar ala Notion), buang style berbahaya lain
  s = s.replace(/\s+style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, (_, d1, d2) => {
    const raw = (d1 !== undefined ? d1 : d2) || '';
    const wm = raw.match(/^\s*width\s*:\s*(\d{1,4}(?:\.\d+)?(?:%|px))\s*;?\s*$/i);
    return wm ? ` style="width: ${wm[1]}"` : '';
  });
  return s;
}

function extractTenantMediaKeys(htmlOrText, attachments, tenantSlug) {
  const keys = new Set();
  if (!tenantSlug) return keys;
  const escaped = tenantSlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`/api/files/${escaped}/([a-zA-Z0-9._-]{4,120})`, 'g');
  const scan = (strVal) => {
    if (typeof strVal !== 'string' || !strVal) return;
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(strVal)) !== null) {
      keys.add(`boards/${tenantSlug}/${m[1]}`);
    }
  };
  scan(htmlOrText);
  if (Array.isArray(attachments)) {
    for (const a of attachments) {
      if (a && typeof a.url === 'string') scan(a.url);
    }
  }
  return keys;
}

function collectTaskMediaKeys(t, tenantSlug, out = new Set()) {
  if (!t || !tenantSlug) return out;
  for (const k of extractTenantMediaKeys(t.desc, null, tenantSlug)) out.add(k);
  if (Array.isArray(t.comments)) {
    for (const c of t.comments) {
      for (const k of extractTenantMediaKeys(c && c.text, c && c.attachments, tenantSlug)) out.add(k);
    }
  }
  return out;
}

function collectBoardMediaKeys(board, tenantSlug) {
  const out = new Set();
  if (!board || !tenantSlug) return out;
  for (const t of (board.tasks || [])) collectTaskMediaKeys(t, tenantSlug, out);
  for (const tr of (board.trash || [])) {
    if (!tr) continue;
    if (tr.type === 'task' && tr.item) collectTaskMediaKeys(tr.item, tenantSlug, out);
    if (tr.type === 'phase' && Array.isArray(tr.tasks)) {
      for (const t of tr.tasks) collectTaskMediaKeys(t, tenantSlug, out);
    }
  }
  return out;
}

async function cleanupUnreferencedMedia(board, tenantSlug, candidateKeys) {
  if (!candidateKeys || !candidateKeys.size || !tenantSlug) return 0;
  const stillUsed = collectBoardMediaKeys(board, tenantSlug);
  let deleted = 0;
  for (const key of candidateKeys) {
    if (stillUsed.has(key)) continue;
    try {
      await mediaStore.deleteObject(key);
      deleted++;
    } catch (e) {
      console.error(`[Media Cleanup] Gagal menghapus ${key}:`, e.message);
    }
  }
  return deleted;
}

function normalizeAttachments(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((a) => a && str(a.url, 1000))
    .slice(0, 20)
    .map((a) => ({
      id: String(a.id || uid()),
      name: str(a.name, 160) || 'file',
      url: str(a.url, 1000),
      mime: str(a.mime, 120) || 'application/octet-stream',
      size: Number.isFinite(a.size) ? a.size : 0,
      isImage: Boolean(a.isImage || /^image\//i.test(a.mime || '')),
    }));
}

/* ---------- database ---------- */
const TEAMS_EVENTS = ['blocker', 'comment', 'cr', 'status', 'task', 'phase'];
const DEFAULT_TEAMS_EVENTS = ['blocker', 'comment', 'cr', 'status'];
const SILENT_DEFAULT_COLUMNS = new Set(['backlog', 'todo', 'doing']);
const DEFAULT_TEAMS_DEBOUNCE_SEC = 10;

function isPrivateOrLocalHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h === '::1' || h === '0.0.0.0' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  return false;
}

function validateTeamsWebhookUrl(rawUrl) {
  const s = str(rawUrl, 2000);
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch (_) { throw bad('URL Teams Webhook tidak valid'); }
  const allowLocalTest = process.env.ALLOW_HTTP_WEBHOOK_TEST === '1' && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  if (!allowLocalTest) {
    if (u.protocol !== 'https:') throw bad('URL Teams Webhook wajib menggunakan https://');
    if (isPrivateOrLocalHost(u.hostname)) throw bad('URL Teams Webhook tidak boleh mengarah ke alamat lokal/internal');
  }
  return u.toString();
}

function normalizeTeamsWebhook(raw, strict = false) {
  if (!raw || typeof raw !== 'object') {
    return {
      url: '',
      enabled: false,
      events: [...DEFAULT_TEAMS_EVENTS],
      statusColumns: null, // null = otomatis hanya kolom Handoff & Selesai (selain backlog/todo/doing)
      debounceSec: DEFAULT_TEAMS_DEBOUNCE_SEC,
      publicUrl: '',
    };
  }
  let url = '';
  if (strict) {
    url = validateTeamsWebhookUrl(raw.url || '');
  } else {
    try { url = validateTeamsWebhookUrl(raw.url || ''); } catch (_) { url = ''; }
  }
  const events = Array.isArray(raw.events)
    ? Array.from(new Set(raw.events.filter((e) => TEAMS_EVENTS.includes(e))))
    : [...DEFAULT_TEAMS_EVENTS];
  const statusColumns = Array.isArray(raw.statusColumns)
    ? Array.from(new Set(raw.statusColumns.map((x) => colSlug(x)).filter(Boolean)))
    : null;
  const rawDeb = Number(raw.debounceSec);
  const debounceSec = Number.isFinite(rawDeb)
    ? Math.max(0, Math.min(60, Math.round(rawDeb)))
    : DEFAULT_TEAMS_DEBOUNCE_SEC;
  let publicUrl = str(raw.publicUrl, 300).replace(/\/+$/, '');
  if (publicUrl && !/^https?:\/\//i.test(publicUrl)) publicUrl = '';
  return {
    url,
    enabled: Boolean(raw.enabled && url),
    events,
    statusColumns,
    debounceSec,
    publicUrl,
  };
}

function colSlug(s) {
  return String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
}

function normalizeColumns(raw) {
  const list = Array.isArray(raw) && raw.length ? raw : DEFAULT_COLUMNS;
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = colSlug(item.id || item.label);
    const label = str(item.label, 40) || id;
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    const kind = id === 'backlog' ? 'backlog' : (id === 'done' ? 'done' : 'active');
    const defCol = DEFAULT_COLUMNS.find((c) => c.id === id);
    const color = COLUMN_COLORS.includes(item.color) ? item.color : (defCol ? defCol.color : 'violet');
    out.push({ id, label, color, kind });
    if (out.length >= MAX_COLUMNS) break;
  }
  if (!seen.has('backlog')) out.unshift({ ...DEFAULT_COLUMNS[0] });
  if (!seen.has('todo')) {
    const idxB = out.findIndex((c) => c.id === 'backlog');
    out.splice(idxB + 1, 0, { ...DEFAULT_COLUMNS[1] });
  }
  if (!seen.has('done')) out.push({ ...DEFAULT_COLUMNS[4] });
  return out;
}

function boardColumns(board) {
  if (!board || !Array.isArray(board.columns) || !board.columns.length) return DEFAULT_COLUMNS;
  return board.columns;
}

function isValidStatus(board, st) {
  return typeof st === 'string' && boardColumns(board).some((c) => c.id === st);
}

function columnLabel(board, st) {
  const found = boardColumns(board).find((c) => c.id === st);
  return found ? found.label : (STATUS_NAME_ID[st] || st || '');
}

function seed() {
  const t = todayStr();
  return {
    rev: 1,
    projectDesc: '',
    projectLinks: [],
    teamsWebhook: normalizeTeamsWebhook(null),
    columns: DEFAULT_COLUMNS.map((c) => ({ ...c })),
    phases: [{ id: uid(), name: 'Phase 1', goal: '', start: t, end: addDays(t, 13), status: 'active', locked: false, approvedAt: null, baselineCount: 0 }],
    tasks: [], changes: [], log: [], trash: [],
  };
}

function normalize(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('format data tidak valid');
  for (const k of ['phases', 'tasks', 'changes', 'log']) {
    if (d[k] !== undefined && !Array.isArray(d[k])) throw new Error(`"${k}" harus berupa array`);
  }
  const phases = (d.phases || []).map((p, i) => {
    if (!p || !p.id || !str(p.name) || !isDate(p.start) || !isDate(p.end)) throw new Error(`phase #${i + 1} tidak valid`);
    return {
      id: String(p.id), name: str(p.name, 80), goal: str(p.goal, 500), start: p.start, end: p.end,
      status: PHASE_STATUS.includes(p.status) ? p.status : 'planned',
      locked: !!p.locked, approvedAt: p.approvedAt || null, baselineCount: Number.isInteger(p.baselineCount) ? p.baselineCount : 0,
    };
  });
  const columns = normalizeColumns(d.columns);
  const validColIds = new Set(columns.map((c) => c.id));
  const ids = new Set(phases.map((p) => p.id));
  const tasks = (d.tasks || []).map((t, i) => {
    if (!t || !t.id || !str(t.title) || !ids.has(t.phaseId)) throw new Error(`task #${i + 1} tidak valid`);
    const links = Array.isArray(t.links)
      ? t.links.filter((l) => l && str(l.url, 1000)).slice(0, 20).map((l) => ({
          id: String(l.id || uid()),
          title: str(l.title, 120) || str(l.url, 120),
          url: str(l.url, 1000),
        }))
      : [];
    const rawComments = Array.isArray(t.comments) ? t.comments : (Array.isArray(t.updates) ? t.updates : []);
    const comments = rawComments
      .filter((c) => c && (str(c.text, 1000) || (Array.isArray(c.attachments) && c.attachments.length)))
      .slice(0, 100)
      .map((c) => ({
        id: String(c.id || uid()),
        user: str(c.user || c.role, 60) || 'user',
        text: str(c.text, 1000),
        attachments: normalizeAttachments(c.attachments),
        mentions: Array.isArray(c.mentions) ? c.mentions.map((x) => str(x, 60)).filter(Boolean) : [],
        ts: typeof c.ts === 'string' ? c.ts : now(),
        via: c.via === 'mcp' ? 'mcp' : '',
        agent: str(c.agent, 60),
      }));
    const rawBlockers = Array.isArray(t.blockers)
      ? t.blockers
      : (typeof t.blocker === 'string' && t.blocker.trim() ? [{ id: uid(), text: t.blocker.trim(), by: 'tim', ts: t.updatedAt || now() }] : []);
    const blockers = rawBlockers
      .filter((b) => b && str(b.text, 500))
      .slice(0, 30)
      .map((b) => ({
        id: String(b.id || uid()),
        text: str(b.text, 500),
        by: str(b.by, 60) || 'tim',
        ts: typeof b.ts === 'string' ? b.ts : now(),
        via: b.via === 'mcp' ? 'mcp' : '',
        agent: str(b.agent, 60),
      }));
    let assignees = [];
    if (Array.isArray(t.assignees)) {
      assignees = t.assignees.map((x) => str(x, 60)).filter(Boolean);
    } else if (typeof t.assignee === 'string' && t.assignee.trim()) {
      assignees = t.assignee.split(/[,;]+/).map((x) => str(x.trim(), 60)).filter(Boolean);
    }
    return {
      id: String(t.id), phaseId: t.phaseId, title: str(t.title, 200), desc: sanitizeRichDesc(t.desc),
      blockers,
      links, comments,
      attachments: normalizeAttachments(t.attachments),
      status: validColIds.has(t.status) ? t.status : 'todo',
      priority: PRIORITY.includes(t.priority) ? t.priority : 'medium',
      assignees,
      assignee: assignees.join(', '),
      due: isDate(t.due) ? t.due : '',
      origin: t.origin === 'change' ? 'change' : 'baseline', crId: t.crId || null,
      createdAt: t.createdAt || now(), updatedAt: t.updatedAt || now(),
      createdBy: str(t.createdBy, 60),
      createdVia: t.createdVia === 'mcp' ? 'mcp' : '',
      createdAgent: str(t.createdAgent, 60),
      updatedBy: str(t.updatedBy, 60),
      updatedVia: t.updatedVia === 'mcp' ? 'mcp' : '',
      updatedAgent: str(t.updatedAgent, 60),
      order: Number.isFinite(t.order) ? t.order : i,
    };
  });
  const changes = (d.changes || []).map((c, i) => {
    if (!c || !c.id || !str(c.title)) throw new Error(`change request #${i + 1} tidak valid`);
    return {
      id: String(c.id), title: str(c.title, 200), desc: str(c.desc, 4000), requestedBy: str(c.requestedBy, 80),
      reason: str(c.reason, 1000), phaseId: c.phaseId || null, phaseName: str(c.phaseName, 80),
      status: ['pending', 'approved', 'rejected'].includes(c.status) ? c.status : 'pending',
      decision: ['current', 'next'].includes(c.decision) ? c.decision : null,
      decidedPhaseId: c.decidedPhaseId || null, decidedPhaseName: str(c.decidedPhaseName, 80),
      decisionNote: str(c.decisionNote, 1000), extendDays: Number.isInteger(c.extendDays) ? c.extendDays : 0,
      taskId: c.taskId || null, createdAt: c.createdAt || now(), decidedAt: c.decidedAt || null,
    };
  });
  const log = (d.log || [])
    .filter((l) => l && typeof l.ts === 'string' && typeof l.text === 'string')
    .slice(0, LOG_LIMIT)
    .map((l) => ({
      ts: l.ts,
      text: l.text,
      by: typeof l.by === 'string' ? l.by : '',
      via: l.via === 'mcp' ? 'mcp' : '',
      agent: str(l.agent, 60),
      taskId: typeof l.taskId === 'string' ? l.taskId : null,
      assignees: Array.isArray(l.assignees) ? l.assignees.map((x) => str(x, 60)).filter(Boolean) : [],
      ...(typeof l.coalesceKey === 'string' && l.coalesceKey ? { coalesceKey: str(l.coalesceKey, 40) } : {}),
      ...(Array.isArray(l.fields) && l.fields.length ? { fields: l.fields.map((x) => str(x, 40)).filter(Boolean) } : {}),
      ...(typeof l.phaseId === 'string' && l.phaseId ? { phaseId: str(l.phaseId, 60) } : {}),
      ...(typeof l.initialRange === 'string' && l.initialRange ? { initialRange: str(l.initialRange, 40) } : {}),
      ...(Array.isArray(l.mentions) && l.mentions.length ? { mentions: l.mentions.map((x) => str(x, 60)).filter(Boolean) } : {}),
    }));
  const projectDesc = str(d.projectDesc, 2000);
  const projectLinks = Array.isArray(d.projectLinks)
    ? d.projectLinks.filter((l) => l && str(l.url, 1000)).slice(0, 20).map((l) => ({
        id: String(l.id || uid()),
        title: str(l.title, 120) || str(l.url, 120),
        url: str(l.url, 1000),
      }))
    : [];
  const trashCutoff = Date.now() - TRASH_TTL_MS;
  const trash = Array.isArray(d.trash)
    ? d.trash
        .filter((x) => x && (x.type === 'task' || x.type === 'phase') && x.item && (!x.deletedAt || Date.parse(x.deletedAt) >= trashCutoff))
        .slice(0, TRASH_LIMIT)
        .map((x) => ({
          id: String(x.id || uid()),
          type: x.type,
          deletedAt: typeof x.deletedAt === 'string' ? x.deletedAt : now(),
          deletedBy: str(x.deletedBy, 60),
          deletedVia: x.deletedVia === 'mcp' ? 'mcp' : '',
          deletedAgent: str(x.deletedAgent, 60),
          phaseName: str(x.phaseName, 80),
          item: x.item,
          tasks: x.type === 'phase' && Array.isArray(x.tasks) ? x.tasks : undefined,
        }))
    : [];
  const teamsWebhook = normalizeTeamsWebhook(d.teamsWebhook, false);
  return { rev: Number.isInteger(d.rev) ? d.rev : 1, projectDesc, projectLinks, teamsWebhook, columns, phases, tasks, changes, log, trash };
}

const RESERVED_SLUGS = new Set(['api', 'mcp', 'card', 'kanban', 'timeline', 'healthz', 'login', 'logout', 'admin']);
const MCP_KEY_LIMIT = 10;
const slugify = (s) => String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

function normalizeMcpKeys(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((k) => k && typeof k.hash === 'string' && k.hash.length >= 32)
    .slice(0, MCP_KEY_LIMIT)
    .map((k) => ({
      id: String(k.id || uid()),
      label: str(k.label, 60) || 'AI Agent',
      prefix: str(k.prefix, 24) || 'pb_live_…',
      hash: String(k.hash),
      createdAt: typeof k.createdAt === 'string' ? k.createdAt : now(),
      lastUsedAt: typeof k.lastUsedAt === 'string' ? k.lastUsedAt : null,
      lastAgent: str(k.lastAgent, 60),
    }));
}

function publicMcpKey(k) {
  return {
    id: k.id,
    label: k.label,
    prefix: k.prefix,
    createdAt: k.createdAt,
    lastUsedAt: k.lastUsedAt || null,
    lastAgent: k.lastAgent || '',
  };
}

function loadSingleLegacyBoard() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) return seed();
  try {
    return normalize(JSON.parse(fs.readFileSync(DB_FILE, 'utf8')));
  } catch (e) {
    console.error(`[!] ${DB_FILE} tidak bisa dibaca: ${e.message}`);
    try {
      return normalize(JSON.parse(fs.readFileSync(DB_FILE + '.bak', 'utf8')));
    } catch (_) {
      return seed();
    }
  }
}

const safeEq = (a, b) => crypto.timingSafeEqual(
  crypto.createHash('sha256').update(String(a)).digest(),
  crypto.createHash('sha256').update(String(b)).digest(),
);

const SCRYPT_PREFIX = 'scrypt$';
function isHashedPassword(p) {
  return typeof p === 'string' && p.startsWith(SCRYPT_PREFIX) && p.split('$').length === 3;
}
function hashPassword(plain) {
  if (!plain) return '';
  if (isHashedPassword(plain)) return plain;
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plain), salt, 32).toString('hex');
  return `${SCRYPT_PREFIX}${salt}$${derived}`;
}
function verifyPassword(stored, candidate) {
  if (!stored) return !isAuthRequired();
  if (typeof candidate !== 'string') return false;
  if (isHashedPassword(stored)) {
    const [, salt, expectedHex] = stored.split('$');
    if (!salt || !expectedHex) return false;
    const derivedHex = crypto.scryptSync(candidate, salt, 32).toString('hex');
    return safeEq(derivedHex, expectedHex);
  }
  return safeEq(stored, candidate);
}

let passwordsMigrated = false;

function buildInitialStore() {
  const defaultBoard = loadSingleLegacyBoard();
  const tenants = {
    main: {
      slug: 'main',
      name: 'Project Utama',
      createdAt: now(),
      board: defaultBoard,
    },
  };
  const users = {};
  const initialSeeds = new Map([
    [SUPER_ADMIN_USER, SUPER_ADMIN_PASSWORD],
    ...USERS.entries(),
  ]);
  for (const [u, p] of initialSeeds.entries()) {
    const isSuper = u === SUPER_ADMIN_USER || u === 'admin';
    users[u] = {
      username: u,
      password: hashPassword(p),
      role: isSuper ? 'superadmin' : 'user',
      tenants: ['main'],
      mcpKeys: [],
    };
  }
  return { authEnabled: true, users, tenants };
}

function normalizeStore(raw) {
  const base = buildInitialStore();
  if (!raw || typeof raw !== 'object') return base;
  const tenants = {};
  if (raw.tenants && typeof raw.tenants === 'object') {
    for (const [k, t] of Object.entries(raw.tenants)) {
      const slug = slugify(t && (t.slug || k));
      if (!slug || RESERVED_SLUGS.has(slug)) continue;
      try {
        tenants[slug] = {
          slug,
          name: str(t.name, 80) || slug,
          createdAt: t.createdAt || now(),
          board: normalize(t.board || seed()),
        };
      } catch (_) { /* lewati tenant rusak */ }
    }
  }
  if (!Object.keys(tenants).length) Object.assign(tenants, base.tenants);
  const allSlugs = Object.keys(tenants);

  const users = {};
  if (raw.users && typeof raw.users === 'object' && Object.keys(raw.users).length > 0) {
    for (const [k, u] of Object.entries(raw.users)) {
      const uname = str(u && (u.username || k), 60).toLowerCase();
      if (!uname) continue;
      const isSuper = uname === SUPER_ADMIN_USER || uname === 'admin' || (u && u.role === 'superadmin');
      const rawPass = typeof (u && u.password) === 'string' && u.password
        ? u.password
        : (isSuper ? SUPER_ADMIN_PASSWORD : '');
      if (rawPass && !isHashedPassword(rawPass)) passwordsMigrated = true;
      const pass = rawPass ? hashPassword(rawPass) : '';
      const userTenants = Array.isArray(u && u.tenants)
        ? u.tenants.filter((s) => tenants[s])
        : [allSlugs[0]];
      users[uname] = {
        username: uname,
        password: pass,
        role: isSuper ? 'superadmin' : 'user',
        tenants: isSuper ? allSlugs : userTenants,
        mcpKeys: normalizeMcpKeys(u && u.mcpKeys),
      };
    }
  } else {
    Object.assign(users, base.users);
  }

  // Pastikan akun Super Admin utama dari env selalu mengikuti env dan tidak bisa diubah dari DB (kecuali MCP keys tetap dipertahankan)
  const existingSuper = raw && raw.users && raw.users[SUPER_ADMIN_USER];
  const superMcpKeys = normalizeMcpKeys(existingSuper && existingSuper.mcpKeys);
  const existingSuperPass = existingSuper && typeof existingSuper.password === 'string' ? existingSuper.password : '';
  const superPass = (isHashedPassword(existingSuperPass) && verifyPassword(existingSuperPass, SUPER_ADMIN_PASSWORD))
    ? existingSuperPass
    : hashPassword(SUPER_ADMIN_PASSWORD);
  users[SUPER_ADMIN_USER] = {
    username: SUPER_ADMIN_USER,
    password: superPass,
    role: 'superadmin',
    tenants: allSlugs,
    mcpKeys: superMcpKeys,
  };
  return { authEnabled: true, users, tenants };
}

function loadLocalStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(MULTI_FILE)) {
    try {
      return normalizeStore(JSON.parse(fs.readFileSync(MULTI_FILE, 'utf8')));
    } catch (e) {
      console.error(`[!] ${MULTI_FILE} gagal dibaca: ${e.message}`);
    }
  }
  return buildInitialStore();
}

let store = loadLocalStore();
let lastBackup = 0;

/* ---------- Per-Request Tenant Context & Write Lock (Concurrency Safe) ---------- */
const reqCtx = new AsyncLocalStorage();
const tenantLocks = new Map();

function getCtx() {
  const c = reqCtx.getStore();
  if (c) return c;
  const fallbackSlug = Object.keys(store.tenants)[0] || 'main';
  return {
    tenantSlug: fallbackSlug,
    board: store.tenants[fallbackSlug] ? store.tenants[fallbackSlug].board : null,
    user: 'admin',
    via: 'web',
    agent: '',
  };
}
const getTenantSlug = () => getCtx().tenantSlug;
const getBoard = () => {
  const c = getCtx();
  const t = c.tenantSlug && store.tenants[c.tenantSlug];
  return t ? t.board : c.board;
};

async function withTenantLock(slug, fn) {
  const key = slug || '__global__';
  const prev = tenantLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((r) => { release = r; });
  const tail = prev.then(() => next);
  tenantLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (tenantLocks.get(key) === tail) tenantLocks.delete(key);
  }
}

/* ---------- PostgreSQL Connection (Sakala DB support) ---------- */
let pgPool = null;
let pgReady = false;
let pgError = '';
let pgConfigured = false;

function stripSslMode(urlStr) {
  try {
    const u = new URL(urlStr);
    u.searchParams.delete('sslmode');
    u.searchParams.delete('ssl');
    return u.toString();
  } catch (_) {
    return urlStr.replace(/([?&])sslmode=[^&]+(&|$)/i, '$1').replace(/[?&]$/, '');
  }
}

function buildPgCandidates() {
  if (!Pool) {
    pgError = 'Modul pg tidak ditemukan';
    return [];
  }
  const connUrl = (process.env.DATABASE_URL || process.env.POSTGRES_URL || '').trim();
  const host = (process.env.DB_HOST || process.env.PGHOST || '').trim();
  const database = (process.env.DB_DATABASE || process.env.DB_NAME || process.env.PGDATABASE || '').trim();
  const user = (process.env.DB_USERNAME || process.env.DB_USER || process.env.PGUSER || '').trim();
  const password = process.env.DB_PASSWORD || process.env.PGPASSWORD || '';
  const port = parseInt(process.env.DB_PORT || process.env.PGPORT || '5432', 10) || 5432;
  const baseOpts = { max: 10, idleTimeoutMillis: 30000, connectionTimeoutMillis: 8000 };

  const candidates = [];
  if (host && database && user) {
    candidates.push({ ...baseOpts, host, port, database, user, password, ssl: false });
    candidates.push({ ...baseOpts, host, port, database, user, password, ssl: { rejectUnauthorized: false } });
  }
  if (connUrl) {
    const cleanUrl = stripSslMode(connUrl);
    candidates.push({ ...baseOpts, connectionString: cleanUrl, ssl: false });
    candidates.push({ ...baseOpts, connectionString: cleanUrl, ssl: { rejectUnauthorized: false } });
  }
  pgConfigured = candidates.length > 0;
  return candidates;
}

async function initPostgres() {
  const candidates = buildPgCandidates();
  if (!candidates.length) return;
  let pool = null;
  let lastErr = null;
  for (const cfg of candidates) {
    const testPool = new Pool(cfg);
    testPool.on('error', (err) => console.error('[PostgreSQL Pool Error]', err.message));
    try {
      await testPool.query('SELECT 1');
      pool = testPool;
      break;
    } catch (e) {
      lastErr = e;
      await testPool.end().catch(() => {});
    }
  }
  if (!pool) {
    pgError = lastErr ? lastErr.message : 'Koneksi PostgreSQL gagal';
    console.error(`[!] Gagal terhubung ke PostgreSQL (${pgError}). Menggunakan penyimpanan file lokal sebagai fallback.`);
    pgReady = false;
    return;
  }
  try {
    pgPool = pool;
    pgError = '';
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS pb_meta (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS pb_tenants (
        slug TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        board JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const tRes = await pgPool.query('SELECT slug, name, created_at, board FROM pb_tenants ORDER BY created_at ASC');
    const uRes = await pgPool.query("SELECT value FROM pb_meta WHERE key = 'users'");

    if (tRes.rows.length > 0) {
      const rawTenants = {};
      for (const row of tRes.rows) {
        rawTenants[row.slug] = {
          slug: row.slug,
          name: row.name,
          createdAt: row.created_at ? new Date(row.created_at).toISOString() : now(),
          board: row.board,
        };
      }
      const rawUsers = (uRes.rows[0] && uRes.rows[0].value) ? uRes.rows[0].value : {};
      store = normalizeStore({ tenants: rawTenants, users: rawUsers });
      rebuildMcpKeyIndex();
      pgReady = true;
      if (passwordsMigrated) {
        passwordsMigrated = false;
        await syncUsersToPostgres();
      }
      scheduleLocalSnapshot(true);
      console.log(`[PostgreSQL] Terhubung & memuat ${Object.keys(store.tenants).length} project serta ${Object.keys(store.users).length} user.`);
    } else {
      pgReady = true;
      await syncAllToPostgres();
      console.log(`[PostgreSQL] Tabel baru diinisialisasi & data awal (${Object.keys(store.tenants).length} project) disimpan ke PostgreSQL.`);
    }
  } catch (err) {
    pgError = err.message;
    console.error(`[!] Gagal menginisialisasi tabel PostgreSQL (${err.message}). Menggunakan penyimpanan file lokal sebagai fallback.`);
    pgReady = false;
  }
}

async function syncUsersToPostgres() {
  if (!pgReady || !pgPool) return;
  try {
    await pgPool.query(
      `INSERT INTO pb_meta (key, value, updated_at) VALUES ('users', $1::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify(store.users)],
    );
  } catch (e) {
    console.error('[PostgreSQL] Gagal menyimpan users:', e.message);
  }
}

async function syncTenantToPostgres(slug) {
  if (!pgReady || !pgPool) return;
  const t = store.tenants[slug];
  if (!t) return;
  try {
    await pgPool.query(
      `INSERT INTO pb_tenants (slug, name, created_at, board, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, NOW())
       ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, board = EXCLUDED.board, updated_at = NOW()`,
      [t.slug, t.name, t.createdAt || now(), JSON.stringify(t.board)],
    );
  } catch (e) {
    console.error(`[PostgreSQL] Gagal menyimpan tenant "${slug}":`, e.message);
  }
}

async function deleteTenantFromPostgres(slug) {
  if (!pgReady || !pgPool) return;
  try {
    await pgPool.query('DELETE FROM pb_tenants WHERE slug = $1', [slug]);
  } catch (e) {
    console.error(`[PostgreSQL] Gagal menghapus tenant "${slug}":`, e.message);
  }
}

async function syncAllToPostgres() {
  if (!pgReady || !pgPool) return;
  await syncUsersToPostgres();
  for (const slug of Object.keys(store.tenants)) {
    await syncTenantToPostgres(slug);
  }
}

let localWriteChain = Promise.resolve();
let localSnapshotTimer = null;

function backupNow() {
  try {
    if (fs.existsSync(MULTI_FILE)) { fs.copyFileSync(MULTI_FILE, MULTI_FILE + '.bak'); lastBackup = Date.now(); }
  } catch (_) { /* abaikan */ }
}

function saveLocalStoreAsync() {
  localWriteChain = localWriteChain.then(async () => {
    try {
      await fs.promises.mkdir(DATA_DIR, { recursive: true });
      const tmp = MULTI_FILE + '.tmp';
      await fs.promises.writeFile(tmp, JSON.stringify(store));
      if (Date.now() - lastBackup > 3600e3) {
        try {
          await fs.promises.copyFile(MULTI_FILE, MULTI_FILE + '.bak');
          lastBackup = Date.now();
        } catch (_) { /* file belum ada */ }
      }
      await fs.promises.rename(tmp, MULTI_FILE);
    } catch (e) {
      console.error('[!] Gagal menyimpan file lokal:', e.message);
    }
  });
  return localWriteChain;
}

function scheduleLocalSnapshot(immediate = false) {
  if (immediate) {
    if (localSnapshotTimer) { clearTimeout(localSnapshotTimer); localSnapshotTimer = null; }
    return saveLocalStoreAsync();
  }
  if (localSnapshotTimer) return;
  localSnapshotTimer = setTimeout(() => {
    localSnapshotTimer = null;
    saveLocalStoreAsync();
  }, 30000);
  if (localSnapshotTimer.unref) localSnapshotTimer.unref();
}

async function save(tenantSlug = getTenantSlug()) {
  const t = store.tenants[tenantSlug];
  if (t) {
    t.board.rev++;
  }
  if (pgReady && pgPool) {
    await syncTenantToPostgres(tenantSlug);
    scheduleLocalSnapshot(false);
  } else {
    await saveLocalStoreAsync();
  }
}

async function saveMetaAndTenant(tenantSlug = null) {
  if (pgReady && pgPool) {
    await syncUsersToPostgres();
    if (tenantSlug) await syncTenantToPostgres(tenantSlug);
    scheduleLocalSnapshot(false);
  } else {
    await saveLocalStoreAsync();
  }
}

function pushToTrash(board, entry) {
  if (!board) return;
  board.trash = Array.isArray(board.trash) ? board.trash : [];
  const ctx = getCtx();
  const cutoff = Date.now() - TRASH_TTL_MS;
  board.trash.unshift({
    id: uid(),
    deletedAt: now(),
    deletedBy: ctx.user || '',
    deletedVia: ctx.via === 'mcp' ? 'mcp' : '',
    deletedAgent: ctx.via === 'mcp' ? str(ctx.agent, 60) : '',
    ...entry,
  });
  board.trash = board.trash
    .filter((x) => !x.deletedAt || Date.parse(x.deletedAt) >= cutoff)
    .slice(0, TRASH_LIMIT);
}

function restoreTrashItem(trashId, user) {
  const board = getBoard();
  board.trash = Array.isArray(board.trash) ? board.trash : [];
  const idx = board.trash.findIndex((x) => x.id === trashId);
  if (idx < 0) throw notFound('Item di Sampah tidak ditemukan atau sudah kedaluwarsa');
  const entry = board.trash[idx];

  if (entry.type === 'task') {
    const t = { ...entry.item };
    let targetPhase = findPhase(t.phaseId);
    if (!targetPhase) {
      targetPhase = sortedPhases()[0] || null;
      if (!targetPhase) throw bad('Buat minimal 1 phase terlebih dahulu sebelum memulihkan task ini');
      t.phaseId = targetPhase.id;
    }
    if (board.tasks.some((x) => x.id === t.id)) t.id = uid();
    stampTaskTouch(t, false);
    board.tasks.push(t);
    board.trash.splice(idx, 1);
    addLog(`Item "${t.title}" dipulihkan dari Sampah ke ${targetPhase.name}`, user, t.id);
    return { restoredType: 'task', task: t, phase: targetPhase };
  }

  if (entry.type === 'phase') {
    const p = { ...entry.item };
    if (board.phases.some((x) => x.id === p.id)) p.id = uid();
    board.phases.push(p);
    const restoredTasks = [];
    for (const rawT of (entry.tasks || [])) {
      const t = { ...rawT, phaseId: p.id };
      if (board.tasks.some((x) => x.id === t.id)) t.id = uid();
      board.tasks.push(t);
      restoredTasks.push(t);
    }
    board.trash.splice(idx, 1);
    addLog(`Phase "${p.name}" dipulihkan dari Sampah${restoredTasks.length ? ` (beserta ${restoredTasks.length} item)` : ''}`, user);
    return { restoredType: 'phase', phase: p, restoredTasksCount: restoredTasks.length };
  }

  throw bad('Tipe item Sampah tidak dikenali');
}

function buildTeamsAdaptiveCard({ tenant, logEntry, parsed, task, phaseName, baseUrl, isTest = false }) {
  const kindMeta = {
    blocker: { icon: '🔴', label: 'Blocker', color: 'Attention', boxStyle: 'attention' },
    comment: { icon: '💬', label: 'Komentar', color: 'Accent', boxStyle: 'emphasis' },
    cr: { icon: '🟠', label: 'Change Request', color: 'Warning', boxStyle: 'warning' },
    status: { icon: '🔄', label: 'Status Update', color: 'Good', boxStyle: 'emphasis' },
    task: { icon: '📋', label: 'Task', color: 'Default', boxStyle: 'emphasis' },
    phase: { icon: '📅', label: 'Timeline', color: 'Accent', boxStyle: 'emphasis' },
    system: { icon: 'ℹ️', label: 'Notifikasi', color: 'Default', boxStyle: 'emphasis' },
  };
  const km = isTest
    ? { icon: '✅', label: 'Tes Koneksi Teams', color: 'Good', boxStyle: 'good' }
    : (kindMeta[parsed.kind] || kindMeta.system);
  const resolvedBlocker = parsed.kind === 'blocker' && parsed.action && parsed.action.includes('menyelesaikan');
  const headerColor = resolvedBlocker ? 'Good' : km.color;
  const headerIcon = resolvedBlocker ? '✅' : km.icon;

  const actor = parsed.actor || logEntry.by || 'Tim';
  const viaTag = logEntry.via === 'mcp' ? ` · via MCP${logEntry.agent ? ` (${logEntry.agent})` : ''}` : '';
  const targetTitle = parsed.target || (task && task.title) || tenant.name;
  const subtitle = isTest
    ? `${actor} menguji integrasi notifikasi Microsoft Teams`
    : `${actor} ${parsed.action || 'memperbarui'}${viaTag}`;

  const body = [
    {
      type: 'TextBlock',
      text: `${headerIcon} ${km.label} · ${tenant.name}`,
      weight: 'Bolder',
      size: 'Small',
      color: headerColor,
      wrap: true,
    },
    {
      type: 'TextBlock',
      text: targetTitle,
      weight: 'Bolder',
      size: 'Medium',
      spacing: 'Small',
      wrap: true,
    },
    {
      type: 'TextBlock',
      text: subtitle,
      isSubtle: true,
      size: 'Small',
      spacing: 'None',
      wrap: true,
    },
  ];

  const detailText = isTest
    ? 'Notifikasi Project Board berhasil terhubung ke grup Microsoft Teams ini.'
    : (parsed.detail || '');
  if (detailText) {
    body.push({
      type: 'Container',
      style: resolvedBlocker ? 'good' : km.boxStyle,
      spacing: 'Small',
      items: [
        {
          type: 'TextBlock',
          text: parsed.kind === 'status' && parsed.toStatus
            ? `Status baru: **${columnLabel(tenant.board, parsed.toStatus) || parsed.detail}**`
            : detailText,
          wrap: true,
        },
      ],
    });
  }

  const facts = [];
  if (phaseName) facts.push({ title: 'Phase', value: phaseName });
  if (task && task.status && parsed.kind !== 'status') {
    facts.push({ title: 'Status', value: columnLabel(tenant.board, task.status) });
  }
  const pics = (task && Array.isArray(task.assignees) && task.assignees.length)
    ? task.assignees
    : (Array.isArray(logEntry.assignees) ? logEntry.assignees : []);
  if (pics.length) facts.push({ title: 'PIC', value: pics.join(', ') });
  if (Array.isArray(logEntry.mentions) && logEntry.mentions.length) {
    facts.push({
      title: 'Mention',
      value: logEntry.mentions.map((u) => (u === 'all' ? '@all (Semua anggota)' : `@${u}`)).join(', '),
    });
  }
  if (task && task.due) facts.push({ title: 'Deadline', value: task.due });
  if (facts.length) {
    body.push({ type: 'FactSet', spacing: 'Small', facts });
  }

  const cleanBase = str(baseUrl || process.env.PUBLIC_URL || '', 300).replace(/\/+$/, '');
  const actions = [];
  if (cleanBase && /^https?:\/\//i.test(cleanBase)) {
    const linkUrl = (task && task.id)
      ? `${cleanBase}/${tenant.slug}/card/${task.id}`
      : `${cleanBase}/${tenant.slug}/kanban`;
    actions.push({
      type: 'Action.OpenUrl',
      title: (task && task.id) ? `Buka Card #${task.id} ↗` : 'Buka Project Board ↗',
      url: linkUrl,
    });
  }

  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body,
          ...(actions.length ? { actions } : {}),
        },
      },
    ],
  };
}

async function postToTeamsWebhook(url, payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  if (timer.unref) timer.unref();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}${errTxt ? `: ${errTxt.slice(0, 140)}` : ''}`);
    }
    return { ok: true, status: res.status };
  } finally {
    clearTimeout(timer);
  }
}

const teamsStatusTimers = new Map();
const teamsProjectBuckets = new Map();
const DETAIL_LOG_COALESCE_MS = 5 * 60 * 1000; // Gabungkan edit detail/phase beruntun pada item yang sama dalam 5 menit jadi 1 log
const DEFAULT_BATCH_DEBOUNCE_SEC = 15; // Jeda anti-spam untuk phase/task/grouping ke Teams
const DEFAULT_URGENT_DEBOUNCE_MS = 5000; // Jeda singkat untuk blocker/comment/cr agar cepat tapi tetap tergabung jika berturut-turut
const MAX_BATCH_WAIT_MS = 60 * 1000; // Batas tunggu maksimal sebelum batch dikirim ke Teams

function buildTeamsGroupedCard({ tenant, items, totalEvents, baseUrl }) {
  const kindMeta = {
    blocker: { icon: '🔴', label: 'Pembaruan Blocker', color: 'Attention' },
    comment: { icon: '💬', label: 'Komentar Baru', color: 'Accent' },
    cr: { icon: '🟠', label: 'Change Request', color: 'Warning' },
    status: { icon: '🔄', label: 'Pembaruan Status', color: 'Good' },
    task: { icon: '📋', label: 'Pembaruan Task', color: 'Default' },
    phase: { icon: '📅', label: 'Pembaruan Timeline', color: 'Accent' },
  };
  const uniqueKinds = Array.from(new Set(items.map((it) => it.parsed.kind)));
  const km = uniqueKinds.length === 1 && kindMeta[uniqueKinds[0]]
    ? kindMeta[uniqueKinds[0]]
    : { icon: '🔔', label: 'Ringkasan Pembaruan Board', color: 'Accent' };

  const actors = Array.from(new Set(items.map((it) => it.parsed.actor || it.logEntry.by || 'Tim').filter(Boolean)));
  const actorTxt = actors.length <= 2 ? actors.join(', ') : `${actors.slice(0, 2).join(', ')} +${actors.length - 2} lainnya`;
  const countSub = totalEvents > items.length
    ? `${totalEvents} perubahan pada ${items.length} item oleh ${actorTxt} (digabung otomatis)`
    : `${items.length} perubahan oleh ${actorTxt} (digabung otomatis)`;

  const MAX_LINES = 10;
  const shown = items.slice(0, MAX_LINES);
  const lines = shown.map((it) => {
    const p = it.parsed;
    const tName = p.target || (it.task && it.task.title) || '';
    const detail = p.detail || '';
    const prefixIcon = (kindMeta[p.kind] && kindMeta[p.kind].icon) || '•';
    const actPrefix = actors.length > 1 ? ` (${p.actor || it.logEntry.by || 'Tim'})` : '';
    if (p.kind === 'phase') {
      return `${prefixIcon} **${tName || 'Timeline'}**${detail ? ` — ${detail}` : ` (${p.action})`}${actPrefix}`;
    }
    if (p.kind === 'status' && tName) {
      return `${prefixIcon} **${tName}** → **${detail || p.toStatus}**${actPrefix}`;
    }
    if (tName && detail) {
      return `${prefixIcon} **${tName}** — ${p.action}: ${str(detail, 90)}${actPrefix}`;
    }
    if (tName) {
      return `${prefixIcon} **${tName}** — ${p.action}${actPrefix}`;
    }
    return `${prefixIcon} ${str(it.logEntry.text, 110)}`;
  });
  if (items.length > MAX_LINES) {
    lines.push(`…dan ${items.length - MAX_LINES} pembaruan lainnya.`);
  }

  const body = [
    {
      type: 'TextBlock',
      text: `${km.icon} ${items.length} ${km.label} · ${tenant.name}`,
      weight: 'Bolder',
      size: 'Small',
      color: km.color,
      wrap: true,
    },
    {
      type: 'TextBlock',
      text: countSub,
      isSubtle: true,
      size: 'Small',
      spacing: 'None',
      wrap: true,
    },
    {
      type: 'Container',
      style: 'emphasis',
      spacing: 'Small',
      items: lines.map((line, i) => ({
        type: 'TextBlock',
        text: line,
        wrap: true,
        spacing: i === 0 ? 'None' : 'Small',
      })),
    },
  ];

  const cleanBase = str(baseUrl || process.env.PUBLIC_URL || '', 300).replace(/\/+$/, '');
  const actions = [];
  if (cleanBase && /^https?:\/\//i.test(cleanBase)) {
    const viewPath = uniqueKinds.length === 1 && uniqueKinds[0] === 'phase' ? 'timeline' : 'kanban';
    actions.push({
      type: 'Action.OpenUrl',
      title: `Buka ${tenant.name} ↗`,
      url: `${cleanBase}/${tenant.slug}/${viewPath}`,
    });
  }

  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body,
          ...(actions.length ? { actions } : {}),
        },
      },
    ],
  };
}

function flushTeamsBucket(tenantSlug) {
  const bucket = teamsProjectBuckets.get(tenantSlug);
  if (!bucket) return;
  clearTimeout(bucket.timer);
  teamsProjectBuckets.delete(tenantSlug);
  const tenant = store.tenants[tenantSlug];
  if (!tenant || !tenant.board) return;
  const cfg = tenant.board.teamsWebhook;
  if (!cfg || !cfg.enabled || !cfg.url) return;
  const items = Array.from(bucket.items.values());
  if (!items.length) return;

  if (items.length === 1) {
    const single = items[0];
    const liveTask = single.task && single.task.id
      ? (tenant.board.tasks || []).find((x) => x.id === single.task.id) || single.task
      : null;
    sendTeamsCardNow(tenantSlug, cfg, single.logEntry, single.parsed, liveTask);
    return;
  }

  const payload = buildTeamsGroupedCard({
    tenant,
    items,
    totalEvents: bucket.totalEvents,
    baseUrl: cfg.publicUrl || '',
  });
  postToTeamsWebhook(cfg.url, payload).catch((err) => {
    console.error(`[Teams Webhook] Gagal kirim ringkasan grup untuk project "${tenantSlug}":`, err.message);
  });
}

function resolveTeamsBatchDelayMs(kind, cfg, meta) {
  const isUrgent = kind === 'blocker' || kind === 'comment' || kind === 'cr';
  if (isUrgent) {
    const envUrg = Number(process.env.TEAMS_URGENT_DEBOUNCE_MS);
    if (Number.isFinite(envUrg) && envUrg >= 0) return envUrg;
    return DEFAULT_URGENT_DEBOUNCE_MS;
  }
  const envBatch = Number(process.env.TEAMS_BATCH_DEBOUNCE_MS || (meta && meta.coalesceKey === 'task_detail' ? process.env.DETAIL_DEBOUNCE_MS : NaN));
  if (Number.isFinite(envBatch) && envBatch >= 0) return envBatch;
  const cfgSec = Number.isFinite(cfg.debounceSec) ? cfg.debounceSec : DEFAULT_TEAMS_DEBOUNCE_SEC;
  return Math.max(DEFAULT_BATCH_DEBOUNCE_SEC, cfgSec) * 1000;
}

function enqueueTeamsBatch(tenantSlug, cfg, logEntry, parsed, task, meta = null, delayOverrideMs = null) {
  let bucket = teamsProjectBuckets.get(tenantSlug);
  if (!bucket) {
    bucket = { items: new Map(), totalEvents: 0, firstAt: Date.now(), timer: null };
    teamsProjectBuckets.set(tenantSlug, bucket);
  }
  bucket.totalEvents++;

  // Kunci dedupe agar edit berulang pada phase / task yang sama tergabung jadi 1 baris ringkas
  let itemKey;
  if (meta && meta.coalesceKey === 'phase_update' && meta.phaseId) {
    itemKey = `phase:${meta.phaseId}`;
  } else if (meta && meta.coalesceKey === 'task_detail' && task && task.id) {
    itemKey = `task_detail:${task.id}:${logEntry.by || ''}`;
  } else if (parsed.kind === 'status' && task && task.id) {
    itemKey = `status:${task.id}`;
  } else {
    itemKey = `${parsed.kind}:${task ? task.id : ''}:${Date.now()}:${bucket.totalEvents}`;
  }

  const prev = bucket.items.get(itemKey);
  let mergedParsed = parsed;
  if (prev && meta && meta.coalesceKey === 'task_detail') {
    const fields = new Set([...(prev.fields || []), ...(meta.detailField ? [meta.detailField] : []), ...(Array.isArray(logEntry.fields) ? logEntry.fields : [])]);
    const fieldList = Array.from(fields);
    mergedParsed = {
      ...parsed,
      kind: 'task',
      action: fieldList.length > 1 ? 'memperbarui detail' : parsed.action,
      target: (task && task.title) || parsed.target,
      detail: fieldList.length > 1 ? `Diperbarui: ${fieldList.join(', ')}` : (parsed.detail || (fieldList[0] ? `Diperbarui: ${fieldList[0]}` : '')),
    };
    bucket.items.set(itemKey, { logEntry, parsed: mergedParsed, task, fields });
  } else if (prev && meta && meta.coalesceKey === 'phase_update') {
    const initRange = prev.initialRange || meta.prevRange || '';
    const nextRange = meta.nextRange || '';
    const detailTxt = initRange && nextRange && initRange !== nextRange
      ? `${initRange} → ${nextRange}`
      : (parsed.detail || nextRange);
    mergedParsed = {
      ...parsed,
      kind: 'phase',
      target: meta.phaseName || parsed.target,
      detail: detailTxt,
    };
    bucket.items.set(itemKey, { logEntry, parsed: mergedParsed, task: null, initialRange: initRange });
  } else {
    const initFields = meta && meta.coalesceKey === 'task_detail'
      ? new Set([...(meta.detailField ? [meta.detailField] : []), ...(Array.isArray(logEntry.fields) ? logEntry.fields : [])])
      : null;
    bucket.items.set(itemKey, {
      logEntry,
      parsed: mergedParsed,
      task,
      ...(initFields ? { fields: initFields } : {}),
      ...(meta && meta.prevRange ? { initialRange: meta.prevRange } : {}),
    });
  }

  const baseDelay = delayOverrideMs !== null ? delayOverrideMs : resolveTeamsBatchDelayMs(parsed.kind, cfg, meta);
  const elapsed = Date.now() - bucket.firstAt;
  const remainingCap = Math.max(0, MAX_BATCH_WAIT_MS - elapsed);
  const waitMs = Math.min(baseDelay, remainingCap);

  clearTimeout(bucket.timer);
  if (waitMs <= 0) {
    setImmediate(() => flushTeamsBucket(tenantSlug));
    return;
  }
  bucket.timer = setTimeout(() => flushTeamsBucket(tenantSlug), waitMs);
  if (bucket.timer.unref) bucket.timer.unref();
}

function shouldNotifyStatusColumn(cfg, statusId) {
  if (!statusId) return false;
  if (Array.isArray(cfg.statusColumns)) {
    return cfg.statusColumns.includes(statusId);
  }
  return !SILENT_DEFAULT_COLUMNS.has(statusId);
}

function sendTeamsCardNow(tenantSlug, cfg, logEntry, parsed, task) {
  const tenant = store.tenants[tenantSlug];
  if (!tenant || !tenant.board) return;
  const phase = task && Array.isArray(tenant.board.phases)
    ? tenant.board.phases.find((p) => p.id === task.phaseId)
    : null;
  const payload = buildTeamsAdaptiveCard({
    tenant,
    logEntry,
    parsed,
    task,
    phaseName: phase ? phase.name : '',
    baseUrl: cfg.publicUrl || '',
    isTest: false,
  });
  postToTeamsWebhook(cfg.url, payload).catch((err) => {
    console.error(`[Teams Webhook] Gagal kirim notif untuk project "${tenantSlug}":`, err.message);
  });
}

function dispatchTeamsNotification(tenantSlug, logEntry, task, prevStatus = '', meta = null) {
  const tenant = store.tenants[tenantSlug];
  if (!tenant || !tenant.board) return;
  const cfg = tenant.board.teamsWebhook;
  if (!cfg || !cfg.enabled || !cfg.url) return;
  const parsed = parseLogEntry(logEntry, task, tenant.board);
  const allowedEvents = Array.isArray(cfg.events) ? cfg.events : DEFAULT_TEAMS_EVENTS;
  if (!allowedEvents.includes(parsed.kind)) return;

  // Status card: jalankan debounce per-card dulu (batalkan jika dikembalikan ke status awal), lalu gabungkan ke antrian grup jika ada
  if (parsed.kind === 'status' && task && task.id) {
    const debounceMs = Math.max(0, Math.min(60, Number.isFinite(cfg.debounceSec) ? cfg.debounceSec : DEFAULT_TEAMS_DEBOUNCE_SEC)) * 1000;
    const key = `${tenantSlug}:${task.id}`;
    const existing = teamsStatusTimers.get(key);
    if (existing) clearTimeout(existing.timer);
    const initialStatus = existing ? existing.initialStatus : (prevStatus || '');

    const finalizeStatus = () => {
      teamsStatusTimers.delete(key);
      const liveTenant = store.tenants[tenantSlug];
      if (!liveTenant || !liveTenant.board) return;
      const liveCfg = liveTenant.board.teamsWebhook;
      if (!liveCfg || !liveCfg.enabled || !liveCfg.url) return;
      const liveTask = (liveTenant.board.tasks || []).find((x) => x.id === task.id);
      if (!liveTask) return;
      if (initialStatus && liveTask.status === initialStatus) return;
      if (!shouldNotifyStatusColumn(liveCfg, liveTask.status)) return;
      const finalParsed = {
        ...parsed,
        toStatus: liveTask.status,
        detail: columnLabel(liveTenant.board, liveTask.status),
      };
      // Jika sudah ada batch notif lain yang menunggu di project ini, ikut digabung dalam 1 kartu!
      if (teamsProjectBuckets.has(tenantSlug)) {
        enqueueTeamsBatch(tenantSlug, liveCfg, logEntry, finalParsed, liveTask, meta, Math.min(1500, debounceMs));
      } else {
        sendTeamsCardNow(tenantSlug, liveCfg, logEntry, finalParsed, liveTask);
      }
    };

    if (debounceMs <= 0) {
      setImmediate(finalizeStatus);
      return;
    }

    const timer = setTimeout(finalizeStatus, debounceMs);
    if (timer.unref) timer.unref();
    teamsStatusTimers.set(key, { initialStatus, timer });
    return;
  }

  // Semua event lain (phase/timeline, task detail, task baru, blocker, comment, cr) masuk antrian debounce & grouping per project
  enqueueTeamsBatch(tenantSlug, cfg, logEntry, parsed, task, meta);
}

function addLog(text, user, taskId = null, meta = null) {
  const ctx = getCtx();
  const board = getBoard();
  const actor = user || ctx.user || '';
  const via = ctx.via === 'mcp' ? 'mcp' : '';
  const agent = via ? str(ctx.agent, 60) : '';
  const viaPart = via ? ` · via MCP${agent ? ' (' + agent + ')' : ''}` : '';
  const suffix = actor ? ` (oleh ${actor}${viaPart})` : (via ? ` (via MCP${agent ? ': ' + agent : ''})` : '');
  const task = taskId && board && Array.isArray(board.tasks) ? board.tasks.find((x) => x.id === taskId) : null;
  const assignees = task && Array.isArray(task.assignees) ? [...task.assignees] : [];
  const coalesceKey = meta && meta.coalesceKey ? String(meta.coalesceKey) : '';
  const detailField = meta && meta.detailField ? String(meta.detailField) : '';
  const phaseId = meta && meta.phaseId ? String(meta.phaseId) : '';

  // Gabungkan edit timeline/phase beruntun pada phase yang sama (oleh user yang sama dalam 5 menit) menjadi 1 log saja
  if (coalesceKey === 'phase_update' && phaseId && Array.isArray(board.log)) {
    const cutoff = Date.now() - DETAIL_LOG_COALESCE_MS;
    const existIdx = board.log.findIndex((e) =>
      e && e.coalesceKey === 'phase_update' &&
      e.phaseId === phaseId &&
      (e.by || '') === actor &&
      (e.via || '') === via &&
      Date.parse(e.ts || '') >= cutoff,
    );
    if (existIdx >= 0) {
      const existing = board.log[existIdx];
      const initRange = existing.initialRange || (meta && meta.prevRange) || '';
      const nextRange = (meta && meta.nextRange) || '';
      existing.initialRange = initRange;
      existing.ts = now();
      const pName = (meta && meta.phaseName) || 'Phase';
      const summaryText = initRange && nextRange && initRange !== nextRange
        ? `Timeline "${pName}" berubah: ${initRange} menjadi ${nextRange}`
        : text;
      existing.text = summaryText + suffix;
      if (existIdx > 0) {
        board.log.splice(existIdx, 1);
        board.log.unshift(existing);
      }
      dispatchTeamsNotification(ctx.tenantSlug, existing, null, '', { ...meta, prevRange: initRange });
      return;
    }
  }

  // Gabungkan edit detail beruntun pada card yang sama (oleh user yang sama dalam 5 menit) menjadi 1 log saja
  if (coalesceKey === 'task_detail' && taskId && Array.isArray(board.log)) {
    const cutoff = Date.now() - DETAIL_LOG_COALESCE_MS;
    const existIdx = board.log.findIndex((e) =>
      e && e.coalesceKey === 'task_detail' &&
      e.taskId === taskId &&
      (e.by || '') === actor &&
      (e.via || '') === via &&
      Date.parse(e.ts || '') >= cutoff,
    );
    if (existIdx >= 0) {
      const existing = board.log[existIdx];
      const fields = Array.isArray(existing.fields) ? [...existing.fields] : [];
      if (detailField && !fields.includes(detailField)) fields.push(detailField);
      existing.fields = fields;
      existing.ts = now();
      existing.assignees = assignees;
      const summaryText = fields.length > 1 && task
        ? `Detail "${task.title}" diperbarui (${fields.join(', ')})`
        : text;
      existing.text = summaryText + suffix;
      if (existIdx > 0) {
        board.log.splice(existIdx, 1);
        board.log.unshift(existing);
      }
      dispatchTeamsNotification(ctx.tenantSlug, existing, task, '', meta);
      return;
    }
  }

  const entry = {
    ts: now(),
    text: text + suffix,
    by: actor,
    via,
    agent,
    taskId: taskId || null,
    assignees,
    ...(coalesceKey ? { coalesceKey } : {}),
    ...(detailField ? { fields: [detailField] } : {}),
    ...(phaseId ? { phaseId } : {}),
    ...(meta && meta.prevRange ? { initialRange: meta.prevRange } : {}),
    ...(meta && Array.isArray(meta.mentions) && meta.mentions.length ? { mentions: meta.mentions } : {}),
  };
  board.log.unshift(entry);
  if (board.log.length > LOG_LIMIT) board.log.length = LOG_LIMIT;
  dispatchTeamsNotification(ctx.tenantSlug, entry, task, meta && meta.prevStatus ? meta.prevStatus : '', meta);
}

/* ---------- auth, role & tenant access helper ---------- */
const isAuthRequired = () => Boolean(store.authEnabled || AUTH_REQUIRED || Object.values(store.users).some((u) => Boolean(u.password)));
const isSuperAdmin = (username) => Boolean(username === 'admin' || (store.users[username] && store.users[username].role === 'superadmin'));

function allowedTenantsFor(username) {
  const all = Object.values(store.tenants);
  if (!username) return [];
  if (!isAuthRequired() || isSuperAdmin(username)) return all;
  const u = store.users[username];
  if (!u) return [];
  const list = Array.isArray(u.tenants) ? u.tenants : [];
  return all.filter((t) => list.includes(t.slug));
}

function userDirectoryForTenant(tenantSlug) {
  const seen = new Set();
  const list = [];
  // Anggota regular yang di-assign ke project ini terlebih dahulu
  for (const u of Object.values(store.users)) {
    if (u.role !== 'superadmin' && u.username !== SUPER_ADMIN_USER && Array.isArray(u.tenants) && u.tenants.includes(tenantSlug)) {
      if (!seen.has(u.username)) {
        seen.add(u.username);
        list.push({ username: u.username, role: 'user' });
      }
    }
  }
  // Lalu semua Admin / Super Admin (bisa selalu di-tag di project mana pun)
  for (const u of Object.values(store.users)) {
    if (u.role === 'superadmin' || u.username === SUPER_ADMIN_USER) {
      if (!seen.has(u.username)) {
        seen.add(u.username);
        list.push({ username: u.username, role: 'superadmin' });
      }
    }
  }
  if (SUPER_ADMIN_USER && !seen.has(SUPER_ADMIN_USER)) {
    seen.add(SUPER_ADMIN_USER);
    list.push({ username: SUPER_ADMIN_USER, role: 'superadmin' });
  }
  return list;
}

function usersForTenant(tenantSlug) {
  return userDirectoryForTenant(tenantSlug).map((u) => u.username);
}

function extractMentions(text, tenantSlug) {
  if (typeof text !== 'string' || !text.includes('@')) return [];
  const allowed = usersForTenant(tenantSlug);
  const byLower = new Map(allowed.map((u) => [u.toLowerCase(), u]));
  const found = [];
  const seen = new Set();
  const re = /(?:^|[\s(])@([a-zA-Z0-9._-]{1,60})/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const tokenLower = m[1].toLowerCase();
    if (tokenLower === 'all') {
      if (!seen.has('all')) {
        seen.add('all');
        found.push('all');
      }
      continue;
    }
    const canon = byLower.get(tokenLower);
    if (canon && !seen.has(canon)) {
      seen.add(canon);
      found.push(canon);
    }
  }
  return found;
}

function signUser(username) {
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(username).digest('base64url');
  return `${encodeURIComponent(username)}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  let username;
  try { username = decodeURIComponent(token.slice(0, dot)); } catch (_) { return null; }
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(username).digest('base64url');
  if (!safeEq(sig, expected)) return null;
  if (isAuthRequired() && !store.users[username]) return null;
  return username;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function checkCredentials(username, password) {
  for (const u of Object.values(store.users)) {
    if (safeEq(u.username, username)) {
      if (!u.password && !isAuthRequired()) return u.username;
      if (u.password && verifyPassword(u.password, password)) return u.username;
    }
  }
  return null;
}

const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const mcpKeyTouchTs = new Map();
const mcpKeyIndex = new Map();

function rebuildMcpKeyIndex() {
  mcpKeyIndex.clear();
  for (const u of Object.values(store.users)) {
    const keys = Array.isArray(u.mcpKeys) ? u.mcpKeys : [];
    for (const k of keys) {
      if (k && k.hash) mcpKeyIndex.set(k.hash, { user: u.username, key: k });
    }
  }
}
rebuildMcpKeyIndex();

function findUserByMcpKey(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const token = rawToken.trim();
  if (!token) return null;
  const hashed = hashToken(token);
  const hit = mcpKeyIndex.get(hashed);
  if (!hit || !safeEq(hit.key.hash, hashed)) return null;
  return hit;
}

/* ---------- Lightweight In-Memory Rate Limiter ---------- */
const rateBuckets = new Map();
function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}
function checkRateLimit(bucket, key, limit, windowMs = 60000) {
  const nowMs = Date.now();
  const fullKey = `${bucket}:${key}`;
  if (rateBuckets.size > 500) {
    for (const [k, v] of rateBuckets.entries()) {
      if (v.resetAt <= nowMs) rateBuckets.delete(k);
    }
  }
  let rec = rateBuckets.get(fullKey);
  if (!rec || rec.resetAt <= nowMs) {
    rec = { count: 0, resetAt: nowMs + windowMs };
    rateBuckets.set(fullKey, rec);
  }
  rec.count++;
  const allowed = rec.count <= limit;
  const retryAfterSec = Math.max(1, Math.ceil((rec.resetAt - nowMs) / 1000));
  return { allowed, remaining: Math.max(0, limit - rec.count), retryAfterSec };
}

function isHttpsReq(req) {
  if (req.socket && req.socket.encrypted) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function touchMcpKeyUsage(keyObj, agentName = '') {
  if (!keyObj) return;
  const tsNow = Date.now();
  keyObj.lastUsedAt = now();
  if (agentName) keyObj.lastAgent = str(agentName, 60);
  const lastSaved = mcpKeyTouchTs.get(keyObj.id) || 0;
  if (tsNow - lastSaved > 60000) {
    mcpKeyTouchTs.set(keyObj.id, tsNow);
    saveMetaAndTenant(null).catch(() => {});
  }
}

function getAuthInfo(req) {
  const cookies = parseCookies(req);
  if (cookies.pb_session) {
    const u = verifyToken(cookies.pb_session);
    if (u) return { user: u, authType: 'cookie', key: null };
  }
  const h = req.headers.authorization || '';
  if (/^Bearer\s+/i.test(h)) {
    const rawTok = h.replace(/^Bearer\s+/i, '').trim();
    const matchedKey = findUserByMcpKey(rawTok);
    if (matchedKey) return { user: matchedKey.user, authType: 'mcp-key', key: matchedKey.key };
  }
  const apiKeyHeader = req.headers['x-api-key'];
  if (typeof apiKeyHeader === 'string' && apiKeyHeader.trim()) {
    const matchedKey = findUserByMcpKey(apiKeyHeader.trim());
    if (matchedKey) return { user: matchedKey.user, authType: 'mcp-key', key: matchedKey.key };
  }
  if (h.startsWith('Basic ')) {
    const raw = Buffer.from(h.slice(6), 'base64').toString('utf8');
    const i = raw.indexOf(':');
    if (i >= 0) {
      const u = raw.slice(0, i);
      const p = raw.slice(i + 1);
      if (isAuthRequired()) {
        const matched = checkCredentials(u, p);
        if (matched) return { user: matched, authType: 'basic', key: null };
      } else if (u.trim()) {
        return { user: str(u, 60), authType: 'basic', key: null };
      }
    }
  }
  if (!isAuthRequired()) {
    return { user: 'admin', authType: 'none', key: null };
  }
  return null;
}

/* ---------- domain helpers ---------- */
const findPhase = (id) => getBoard().phases.find((p) => p.id === id);
const mustPhase = (id) => findPhase(id) || (() => { throw notFound('Phase tidak ditemukan'); })();
const mustTask = (id) => getBoard().tasks.find((t) => t.id === id) || (() => { throw notFound('Task tidak ditemukan'); })();
const mustChange = (id) => getBoard().changes.find((c) => c.id === id) || (() => { throw notFound('Change request tidak ditemukan'); })();
const sortedPhases = () => [...getBoard().phases].sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));

function nextPhaseOf(id) {
  const s = sortedPhases();
  const i = s.findIndex((p) => p.id === id);
  return s.slice(i + 1).find((p) => p.status !== 'done') || null;
}

function shiftLater(p, n) {
  if (!n) return;
  const s = sortedPhases();
  const i = s.findIndex((x) => x.id === p.id);
  for (const q of s.slice(i + 1)) { q.start = addDays(q.start, n); q.end = addDays(q.end, n); }
}

function stampTaskTouch(t, isCreate = false) {
  const ctx = getCtx();
  const actor = ctx.user || '';
  const via = ctx.via === 'mcp' ? 'mcp' : '';
  const agent = via ? str(ctx.agent, 60) : '';
  if (isCreate) {
    t.createdBy = actor;
    t.createdVia = via;
    t.createdAgent = agent;
  }
  t.updatedBy = actor;
  t.updatedVia = via;
  t.updatedAgent = agent;
  t.updatedAt = now();
}

function moveTask(t, status, index) {
  const board = getBoard();
  const col = board.tasks
    .filter((x) => x.phaseId === t.phaseId && x.status === status && x.id !== t.id)
    .sort((a, b) => a.order - b.order);
  const i = Number.isInteger(index) ? Math.max(0, Math.min(index, col.length)) : col.length;
  col.splice(i, 0, t);
  t.status = status;
  col.forEach((x, n) => { x.order = n; });
  stampTaskTouch(t, false);
}

function phaseInput(b) {
  const name = str(b.name, 80);
  if (!name) throw bad('Nama phase wajib diisi');
  if (!isDate(b.start) || !isDate(b.end)) throw bad('Tanggal mulai dan selesai wajib diisi');
  if (b.end < b.start) throw bad('Tanggal selesai tidak boleh sebelum tanggal mulai');
  return {
    name, goal: str(b.goal, 500), start: b.start, end: b.end,
    status: PHASE_STATUS.includes(b.status) ? b.status : 'planned',
  };
}

function taskFields(b, base = {}) {
  const m = { ...base, ...b };
  const title = str(m.title, 200);
  if (!title) throw bad('Judul wajib diisi');
  const links = Array.isArray(m.links)
    ? m.links.filter((l) => l && str(l.url, 1000)).slice(0, 20).map((l) => ({
        id: String(l.id || uid()),
        title: str(l.title, 120) || str(l.url, 120),
        url: str(l.url, 1000),
      }))
    : (base.links || []);
  const comments = Array.isArray(m.comments)
    ? m.comments.filter((c) => c && (str(c.text, 1000) || (Array.isArray(c.attachments) && c.attachments.length))).slice(0, 100).map((c) => ({
        id: String(c.id || uid()),
        user: str(c.user, 60) || 'user',
        text: str(c.text, 1000),
        attachments: normalizeAttachments(c.attachments),
        mentions: Array.isArray(c.mentions) ? c.mentions.map((x) => str(x, 60)).filter(Boolean) : [],
        ts: typeof c.ts === 'string' ? c.ts : now(),
        via: c.via === 'mcp' ? 'mcp' : '',
        agent: str(c.agent, 60),
      }))
    : (base.comments || []);
  let blockers = base.blockers || [];
  if (Array.isArray(m.blockers)) {
    blockers = m.blockers
      .filter((x) => x && str(x.text, 500))
      .slice(0, 30)
      .map((x) => ({
        id: String(x.id || uid()),
        text: str(x.text, 500),
        by: str(x.by, 60) || 'tim',
        ts: typeof x.ts === 'string' ? x.ts : now(),
      }));
  } else if (typeof b.blocker === 'string') {
    blockers = b.blocker.trim() ? [{ id: uid(), text: str(b.blocker, 500), by: 'tim', ts: now() }] : [];
  }
  let assignees;
  if (Array.isArray(b.assignees)) {
    assignees = b.assignees.map((x) => str(x, 60)).filter(Boolean);
  } else if (typeof b.assignee === 'string') {
    assignees = b.assignee ? b.assignee.split(/[,;]+/).map((x) => str(x.trim(), 60)).filter(Boolean) : [];
  } else if (base.assignees && Array.isArray(base.assignees)) {
    assignees = base.assignees.map((x) => str(x, 60)).filter(Boolean);
  } else if (base.assignee) {
    assignees = base.assignee.split(/[,;]+/).map((x) => str(x.trim(), 60)).filter(Boolean);
  } else {
    assignees = [];
  }
  const assignee = assignees.join(', ');
  const attachments = Array.isArray(m.attachments) ? normalizeAttachments(m.attachments) : (base.attachments || []);
  return {
    title, desc: sanitizeRichDesc(m.desc),
    blockers,
    links, comments, attachments,
    priority: PRIORITY.includes(m.priority) ? m.priority : 'medium',
    assignees,
    assignee,
    due: isDate(m.due) ? m.due : '',
  };
}

function newTask(phase, fields, status, extra = {}) {
  const board = getBoard();
  const st = isValidStatus(board, status) ? status : 'todo';
  board.tasks.filter((x) => x.phaseId === phase.id && x.status === st).forEach((x) => { x.order = (x.order || 0) + 1; });
  const t = { id: uid(), phaseId: phase.id, ...fields, status: st, origin: 'baseline', crId: null, createdAt: now(), updatedAt: now(), order: 0, ...extra };
  stampTaskTouch(t, true);
  board.tasks.push(t);
  return t;
}

/* ---------- routes ---------- */
const routes = [];
const route = (method, pattern, fn) =>
  routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn });

function normalizeProjectLinks(rawLinks) {
  if (!Array.isArray(rawLinks)) return [];
  return rawLinks.filter((l) => l && str(l.url, 1000)).slice(0, 20).map((l) => ({
    id: String(l.id || uid()),
    title: str(l.title, 120) || str(l.url, 120),
    url: str(l.url, 1000),
  }));
}

const stateWithMeta = (user, tenantSlug = getTenantSlug()) => {
  const allowed = allowedTenantsFor(user);
  let t = store.tenants[tenantSlug];
  if (!t || !allowed.some((x) => x.slug === t.slug)) {
    t = allowed[0] || null;
  }
  const slug = t ? t.slug : '';
  const board = t ? t.board : { rev: 0, projectDesc: '', projectLinks: [], phases: [], tasks: [], changes: [], log: [] };
  const tenantUserDir = t ? userDirectoryForTenant(slug) : [];
  const tenantUsers = tenantUserDir.map((u) => u.username);
  if (t && user && !tenantUsers.includes(user)) {
    tenantUsers.push(user);
    tenantUserDir.push({ username: user, role: isSuperAdmin(user) ? 'superadmin' : 'user' });
  }

  const { trash: _omittedTrash, teamsWebhook: _omittedTeams, ...boardPublic } = board;
  const teamsCfg = board.teamsWebhook || {};
  return {
    ...boardPublic,
    trashCount: Array.isArray(board.trash) ? board.trash.length : 0,
    teamsWebhookEnabled: Boolean(teamsCfg.enabled && teamsCfg.url),
    log: Array.isArray(board.log) ? board.log.slice(0, 30) : [],
    tenant: t ? {
      slug: t.slug,
      name: t.name,
      desc: board.projectDesc || '',
      links: board.projectLinks || [],
    } : null,
    tenants: allowed.map((x) => ({
      slug: x.slug,
      name: x.name,
      desc: (x.board && x.board.projectDesc) || '',
      links: (x.board && x.board.projectLinks) || [],
    })),
    storage: pgReady ? 'postgresql' : 'local-file',
    me: {
      user,
      role: isSuperAdmin(user) ? 'superadmin' : 'user',
      isSuperAdmin: isSuperAdmin(user),
      isEnvSuperAdmin: user === SUPER_ADMIN_USER,
      authRequired: isAuthRequired(),
      users: tenantUsers,
      userDirectory: tenantUserDir,
      mcpKeysCount: (store.users[user] && Array.isArray(store.users[user].mcpKeys)) ? store.users[user].mcpKeys.length : 0,
    },
  };
};
const saved = async (user) => {
  const slug = getTenantSlug();
  await save(slug);
  return stateWithMeta(user, slug);
};

function generateUniqueSlug(name, ignoreSlug = null) {
  let base = slugify(name);
  if (!base || base.length < 2) base = 'project';
  if (RESERVED_SLUGS.has(base)) base = 'proj-' + base;
  let slug = base;
  let n = 2;
  while ((store.tenants[slug] && slug !== ignoreSlug) || RESERVED_SLUGS.has(slug)) {
    slug = `${base}-${n++}`;
  }
  return slug;
}

function buildAdminOverview() {
  const allSlugs = Object.keys(store.tenants);
  const mem = process.memoryUsage();
  return {
    storage: pgReady ? 'postgresql' : 'local-file',
    mediaStorage: mediaStore.s3Configured ? 's3' : 'local',
    s3Bucket: mediaStore.s3Configured ? mediaStore.bucket : '',
    pgConfigured,
    pgError,
    memory: {
      rssMb: Math.round((mem.rss / 1048576) * 10) / 10,
      heapUsedMb: Math.round((mem.heapUsed / 1048576) * 10) / 10,
    },
    superAdminEnvUser: SUPER_ADMIN_USER,
    tenants: Object.values(store.tenants).map((t) => ({
      slug: t.slug,
      name: t.name,
      desc: (t.board && t.board.projectDesc) || '',
      links: (t.board && t.board.projectLinks) || [],
      columns: boardColumns(t.board),
      teamsWebhook: normalizeTeamsWebhook(t.board && t.board.teamsWebhook, false),
      createdAt: t.createdAt,
      phasesCount: (t.board.phases || []).length,
      tasksCount: (t.board.tasks || []).length,
      doneCount: (t.board.tasks || []).filter((x) => x.status === 'done').length,
      members: Object.values(store.users)
        .filter((u) => u.role !== 'superadmin' && u.username !== SUPER_ADMIN_USER && Array.isArray(u.tenants) && u.tenants.includes(t.slug))
        .map((u) => u.username),
    })),
    users: Object.values(store.users).map((u) => {
      const keys = Array.isArray(u.mcpKeys) ? u.mcpKeys : [];
      const lastUsed = keys.map((k) => k.lastUsedAt).filter(Boolean).sort().pop() || null;
      return {
        username: u.username,
        isEnvSuperAdmin: u.username === SUPER_ADMIN_USER,
        role: (u.role === 'superadmin' || u.username === SUPER_ADMIN_USER) ? 'superadmin' : 'user',
        hasPassword: Boolean(u.password),
        mcpKeysCount: keys.length,
        lastMcpUsedAt: lastUsed,
        tenants: (u.role === 'superadmin' || u.username === SUPER_ADMIN_USER)
          ? allSlugs
          : (Array.isArray(u.tenants) ? u.tenants.filter((s) => store.tenants[s]) : []),
      };
    }),
  };
}

const STATUS_NAME_ID = {
  backlog: 'Backlog',
  todo: 'To Do',
  doing: 'In Progress',
  review: 'Review',
  done: 'Done',
};

function parseLogEntry(l, task = null, board = null) {
  const rawText = String((l && l.text) || '').trim();
  // Ekstrak aktor dari suffix "(oleh user ...)" jika l.by kosong
  let actor = (l && l.by) || '';
  const suffixMatch = rawText.match(/\s*\(oleh\s+([^·)]+?)(?:\s*·\s*via\s+MCP(?:\s*\(([^)]+)\))?)?\)\s*$/i);
  if (!actor && suffixMatch) actor = suffixMatch[1].trim();
  const clean = rawText
    .replace(/\s*\(oleh\s+[^)]*(?:\([^)]*\)[^)]*)?\)\s*$/i, '')
    .replace(/\s*\(via\s+MCP[^)]*\)\s*$/i, '')
    .trim();

  const fallbackTarget = (task && task.title) || '';
  let kind = 'system';
  let action = 'memperbarui';
  let target = fallbackTarget;
  let detail = '';
  let toStatus = '';

  let m;
  if ((m = clean.match(/^Komentar pada "([^"]+)":\s*"([\s\S]+)"$/))) {
    kind = 'comment';
    action = 'mengomentari';
    target = m[1];
    detail = m[2];
  } else if ((m = clean.match(/^Blocker baru pada "([^"]+)":\s*"([\s\S]+)"$/))) {
    kind = 'blocker';
    action = 'melaporkan blocker di';
    target = m[1];
    detail = m[2];
  } else if ((m = clean.match(/^Blocker pada "([^"]+)" diselesaikan$/))) {
    kind = 'blocker';
    action = 'menyelesaikan blocker di';
    target = m[1];
    detail = 'Blocker ditandai selesai';
  } else if ((m = clean.match(/^Status "([^"]+)" (?:dipindah|diubah) ke (.+)$/i))) {
    kind = 'status';
    const rawSt = m[2].trim();
    const stLower = rawSt.toLowerCase();
    const cols = boardColumns(board);
    const matchedCol = cols.find((c) => c.id === stLower || c.label.toLowerCase() === stLower);
    action = 'memindahkan status ke';
    target = m[1];
    toStatus = matchedCol ? matchedCol.id : (TASK_STATUS.includes(stLower) ? stLower : colSlug(rawSt));
    detail = matchedCol ? matchedCol.label : (STATUS_NAME_ID[stLower] || rawSt);
  } else if ((m = clean.match(/^PIC "([^"]+)" diperbarui:\s*(.+)$/))) {
    kind = 'task';
    action = 'mengubah PIC';
    target = m[1];
    detail = m[2] === 'kosong' ? 'PIC dikosongkan' : `PIC: ${m[2]}`;
  } else if ((m = clean.match(/^Deadline "([^"]+)" diubah ke\s*(.+)$/))) {
    kind = 'task';
    action = 'mengubah deadline';
    target = m[1];
    detail = m[2] === 'kosong' ? 'Deadline dihapus' : `Deadline: ${m[2]}`;
  } else if ((m = clean.match(/^Link Doksli pada "([^"]+)" diperbarui$/))) {
    kind = 'task';
    action = 'memperbarui link doksli';
    target = m[1];
  } else if ((m = clean.match(/^Detail "([^"]+)" diperbarui \(([^)]+)\)$/))) {
    kind = 'task';
    action = 'memperbarui detail';
    target = m[1];
    detail = m[2];
  } else if ((m = clean.match(/^Prioritas "([^"]+)" diubah ke (.+)$/))) {
    kind = 'task';
    action = 'mengubah prioritas';
    target = m[1];
    detail = m[2];
  } else if ((m = clean.match(/^Deskripsi "([^"]+)" diperbarui$/))) {
    kind = 'task';
    action = 'memperbarui deskripsi';
    target = m[1];
  } else if ((m = clean.match(/^Judul card diubah menjadi "([^"]+)"$/))) {
    kind = 'task';
    action = 'mengubah judul card';
    target = m[1];
  } else if ((m = clean.match(/^Ide "([^"]+)" ditambahkan ke Backlog \(([^)]+)\)$/))) {
    kind = 'task';
    action = 'menambahkan ide ke Backlog';
    target = m[1];
    toStatus = 'backlog';
    detail = m[2];
  } else if ((m = clean.match(/^Item "([^"]+)" ditambahkan ke (.+)$/))) {
    kind = 'task';
    action = 'menambahkan scope baru';
    target = m[1];
    detail = m[2];
  } else if ((m = clean.match(/^Item "([^"]+)" dipindah dari (.+?) ke (.+)$/))) {
    kind = 'task';
    action = 'memindahkan phase';
    target = m[1];
    detail = `${m[2]} → ${m[3]}`;
  } else if ((m = clean.match(/^Item "([^"]+)" dipulihkan dari Sampah ke (.+)$/))) {
    kind = 'task';
    action = 'memulihkan item dari Sampah';
    target = m[1];
    detail = `Ke ${m[2]}`;
  } else if ((m = clean.match(/^Item "([^"]+)" dihapus(?: ke Sampah)? dari (.+)$/))) {
    kind = 'task';
    action = 'menghapus item';
    target = m[1];
    detail = `Dari ${m[2]}`;
  } else if ((m = clean.match(/^Timeline "([^"]+)" berubah:\s*(.+?)\s+menjadi\s+(.+)$/))) {
    kind = 'phase';
    action = 'mengubah jadwal timeline';
    target = m[1];
    detail = `${m[2]}  →  ${m[3]}`;
  } else if ((m = clean.match(/^Scope "([^"]+)" DIKUNCI\s*\((.+)\)$/))) {
    kind = 'phase';
    action = 'mengunci baseline scope';
    target = m[1];
    detail = m[2];
  } else if ((m = clean.match(/^Kunci scope "([^"]+)" dibuka kembali$/))) {
    kind = 'phase';
    action = 'membuka kunci scope';
    target = m[1];
  } else if ((m = clean.match(/^Phase(?: baru)? "([^"]+)"\s+(.+)$/))) {
    kind = 'phase';
    target = m[1];
    const rest = m[2];
    if (rest.startsWith('dibuat')) { action = 'membuat phase baru'; detail = rest.replace(/^dibuat\s*/, '').replace(/^\(|\)$/g, ''); }
    else if (rest.startsWith('dihapus')) { action = 'menghapus phase'; detail = rest.replace(/^dihapus\s*(?:ke Sampah\s*)?/, '').replace(/^\(|\)$/g, ''); }
    else if (rest.startsWith('dipulihkan')) { action = 'memulihkan phase dari Sampah'; detail = rest.replace(/^dipulihkan dari Sampah\s*/, '').replace(/^\(|\)$/g, ''); }
    else { action = 'memperbarui phase'; detail = rest === 'diperbarui' ? '' : rest; }
  } else if ((m = clean.match(/^Change request "([^"]+)"\s+(.+)$/i))) {
    kind = 'cr';
    target = m[1];
    const rest = m[2];
    if (rest.startsWith('diajukan')) { action = 'mengajukan Change Request'; detail = rest.replace(/^diajukan\s*/, ''); }
    else if (rest.startsWith('DISETUJUI')) { action = 'menyetujui Change Request'; detail = rest.replace(/^DISETUJUI\s*/, ''); }
    else if (rest.startsWith('DIGESER')) { action = 'menggeser Change Request'; detail = rest.replace(/^DIGESER\s*/, ''); }
    else if (rest.startsWith('DITOLAK')) { action = 'menolak Change Request'; detail = rest.replace(/^DITOLAK:?\s*/, ''); }
    else { action = 'memperbarui Change Request'; detail = rest; }
  } else {
    action = 'aktivitas';
    detail = clean;
  }

  return { actor, kind, action, target, detail, toStatus };
}

route('GET', '/api/state', ({ user }) => stateWithMeta(user, getTenantSlug()));
route('GET', '/api/rev', () => {
  const b = getBoard();
  const latest = (b && b.log && b.log[0]) || null;
  let enrichedLatest = latest;
  if (latest) {
    const task = latest.taskId && b && Array.isArray(b.tasks) ? b.tasks.find((x) => x.id === latest.taskId) : null;
    const p = parseLogEntry(latest, task, b);
    enrichedLatest = {
      ...latest,
      by: p.actor || latest.by || '',
      kind: p.kind,
      action: p.action,
      target: p.target,
      detail: p.detail,
      toStatus: p.toStatus,
      taskTitle: task ? task.title : '',
      taskStatus: task ? task.status : '',
    };
  }
  return { rev: b ? b.rev : 0, latestLog: enrichedLatest, tenant: getTenantSlug() };
});

function queryNotifications({ user, scope = 'project', kind = 'all', q = '', limit = 20, reqPage = 1, activeSlug = getTenantSlug() }) {
  const allowed = allowedTenantsFor(user);
  const targetTenants = scope === 'project'
    ? allowed.filter((t) => t.slug === activeSlug)
    : allowed;
  const scannedTenants = targetTenants.length ? targetTenants : (allowed[0] ? [allowed[0]] : []);

  const userLower = (user || '').toLowerCase();
  const userWordRe = userLower
    ? new RegExp(`(^|[^a-z0-9._-])${userLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9._-]|$)`, 'i')
    : null;
  const ql = (q || '').trim().toLowerCase();

  const allItems = [];
  for (const t of scannedTenants) {
    const tBoard = t.board || {};
    const taskMap = new Map((tBoard.tasks || []).map((x) => [x.id, x]));
    const phaseMap = new Map((tBoard.phases || []).map((p) => [p.id, p.name]));
    const logs = Array.isArray(tBoard.log) ? tBoard.log : [];

    for (const l of logs) {
      const task = l.taskId ? taskMap.get(l.taskId) : null;
      const parsed = parseLogEntry(l, task, tBoard);
      const pics = Array.from(new Set([
        ...(Array.isArray(l.assignees) ? l.assignees : []),
        ...(task && Array.isArray(task.assignees) ? task.assignees : []),
      ]));
      const actor = parsed.actor || l.by || '';
      const isPic = Boolean(userLower && pics.some((p) => p.toLowerCase() === userLower));
      const isCommenter = Boolean(userLower && task && Array.isArray(task.comments) && task.comments.some((c) => (c.user || '').toLowerCase() === userLower));
      const mentionsArr = Array.isArray(l.mentions) ? l.mentions : [];
      const isByMe = Boolean(userLower && actor.toLowerCase() === userLower);
      const isMentioned = Boolean(
        userLower && (
          mentionsArr.some((m) => m.toLowerCase() === userLower) ||
          (mentionsArr.includes('all') && !isByMe) ||
          (userWordRe && userWordRe.test(l.text || ''))
        ),
      );
      const isRelatedToMe = isPic || isCommenter || isMentioned || isByMe;

      if (scope === 'mine' && !isRelatedToMe) continue;

      if (kind && kind !== 'all') {
        if (kind === 'comment' && parsed.kind !== 'comment') continue;
        else if (kind === 'blocker' && parsed.kind !== 'blocker') continue;
        else if (kind === 'status' && parsed.kind !== 'status' && parsed.kind !== 'task') continue;
        else if (kind === 'timeline' && parsed.kind !== 'phase' && parsed.kind !== 'cr') continue;
      }

      if (ql) {
        const hay = `${l.text || ''} ${t.name || ''} ${task ? task.title : ''} ${parsed.target} ${parsed.detail} ${pics.join(' ')} ${actor} ${l.agent || ''}`.toLowerCase();
        if (!hay.includes(ql)) continue;
      }

      allItems.push({
        ts: l.ts,
        text: l.text,
        by: actor,
        via: l.via === 'mcp' ? 'mcp' : '',
        agent: l.agent || '',
        kind: parsed.kind,
        action: parsed.action,
        target: parsed.target,
        detail: parsed.detail,
        toStatus: parsed.toStatus,
        taskId: l.taskId || null,
        taskTitle: task ? task.title : '',
        taskStatus: task ? task.status : '',
        phaseName: task ? (phaseMap.get(task.phaseId) || '') : '',
        assignees: pics,
        mentions: Array.isArray(l.mentions) ? l.mentions : [],
        isPic,
        isMentioned,
        isRelatedToMe,
        tenantSlug: t.slug,
        tenantName: t.name,
      });
    }
  }

  allItems.sort((a, b) => (b.ts || '').localeCompare(a.ts || ''));

  const lim = Math.max(1, Math.min(100, parseInt(limit, 10) || 20));
  const total = allItems.length;
  const totalPages = Math.max(1, Math.ceil(total / lim));
  const page = Math.min(Math.max(1, parseInt(reqPage, 10) || 1), totalPages);
  const offset = (page - 1) * lim;
  const items = allItems.slice(offset, offset + lim);

  return {
    scope,
    kind,
    page,
    limit: lim,
    total,
    totalPages,
    hasMore: offset + items.length < total,
    latestTs: allItems[0] ? allItems[0].ts : '',
    items,
  };
}

/* ---------- Notifikasi & Riwayat (Paginated + Filter User/Project/Kind) ---------- */
route('GET', '/api/notifications', ({ req, user }) => {
  const parsed = new URL(req.url, 'http://localhost');
  return queryNotifications({
    user,
    scope: parsed.searchParams.get('scope') || 'project',
    kind: parsed.searchParams.get('kind') || 'all',
    q: parsed.searchParams.get('q') || '',
    limit: Math.max(5, Math.min(100, parseInt(parsed.searchParams.get('limit'), 10) || 20)),
    reqPage: Math.max(1, parseInt(parsed.searchParams.get('page'), 10) || 1),
    activeSlug: getTenantSlug(),
  });
});

/* ---------- Auth: Self-Service MCP API Keys ---------- */
route('GET', '/api/auth/mcp-keys', ({ user }) => {
  if (!user) throw new HttpError(401, 'Silakan login terlebih dahulu');
  const u = store.users[user];
  if (!u) throw notFound('User tidak ditemukan');
  const keys = Array.isArray(u.mcpKeys) ? u.mcpKeys : [];
  return {
    endpoint: '/mcp',
    limit: MCP_KEY_LIMIT,
    keys: keys.map(publicMcpKey),
  };
});

route('POST', '/api/auth/mcp-keys', async ({ body, user }) => {
  if (!user) throw new HttpError(401, 'Silakan login terlebih dahulu');
  const u = store.users[user];
  if (!u) throw notFound('User tidak ditemukan');
  u.mcpKeys = Array.isArray(u.mcpKeys) ? u.mcpKeys : [];
  if (u.mcpKeys.length >= MCP_KEY_LIMIT) {
    throw bad(`Maksimal ${MCP_KEY_LIMIT} MCP key per akun. Hapus key lama terlebih dahulu.`);
  }
  const label = str(body.label, 60) || 'AI Agent';
  const rawKey = `pb_live_${crypto.randomBytes(20).toString('hex')}`;
  const item = {
    id: uid(),
    label,
    prefix: rawKey.slice(0, 14),
    hash: hashToken(rawKey),
    createdAt: now(),
    lastUsedAt: null,
    lastAgent: '',
  };
  u.mcpKeys.unshift(item);
  rebuildMcpKeyIndex();
  await saveMetaAndTenant(null);
  return {
    key: rawKey,
    item: publicMcpKey(item),
    endpoint: '/mcp',
    keys: u.mcpKeys.map(publicMcpKey),
  };
});

route('DELETE', '/api/auth/mcp-keys/:id', async ({ params, user }) => {
  if (!user) throw new HttpError(401, 'Silakan login terlebih dahulu');
  const u = store.users[user];
  if (!u) throw notFound('User tidak ditemukan');
  const before = Array.isArray(u.mcpKeys) ? u.mcpKeys.length : 0;
  u.mcpKeys = (u.mcpKeys || []).filter((k) => k.id !== params.id);
  if (u.mcpKeys.length === before) throw notFound('MCP key tidak ditemukan');
  rebuildMcpKeyIndex();
  await saveMetaAndTenant(null);
  return {
    ok: true,
    keys: u.mcpKeys.map(publicMcpKey),
  };
});

/* ---------- Auth: Self-Service Ganti Password ---------- */
route('POST', '/api/auth/password', async ({ body, user }) => {
  if (!user) throw new HttpError(401, 'Silakan login terlebih dahulu');
  if (user === SUPER_ADMIN_USER) {
    throw forbidden('Password Super Admin utama tidak dapat diubah dari sini');
  }
  const u = store.users[user];
  if (!u) throw notFound('User tidak ditemukan');
  const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
  const newPassword = typeof body.newPassword === 'string' ? body.newPassword.trim() : '';
  if (u.password && !verifyPassword(u.password, currentPassword)) {
    throw bad('Password lama tidak sesuai');
  }
  if (!newPassword || newPassword.length < 3) {
    throw bad('Password baru minimal 3 karakter');
  }
  u.password = hashPassword(newPassword);
  store.authEnabled = true;
  await saveMetaAndTenant(null);
  return { ok: true };
});

/* ---------- Super Admin: Project & User Management ---------- */
route('GET', '/api/admin/overview', ({ user }) => {
  if (!isSuperAdmin(user)) throw forbidden('Hanya Admin yang dapat mengakses halaman ini');
  return buildAdminOverview();
});

route('POST', '/api/admin/tenants', async ({ body, req, user }) => {
  if (!isSuperAdmin(user)) throw forbidden('Hanya Admin yang dapat membuat Project baru');
  const name = str(body.name, 80);
  if (!name) throw bad('Nama project wajib diisi');
  const slug = generateUniqueSlug(name);

  const newBoard = seed();
  newBoard.projectDesc = str(body.desc, 2000);
  newBoard.projectLinks = normalizeProjectLinks(body.links);
  if (body.teamsWebhook !== undefined) {
    const originFallback = req && req.headers && req.headers.origin ? req.headers.origin : '';
    newBoard.teamsWebhook = normalizeTeamsWebhook({
      ...body.teamsWebhook,
      publicUrl: body.teamsWebhook.publicUrl || originFallback,
    }, true);
  }
  newBoard.log = [{ ts: now(), text: `Project "${name}" dibuat (oleh ${user})`, by: user, taskId: null }];

  store.tenants[slug] = {
    slug,
    name,
    createdAt: now(),
    board: newBoard,
  };

  const members = Array.isArray(body.members) ? body.members.map((m) => str(m, 60)).filter(Boolean) : [];
  for (const u of Object.values(store.users)) {
    if (u.role === 'superadmin' || u.username === SUPER_ADMIN_USER || members.includes(u.username)) {
      const set = new Set(Array.isArray(u.tenants) ? u.tenants : []);
      set.add(slug);
      u.tenants = Array.from(set);
    }
  }

  await saveMetaAndTenant(slug);
  return {
    overview: buildAdminOverview(),
    state: stateWithMeta(user, slug),
  };
});

route('PATCH', '/api/admin/tenants/:slug', async ({ params, body, req, user }) => {
  if (!isSuperAdmin(user)) throw forbidden('Hanya Admin yang dapat mengubah Project');
  const oldSlug = params.slug;
  const t = store.tenants[oldSlug];
  if (!t) throw notFound('Project tidak ditemukan');

  let newSlug = oldSlug;
  if (body.name !== undefined) {
    const name = str(body.name, 80);
    if (!name) throw bad('Nama project tidak boleh kosong');
    t.name = name;
    newSlug = generateUniqueSlug(name, oldSlug);
  }
  if (newSlug !== oldSlug) {
    t.slug = newSlug;
    const rebuilt = {};
    for (const [k, val] of Object.entries(store.tenants)) {
      rebuilt[k === oldSlug ? newSlug : k] = val;
    }
    store.tenants = rebuilt;
    for (const u of Object.values(store.users)) {
      if (Array.isArray(u.tenants)) {
        u.tenants = Array.from(new Set(u.tenants.map((s) => (s === oldSlug ? newSlug : s))));
      }
    }
    const ctx = getCtx();
    if (ctx.tenantSlug === oldSlug) {
      ctx.tenantSlug = newSlug;
    }
    await deleteTenantFromPostgres(oldSlug);
  }

  if (body.desc !== undefined) {
    t.board.projectDesc = str(body.desc, 2000);
  }
  if (body.links !== undefined) {
    t.board.projectLinks = normalizeProjectLinks(body.links);
  }
  if (body.teamsWebhook !== undefined) {
    const originFallback = (req && req.headers && req.headers.origin) || (t.board.teamsWebhook && t.board.teamsWebhook.publicUrl) || '';
    t.board.teamsWebhook = normalizeTeamsWebhook({
      ...body.teamsWebhook,
      publicUrl: (body.teamsWebhook && body.teamsWebhook.publicUrl) || originFallback,
    }, true);
  }
  if (Array.isArray(body.members)) {
    const memberSet = new Set(body.members.map((m) => str(m, 60)).filter(Boolean));
    for (const u of Object.values(store.users)) {
      const cur = new Set(Array.isArray(u.tenants) ? u.tenants : []);
      if (u.role === 'superadmin' || u.username === SUPER_ADMIN_USER || memberSet.has(u.username)) {
        cur.add(t.slug);
      } else {
        cur.delete(t.slug);
      }
      u.tenants = Array.from(cur);
    }
  }
  t.board.rev = (t.board.rev || 1) + 1;
  await saveMetaAndTenant(t.slug);
  return {
    overview: buildAdminOverview(),
    state: stateWithMeta(user, t.slug),
  };
});

route('POST', '/api/admin/tenants/:slug/test-teams', async ({ params, body, req, user }) => {
  if (!isSuperAdmin(user)) throw forbidden('Hanya Admin yang dapat menguji Teams Webhook');
  const t = store.tenants[params.slug];
  if (!t) throw notFound('Project tidak ditemukan');
  const rawUrl = (body && body.url) || (t.board && t.board.teamsWebhook && t.board.teamsWebhook.url) || '';
  const url = validateTeamsWebhookUrl(rawUrl);
  if (!url) throw bad('Masukkan URL Teams Workflows Webhook terlebih dahulu');
  const baseUrl = (body && body.publicUrl)
    || (t.board && t.board.teamsWebhook && t.board.teamsWebhook.publicUrl)
    || (req && req.headers && req.headers.origin)
    || '';
  const payload = buildTeamsAdaptiveCard({
    tenant: t,
    logEntry: { by: user, via: 'web', agent: '' },
    parsed: { actor: user, kind: 'system', action: 'menguji koneksi', target: t.name, detail: '' },
    task: null,
    phaseName: '',
    baseUrl,
    isTest: true,
  });
  try {
    await postToTeamsWebhook(url, payload);
    return { ok: true, message: 'Kartu tes berhasil dikirim ke Microsoft Teams' };
  } catch (err) {
    throw bad(`Gagal mengirim ke Microsoft Teams (${err.message}). Pastikan URL Workflows benar & aktif.`);
  }
});

route('DELETE', '/api/admin/tenants/:slug', async ({ params, user }) => {
  if (!isSuperAdmin(user)) throw forbidden('Hanya Admin yang dapat menghapus Project');
  const slug = params.slug;
  if (!store.tenants[slug]) throw notFound('Project tidak ditemukan');
  if (Object.keys(store.tenants).length <= 1) throw bad('Minimal harus ada 1 project aktif');
  delete store.tenants[slug];
  for (const u of Object.values(store.users)) {
    if (Array.isArray(u.tenants)) {
      u.tenants = u.tenants.filter((s) => s !== slug);
    }
  }
  await saveMetaAndTenant(null);
  await deleteTenantFromPostgres(slug);
  const nextSlug = Object.keys(store.tenants)[0];
  return {
    overview: buildAdminOverview(),
    state: stateWithMeta(user, nextSlug),
  };
});

route('POST', '/api/admin/users', async ({ body, user }) => {
  if (!isSuperAdmin(user)) throw forbidden('Hanya Admin yang dapat mengelola User');
  const username = str(body.username, 60).toLowerCase().replace(/[^a-z0-9._-]/g, '');
  if (!username) throw bad('Username wajib diisi (huruf/angka)');
  if (username === SUPER_ADMIN_USER) {
    throw forbidden('Akun Super Admin utama tidak dapat diubah');
  }
  const existing = store.users[username];
  const password = typeof body.password === 'string' ? body.password.trim() : '';
  if (!existing && !password) throw bad('Password wajib diisi untuk user baru');

  const role = body.role === 'superadmin' ? 'superadmin' : 'user';
  const allSlugs = Object.keys(store.tenants);
  const tenants = role === 'superadmin'
    ? allSlugs
    : (Array.isArray(body.tenants) ? body.tenants.filter((s) => store.tenants[s]) : (existing ? existing.tenants : [allSlugs[0]]));

  store.users[username] = {
    username,
    password: password ? hashPassword(password) : (existing ? existing.password : ''),
    role,
    tenants,
    mcpKeys: existing && Array.isArray(existing.mcpKeys) ? existing.mcpKeys : [],
  };
  rebuildMcpKeyIndex();
  store.authEnabled = Object.values(store.users).some((u) => Boolean(u.password));
  await saveMetaAndTenant(null);
  return {
    overview: buildAdminOverview(),
    state: stateWithMeta(user, getTenantSlug()),
  };
});

route('DELETE', '/api/admin/users/:username', async ({ params, user }) => {
  if (!isSuperAdmin(user)) throw forbidden('Hanya Admin yang dapat menghapus User');
  const target = params.username;
  if (target === SUPER_ADMIN_USER) throw forbidden('Akun Super Admin utama tidak dapat dihapus');
  if (target === user) throw bad('Tidak dapat menghapus akun yang sedang digunakan');
  if (!store.users[target]) throw notFound('User tidak ditemukan');
  delete store.users[target];
  rebuildMcpKeyIndex();
  await saveMetaAndTenant(null);
  return {
    overview: buildAdminOverview(),
    state: stateWithMeta(user, getTenantSlug()),
  };
});

route('GET', '/api/export', ({ user }) => {
  if (!isSuperAdmin(user)) throw forbidden('Hanya Admin yang memiliki izin untuk export database');
  const slug = getTenantSlug();
  return {
    __send: true, status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="kanban-${slug}-${todayStr()}.json"`,
    },
    body: JSON.stringify(getBoard(), null, 1),
  };
});

route('POST', '/api/import', ({ body, user }) => {
  if (!isSuperAdmin(user)) throw forbidden('Hanya Super Admin yang memiliki izin untuk restore/import database');
  let nd;
  try { nd = normalize(body); } catch (e) { throw bad('File backup tidak valid: ' + e.message); }
  backupNow();
  const slug = getTenantSlug();
  nd.rev = getBoard().rev;
  store.tenants[slug].board = nd;
  getCtx().board = nd;
  addLog(`Data project "${store.tenants[slug].name}" diimpor dari file backup`, user);
  return saved(user);
});

route('POST', '/api/reset', async ({ body, user }) => {
  if (!isSuperAdmin(user)) throw forbidden('Hanya Super Admin yang memiliki izin untuk reset / clear database');
  backupNow();
  const slug = getTenantSlug();
  const oldBoard = getBoard();
  const oldKeys = collectBoardMediaKeys(oldBoard, slug);
  const rev = oldBoard.rev;
  let nextBoard;
  if (body && body.mode === 'seed') {
    nextBoard = seed();
    nextBoard.rev = rev;
    store.tenants[slug].board = nextBoard;
    getCtx().board = nextBoard;
    addLog('Database project di-reset ke data awal (Phase 1)', user);
  } else {
    nextBoard = { rev, projectDesc: '', projectLinks: [], teamsWebhook: normalizeTeamsWebhook(null), columns: DEFAULT_COLUMNS.map((c) => ({ ...c })), phases: [], tasks: [], changes: [], log: [], trash: [] };
    store.tenants[slug].board = nextBoard;
    getCtx().board = nextBoard;
    addLog('Database project dikosongkan (Clear DB)', user);
  }
  await cleanupUnreferencedMedia(nextBoard, slug, oldKeys);
  return saved(user);
});

/* phases */
route('POST', '/api/phases', ({ body, user }) => {
  const p = { id: uid(), ...phaseInput(body), locked: false, approvedAt: null, baselineCount: 0 };
  getBoard().phases.push(p);
  addLog(`Phase "${p.name}" dibuat (${p.start} → ${p.end})`, user);
  return saved(user);
});

route('PATCH', '/api/phases/:id', ({ params, body, user }) => {
  const p = mustPhase(params.id);
  const f = phaseInput({ ...p, ...body });
  const delta = diffDays(p.end, f.end);
  const moved = p.start !== f.start || p.end !== f.end;
  const old = `${p.start} → ${p.end}`;
  let cascaded = 0;
  if (body.cascade && delta !== 0) { shiftLater(p, delta); cascaded = delta; }
  Object.assign(p, f);
  const nextRange = `${p.start} → ${p.end}`;
  addLog(moved
    ? `Timeline "${p.name}" berubah: ${old} menjadi ${nextRange}${cascaded ? `; phase berikutnya digeser ${cascaded > 0 ? '+' : ''}${cascaded} hari` : ''}`
    : `Phase "${p.name}" diperbarui`, user, null, {
    coalesceKey: 'phase_update',
    phaseId: p.id,
    phaseName: p.name,
    prevRange: moved ? old : '',
    nextRange: moved ? nextRange : '',
  });
  return saved(user);
});

route('DELETE', '/api/phases/:id', ({ params, user }) => {
  const board = getBoard();
  const p = mustPhase(params.id);
  const removedTasks = board.tasks.filter((t) => t.phaseId === p.id);
  pushToTrash(board, { type: 'phase', phaseName: p.name, item: p, tasks: removedTasks });
  board.tasks = board.tasks.filter((t) => t.phaseId !== p.id);
  board.changes = board.changes.filter((c) => !(c.status === 'pending' && c.phaseId === p.id));
  board.phases = board.phases.filter((x) => x.id !== p.id);
  addLog(`Phase "${p.name}" dihapus ke Sampah${removedTasks.length ? ` (beserta ${removedTasks.length} item)` : ''}`, user);
  return saved(user);
});

route('POST', '/api/phases/:id/lock', ({ params, body, user }) => {
  const board = getBoard();
  const p = mustPhase(params.id);
  const lock = !!body.locked;
  if (lock === p.locked) return stateWithMeta(user);
  p.locked = lock;
  if (lock) {
    p.approvedAt = now();
    p.baselineCount = board.tasks.filter((t) => t.phaseId === p.id && t.status !== 'backlog').length;
    addLog(`Scope "${p.name}" DIKUNCI (${p.baselineCount} item disetujui sebagai baseline)`, user);
  } else {
    addLog(`Kunci scope "${p.name}" dibuka kembali`, user);
  }
  return saved(user);
});

/* kanban columns (customizable per project) */
route('POST', '/api/columns', ({ body, user }) => {
  const board = getBoard();
  board.columns = normalizeColumns(board.columns);
  if (board.columns.length >= MAX_COLUMNS) throw bad(`Maksimal ${MAX_COLUMNS} kolom per project`);
  const label = str(body.label, 40);
  if (!label) throw bad('Nama kolom wajib diisi');
  let baseId = colSlug(body.id || label) || 'col';
  let id = baseId;
  let n = 2;
  while (board.columns.some((c) => c.id === id)) id = `${baseId}-${n++}`;
  const color = COLUMN_COLORS.includes(body.color) ? body.color : 'violet';
  const col = { id, label, color, kind: 'active' };

  if (body.afterId) {
    const idx = board.columns.findIndex((c) => c.id === body.afterId);
    if (idx >= 0) board.columns.splice(idx + 1, 0, col);
    else {
      const doneIdx = board.columns.findIndex((c) => c.id === 'done');
      board.columns.splice(doneIdx >= 0 ? doneIdx : board.columns.length, 0, col);
    }
  } else {
    const doneIdx = board.columns.findIndex((c) => c.id === 'done');
    board.columns.splice(doneIdx >= 0 ? doneIdx : board.columns.length, 0, col);
  }
  addLog(`Kolom Kanban "${col.label}" ditambahkan`, user);
  return saved(user);
});

route('PATCH', '/api/columns', ({ body, user }) => {
  const board = getBoard();
  if (!Array.isArray(body.columns) || !body.columns.length) throw bad('Daftar kolom tidak valid');
  const nextCols = normalizeColumns(body.columns);
  const validIds = new Set(nextCols.map((c) => c.id));
  // Pastikan tidak ada task yang kehilangan kolom valid
  for (const t of board.tasks) {
    if (!validIds.has(t.status)) t.status = 'todo';
  }
  board.columns = nextCols;
  addLog('Susunan kolom Kanban diperbarui', user);
  return saved(user);
});

route('DELETE', '/api/columns/:id', ({ params, body, user }) => {
  const board = getBoard();
  board.columns = normalizeColumns(board.columns);
  const id = params.id;
  if (id === 'backlog' || id === 'todo' || id === 'done') {
    throw bad('Kolom utama (Backlog, To Do, Done) tidak dapat dihapus');
  }
  const target = board.columns.find((c) => c.id === id);
  if (!target) throw notFound('Kolom tidak ditemukan');
  const fallback = (body && typeof body.moveTo === 'string' && body.moveTo !== id && isValidStatus(board, body.moveTo))
    ? body.moveTo
    : 'todo';
  let moved = 0;
  for (const t of board.tasks) {
    if (t.status === id) {
      t.status = fallback;
      moved++;
    }
  }
  board.columns = board.columns.filter((c) => c.id !== id);
  addLog(`Kolom Kanban "${target.label}" dihapus${moved ? ` (${moved} card dipindah ke ${columnLabel(board, fallback)})` : ''}`, user);
  return saved(user);
});

/* tasks */
route('POST', '/api/tasks', ({ body, user }) => {
  const board = getBoard();
  const phase = mustPhase(body.phaseId);
  const st = isValidStatus(board, body.status) ? body.status : 'todo';
  if (phase.locked && st !== 'backlog') throw conflict(`Scope "${phase.name}" sudah terkunci. Ajukan sebagai Change Request.`);
  const t = newTask(phase, taskFields(body), st);
  addLog(st === 'backlog'
    ? `Ide "${t.title}" ditambahkan ke Backlog (${phase.name})`
    : `Item "${t.title}" ditambahkan ke ${phase.name}`, user, t.id);
  return saved(user);
});

route('PATCH', '/api/tasks/:id', async ({ params, body, user }) => {
  const board = getBoard();
  const slug = getTenantSlug();
  const t = mustTask(params.id);
  if (typeof body.expectedUpdatedAt === 'string' && body.expectedUpdatedAt && t.updatedAt && body.expectedUpdatedAt !== t.updatedAt) {
    throw conflict('Task ini baru saja diubah oleh pengguna/agent lain. Muat ulang data terbaru sebelum menyimpan.');
  }
  const oldStatus = t.status;
  const oldTitle = t.title;
  const oldDesc = t.desc || '';
  const oldPriority = t.priority;
  const oldMediaKeys = body.desc !== undefined ? extractTenantMediaKeys(oldDesc, null, slug) : new Set();

  Object.assign(t, taskFields(body, t));
  const want = isValidStatus(board, body.status) ? body.status : t.status;
  if (body.phaseId && body.phaseId !== t.phaseId) {
    const to = mustPhase(body.phaseId);
    if (to.locked && want !== 'backlog') throw conflict(`Scope "${to.name}" sudah terkunci. Ajukan sebagai Change Request.`);
    const from = findPhase(t.phaseId);
    addLog(`Item "${t.title}" dipindah dari ${from ? from.name : '?'} ke ${to.name}${from && from.locked ? ' (scope phase asal berkurang)' : ''}`, user, t.id);
    t.phaseId = to.id;
    moveTask(t, want);
  } else if (want !== oldStatus) {
    moveTask(t, want);
    addLog(`Status "${t.title}" diubah ke ${columnLabel(board, want)}`, user, t.id, { prevStatus: oldStatus });
  } else if (body.assignees !== undefined) {
    addLog(`PIC "${t.title}" diperbarui: ${t.assignees.join(', ') || 'kosong'}`, user, t.id, { coalesceKey: 'task_detail', detailField: 'PIC' });
  } else if (body.due !== undefined) {
    addLog(`Deadline "${t.title}" diubah ke ${t.due || 'kosong'}`, user, t.id, { coalesceKey: 'task_detail', detailField: 'Deadline' });
  } else if (body.links !== undefined) {
    addLog(`Link Doksli pada "${t.title}" diperbarui`, user, t.id, { coalesceKey: 'task_detail', detailField: 'Link Doksli' });
  } else if (body.priority !== undefined && t.priority !== oldPriority) {
    addLog(`Prioritas "${t.title}" diubah ke ${t.priority}`, user, t.id, { coalesceKey: 'task_detail', detailField: 'Prioritas' });
  } else if (body.desc !== undefined && t.desc !== oldDesc) {
    addLog(`Deskripsi "${t.title}" diperbarui`, user, t.id, { coalesceKey: 'task_detail', detailField: 'Deskripsi' });
  } else if (body.title !== undefined && t.title !== oldTitle) {
    addLog(`Judul card diubah menjadi "${t.title}"`, user, t.id, { coalesceKey: 'task_detail', detailField: 'Judul' });
  }

  // Hapus file/gambar di S3/disk yang dibuang dari deskripsi tiket
  if (oldMediaKeys.size > 0) {
    const newMediaKeys = extractTenantMediaKeys(t.desc, null, slug);
    const removedKeys = new Set([...oldMediaKeys].filter((k) => !newMediaKeys.has(k)));
    if (removedKeys.size > 0) {
      await cleanupUnreferencedMedia(board, slug, removedKeys);
    }
  }

  stampTaskTouch(t, false);
  return saved(user);
});

route('POST', '/api/tasks/:id/move', ({ params, body, user }) => {
  const board = getBoard();
  const t = mustTask(params.id);
  if (!isValidStatus(board, body.status)) throw bad('Status / kolom tidak valid');
  const oldStatus = t.status;
  moveTask(t, body.status, body.index);
  if (body.status !== oldStatus) {
    addLog(`Status "${t.title}" dipindah ke ${columnLabel(board, body.status)}`, user, t.id, { prevStatus: oldStatus });
  }
  return saved(user);
});

/* blockers on task */
route('POST', '/api/tasks/:id/blockers', ({ params, body, user }) => {
  const ctx = getCtx();
  const t = mustTask(params.id);
  const text = str(body.text, 500);
  if (!text) throw bad('Isi catatan blocker tidak boleh kosong');
  t.blockers = t.blockers || [];
  t.blockers.push({
    id: uid(),
    text,
    by: user || 'admin',
    ts: now(),
    via: ctx.via === 'mcp' ? 'mcp' : '',
    agent: ctx.via === 'mcp' ? str(ctx.agent, 60) : '',
  });
  stampTaskTouch(t, false);
  addLog(`Blocker baru pada "${t.title}": "${str(text, 80)}"`, user, t.id);
  return saved(user);
});

route('DELETE', '/api/tasks/:id/blockers/:bid', ({ params, user }) => {
  const t = mustTask(params.id);
  t.blockers = (t.blockers || []).filter((b) => b.id !== params.bid);
  stampTaskTouch(t, false);
  addLog(`Blocker pada "${t.title}" diselesaikan`, user, t.id);
  return saved(user);
});

/* comments on task */
route('POST', '/api/tasks/:id/comments', ({ params, body, user }) => {
  const ctx = getCtx();
  const slug = getTenantSlug();
  const t = mustTask(params.id);
  const text = str(body.text, 1000);
  const attachments = normalizeAttachments(body.attachments);
  if (!text && !attachments.length) throw bad('Isi komentar atau lampiran tidak boleh kosong');
  const sender = user || str(body.user, 60) || 'user';
  const mentions = extractMentions(text, slug);
  t.comments = t.comments || [];
  t.comments.push({
    id: uid(),
    user: sender,
    text,
    attachments,
    mentions,
    ts: now(),
    via: ctx.via === 'mcp' ? 'mcp' : '',
    agent: ctx.via === 'mcp' ? str(ctx.agent, 60) : '',
  });
  stampTaskTouch(t, false);
  const logMsg = text
    ? `Komentar pada "${t.title}": "${str(text, 80)}"`
    : `Komentar pada "${t.title}": "Melampirkan ${attachments.length} file"`;
  addLog(logMsg, sender, t.id, mentions.length ? { mentions } : null);
  return saved(user);
});

route('DELETE', '/api/tasks/:id/comments/:cid/attachments/:aid', async ({ params, user }) => {
  const board = getBoard();
  const slug = getTenantSlug();
  const t = mustTask(params.id);
  const c = (t.comments || []).find((x) => x.id === params.cid);
  if (!c) throw notFound('Komentar tidak ditemukan');
  const list = Array.isArray(c.attachments) ? c.attachments : [];
  const targetAtt = list.find((a) => a && a.id === params.aid);
  if (!targetAtt) throw notFound('Lampiran komentar tidak ditemukan');
  const removedKeys = extractTenantMediaKeys('', [targetAtt], slug);
  c.attachments = list.filter((a) => a && a.id !== params.aid);
  // Jika komentar tidak punya teks dan lampirannya habis, sekalian bersihkan komentarnya
  if (!str(c.text, 1000) && c.attachments.length === 0) {
    t.comments = (t.comments || []).filter((x) => x.id !== params.cid);
  }
  stampTaskTouch(t, false);
  if (removedKeys.size > 0) {
    await cleanupUnreferencedMedia(board, slug, removedKeys);
  }
  return saved(user);
});

route('DELETE', '/api/tasks/:id/comments/:cid', async ({ params, user }) => {
  const board = getBoard();
  const slug = getTenantSlug();
  const t = mustTask(params.id);
  const removed = (t.comments || []).find((c) => c.id === params.cid);
  const removedKeys = removed ? extractTenantMediaKeys(removed.text, removed.attachments, slug) : new Set();
  t.comments = (t.comments || []).filter((c) => c.id !== params.cid);
  stampTaskTouch(t, false);
  if (removedKeys.size > 0) {
    await cleanupUnreferencedMedia(board, slug, removedKeys);
  }
  return saved(user);
});

route('DELETE', '/api/tasks/:id', ({ params, user }) => {
  const board = getBoard();
  const t = mustTask(params.id);
  const p = findPhase(t.phaseId);
  pushToTrash(board, { type: 'task', phaseName: p ? p.name : '', item: t });
  board.tasks = board.tasks.filter((x) => x.id !== t.id);
  addLog(`Item "${t.title}" dihapus ke Sampah dari ${p ? p.name : '?'}${p && p.locked ? ' (scope berkurang)' : ''}`, user);
  return saved(user);
});

/* trash / soft-delete recovery */
route('GET', '/api/trash', () => {
  const board = getBoard();
  return { items: Array.isArray(board.trash) ? board.trash : [] };
});

route('POST', '/api/trash/:id/restore', ({ params, user }) => {
  restoreTrashItem(params.id, user);
  return saved(user);
});

route('DELETE', '/api/trash/:id', async ({ params, user }) => {
  if (!isSuperAdmin(user)) throw forbidden('Hanya Admin yang dapat menghapus permanen item di Sampah');
  const board = getBoard();
  const slug = getTenantSlug();
  board.trash = Array.isArray(board.trash) ? board.trash : [];
  const target = board.trash.find((x) => x.id === params.id);
  if (!target) throw notFound('Item di Sampah tidak ditemukan');
  const candidateKeys = new Set();
  if (target.type === 'task' && target.item) collectTaskMediaKeys(target.item, slug, candidateKeys);
  if (target.type === 'phase' && Array.isArray(target.tasks)) {
    for (const tk of target.tasks) collectTaskMediaKeys(tk, slug, candidateKeys);
  }
  board.trash = board.trash.filter((x) => x.id !== params.id);
  if (candidateKeys.size > 0) {
    await cleanupUnreferencedMedia(board, slug, candidateKeys);
  }
  return saved(user);
});

/* change requests */
route('POST', '/api/changes', ({ body, user }) => {
  const board = getBoard();
  const title = str(body.title, 200);
  if (!title) throw bad('Judul perubahan wajib diisi');
  const phase = mustPhase(body.phaseId);
  const c = {
    id: uid(), title, desc: str(body.desc, 4000), requestedBy: str(body.requestedBy, 80) || user || '',
    reason: str(body.reason, 1000),
    phaseId: phase.id, phaseName: phase.name, status: 'pending', decision: null,
    decidedPhaseId: null, decidedPhaseName: '', decisionNote: '', extendDays: 0, taskId: null,
    createdAt: now(), decidedAt: null,
  };
  board.changes.push(c);
  addLog(`Change request "${c.title}" diajukan${c.requestedBy ? ' oleh ' + c.requestedBy : ''} (saat ${phase.name})`, user);
  return saved(user);
});

route('POST', '/api/changes/:id/decide', ({ params, body, user }) => {
  const board = getBoard();
  const c = mustChange(params.id);
  if (c.status !== 'pending') throw conflict('Change request ini sudah diputuskan');
  const decision = body.decision;
  const note = str(body.note, 1000);
  if (!['current', 'next', 'reject'].includes(decision)) throw bad('Keputusan tidak valid');

  if (decision === 'reject') {
    Object.assign(c, { status: 'rejected', decisionNote: note, decidedAt: now() });
    addLog(`Change request "${c.title}" DITOLAK${note ? ': ' + note : ''}`, user);
    return saved(user);
  }

  let target;
  if (decision === 'current') {
    target = findPhase(c.phaseId);
    if (!target) throw bad('Phase asal sudah tidak ada');
    if (!note) throw bad('Isi alasan kenapa perubahan ini wajib masuk phase sekarang');
  } else {
    target = nextPhaseOf(c.phaseId);
    if (!target && body.autoCreateNext) {
      const s = sortedPhases();
      const last = s[s.length - 1];
      const start = last ? addDays(last.end, 1) : todayStr();
      target = {
        id: uid(), name: `Phase ${s.length + 1}`, goal: 'Lanjutan & Change Request',
        start, end: addDays(start, 13), status: 'planned', locked: false, approvedAt: null, baselineCount: 0,
      };
      board.phases.push(target);
      addLog(`Phase baru "${target.name}" otomatis dibuat untuk menampung Change Request`, user);
    }
    if (!target) throw bad('Belum ada phase berikutnya. Buat phase baru dulu di Timeline.');
  }

  let extend = 0;
  if (decision === 'current') {
    extend = Math.max(0, Math.min(365, parseInt(body.extendDays, 10) || 0));
    if (extend) {
      if (body.cascade) shiftLater(target, extend);
      target.end = addDays(target.end, extend);
    }
  }

  const t = newTask(target, taskFields({ title: c.title, desc: c.desc, priority: body.priority }), 'todo', { origin: 'change', crId: c.id });
  Object.assign(c, {
    status: 'approved', decision, decidedPhaseId: target.id, decidedPhaseName: target.name,
    decisionNote: note, extendDays: extend, taskId: t.id, decidedAt: now(),
  });
  addLog(decision === 'current'
    ? `Change request "${c.title}" DISETUJUI masuk ${target.name} (wajib: ${note})${extend ? `; timeline +${extend} hari${body.cascade ? ', phase berikutnya ikut geser' : ''}` : ''}`
    : `Change request "${c.title}" DIGESER ke ${target.name}${note ? ': ' + note : ''}`, user);
  return saved(user);
});

route('DELETE', '/api/changes/:id', ({ params, user }) => {
  const board = getBoard();
  const c = mustChange(params.id);
  if (c.status !== 'pending') throw conflict('Hanya permintaan yang masih menunggu yang bisa dihapus');
  board.changes = board.changes.filter((x) => x.id !== c.id);
  addLog(`Change request "${c.title}" ditarik/dihapus`, user);
  return saved(user);
});

/* ---------- static files ---------- */
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/editor.js': ['editor.js', 'application/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const assets = {};
for (const [url, [file, type]] of Object.entries(STATIC)) {
  const raw = fs.readFileSync(path.join(__dirname, file));
  assets[url] = {
    type, raw, gz: zlib.gzipSync(raw, { level: 9 }),
    etag: '"' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16) + '"',
  };
}

/* ---------- http ---------- */
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY, ...headers });
  res.end(body);
}
const sendJson = (res, status, obj, extraHeaders = {}) =>
  send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });

function serveAsset(req, res, a) {
  const headers = { 'Content-Type': a.type, 'Cache-Control': 'no-cache', ETag: a.etag, Vary: 'Accept-Encoding' };
  if (req.headers['if-none-match'] === a.etag) return send(res, 304, null, headers);
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return send(res, 200, a.gz, { ...headers, 'Content-Encoding': 'gzip' });
  return send(res, 200, a.raw, headers);
}

function readRawBody(req, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { reject(new HttpError(413, `Ukuran file melebihi batas (${Math.round(maxBytes / 1048576)} MB)`)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'Data terlalu besar')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (_) { reject(bad('JSON tidak valid')); }
    });
    req.on('error', reject);
  });
}

const SPA_PATH_RE = /^\/(?:(timeline|kanban|card\/[a-zA-Z0-9_-]+|kanban\/card\/[a-zA-Z0-9_-]+)|([a-zA-Z0-9_-]+)(?:\/(timeline|kanban|card\/[a-zA-Z0-9_-]+|kanban\/card\/[a-zA-Z0-9_-]+))?)\/?$/;

function resolveRequestTenant(req, parsedUrl, user) {
  if (parsedUrl.pathname.startsWith('/api/auth/')) return null;
  const allowed = allowedTenantsFor(user);
  if (!allowed.length) {
    if (req.method === 'GET' && (parsedUrl.pathname === '/api/state' || parsedUrl.pathname === '/api/rev')) {
      return null;
    }
    throw forbidden('Akun Anda belum di-assign ke project mana pun. Hubungi Admin.');
  }
  const reqSlug = slugify(req.headers['x-tenant'] || parsedUrl.searchParams.get('tenant') || '');
  let target = reqSlug ? allowed.find((t) => t.slug === reqSlug) : null;
  if (!target) {
    if (reqSlug && req.method !== 'GET' && !parsedUrl.pathname.startsWith('/api/admin/')) {
      throw forbidden(`Anda tidak memiliki akses ke project "${reqSlug}"`);
    }
    target = allowed[0];
  }
  return target;
}

const createMcpHandler = require('./mcp');
const handleMcpRequest = createMcpHandler({
  TASK_STATUS,
  COLUMN_COLORS,
  MAX_COLUMNS,
  colSlug,
  normalizeColumns,
  boardColumns,
  isValidStatus,
  columnLabel,
  PRIORITY,
  PHASE_STATUS,
  HttpError,
  bad,
  conflict,
  notFound,
  forbidden,
  uid,
  now,
  str,
  slugify,
  addDays,
  diffDays,
  todayStr,
  getStore: () => store,
  allowedTenantsFor,
  usersForTenant,
  isSuperAdmin,
  reqCtx,
  withTenantLock,
  getBoard,
  getTenantSlug,
  getCtx,
  findPhase,
  mustPhase,
  mustTask,
  mustChange,
  sortedPhases,
  nextPhaseOf,
  shiftLater,
  phaseInput,
  taskFields,
  newTask,
  moveTask,
  stampTaskTouch,
  addLog,
  save,
  pushToTrash,
  restoreTrashItem,
  queryNotifications,
  readBody,
  send,
  sendJson,
  touchMcpKeyUsage,
});

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url, 'http://localhost');
    const { pathname } = parsedUrl;
    if (pathname === '/healthz') {
      if (parsedUrl.searchParams.get('detail') === '1') {
        const mem = process.memoryUsage();
        return sendJson(res, 200, {
          ok: true,
          storage: pgReady ? 'postgresql' : 'local-file',
          tenants: Object.keys(store.tenants).length,
          rssMb: Math.round((mem.rss / 1048576) * 10) / 10,
          heapUsedMb: Math.round((mem.heapUsed / 1048576) * 10) / 10,
          uptimeSec: Math.round(process.uptime()),
        });
      }
      return send(res, 200, 'ok', { 'Content-Type': 'text/plain' });
    }

    // Static assets selalu dapat diakses agar halaman Login in-app bisa dimuat
    if (req.method === 'GET' && assets[pathname]) return serveAsset(req, res, assets[pathname]);
    // Deep-link SPA routes (/timeline, /kanban, /card/:id, /<tenant>/timeline, /<tenant>/kanban, /<tenant>/card/:id)
    if (req.method === 'GET' && !pathname.startsWith('/api/') && pathname !== '/mcp' && SPA_PATH_RE.test(pathname)) {
      return serveAsset(req, res, assets['/']);
    }

    // Endpoint MCP Streamable HTTP (JSON-RPC 2.0)
    if (pathname === '/mcp') {
      if (req.method === 'OPTIONS') {
        return send(res, 204, null, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, Mcp-Session-Id, MCP-Protocol-Version',
          'Access-Control-Expose-Headers': 'Mcp-Session-Id',
        });
      }
      if (pgConfigured && !pgReady) {
        await initPostgres();
      }
      const auth = getAuthInfo(req);
      if (!auth) {
        const rlAnon = checkRateLimit('mcp-anon', clientIp(req), 30, 60000);
        if (!rlAnon.allowed) {
          return sendJson(res, 429, {
            jsonrpc: '2.0', id: null,
            error: { code: -32002, message: `Rate limit terlampaui. Coba lagi dalam ${rlAnon.retryAfterSec} detik.` },
          }, { 'Retry-After': String(rlAnon.retryAfterSec) });
        }
        return sendJson(res, 401, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'Unauthorized: sertakan header Authorization: Bearer <MCP_API_KEY>' },
        }, { 'WWW-Authenticate': 'Bearer realm="Project Board MCP"' });
      }
      if (req.method === 'POST') {
        const rlKey = auth.key ? `key:${auth.key.id}` : `user:${auth.user}`;
        const rl = checkRateLimit('mcp', rlKey, MCP_RATE_LIMIT, 60000);
        if (!rl.allowed) {
          return sendJson(res, 429, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32002, message: `Rate limit MCP terlampaui (maks ${MCP_RATE_LIMIT}/menit). Coba lagi dalam ${rl.retryAfterSec} detik.` },
          }, { 'Retry-After': String(rl.retryAfterSec) });
        }
      }
      return await handleMcpRequest(req, res, auth);
    }

    // Endpoint Login & Logout
    if (pathname === '/api/login' && req.method === 'POST') {
      const rlLogin = checkRateLimit('login', clientIp(req), LOGIN_RATE_LIMIT, 60000);
      if (!rlLogin.allowed) {
        return sendJson(res, 429, { error: `Terlalu banyak percobaan login. Coba lagi dalam ${rlLogin.retryAfterSec} detik.` }, {
          'Retry-After': String(rlLogin.retryAfterSec),
        });
      }
      if (!/^application\/json/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Content-Type harus application/json');
      const body = await readBody(req);
      const username = str(body.username, 60);
      const password = typeof body.password === 'string' ? body.password : '';
      if (!username) throw bad('Username wajib diisi');

      let validUser = username;
      if (isAuthRequired()) {
        validUser = checkCredentials(username, password);
        if (!validUser) throw new HttpError(401, 'Username atau password salah');
      } else if (!store.users[validUser]) {
        store.users[validUser] = {
          username: validUser,
          password: '',
          role: validUser === 'admin' ? 'superadmin' : 'user',
          tenants: Object.keys(store.tenants),
          mcpKeys: [],
        };
        saveMetaAndTenant(null);
      }
      const allowed = allowedTenantsFor(validUser);
      const reqSlug = slugify(req.headers['x-tenant'] || parsedUrl.searchParams.get('tenant') || '');
      const chosen = (reqSlug && allowed.find((t) => t.slug === reqSlug)) || allowed[0];
      const token = signUser(validUser);
      const secureFlag = isHttpsReq(req) ? '; Secure' : '';
      return sendJson(res, 200, stateWithMeta(validUser, chosen ? chosen.slug : 'main'), {
        'Set-Cookie': `pb_session=${token}; Path=/; HttpOnly; SameSite=Lax${secureFlag}; Max-Age=2592000`,
      });
    }

    if (pathname === '/api/logout' && req.method === 'POST') {
      const secureFlag = isHttpsReq(req) ? '; Secure' : '';
      return sendJson(res, 200, { ok: true, authRequired: isAuthRequired() }, {
        'Set-Cookie': `pb_session=; Path=/; HttpOnly; SameSite=Lax${secureFlag}; Max-Age=0`,
      });
    }

    const auth = getAuthInfo(req);
    if (!auth) {
      return sendJson(res, 401, {
        error: 'Butuh login',
        authRequired: true,
      });
    }
    const { user, authType, key: authKey } = auth;
    if (authType === 'mcp-key' && authKey) {
      touchMcpKeyUsage(authKey, authKey.label || 'API Key');
    }

    if (pathname === '/api/uploads' && req.method === 'POST') {
      if (pgConfigured && !pgReady) await initPostgres();
      const targetTenant = resolveRequestTenant(req, parsedUrl, user);
      if (!targetTenant) throw forbidden('Project tidak ditemukan');
      const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const spec = ALLOWED_UPLOAD_MIMES[mime];
      if (!spec) {
        throw bad(`Tipe file tidak didukung (${mime || 'kosong'}). Gunakan gambar (WebP/JPG/PNG/GIF) atau dokumen (PDF/TXT/CSV/JSON/ZIP/Office).`);
      }
      const limitBytes = spec.isImage ? MAX_IMAGE_UPLOAD_BYTES : MAX_UPLOAD_BYTES;
      const buf = await readRawBody(req, limitBytes);
      if (!buf.length) throw bad('File kosong');
      if (spec.isImage && !verifyImageMagicBytes(mime, buf)) {
        throw bad('Isi file gambar tidak valid atau rusak');
      }
      let origName = '';
      try { origName = decodeURIComponent(String(req.headers['x-filename'] || '')); } catch (_) { origName = String(req.headers['x-filename'] || ''); }
      origName = str(origName.replace(/[\\/]/g, '_'), 160) || `file.${spec.ext}`;
      const fileName = `${Date.now().toString(36)}-${crypto.randomBytes(5).toString('hex')}.${spec.ext}`;
      const objectKey = `boards/${targetTenant.slug}/${fileName}`;
      const putRes = await mediaStore.putObject(objectKey, buf, mime);
      return sendJson(res, 200, {
        ok: true,
        id: fileName.replace(/\.[^.]+$/, ''),
        key: objectKey,
        url: `/api/files/${targetTenant.slug}/${fileName}`,
        name: origName,
        mime,
        size: buf.length,
        isImage: spec.isImage,
        storage: putRes.backend,
      });
    }

    const fileMatch = (req.method === 'GET' || req.method === 'DELETE') && pathname.match(/^\/api\/files\/([a-z0-9-]+)\/([a-zA-Z0-9._-]{4,120})$/);
    if (fileMatch) {
      if (pgConfigured && !pgReady) await initPostgres();
      const [, fTenant, fName] = fileMatch;
      const allowed = allowedTenantsFor(user);
      if (!allowed.some((t) => t.slug === fTenant)) {
        throw forbidden('Anda tidak memiliki akses ke file project ini');
      }
      const objectKey = `boards/${fTenant}/${fName}`;
      if (req.method === 'DELETE') {
        const tenantObj = store.tenants[fTenant];
        const stillUsed = tenantObj && tenantObj.board
          ? collectBoardMediaKeys(tenantObj.board, fTenant).has(objectKey)
          : false;
        if (!stillUsed) {
          await mediaStore.deleteObject(objectKey);
        }
        return sendJson(res, 200, { ok: true, deleted: !stillUsed });
      }
      const obj = await mediaStore.getObject(objectKey);
      if (!obj) throw notFound('File tidak ditemukan');
      const isInline = /^(image\/(webp|jpeg|png|gif)|application\/pdf)$/i.test(obj.contentType);
      const disp = isInline ? 'inline' : `attachment; filename="${fName.replace(/"/g, '')}"`;
      const headers = {
        'Content-Type': obj.contentType,
        'Content-Disposition': disp,
        'Cache-Control': 'private, max-age=31536000, immutable',
        ...(obj.etag ? { ETag: obj.etag } : {}),
      };
      if (obj.etag && req.headers['if-none-match'] === obj.etag) return send(res, 304, null, headers);
      return send(res, 200, obj.buffer, headers);
    }

    if (pathname.startsWith('/api/')) {
      if (pgConfigured && !pgReady) {
        await initPostgres();
      }
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = pathname.match(r.re);
        if (!m) continue;
        const targetTenant = resolveRequestTenant(req, parsedUrl, user);
        const ctxObj = {
          tenantSlug: targetTenant ? targetTenant.slug : '',
          board: targetTenant ? targetTenant.board : null,
          user,
          via: authType === 'mcp-key' ? 'mcp' : 'web',
          agent: authType === 'mcp-key' && authKey ? authKey.label : '',
        };
        let body = {};
        if (req.method !== 'GET') {
          if (!/^application\/json/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Content-Type harus application/json');
          body = await readBody(req);
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Body harus berupa objek JSON');
        }
        const execRoute = () => reqCtx.run(ctxObj, () => r.fn({ params: m.groups || {}, body, req, user }));
        const out = req.method !== 'GET' && ctxObj.tenantSlug
          ? await withTenantLock(ctxObj.tenantSlug, execRoute)
          : await execRoute();
        if (out && out.__send) return send(res, out.status, out.body, out.headers);
        return sendJson(res, 200, out);
      }
      throw notFound('Endpoint tidak ditemukan');
    }

    send(res, 404, 'Tidak ditemukan', { 'Content-Type': 'text/plain; charset=utf-8' });
  } catch (e) {
    if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message });
    console.error(e);
    sendJson(res, 500, { error: 'Terjadi kesalahan di server' });
  }
});

initPostgres().finally(() => {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Kanban Timeline Multi-Tenant berjalan di port ${PORT}`);
    console.log(`Storage: ${pgReady ? 'PostgreSQL (Sakala DB)' : `Local File (${MULTI_FILE})`}`);
    console.log(`Tenants: ${Object.keys(store.tenants).join(', ')}`);
    console.log(`Users (${Object.keys(store.users).length}): ${Object.keys(store.users).join(', ')}`);
  });
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    server.close(async () => {
      try { await scheduleLocalSnapshot(true); } catch (_) { /* abaikan */ }
      if (pgPool) await pgPool.end().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2500).unref();
  });
}
