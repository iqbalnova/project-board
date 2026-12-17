'use strict';
const crypto = require('crypto');

const SUPPORTED_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const MAX_SESSIONS = 256;
const SESSION_TTL_MS = 24 * 3600 * 1000;

const MCP_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, Mcp-Session-Id, MCP-Protocol-Version',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id',
};

const TOOLS = [
  {
    name: 'list_projects',
    description: 'Daftar semua project (tenant) yang dapat diakses akun ini beserta ringkasan jumlah phase, task aktif, selesai, dan ide Backlog.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_project_summary',
    description: 'Ringkasan lengkap satu project: deskripsi, link dokumentasi, anggota, daftar phase (tanggal, status, lock, progres), statistik kolom Kanban, blocker aktif, dan pending Change Requests.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project (opsional jika akun hanya punya 1 project).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_tasks',
    description: 'Cari dan filter daftar task/scope/backlog secara ringkas (hemat token). Gunakan get_task untuk melihat deskripsi lengkap dan komentar.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        phaseId: { type: 'string', description: 'Filter berdasarkan ID phase.' },
        status: { type: 'string', description: 'Filter status/ID kolom Kanban (mis. backlog, todo, doing, be-ready, fe-ready, review, done).' },
        assignee: { type: 'string', description: 'Filter berdasarkan nama PIC/assignee.' },
        priority: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Filter prioritas.' },
        hasBlocker: { type: 'boolean', description: 'Jika true, hanya tampilkan task yang memiliki blocker aktif.' },
        q: { type: 'string', description: 'Kata kunci pencarian pada judul, deskripsi, blocker, atau PIC.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maksimal item yang dikembalikan (default 50).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_task',
    description: 'Ambil detail lengkap satu task/card termasuk deskripsi penuh, link dokumen, semua blocker, komentar tim, dan info Change Request terkait.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        taskId: { type: 'string', description: 'ID task/card.' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_task',
    description: 'Buat task/scope baru di phase atau tambah ide ke kolom Backlog. Catatan: jika phase sedang terkunci (locked), hanya status "backlog" yang boleh ditambah langsung; scope baru wajib lewat create_change_request.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        phaseId: { type: 'string', description: 'ID phase tujuan.' },
        title: { type: 'string', description: 'Judul task / ide.' },
        status: { type: 'string', description: 'ID kolom Kanban awal (default: "todo", gunakan "backlog" untuk ide, atau ID kolom custom seperti "be-ready").' },
        desc: { type: 'string', description: 'Deskripsi / spesifikasi task.' },
        priority: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Prioritas (default: "medium").' },
        assignees: { type: 'array', items: { type: 'string' }, description: 'Daftar username PIC.' },
        due: { type: 'string', description: 'Tanggal deadline format YYYY-MM-DD.' },
        links: {
          type: 'array',
          description: 'Daftar link dokumen terkait.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              url: { type: 'string' },
            },
            required: ['url'],
          },
        },
      },
      required: ['phaseId', 'title'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_task',
    description: 'Perbarui informasi task (judul, deskripsi, status, prioritas, phase, PIC/assignees, deadline, atau link dokumen). Mendukung expectedUpdatedAt untuk mencegah timpa data bersamaan.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        taskId: { type: 'string', description: 'ID task.' },
        expectedUpdatedAt: { type: 'string', description: 'Opsional: nilai updatedAt terakhir dari get_task untuk mencegah lost update (return error jika sudah berubah).' },
        title: { type: 'string' },
        desc: { type: 'string' },
        status: { type: 'string', description: 'ID kolom Kanban tujuan (cek daftar columns di get_project_summary).' },
        priority: { type: 'string', enum: ['low', 'medium', 'high'] },
        phaseId: { type: 'string', description: 'Pindah ke phase lain.' },
        assignees: { type: 'array', items: { type: 'string' } },
        due: { type: 'string', description: 'Format YYYY-MM-DD atau string kosong untuk menghapus deadline.' },
        links: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              url: { type: 'string' },
            },
            required: ['url'],
          },
        },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'move_task',
    description: 'Pindahkan task ke kolom status Kanban tertentu (termasuk kolom custom seperti be-ready, fe-ready, design-ready) dan opsional urutan index-nya.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        taskId: { type: 'string', description: 'ID task.' },
        status: { type: 'string', description: 'ID kolom Kanban tujuan (cek daftar columns di get_project_summary).' },
        index: { type: 'integer', minimum: 0, description: 'Posisi urutan di kolom tujuan (opsional).' },
      },
      required: ['taskId', 'status'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_task',
    description: 'Hapus task dari board ke Sampah (soft delete, dapat dipulihkan dalam 30 hari lewat restore_trash).',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        taskId: { type: 'string', description: 'ID task yang akan dihapus.' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'add_comment',
    description: 'Tambahkan komentar / update progres pada suatu task.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        taskId: { type: 'string', description: 'ID task.' },
        text: { type: 'string', description: 'Isi komentar (maks 1000 karakter).' },
      },
      required: ['taskId', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_comment',
    description: 'Hapus komentar tertentu dari suatu task.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        taskId: { type: 'string', description: 'ID task.' },
        commentId: { type: 'string', description: 'ID komentar.' },
      },
      required: ['taskId', 'commentId'],
      additionalProperties: false,
    },
  },
  {
    name: 'add_blocker',
    description: 'Catat blocker / kendala aktif pada suatu task.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        taskId: { type: 'string', description: 'ID task.' },
        text: { type: 'string', description: 'Deskripsi blocker (maks 500 karakter).' },
      },
      required: ['taskId', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'resolve_blocker',
    description: 'Tandai blocker pada task sudah selesai / teratasi.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        taskId: { type: 'string', description: 'ID task.' },
        blockerId: { type: 'string', description: 'ID blocker.' },
      },
      required: ['taskId', 'blockerId'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_phase',
    description: 'Buat phase baru pada timeline project.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        name: { type: 'string', description: 'Nama phase (mis. "Phase 2 - Integrasi").' },
        start: { type: 'string', description: 'Tanggal mulai YYYY-MM-DD.' },
        end: { type: 'string', description: 'Tanggal selesai YYYY-MM-DD.' },
        goal: { type: 'string', description: 'Tujuan / ringkasan phase.' },
        status: { type: 'string', enum: ['planned', 'active', 'done'], description: 'Status phase (default: "planned").' },
      },
      required: ['name', 'start', 'end'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_phase',
    description: 'Ubah detail atau jadwal phase di timeline (mendukung auto-cascade menggeser phase berikutnya).',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        phaseId: { type: 'string', description: 'ID phase.' },
        name: { type: 'string' },
        goal: { type: 'string' },
        start: { type: 'string', description: 'Tanggal mulai YYYY-MM-DD.' },
        end: { type: 'string', description: 'Tanggal selesai YYYY-MM-DD.' },
        status: { type: 'string', enum: ['planned', 'active', 'done'] },
        cascade: { type: 'boolean', description: 'Jika true, geser phase berikutnya mengikuti perubahan tanggal selesai.' },
      },
      required: ['phaseId'],
      additionalProperties: false,
    },
  },
  {
    name: 'lock_phase',
    description: 'Kunci atau buka kunci baseline scope suatu phase.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        phaseId: { type: 'string', description: 'ID phase.' },
        locked: { type: 'boolean', description: 'true untuk mengunci baseline, false untuk membuka kunci.' },
      },
      required: ['phaseId', 'locked'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_phase',
    description: 'Hapus phase beserta task di dalamnya ke Sampah (soft delete, dapat dipulihkan dalam 30 hari lewat restore_trash).',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        phaseId: { type: 'string', description: 'ID phase yang akan dihapus.' },
      },
      required: ['phaseId'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_change_requests',
    description: 'Lihat daftar Change Request pada suatu project.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        status: { type: 'string', enum: ['pending', 'approved', 'rejected'], description: 'Filter status CR (opsional).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'create_change_request',
    description: 'Ajukan Change Request baru (tambahan scope di tengah phase yang terkunci atau berjalan).',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        phaseId: { type: 'string', description: 'ID phase tempat permintaan diajukan.' },
        title: { type: 'string', description: 'Judul fitur / perubahan yang diminta.' },
        reason: { type: 'string', description: 'Alasan dan dampak ke timeline.' },
        desc: { type: 'string', description: 'Detail spesifikasi / link dokumen.' },
        requestedBy: { type: 'string', description: 'Nama stakeholder / peminta (default: username aktif).' },
      },
      required: ['phaseId', 'title'],
      additionalProperties: false,
    },
  },
  {
    name: 'decide_change_request',
    description: 'Putuskan Change Request yang masih pending: masukkan ke phase sekarang ("current"), geser ke phase berikutnya ("next"), atau tolak ("reject").',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        changeId: { type: 'string', description: 'ID Change Request.' },
        decision: { type: 'string', enum: ['current', 'next', 'reject'] },
        note: { type: 'string', description: 'Alasan keputusan (wajib jika decision="current").' },
        extendDays: { type: 'integer', minimum: 0, maximum: 365, description: 'Tambah durasi hari phase saat ini (hanya jika decision="current").' },
        cascade: { type: 'boolean', description: 'Geser phase berikutnya otomatis jika extendDays > 0.' },
        priority: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Prioritas task hasil CR.' },
        autoCreateNext: { type: 'boolean', description: 'Jika decision="next" dan belum ada phase berikutnya, buat otomatis (default: true).' },
      },
      required: ['changeId', 'decision'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_notifications',
    description: 'Lihat riwayat perubahan dan aktivitas terbaru di board (termasuk aksi dari web maupun MCP).',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project (wajib jika scope="project").' },
        scope: { type: 'string', enum: ['project', 'mine', 'all'], description: 'Cakupan log: project ini, terkait saya, atau semua project yang bisa diakses (default: "project").' },
        q: { type: 'string', description: 'Filter pencarian teks.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Jumlah item (default: 20).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_trash',
    description: 'Lihat daftar task atau phase yang baru dihapus (Sampah / soft delete 30 hari) agar bisa dipulihkan.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'restore_trash',
    description: 'Pulihkan kembali task atau phase yang terhapus dari Sampah.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        trashId: { type: 'string', description: 'ID item sampah dari list_trash.' },
      },
      required: ['trashId'],
      additionalProperties: false,
    },
  },
  {
    name: 'manage_columns',
    description: 'Kelola kolom Kanban custom per project: tambah kolom baru (mis. "Design Ready", "BE Ready", "FE Ready"), atau hapus kolom custom.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Slug atau nama project.' },
        action: { type: 'string', enum: ['add', 'delete'], description: 'Aksi: "add" untuk tambah kolom baru, "delete" untuk hapus kolom custom.' },
        label: { type: 'string', description: 'Nama kolom baru (wajib untuk action="add", mis. "BE Ready").' },
        color: { type: 'string', enum: ['muted', 'neutral', 'blue', 'violet', 'amber', 'green', 'rose'], description: 'Warna aksen kolom (opsional).' },
        afterId: { type: 'string', description: 'ID kolom patokan agar kolom baru disisipkan tepat setelahnya (opsional).' },
        columnId: { type: 'string', description: 'ID kolom yang akan dihapus (wajib untuk action="delete").' },
        moveTo: { type: 'string', description: 'ID kolom tujuan untuk card di kolom yang dihapus (default: "todo").' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
];

function createMcpHandler(deps) {
  const {
    COLUMN_COLORS,
    MAX_COLUMNS,
    colSlug,
    normalizeColumns,
    boardColumns,
    isValidStatus,
    columnLabel,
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
    allowedTenantsFor,
    usersForTenant,
    reqCtx,
    withTenantLock,
    getBoard,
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
  } = deps;

  const sessions = new Map();

  function pruneSessions() {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [sid, s] of sessions.entries()) {
      if (s.ts < cutoff) sessions.delete(sid);
    }
    while (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      sessions.delete(oldest);
    }
  }

  function resolveAgentName(auth, session) {
    const clientName = session && session.clientName ? str(session.clientName, 40) : '';
    const keyLabel = auth && auth.key && auth.key.label ? str(auth.key.label, 40) : '';
    if (keyLabel && clientName) {
      if (keyLabel.toLowerCase().includes(clientName.toLowerCase())) return keyLabel;
      if (clientName.toLowerCase().includes(keyLabel.toLowerCase())) return clientName;
      return `${keyLabel} · ${clientName}`.slice(0, 60);
    }
    return keyLabel || clientName || 'MCP Agent';
  }

  function resolveProject(user, projectInput, allowFallbackFirst = false) {
    const allowed = allowedTenantsFor(user);
    if (!allowed.length) {
      throw forbidden('Akun ini belum memiliki akses ke project mana pun. Hubungi Admin.');
    }
    if (!projectInput) {
      if (allowed.length === 1 || allowFallbackFirst) return allowed[0];
      throw bad(`Parameter "project" wajib diisi karena akun ini punya ${allowed.length} project: ${allowed.map((t) => t.slug).join(', ')}`);
    }
    const raw = String(projectInput).trim();
    const asSlug = slugify(raw);
    const matched = allowed.find((t) => t.slug === asSlug || t.name.toLowerCase() === raw.toLowerCase());
    if (!matched) {
      throw forbidden(`Project "${raw}" tidak ditemukan atau tidak dapat diakses. Project tersedia: ${allowed.map((t) => t.slug).join(', ')}`);
    }
    return matched;
  }

  function summarizeTask(t, phaseNameMap) {
    return {
      id: t.id,
      phaseId: t.phaseId,
      phaseName: phaseNameMap ? (phaseNameMap.get(t.phaseId) || '') : undefined,
      title: t.title,
      status: t.status,
      priority: t.priority,
      assignees: Array.isArray(t.assignees) ? t.assignees : [],
      due: t.due || '',
      origin: t.origin || 'baseline',
      blockersCount: Array.isArray(t.blockers) ? t.blockers.length : 0,
      commentsCount: Array.isArray(t.comments) ? t.comments.length : 0,
      linksCount: Array.isArray(t.links) ? t.links.length : 0,
      updatedAt: t.updatedAt,
      updatedBy: t.updatedBy || '',
      updatedVia: t.updatedVia || '',
    };
  }

  async function runInTenant(user, agentName, projectInput, isWrite, fn) {
    const tenant = resolveProject(user, projectInput, false);
    const ctxObj = {
      tenantSlug: tenant.slug,
      board: tenant.board,
      user,
      via: 'mcp',
      agent: agentName,
    };
    const exec = () => reqCtx.run(ctxObj, () => fn(tenant));
    return isWrite ? withTenantLock(tenant.slug, exec) : exec();
  }

  async function executeTool(name, args, user, agentName) {
    const a = (args && typeof args === 'object' && !Array.isArray(args)) ? args : {};

    switch (name) {
      case 'list_projects': {
        const allowed = allowedTenantsFor(user);
        return {
          user,
          agent: agentName,
          projects: allowed.map((t) => {
            const b = t.board || {};
            const tasks = Array.isArray(b.tasks) ? b.tasks : [];
            const active = tasks.filter((x) => x.status !== 'backlog');
            const done = active.filter((x) => x.status === 'done').length;
            const backlog = tasks.length - active.length;
            const pendingCr = (b.changes || []).filter((c) => c.status === 'pending').length;
            return {
              slug: t.slug,
              name: t.name,
              desc: b.projectDesc || '',
              links: b.projectLinks || [],
              members: usersForTenant(t.slug),
              phasesCount: (b.phases || []).length,
              activeTasksCount: active.length,
              doneTasksCount: done,
              backlogCount: backlog,
              pendingChangeRequests: pendingCr,
            };
          }),
        };
      }

      case 'get_project_summary': {
        return runInTenant(user, agentName, a.project, false, (tenant) => {
          const b = getBoard();
          const cols = boardColumns(b);
          const phasesList = sortedPhases();
          const phaseNameMap = new Map(phasesList.map((p) => [p.id, p.name]));
          const byStatus = Object.fromEntries(cols.map((c) => [c.id, 0]));
          const activeBlockers = [];
          for (const t of b.tasks) {
            byStatus[t.status] = (byStatus[t.status] || 0) + 1;
            if (Array.isArray(t.blockers) && t.blockers.length) {
              for (const blk of t.blockers) {
                activeBlockers.push({
                  taskId: t.id,
                  taskTitle: t.title,
                  phaseName: phaseNameMap.get(t.phaseId) || '',
                  blockerId: blk.id,
                  text: blk.text,
                  by: blk.by,
                  via: blk.via || '',
                });
              }
            }
          }
          return {
            project: {
              slug: tenant.slug,
              name: tenant.name,
              desc: b.projectDesc || '',
              links: b.projectLinks || [],
              members: usersForTenant(tenant.slug),
            },
            columns: cols,
            countsByStatus: byStatus,
            phases: phasesList.map((p) => {
              const pTasks = b.tasks.filter((t) => t.phaseId === p.id);
              const active = pTasks.filter((t) => t.status !== 'backlog');
              const done = active.filter((t) => t.status === 'done').length;
              return {
                id: p.id,
                name: p.name,
                goal: p.goal,
                start: p.start,
                end: p.end,
                status: p.status,
                locked: p.locked,
                baselineCount: p.baselineCount,
                activeTasks: active.length,
                doneTasks: done,
                backlogTasks: pTasks.length - active.length,
                progressPct: active.length ? Math.round((done / active.length) * 100) : 0,
              };
            }),
            activeBlockers,
            pendingChangeRequests: (b.changes || []).filter((c) => c.status === 'pending'),
          };
        });
      }

      case 'list_tasks': {
        return runInTenant(user, agentName, a.project, false, (tenant) => {
          const b = getBoard();
          const phaseNameMap = new Map((b.phases || []).map((p) => [p.id, p.name]));
          const q = str(a.q, 200).toLowerCase();
          const assigneeFilter = str(a.assignee, 60).toLowerCase();
          const lim = Math.max(1, Math.min(200, parseInt(a.limit, 10) || 50));

          let list = [...b.tasks];
          if (a.phaseId) list = list.filter((t) => t.phaseId === a.phaseId);
          if (a.status) list = list.filter((t) => t.status === a.status);
          if (a.priority) list = list.filter((t) => t.priority === a.priority);
          if (a.hasBlocker) list = list.filter((t) => Array.isArray(t.blockers) && t.blockers.length > 0);
          if (assigneeFilter) {
            list = list.filter((t) => (t.assignees || []).some((x) => x.toLowerCase().includes(assigneeFilter)));
          }
          if (q) {
            list = list.filter((t) => {
              const hay = `${t.title} ${t.desc} ${(t.assignees || []).join(' ')} ${(t.blockers || []).map((x) => x.text).join(' ')}`.toLowerCase();
              return hay.includes(q);
            });
          }

          list.sort((x, y) => (x.order - y.order) || (y.updatedAt || '').localeCompare(x.updatedAt || ''));
          const total = list.length;
          return {
            project: tenant.slug,
            total,
            returned: Math.min(total, lim),
            tasks: list.slice(0, lim).map((t) => summarizeTask(t, phaseNameMap)),
          };
        });
      }

      case 'get_task': {
        return runInTenant(user, agentName, a.project, false, (tenant) => {
          const b = getBoard();
          const t = mustTask(a.taskId);
          const ph = findPhase(t.phaseId);
          const cr = t.crId ? (b.changes || []).find((c) => c.id === t.crId) || null : null;
          return {
            project: tenant.slug,
            phase: ph ? { id: ph.id, name: ph.name, status: ph.status, locked: ph.locked } : null,
            task: t,
            changeRequest: cr,
          };
        });
      }

      case 'create_task': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const b = getBoard();
          const phase = mustPhase(a.phaseId);
          const st = isValidStatus(b, a.status) ? a.status : 'todo';
          if (phase.locked && st !== 'backlog') {
            throw conflict(`Scope "${phase.name}" sudah terkunci. Gunakan create_change_request atau masukkan sebagai status "backlog".`);
          }
          const fields = taskFields(a);
          // Idempotency guard: jika retry dalam 15 detik dengan judul + phase + user sama, kembalikan task yang sudah dibuat
          const dupCutoff = Date.now() - 15000;
          const dup = b.tasks.find((x) =>
            x.phaseId === phase.id &&
            x.title === fields.title &&
            x.status === st &&
            x.createdBy === user &&
            x.createdVia === 'mcp' &&
            Date.parse(x.createdAt || 0) >= dupCutoff,
          );
          if (dup) {
            return { ok: true, deduplicated: true, project: tenant.slug, task: dup };
          }
          const t = newTask(phase, fields, st);
          addLog(st === 'backlog'
            ? `Ide "${t.title}" ditambahkan ke Backlog (${phase.name})`
            : `Item "${t.title}" ditambahkan ke ${phase.name}`, user, t.id);
          await save(tenant.slug);
          return { ok: true, project: tenant.slug, task: t };
        });
      }

      case 'update_task': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const b = getBoard();
          const t = mustTask(a.taskId);
          if (typeof a.expectedUpdatedAt === 'string' && a.expectedUpdatedAt && t.updatedAt && a.expectedUpdatedAt !== t.updatedAt) {
            throw conflict(`Konflik pembaruan: task "${t.title}" sudah diubah pada ${t.updatedAt} (oleh ${t.updatedBy || 'user lain'}). Panggil get_task untuk mengambil versi terbaru.`);
          }
          const oldStatus = t.status;
          const oldTitle = t.title;
          Object.assign(t, taskFields(a, t));
          const want = isValidStatus(b, a.status) ? a.status : t.status;
          if (a.phaseId && a.phaseId !== t.phaseId) {
            const to = mustPhase(a.phaseId);
            if (to.locked && want !== 'backlog') {
              throw conflict(`Scope "${to.name}" sudah terkunci. Ajukan sebagai Change Request.`);
            }
            const from = findPhase(t.phaseId);
            addLog(`Item "${t.title}" dipindah dari ${from ? from.name : '?'} ke ${to.name}${from && from.locked ? ' (scope phase asal berkurang)' : ''}`, user, t.id);
            t.phaseId = to.id;
            moveTask(t, want);
          } else if (want !== oldStatus) {
            moveTask(t, want);
            addLog(`Status "${t.title}" diubah ke ${columnLabel(b, want)}`, user, t.id, { prevStatus: oldStatus });
          } else if (a.assignees !== undefined) {
            addLog(`PIC "${t.title}" diperbarui: ${t.assignees.join(', ') || 'kosong'}`, user, t.id);
          } else if (a.due !== undefined) {
            addLog(`Deadline "${t.title}" diubah ke ${t.due || 'kosong'}`, user, t.id);
          } else if (a.links !== undefined) {
            addLog(`Link Doksli pada "${t.title}" diperbarui`, user, t.id);
          } else if (a.desc !== undefined) {
            addLog(`Deskripsi "${t.title}" diperbarui`, user, t.id);
          } else if (a.title !== undefined && t.title !== oldTitle) {
            addLog(`Judul card diubah menjadi "${t.title}"`, user, t.id);
          }
          stampTaskTouch(t, false);
          await save(tenant.slug);
          return { ok: true, project: tenant.slug, task: t };
        });
      }

      case 'move_task': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const b = getBoard();
          const t = mustTask(a.taskId);
          if (!isValidStatus(b, a.status)) {
            throw bad(`Status "${a.status}" tidak valid. Kolom tersedia: ${boardColumns(b).map((c) => c.id).join(', ')}`);
          }
          const oldStatus = t.status;
          moveTask(t, a.status, Number.isInteger(a.index) ? a.index : undefined);
          if (a.status !== oldStatus) {
            addLog(`Status "${t.title}" dipindah ke ${columnLabel(b, a.status)}`, user, t.id, { prevStatus: oldStatus });
          }
          await save(tenant.slug);
          return { ok: true, project: tenant.slug, task: t };
        });
      }

      case 'delete_task': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const b = getBoard();
          const t = mustTask(a.taskId);
          const p = findPhase(t.phaseId);
          pushToTrash(b, { type: 'task', phaseName: p ? p.name : '', item: t });
          b.tasks = b.tasks.filter((x) => x.id !== t.id);
          addLog(`Item "${t.title}" dihapus ke Sampah dari ${p ? p.name : '?'}${p && p.locked ? ' (scope berkurang)' : ''}`, user);
          await save(tenant.slug);
          return { ok: true, project: tenant.slug, deletedTaskId: t.id, deletedTitle: t.title, recoverableViaTrash: true };
        });
      }

      case 'add_comment': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const ctx = getCtx();
          const t = mustTask(a.taskId);
          const text = str(a.text, 1000);
          if (!text) throw bad('Isi komentar tidak boleh kosong');
          t.comments = t.comments || [];
          const dupCutoff = Date.now() - 15000;
          const dup = t.comments.find((c) => c.user === user && c.text === text && c.via === 'mcp' && Date.parse(c.ts || 0) >= dupCutoff);
          if (dup) {
            return { ok: true, deduplicated: true, project: tenant.slug, taskId: t.id, comment: dup };
          }
          const comment = {
            id: uid(),
            user,
            text,
            ts: now(),
            via: 'mcp',
            agent: str(ctx.agent, 60),
          };
          t.comments.push(comment);
          stampTaskTouch(t, false);
          addLog(`Komentar pada "${t.title}": "${str(text, 80)}"`, user, t.id);
          await save(tenant.slug);
          return { ok: true, project: tenant.slug, taskId: t.id, comment };
        });
      }

      case 'delete_comment': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const t = mustTask(a.taskId);
          const before = (t.comments || []).length;
          t.comments = (t.comments || []).filter((c) => c.id !== a.commentId);
          if (t.comments.length === before) throw notFound('Komentar tidak ditemukan');
          stampTaskTouch(t, false);
          await save(tenant.slug);
          return { ok: true, project: tenant.slug, taskId: t.id, deletedCommentId: a.commentId };
        });
      }

      case 'add_blocker': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const ctx = getCtx();
          const t = mustTask(a.taskId);
          const text = str(a.text, 500);
          if (!text) throw bad('Isi catatan blocker tidak boleh kosong');
          t.blockers = t.blockers || [];
          const blocker = {
            id: uid(),
            text,
            by: user,
            ts: now(),
            via: 'mcp',
            agent: str(ctx.agent, 60),
          };
          t.blockers.push(blocker);
          stampTaskTouch(t, false);
          addLog(`Blocker baru pada "${t.title}": "${str(text, 80)}"`, user, t.id);
          await save(tenant.slug);
          return { ok: true, project: tenant.slug, taskId: t.id, blocker };
        });
      }

      case 'resolve_blocker': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const t = mustTask(a.taskId);
          const before = (t.blockers || []).length;
          t.blockers = (t.blockers || []).filter((b) => b.id !== a.blockerId);
          if (t.blockers.length === before) throw notFound('Blocker tidak ditemukan');
          stampTaskTouch(t, false);
          addLog(`Blocker pada "${t.title}" diselesaikan`, user, t.id);
          await save(tenant.slug);
          return { ok: true, project: tenant.slug, taskId: t.id, resolvedBlockerId: a.blockerId };
        });
      }

      case 'create_phase': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const b = getBoard();
          const p = { id: uid(), ...phaseInput(a), locked: false, approvedAt: null, baselineCount: 0 };
          b.phases.push(p);
          addLog(`Phase "${p.name}" dibuat (${p.start} → ${p.end})`, user);
          await save(tenant.slug);
          return { ok: true, project: tenant.slug, phase: p };
        });
      }

      case 'update_phase': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const p = mustPhase(a.phaseId);
          const f = phaseInput({ ...p, ...a });
          const delta = diffDays(p.end, f.end);
          const moved = p.start !== f.start || p.end !== f.end;
          const old = `${p.start} → ${p.end}`;
          let cascaded = 0;
          if (a.cascade && delta !== 0) { shiftLater(p, delta); cascaded = delta; }
          Object.assign(p, f);
          addLog(moved
            ? `Timeline "${p.name}" berubah: ${old} menjadi ${p.start} → ${p.end}${cascaded ? `; phase berikutnya digeser ${cascaded > 0 ? '+' : ''}${cascaded} hari` : ''}`
            : `Phase "${p.name}" diperbarui`, user);
          await save(tenant.slug);
          return { ok: true, project: tenant.slug, phase: p, cascadedDays: cascaded };
        });
      }

      case 'lock_phase': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const b = getBoard();
          const p = mustPhase(a.phaseId);
          const lock = !!a.locked;
          if (lock !== p.locked) {
            p.locked = lock;
            if (lock) {
              p.approvedAt = now();
              p.baselineCount = b.tasks.filter((t) => t.phaseId === p.id && t.status !== 'backlog').length;
              addLog(`Scope "${p.name}" DIKUNCI (${p.baselineCount} item disetujui sebagai baseline)`, user);
            } else {
              addLog(`Kunci scope "${p.name}" dibuka kembali`, user);
            }
            await save(tenant.slug);
          }
          return { ok: true, project: tenant.slug, phase: p };
        });
      }

      case 'delete_phase': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const b = getBoard();
          const p = mustPhase(a.phaseId);
          const removedTasks = b.tasks.filter((t) => t.phaseId === p.id);
          pushToTrash(b, { type: 'phase', phaseName: p.name, item: p, tasks: removedTasks });
          b.tasks = b.tasks.filter((t) => t.phaseId !== p.id);
          b.changes = b.changes.filter((c) => !(c.status === 'pending' && c.phaseId === p.id));
          b.phases = b.phases.filter((x) => x.id !== p.id);
          addLog(`Phase "${p.name}" dihapus ke Sampah${removedTasks.length ? ` (beserta ${removedTasks.length} item)` : ''}`, user);
          await save(tenant.slug);
          return { ok: true, project: tenant.slug, deletedPhaseId: p.id, removedTasks: removedTasks.length, recoverableViaTrash: true };
        });
      }

      case 'list_change_requests': {
        return runInTenant(user, agentName, a.project, false, (tenant) => {
          const b = getBoard();
          let list = [...(b.changes || [])];
          if (a.status) list = list.filter((c) => c.status === a.status);
          return { project: tenant.slug, total: list.length, changes: list };
        });
      }

      case 'create_change_request': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const b = getBoard();
          const title = str(a.title, 200);
          if (!title) throw bad('Judul perubahan wajib diisi');
          const phase = mustPhase(a.phaseId);
          const c = {
            id: uid(), title, desc: str(a.desc, 4000), requestedBy: str(a.requestedBy, 80) || user || '',
            reason: str(a.reason, 1000),
            phaseId: phase.id, phaseName: phase.name, status: 'pending', decision: null,
            decidedPhaseId: null, decidedPhaseName: '', decisionNote: '', extendDays: 0, taskId: null,
            createdAt: now(), decidedAt: null,
          };
          b.changes.push(c);
          addLog(`Change request "${c.title}" diajukan${c.requestedBy ? ' oleh ' + c.requestedBy : ''} (saat ${phase.name})`, user);
          await save(tenant.slug);
          return { ok: true, project: tenant.slug, changeRequest: c };
        });
      }

      case 'decide_change_request': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const b = getBoard();
          const c = mustChange(a.changeId);
          if (c.status !== 'pending') throw conflict('Change request ini sudah diputuskan');
          const decision = a.decision;
          const note = str(a.note, 1000);
          if (!['current', 'next', 'reject'].includes(decision)) throw bad('Keputusan tidak valid');

          if (decision === 'reject') {
            Object.assign(c, { status: 'rejected', decisionNote: note, decidedAt: now() });
            addLog(`Change request "${c.title}" DITOLAK${note ? ': ' + note : ''}`, user);
            await save(tenant.slug);
            return { ok: true, project: tenant.slug, changeRequest: c };
          }

          let target;
          if (decision === 'current') {
            target = findPhase(c.phaseId);
            if (!target) throw bad('Phase asal sudah tidak ada');
            if (!note) throw bad('Isi alasan kenapa perubahan ini wajib masuk phase sekarang');
          } else {
            target = nextPhaseOf(c.phaseId);
            const autoCreate = a.autoCreateNext !== false;
            if (!target && autoCreate) {
              const s = sortedPhases();
              const last = s[s.length - 1];
              const start = last ? addDays(last.end, 1) : todayStr();
              target = {
                id: uid(), name: `Phase ${s.length + 1}`, goal: 'Lanjutan & Change Request',
                start, end: addDays(start, 13), status: 'planned', locked: false, approvedAt: null, baselineCount: 0,
              };
              b.phases.push(target);
              addLog(`Phase baru "${target.name}" otomatis dibuat untuk menampung Change Request`, user);
            }
            if (!target) throw bad('Belum ada phase berikutnya. Buat phase baru dulu di Timeline.');
          }

          let extend = 0;
          if (decision === 'current') {
            extend = Math.max(0, Math.min(365, parseInt(a.extendDays, 10) || 0));
            if (extend) {
              if (a.cascade) shiftLater(target, extend);
              target.end = addDays(target.end, extend);
            }
          }

          const t = newTask(target, taskFields({ title: c.title, desc: c.desc, priority: a.priority }), 'todo', { origin: 'change', crId: c.id });
          Object.assign(c, {
            status: 'approved', decision, decidedPhaseId: target.id, decidedPhaseName: target.name,
            decisionNote: note, extendDays: extend, taskId: t.id, decidedAt: now(),
          });
          addLog(decision === 'current'
            ? `Change request "${c.title}" DISETUJUI masuk ${target.name} (wajib: ${note})${extend ? `; timeline +${extend} hari${a.cascade ? ', phase berikutnya ikut geser' : ''}` : ''}`
            : `Change request "${c.title}" DIGESER ke ${target.name}${note ? ': ' + note : ''}`, user);
          await save(tenant.slug);
          return { ok: true, project: tenant.slug, changeRequest: c, createdTask: t };
        });
      }

      case 'list_notifications': {
        const scope = ['project', 'mine', 'all'].includes(a.scope) ? a.scope : 'project';
        const tenant = scope === 'project'
          ? resolveProject(user, a.project, true)
          : (a.project ? resolveProject(user, a.project, true) : resolveProject(user, '', true));
        return queryNotifications({
          user,
          scope,
          q: a.q || '',
          limit: a.limit || 20,
          reqPage: 1,
          activeSlug: tenant ? tenant.slug : '',
        });
      }

      case 'list_trash': {
        return runInTenant(user, agentName, a.project, false, (tenant) => {
          const b = getBoard();
          const items = (Array.isArray(b.trash) ? b.trash : []).map((x) => ({
            trashId: x.id,
            type: x.type,
            title: x.type === 'task' ? (x.item && x.item.title) : (x.item && x.item.name),
            phaseName: x.phaseName || '',
            tasksCount: x.type === 'phase' && Array.isArray(x.tasks) ? x.tasks.length : undefined,
            deletedAt: x.deletedAt,
            deletedBy: x.deletedBy,
            deletedVia: x.deletedVia || '',
            deletedAgent: x.deletedAgent || '',
          }));
          return { project: tenant.slug, total: items.length, items };
        });
      }

      case 'restore_trash': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const res = restoreTrashItem(a.trashId, user);
          await save(tenant.slug);
          return { ok: true, project: tenant.slug, ...res };
        });
      }

      case 'manage_columns': {
        return runInTenant(user, agentName, a.project, true, async (tenant) => {
          const b = getBoard();
          b.columns = normalizeColumns(b.columns);
          if (a.action === 'add') {
            if (b.columns.length >= MAX_COLUMNS) throw bad(`Maksimal ${MAX_COLUMNS} kolom per project`);
            const label = str(a.label, 40);
            if (!label) throw bad('Parameter "label" wajib diisi');
            let baseId = colSlug(label) || 'col';
            let id = baseId;
            let n = 2;
            while (b.columns.some((c) => c.id === id)) id = `${baseId}-${n++}`;
            const color = COLUMN_COLORS.includes(a.color) ? a.color : 'violet';
            const col = { id, label, color, kind: 'active' };
            const afterIdx = a.afterId ? b.columns.findIndex((c) => c.id === a.afterId) : -1;
            const doneIdx = b.columns.findIndex((c) => c.id === 'done');
            const insertAt = afterIdx >= 0 ? afterIdx + 1 : (doneIdx >= 0 ? doneIdx : b.columns.length);
            b.columns.splice(insertAt, 0, col);
            addLog(`Kolom Kanban "${col.label}" ditambahkan`, user);
            await save(tenant.slug);
            return { ok: true, project: tenant.slug, column: col, columns: b.columns };
          }
          if (a.action === 'delete') {
            const id = str(a.columnId, 40);
            if (!id) throw bad('Parameter "columnId" wajib diisi');
            if (id === 'backlog' || id === 'todo' || id === 'done') {
              throw bad('Kolom utama (backlog, todo, done) tidak dapat dihapus');
            }
            const target = b.columns.find((c) => c.id === id);
            if (!target) throw notFound(`Kolom "${id}" tidak ditemukan`);
            const fallback = (a.moveTo && a.moveTo !== id && isValidStatus(b, a.moveTo)) ? a.moveTo : 'todo';
            let moved = 0;
            for (const t of b.tasks) {
              if (t.status === id) { t.status = fallback; moved++; }
            }
            b.columns = b.columns.filter((c) => c.id !== id);
            addLog(`Kolom Kanban "${target.label}" dihapus${moved ? ` (${moved} card dipindah ke ${columnLabel(b, fallback)})` : ''}`, user);
            await save(tenant.slug);
            return { ok: true, project: tenant.slug, deletedColumnId: id, movedTasks: moved, columns: b.columns };
          }
          throw bad('Action tidak valid (gunakan "add" atau "delete")');
        });
      }

      default:
        throw notFound(`Tool "${name}" tidak ditemukan`);
    }
  }

  async function processRpcMessage(msg, auth, session, outHeaders) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: (msg && msg.id !== undefined) ? msg.id : null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      };
    }

    const isNotification = msg.id === undefined || msg.id === null && msg.method.startsWith('notifications/');
    const id = msg.id;

    try {
      if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
        return null;
      }

      if (msg.method === 'ping') {
        return isNotification ? null : { jsonrpc: '2.0', id, result: {} };
      }

      if (msg.method === 'initialize') {
        const params = msg.params || {};
        const reqVer = typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION;
        const negotiated = SUPPORTED_VERSIONS.has(reqVer) ? reqVer : DEFAULT_PROTOCOL_VERSION;
        const clientName = params.clientInfo && typeof params.clientInfo.name === 'string'
          ? str(params.clientInfo.name, 60)
          : '';
        pruneSessions();
        const sid = crypto.randomUUID();
        const sessObj = { id: sid, user: auth.user, clientName, ts: Date.now() };
        sessions.set(sid, sessObj);
        outHeaders['Mcp-Session-Id'] = sid;
        const agentName = resolveAgentName(auth, sessObj);
        if (auth.key) touchMcpKeyUsage(auth.key, agentName);

        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiated,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: 'project-board',
              version: '2.1.0',
            },
            instructions: 'Project Board Multi-Tenant (Kanban + Timeline Phase). Gunakan list_projects untuk melihat slug project yang tersedia, lalu get_project_summary atau list_tasks sebelum mengubah data. Kolom Kanban: backlog (ide), todo, doing, review, done. Setiap perubahan otomatis tercatat atas nama user pemilik API Key dengan penanda via MCP.',
          },
        };
      }

      if (msg.method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: TOOLS },
        };
      }

      if (msg.method === 'tools/call') {
        const params = msg.params || {};
        const toolName = params.name;
        const toolArgs = params.arguments || {};
        if (!toolName || typeof toolName !== 'string') {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Parameter "name" wajib diisi' } };
        }
        const agentName = resolveAgentName(auth, session);
        if (auth.key) touchMcpKeyUsage(auth.key, agentName);
        try {
          const data = await executeTool(toolName, toolArgs, auth.user, agentName);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
              isError: false,
            },
          };
        } catch (err) {
          const errMsg = err instanceof HttpError ? err.message : (err && err.message ? err.message : 'Terjadi kesalahan saat menjalankan tool');
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ error: errMsg }, null, 2) }],
              isError: true,
            },
          };
        }
      }

      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method tidak ditemukan: ${msg.method}` },
      };
    } catch (e) {
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: e.message || 'Internal error' },
      };
    }
  }

  return async function handleMcpRequest(req, res, auth) {
    if (req.method === 'DELETE') {
      const sid = req.headers['mcp-session-id'];
      if (sid && sessions.has(sid)) sessions.delete(sid);
      return sendJson(res, 200, { ok: true }, MCP_HEADERS);
    }

    if (req.method === 'GET') {
      return send(res, 405, 'Method Not Allowed: gunakan POST /mcp (Streamable HTTP JSON-RPC 2.0)', {
        ...MCP_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
        Allow: 'POST, DELETE, OPTIONS',
      });
    }

    if (req.method !== 'POST') {
      return send(res, 405, 'Method Not Allowed', { ...MCP_HEADERS, Allow: 'POST, DELETE, OPTIONS' });
    }

    if (!/^application\/json/i.test(req.headers['content-type'] || '')) {
      return sendJson(res, 415, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Content-Type harus application/json' },
      }, MCP_HEADERS);
    }

    let payload;
    try {
      payload = await readBody(req);
    } catch (e) {
      return sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: e.message || 'Parse error' },
      }, MCP_HEADERS);
    }

    const sidHeader = req.headers['mcp-session-id'];
    let session = null;
    if (typeof sidHeader === 'string' && sessions.has(sidHeader)) {
      const s = sessions.get(sidHeader);
      if (s.user === auth.user) {
        s.ts = Date.now();
        session = s;
      }
    }

    const outHeaders = { ...MCP_HEADERS };
    if (session) outHeaders['Mcp-Session-Id'] = session.id;

    if (Array.isArray(payload)) {
      const responses = [];
      for (const item of payload) {
        const r = await processRpcMessage(item, auth, session, outHeaders);
        if (r !== null) responses.push(r);
      }
      if (!responses.length) return send(res, 202, null, outHeaders);
      return sendJson(res, 200, responses, outHeaders);
    }

    const resp = await processRpcMessage(payload, auth, session, outHeaders);
    if (resp === null) return send(res, 202, null, outHeaders);
    return sendJson(res, 200, resp, outHeaders);
  };
}

module.exports = createMcpHandler;
