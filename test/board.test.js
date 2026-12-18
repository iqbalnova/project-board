'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const PORT = 34579;
const BASE = `http://127.0.0.1:${PORT}`;
const basic = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');

async function apiReq(method, urlPath, authHeader, body, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (authHeader) headers.Authorization = authHeader;
  if (method !== 'GET') headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers,
    body: method !== 'GET' ? JSON.stringify(body ?? {}) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { data = text; }
  return { status: res.status, headers: res.headers, data };
}

async function mcpReq(bearer, payload, sessionId) {
  const headers = { 'Content-Type': 'application/json' };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return {
    status: res.status,
    sessionId: res.headers.get('mcp-session-id'),
    data: text ? JSON.parse(text) : null,
  };
}

describe('Project Board — Security, Backlog, Soft-Delete, MCP & Concurrency', () => {
  let tmpDir;
  let child;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-suite-'));
    child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: {
        ...process.env,
        PORT: String(PORT),
        DATA_DIR: tmpDir,
        DATABASE_URL: '',
        DB_HOST: '',
        SUPER_ADMIN_USER: 'admin',
        SUPER_ADMIN_PASSWORD: 'admin-secret',
        APP_USERS: 'dev1:devpass123,dev2:devpass456',
        LOGIN_RATE_LIMIT: '5',
        MCP_RATE_LIMIT: '120',
        ALLOW_HTTP_WEBHOOK_TEST: '1',
        DETAIL_DEBOUNCE_MS: '500',
        TEAMS_BATCH_DEBOUNCE_MS: '500',
        TEAMS_URGENT_DEBOUNCE_MS: '120',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${BASE}/healthz`);
        if (r.ok) return;
      } catch (_) { /* wait */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('Server gagal start dalam waktu tunggu');
  });

  after(async () => {
    if (child && child.exitCode === null) {
      await new Promise((resolve) => {
        child.once('exit', resolve);
        child.kill('SIGTERM');
        setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} resolve(); }, 3000).unref();
      });
    }
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('healthz plain & detail memory metrics work', async () => {
    const plain = await fetch(`${BASE}/healthz`);
    assert.equal(plain.status, 200);
    assert.equal(await plain.text(), 'ok');

    const det = await apiReq('GET', '/healthz?detail=1');
    assert.equal(det.status, 200);
    assert.equal(det.data.ok, true);
    assert.equal(typeof det.data.rssMb, 'number');
    assert.equal(typeof det.data.heapUsedMb, 'number');
  });

  it('hashes user passwords with scrypt (no plaintext on disk) & supports password change', async () => {
    const loginOk = await apiReq('POST', '/api/login', null, { username: 'dev1', password: 'devpass123' });
    assert.equal(loginOk.status, 200);
    assert.equal(loginOk.data.me.user, 'dev1');

    const chg = await apiReq('POST', '/api/auth/password', basic('dev1', 'devpass123'), {
      currentPassword: 'devpass123',
      newPassword: 'newdevpass999',
    });
    assert.equal(chg.status, 200);

    const disk = JSON.parse(fs.readFileSync(path.join(tmpDir, 'multi_db.json'), 'utf8'));
    assert.ok(disk.users.dev1.password.startsWith('scrypt$'));
    assert.ok(!JSON.stringify(disk).includes('newdevpass999'));
    assert.ok(!JSON.stringify(disk).includes('admin-secret'));

    const oldFail = await apiReq('GET', '/api/state', basic('dev1', 'devpass123'));
    assert.equal(oldFail.status, 401);
    const newOk = await apiReq('GET', '/api/state', basic('dev1', 'newdevpass999'));
    assert.equal(newOk.status, 200);
  });

  it('enforces Backlog rules on locked phases and optimistic locking', async () => {
    const adminAuth = basic('admin', 'admin-secret');
    const st = await apiReq('GET', '/api/state', adminAuth);
    const phaseId = st.data.phases[0].id;

    const b1 = await apiReq('POST', '/api/tasks', adminAuth, { phaseId, title: 'Ide Fitur A', status: 'backlog' });
    assert.equal(b1.status, 200);
    const t1 = await apiReq('POST', '/api/tasks', adminAuth, { phaseId, title: 'Scope Utama 1', status: 'todo' });
    assert.equal(t1.status, 200);
    const task = t1.data.tasks.find((x) => x.title === 'Scope Utama 1');

    // Lock phase: baselineCount ignores backlog
    const lk = await apiReq('POST', `/api/phases/${phaseId}/lock`, adminAuth, { locked: true });
    assert.equal(lk.data.phases[0].baselineCount, 1);

    // Locked phase blocks todo (409), allows backlog (200)
    const blocked = await apiReq('POST', '/api/tasks', adminAuth, { phaseId, title: 'Scope Bocor', status: 'todo' });
    assert.equal(blocked.status, 409);
    const ideaAllowed = await apiReq('POST', '/api/tasks', adminAuth, { phaseId, title: 'Ide Saat Locked', status: 'backlog' });
    assert.equal(ideaAllowed.status, 200);

    // Optimistic locking prevents stale overwrite
    const stale = await apiReq('PATCH', `/api/tasks/${task.id}`, adminAuth, {
      desc: 'stale edit',
      expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
    });
    assert.equal(stale.status, 409);

    const fresh = await apiReq('PATCH', `/api/tasks/${task.id}`, adminAuth, {
      desc: 'fresh edit',
      expectedUpdatedAt: task.updatedAt,
    });
    assert.equal(fresh.status, 200);

    // Unlock for further tests
    await apiReq('POST', `/api/phases/${phaseId}/lock`, adminAuth, { locked: false });
  });

  it('soft-deletes tasks & phases into Trash and restores them cleanly', async () => {
    const adminAuth = basic('admin', 'admin-secret');
    const pNew = await apiReq('POST', '/api/phases', adminAuth, {
      name: 'Phase Temp',
      start: '2026-12-20',
      end: '2026-12-28',
      status: 'planned',
    });
    const phaseTemp = pNew.data.phases.find((p) => p.name === 'Phase Temp');
    const tAdd = await apiReq('POST', '/api/tasks', adminAuth, { phaseId: phaseTemp.id, title: 'Task Di Phase Temp' });
    assert.equal(tAdd.status, 200);

    // Delete phase -> lands in Trash with its task
    const delPh = await apiReq('DELETE', `/api/phases/${phaseTemp.id}`, adminAuth);
    assert.equal(delPh.status, 200);
    assert.ok(delPh.data.trashCount >= 1);
    assert.ok(!delPh.data.phases.some((p) => p.id === phaseTemp.id));

    const tr = await apiReq('GET', '/api/trash', adminAuth);
    const phTrash = tr.data.items.find((x) => x.type === 'phase' && x.item.id === phaseTemp.id);
    assert.ok(phTrash);
    assert.equal(phTrash.tasks.length, 1);

    // Restore phase -> brings back phase AND its task
    const rest = await apiReq('POST', `/api/trash/${phTrash.id}/restore`, adminAuth, {});
    assert.equal(rest.status, 200);
    assert.ok(rest.data.phases.some((p) => p.name === 'Phase Temp'));
    assert.ok(rest.data.tasks.some((t) => t.title === 'Task Di Phase Temp'));
  });

  it('supports full MCP workflow, tenant isolation, idempotency, trash restore, concurrency, and key revocation', async () => {
    const adminAuth = basic('admin', 'admin-secret');
    const dev2Auth = basic('dev2', 'devpass456');

    // Create second tenant not assigned to dev2
    const t2 = await apiReq('POST', '/api/admin/tenants', adminAuth, { name: 'Internal Secret', members: [] });
    assert.equal(t2.status, 200);

    // Create personal MCP keys
    const dev2KeyRes = await apiReq('POST', '/api/auth/mcp-keys', dev2Auth, { label: 'Antigravity Dev2' });
    assert.equal(dev2KeyRes.status, 200);
    const dev2Key = dev2KeyRes.data.key;
    const dev2KeyId = dev2KeyRes.data.item.id;

    const adminKeyRes = await apiReq('POST', '/api/auth/mcp-keys', adminAuth, { label: 'Cursor Admin' });
    const adminKey = adminKeyRes.data.key;

    // Unauthenticated MCP -> 401
    const unauth = await mcpReq(null, { jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.equal(unauth.status, 401);

    // Initialize + tools/list (22 tools)
    const init = await mcpReq(dev2Key, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'Antigravity', version: '1.0' } },
    });
    assert.equal(init.status, 200);
    assert.ok(init.sessionId);
    const sid = init.sessionId;

    const nInit = await mcpReq(dev2Key, { jsonrpc: '2.0', method: 'notifications/initialized' }, sid);
    assert.equal(nInit.status, 202);

    const tools = await mcpReq(dev2Key, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, sid);
    assert.equal(tools.data.result.tools.length, 23);

    // Tenant isolation
    const projs = JSON.parse((await mcpReq(dev2Key, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_projects', arguments: {} } }, sid)).data.result.content[0].text);
    assert.deepEqual(projs.projects.map((p) => p.slug), ['main']);

    const denied = await mcpReq(dev2Key, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_project_summary', arguments: { project: 'internal-secret' } } }, sid);
    assert.equal(denied.data.result.isError, true);

    // Idempotency dedup on create_task + add_comment
    const mainSum = JSON.parse((await mcpReq(dev2Key, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_project_summary', arguments: { project: 'main' } } }, sid)).data.result.content[0].text);
    const mainPhaseId = mainSum.phases[0].id;

    const c1 = JSON.parse((await mcpReq(dev2Key, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'create_task', arguments: { project: 'main', phaseId: mainPhaseId, title: 'Idempotent Task' } } }, sid)).data.result.content[0].text);
    const c2 = JSON.parse((await mcpReq(dev2Key, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'create_task', arguments: { project: 'main', phaseId: mainPhaseId, title: 'Idempotent Task' } } }, sid)).data.result.content[0].text);
    assert.equal(c1.task.id, c2.task.id);
    assert.equal(c2.deduplicated, true);
    assert.equal(c1.task.createdVia, 'mcp');

    // Soft delete & restore via MCP tools
    const delMcp = JSON.parse((await mcpReq(dev2Key, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'delete_task', arguments: { project: 'main', taskId: c1.task.id } } }, sid)).data.result.content[0].text);
    assert.equal(delMcp.recoverableViaTrash, true);

    const trashList = JSON.parse((await mcpReq(dev2Key, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'list_trash', arguments: { project: 'main' } } }, sid)).data.result.content[0].text);
    const deletedEntry = trashList.items.find((x) => x.title === 'Idempotent Task');
    assert.ok(deletedEntry && deletedEntry.deletedVia === 'mcp');

    const restored = JSON.parse((await mcpReq(dev2Key, { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'restore_trash', arguments: { project: 'main', trashId: deletedEntry.trashId } } }, sid)).data.result.content[0].text);
    assert.equal(restored.ok, true);
    assert.equal(restored.restoredType, 'task');

    // Concurrent writes across two tenants
    const secSum = JSON.parse((await mcpReq(adminKey, { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'get_project_summary', arguments: { project: 'internal-secret' } } })).data.result.content[0].text);
    const secPhaseId = secSum.phases[0].id;
    await Promise.all([
      mcpReq(dev2Key, { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'create_task', arguments: { project: 'main', phaseId: mainPhaseId, title: 'Parallel Main Task', status: 'backlog' } } }, sid),
      mcpReq(adminKey, { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'create_task', arguments: { project: 'internal-secret', phaseId: secPhaseId, title: 'Parallel Secret Task', status: 'todo' } } }),
    ]);
    const mainList = JSON.parse((await mcpReq(dev2Key, { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'list_tasks', arguments: { project: 'main' } } }, sid)).data.result.content[0].text);
    const secList = JSON.parse((await mcpReq(adminKey, { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'list_tasks', arguments: { project: 'internal-secret' } } })).data.result.content[0].text);
    assert.ok(mainList.tasks.some((t) => t.title === 'Parallel Main Task') && !mainList.tasks.some((t) => t.title === 'Parallel Secret Task'));
    assert.ok(secList.tasks.some((t) => t.title === 'Parallel Secret Task') && !secList.tasks.some((t) => t.title === 'Parallel Main Task'));

    // Revoke key -> 401
    const rev = await apiReq('DELETE', `/api/auth/mcp-keys/${dev2KeyId}`, dev2Auth);
    assert.equal(rev.status, 200);
    const afterRev = await mcpReq(dev2Key, { jsonrpc: '2.0', id: 16, method: 'ping' }, sid);
    assert.equal(afterRev.status, 401);
  });

  it('returns structured Notion-style notification fields and filters by kind', async () => {
    const adminAuth = basic('admin', 'admin-secret');
    const st = await apiReq('GET', '/api/state', adminAuth);
    const phaseId = st.data.phases[0].id;
    const tRes = await apiReq('POST', '/api/tasks', adminAuth, { phaseId, title: 'Notif Target Card', status: 'todo' });
    const card = tRes.data.tasks.find((x) => x.title === 'Notif Target Card');

    await apiReq('POST', `/api/tasks/${card.id}/comments`, adminAuth, { text: 'Cek staging sebelum rilis' });
    await apiReq('POST', `/api/tasks/${card.id}/blockers`, adminAuth, { text: 'Menunggu approval infra' });
    await apiReq('POST', `/api/tasks/${card.id}/move`, adminAuth, { status: 'doing' });

    const commentsOnly = await apiReq('GET', '/api/notifications?scope=project&kind=comment', adminAuth);
    assert.equal(commentsOnly.status, 200);
    const cItem = commentsOnly.data.items.find((x) => x.target === 'Notif Target Card');
    assert.ok(cItem);
    assert.equal(cItem.kind, 'comment');
    assert.equal(cItem.action, 'mengomentari');
    assert.equal(cItem.detail, 'Cek staging sebelum rilis');
    assert.equal(cItem.by, 'admin');

    const blockersOnly = await apiReq('GET', '/api/notifications?scope=project&kind=blocker', adminAuth);
    const bItem = blockersOnly.data.items.find((x) => x.target === 'Notif Target Card');
    assert.ok(bItem);
    assert.equal(bItem.kind, 'blocker');
    assert.equal(bItem.detail, 'Menunggu approval infra');

    const statusOnly = await apiReq('GET', '/api/notifications?scope=project&kind=status', adminAuth);
    const sItem = statusOnly.data.items.find((x) => x.target === 'Notif Target Card' && x.kind === 'status');
    assert.ok(sItem);
    assert.equal(sItem.toStatus, 'doing');
    assert.equal(sItem.taskStatus, 'doing');
  });

  it('sends Teams Workflows Adaptive Cards for configured events, blocks SSRF URLs, and hides webhook URL from regular users', async () => {
    const adminAuth = basic('admin', 'admin-secret');
    const dev2Auth = basic('dev2', 'devpass456');

    // SSRF / non-HTTPS check
    const badHttp = await apiReq('PATCH', '/api/admin/tenants/main', adminAuth, {
      teamsWebhook: { enabled: true, url: 'http://example.com/hook', events: ['blocker'] },
    });
    assert.equal(badHttp.status, 400);
    const badMeta = await apiReq('PATCH', '/api/admin/tenants/main', adminAuth, {
      teamsWebhook: { enabled: true, url: 'https://169.254.169.254/latest/meta-data', events: ['blocker'] },
    });
    assert.equal(badMeta.status, 400);

    // Local mock Teams webhook receiver
    const received = [];
    const mockServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(202, { 'Content-Type': 'text/plain' });
        res.end('Accepted');
      });
    });
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const hookPort = mockServer.address().port;
    const hookUrl = `http://127.0.0.1:${hookPort}/teams-workflow`;

    try {
      // Test endpoint directly
      const testRes = await apiReq('POST', '/api/admin/tenants/main/test-teams', adminAuth, {
        url: hookUrl,
        publicUrl: 'https://board.kantor.test',
      });
      assert.equal(testRes.status, 200);
      assert.equal(received.length, 1);
      assert.equal(received[0].type, 'message');
      assert.equal(received[0].attachments[0].contentType, 'application/vnd.microsoft.card.adaptive');
      assert.equal(received[0].attachments[0].content.actions[0].url, 'https://board.kantor.test/main/kanban');

      // Save webhook on project (only blocker + comment)
      const saveCfg = await apiReq('PATCH', '/api/admin/tenants/main', adminAuth, {
        teamsWebhook: { enabled: true, url: hookUrl, events: ['blocker', 'comment'], publicUrl: 'https://board.kantor.test' },
      });
      assert.equal(saveCfg.status, 200);

      // Regular user state does NOT leak raw webhook URL
      const devState = await apiReq('GET', '/api/state', dev2Auth);
      assert.equal(devState.data.teamsWebhookEnabled, true);
      assert.equal(devState.data.teamsWebhook, undefined);

      // Trigger blocker -> should dispatch Adaptive Card automatically
      const phaseId = devState.data.phases[0].id;
      const tRes = await apiReq('POST', '/api/tasks', adminAuth, { phaseId, title: 'Teams Alert Card', status: 'todo' });
      const card = tRes.data.tasks.find((x) => x.title === 'Teams Alert Card');
      await apiReq('POST', `/api/tasks/${card.id}/blockers`, adminAuth, { text: 'Server staging down' });
      // Status move is NOT in events -> should NOT fire
      await apiReq('POST', `/api/tasks/${card.id}/move`, adminAuth, { status: 'review' });

      await new Promise((r) => setTimeout(r, 250));
      assert.equal(received.length, 2);
      const blkCard = received[1].attachments[0].content;
      assert.ok(JSON.stringify(blkCard.body).includes('Teams Alert Card'));
      assert.ok(JSON.stringify(blkCard.body).includes('Server staging down'));
      assert.equal(blkCard.actions[0].url, `https://board.kantor.test/main/card/${card.id}`);

      // Test dynamic statusColumns + debounce (1s): accidental move & revert cancels silently; multi-step move sends 1 final card
      await apiReq('PATCH', '/api/admin/tenants/main', adminAuth, {
        teamsWebhook: {
          enabled: true,
          url: hookUrl,
          events: ['blocker', 'comment', 'status'],
          statusColumns: null, // Smart handoff: skip backlog/todo/doing, notify review/done/custom
          debounceSec: 1,
          publicUrl: 'https://board.kantor.test',
        },
      });
      const countBeforeDeb = received.length;
      // Move review -> doing -> review -> back to review? Start from review (current card status is review):
      // Accidental move review -> done -> review within debounce should send 0 messages
      await apiReq('POST', `/api/tasks/${card.id}/move`, adminAuth, { status: 'done' });
      await apiReq('POST', `/api/tasks/${card.id}/move`, adminAuth, { status: 'review' });
      await new Promise((r) => setTimeout(r, 1250));
      assert.equal(received.length, countBeforeDeb, 'Reverted move within debounce should not notify');

      // Multi-step move review -> doing (silent) -> done within debounce should send ONLY 1 card (Done)
      await apiReq('POST', `/api/tasks/${card.id}/move`, adminAuth, { status: 'doing' });
      await apiReq('POST', `/api/tasks/${card.id}/move`, adminAuth, { status: 'done' });
      await new Promise((r) => setTimeout(r, 1250));
      assert.equal(received.length, countBeforeDeb + 1, 'Multi-step move within debounce should send exactly 1 final card');
      const finalCardStr = JSON.stringify(received[received.length - 1].attachments[0].content.body);
      assert.ok(finalCardStr.includes('Done'));
    } finally {
      await new Promise((resolve) => mockServer.close(resolve));
    }
  });

  it('supports custom Kanban columns (BE Ready, FE Ready, Design Ready) via REST & MCP and migrates cards on column delete', async () => {
    const adminAuth = basic('admin', 'admin-secret');
    // Add BE Ready & Design Ready via REST
    const addBe = await apiReq('POST', '/api/columns', adminAuth, { label: 'BE Ready', color: 'violet', afterId: 'doing' });
    assert.equal(addBe.status, 200);
    assert.ok(addBe.data.columns.some((c) => c.id === 'be-ready' && c.label === 'BE Ready'));

    const addFe = await apiReq('POST', '/api/columns', adminAuth, { label: 'FE Ready', color: 'blue', afterId: 'be-ready' });
    assert.equal(addFe.status, 200);
    assert.ok(addFe.data.columns.some((c) => c.id === 'fe-ready' && c.label === 'FE Ready'));

    // Create task directly in BE Ready and move to FE Ready
    const phaseId = addFe.data.phases[0].id;
    const tBe = await apiReq('POST', '/api/tasks', adminAuth, { phaseId, title: 'API Payment', status: 'be-ready' });
    assert.equal(tBe.status, 200);
    const card = tBe.data.tasks.find((t) => t.title === 'API Payment');
    assert.equal(card.status, 'be-ready');

    const mvFe = await apiReq('POST', `/api/tasks/${card.id}/move`, adminAuth, { status: 'fe-ready' });
    assert.equal(mvFe.status, 200);
    assert.equal(mvFe.data.tasks.find((t) => t.id === card.id).status, 'fe-ready');

    // Notification parses custom column cleanly
    const notifs = await apiReq('GET', '/api/notifications?scope=project&kind=status', adminAuth);
    const mvLog = notifs.data.items.find((x) => x.target === 'API Payment' && x.toStatus === 'fe-ready');
    assert.ok(mvLog && mvLog.detail === 'FE Ready');

    // Core columns cannot be deleted
    const delCore = await apiReq('DELETE', '/api/columns/todo', adminAuth, {});
    assert.equal(delCore.status, 400);

    // Deleting FE Ready safely moves card back to todo
    const delFe = await apiReq('DELETE', '/api/columns/fe-ready', adminAuth, { moveTo: 'todo' });
    assert.equal(delFe.status, 200);
    assert.ok(!delFe.data.columns.some((c) => c.id === 'fe-ready'));
    assert.equal(delFe.data.tasks.find((t) => t.id === card.id).status, 'todo');
  });

  it('uploads images/files with magic-byte validation, enforces tenant isolation, sanitizes rich Notion HTML, and persists comment attachments', async () => {
    const adminAuth = basic('admin', 'admin-secret');
    const dev2Auth = basic('dev2', 'devpass456');

    // Minimal valid WebP header (RIFF....WEBP)
    const fakeWebp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from('VP8 ')]);
    const upOk = await fetch(`${BASE}/api/uploads`, {
      method: 'POST',
      headers: {
        Authorization: adminAuth,
        'X-Tenant': 'internal-secret',
        'Content-Type': 'image/webp',
        'X-Filename': encodeURIComponent('wireframe login.webp'),
      },
      body: fakeWebp,
    });
    assert.equal(upOk.status, 200);
    const upData = await upOk.json();
    assert.equal(upData.ok, true);
    assert.equal(upData.isImage, true);
    assert.ok(upData.url.startsWith('/api/files/internal-secret/'));

    // Authorized admin can fetch uploaded image with ETag + immutable Cache-Control
    const getOk = await fetch(`${BASE}${upData.url}`, { headers: { Authorization: adminAuth } });
    assert.equal(getOk.status, 200);
    assert.equal(getOk.headers.get('content-type'), 'image/webp');
    assert.ok((getOk.headers.get('content-disposition') || '').includes('inline'));
    assert.ok(getOk.headers.get('etag'));
    const fetchedBuf = Buffer.from(await getOk.arrayBuffer());
    assert.deepEqual(fetchedBuf, fakeWebp);

    // Tenant isolation: dev2 (no access to internal-secret) gets 403
    const getDenied = await fetch(`${BASE}${upData.url}`, { headers: { Authorization: dev2Auth } });
    assert.equal(getDenied.status, 403);

    // Spoofed PNG magic bytes -> 400
    const badMagic = await fetch(`${BASE}/api/uploads`, {
      method: 'POST',
      headers: { Authorization: adminAuth, 'X-Tenant': 'main', 'Content-Type': 'image/png', 'X-Filename': 'fake.png' },
      body: Buffer.from('not-a-real-png-at-all'),
    });
    assert.equal(badMagic.status, 400);

    // SVG rejected -> 400
    const badSvg = await fetch(`${BASE}/api/uploads`, {
      method: 'POST',
      headers: { Authorization: adminAuth, 'X-Tenant': 'main', 'Content-Type': 'image/svg+xml', 'X-Filename': 'xss.svg' },
      body: Buffer.from('<svg onload="alert(1)"></svg>'),
    });
    assert.equal(badSvg.status, 400);

    // Rich Notion HTML sanitization & persistence on task + comment attachments
    const st = await apiReq('GET', '/api/state', adminAuth);
    const phaseId = st.data.phases[0].id;
    const tCreate = await apiReq('POST', '/api/tasks', adminAuth, { phaseId, title: 'Notion Spec Ticket', status: 'todo' });
    const card = tCreate.data.tasks.find((t) => t.title === 'Notion Spec Ticket');

    const dirtyHtml = `<h1>Spec</h1><p><strong>Bold</strong> &amp; <em>italic</em></p><table><tr><th>Col</th></tr><tr><td>Val</td></tr></table><img src="${upData.url}" onerror="alert(1)"><script>alert(2)</script><a href="javascript:alert(3)">bad</a>`;
    const patched = await apiReq('PATCH', `/api/tasks/${card.id}`, adminAuth, { desc: dirtyHtml });
    assert.equal(patched.status, 200);
    const savedDesc = patched.data.tasks.find((t) => t.id === card.id).desc;
    assert.ok(savedDesc.includes('<h1>Spec</h1>'));
    assert.ok(savedDesc.includes('<strong>Bold</strong>'));
    assert.ok(savedDesc.includes('<table>'));
    assert.ok(!savedDesc.includes('<script>'));
    assert.ok(!/onerror\s*=/i.test(savedDesc));
    assert.ok(!/javascript:/i.test(savedDesc));

    // Comment with image attachment only (no text required)
    const cmtRes = await apiReq('POST', `/api/tasks/${card.id}/comments`, adminAuth, {
      text: '',
      attachments: [{ id: upData.id, url: upData.url, name: upData.name, mime: upData.mime, size: upData.size, isImage: true }],
    });
    assert.equal(cmtRes.status, 200);
    const savedCard = cmtRes.data.tasks.find((t) => t.id === card.id);
    assert.equal(savedCard.comments.length, 1);
    assert.equal(savedCard.comments[0].attachments.length, 1);
    assert.equal(savedCard.comments[0].attachments[0].url, upData.url);
  });

  it('signs S3 SigV4 requests using AWS_ENDPOINT_URL_S3 and AWS_USE_PATH_STYLE_ENDPOINT against a mock S3 server', async () => {
    const createStorageClient = require('../s3');
    const store = new Map();
    const seenAuth = [];
    const mockS3 = http.createServer((req, res) => {
      seenAuth.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', ct: req.headers['content-type'] || '' });
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        if (req.method === 'PUT') {
          store.set(req.url, { body, contentType: req.headers['content-type'] || 'application/octet-stream' });
          res.writeHead(200, { ETag: '"mock-etag-1"' });
          res.end();
        } else if (req.method === 'GET') {
          const item = store.get(req.url);
          if (!item) { res.writeHead(404); res.end('NoSuchKey'); return; }
          res.writeHead(200, { 'Content-Type': item.contentType, ETag: '"mock-etag-1"' });
          res.end(item.body);
        } else if (req.method === 'DELETE') {
          store.delete(req.url);
          res.writeHead(204);
          res.end();
        } else {
          res.writeHead(405);
          res.end();
        }
      });
    });
    await new Promise((resolve) => mockS3.listen(0, '127.0.0.1', resolve));
    const s3Port = mockS3.address().port;

    try {
      const client = createStorageClient({
        dataDir: tmpDir,
        env: {
          AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${s3Port}`,
          AWS_USE_PATH_STYLE_ENDPOINT: 'true',
          AWS_DEFAULT_REGION: 'us-east-1',
          AWS_BUCKET: 'sakala-media',
          AWS_ACCESS_KEY_ID: 'AKIA_TEST_KEY',
          AWS_SECRET_ACCESS_KEY: 'SECRET_TEST_VALUE',
        },
      });

      assert.equal(client.s3Configured, true);
      assert.equal(client.usePathStyle, true);

      const payload = Buffer.from('compressed-webp-bytes-123');
      const putRes = await client.putObject('boards/main/shot 1.webp', payload, 'image/webp');
      assert.equal(putRes.backend, 's3');

      const got = await client.getObject('boards/main/shot 1.webp');
      assert.ok(got);
      assert.deepEqual(got.buffer, payload);
      assert.equal(got.contentType, 'image/webp');

      await client.deleteObject('boards/main/shot 1.webp');
      const afterDel = await client.getObject('boards/main/shot 1.webp');
      assert.equal(afterDel, null);

      assert.equal(seenAuth.length, 4);
      assert.ok(seenAuth[0].url.startsWith('/sakala-media/boards/main/'));
      assert.ok(seenAuth[0].auth.startsWith('AWS4-HMAC-SHA256 Credential=AKIA_TEST_KEY/'));
      assert.ok(seenAuth[0].auth.includes('/us-east-1/s3/aws4_request'));
    } finally {
      await new Promise((resolve) => mockS3.close(resolve));
    }
  });

  it('coalesces rapid ticket detail updates into 1 activity log entry and 1 debounced Teams notification', async () => {
    const adminAuth = basic('admin', 'admin-secret');
    const received = [];
    const mockServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(202, { 'Content-Type': 'text/plain' });
        res.end('Accepted');
      });
    });
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const hookUrl = `http://127.0.0.1:${mockServer.address().port}/teams-detail`;

    try {
      await apiReq('PATCH', '/api/admin/tenants/main', adminAuth, {
        teamsWebhook: { enabled: true, url: hookUrl, events: ['task'], debounceSec: 1, publicUrl: 'https://board.kantor.test' },
      });
      const st = await apiReq('GET', '/api/state', adminAuth);
      const phaseId = st.data.phases[0].id;
      const created = await apiReq('POST', '/api/tasks', adminAuth, { phaseId, title: 'Detail Debounce Card', status: 'todo' });
      const card = created.data.tasks.find((t) => t.title === 'Detail Debounce Card');
      await new Promise((r) => setTimeout(r, 120));
      const beforeCount = received.length;

      // Rapid successive edits to desc (3x), due, and links
      await apiReq('PATCH', `/api/tasks/${card.id}`, adminAuth, { desc: '<p>Draft 1</p>' });
      await apiReq('PATCH', `/api/tasks/${card.id}`, adminAuth, { desc: '<p>Draft 1 + paragraf 2</p>' });
      await apiReq('PATCH', `/api/tasks/${card.id}`, adminAuth, { due: '2026-12-31' });
      await apiReq('PATCH', `/api/tasks/${card.id}`, adminAuth, { links: [{ title: 'Figma', url: 'https://figma.com/file/123' }] });
      const finalPatch = await apiReq('PATCH', `/api/tasks/${card.id}`, adminAuth, { desc: '<p>Draft final</p>' });

      // Activity log coalesced into 1 single entry for this task
      const detailLogs = finalPatch.data.log.filter((l) => l.taskId === card.id && l.coalesceKey === 'task_detail');
      assert.equal(detailLogs.length, 1, '5 rapid detail edits must coalesce into 1 log entry');
      assert.ok(detailLogs[0].text.includes('Deskripsi') && detailLogs[0].text.includes('Deadline') && detailLogs[0].text.includes('Link Doksli'));

      // Before debounce window expires: 0 new Teams cards yet
      assert.equal(received.length, beforeCount);

      // After debounce window (500ms): exactly 1 coalesced Teams Adaptive Card
      await new Promise((r) => setTimeout(r, 750));
      assert.equal(received.length, beforeCount + 1, '5 rapid detail edits must produce exactly 1 Teams card');
      const bodyStr = JSON.stringify(received[received.length - 1].attachments[0].content.body);
      assert.ok(bodyStr.includes('Detail Debounce Card'));
      assert.ok(bodyStr.includes('Deskripsi') && bodyStr.includes('Deadline'));
    } finally {
      await apiReq('PATCH', '/api/admin/tenants/main', adminAuth, {
        teamsWebhook: { enabled: false, url: '', events: ['blocker', 'comment', 'cr', 'status'] },
      });
      await new Promise((resolve) => mockServer.close(resolve));
    }
  });

  it('debounces and groups 10 consecutive timeline phase edits into 1 single Teams digest card', async () => {
    const adminAuth = basic('admin', 'admin-secret');
    const received = [];
    const mockServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(202, { 'Content-Type': 'text/plain' });
        res.end('Accepted');
      });
    });
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const hookUrl = `http://127.0.0.1:${mockServer.address().port}/teams-phase-group`;

    try {
      const st0 = await apiReq('GET', '/api/state', adminAuth);
      const p1 = st0.data.phases[0];
      const p2Res = await apiReq('POST', '/api/phases', adminAuth, {
        name: 'Phase 2 Grouping',
        start: '2026-12-20',
        end: '2026-12-25',
        status: 'planned',
      });
      const p2 = p2Res.data.phases.find((x) => x.name === 'Phase 2 Grouping');
      assert.ok(p1 && p2);

      // Aktifkan webhook Teams untuk event phase
      await apiReq('PATCH', '/api/admin/tenants/main', adminAuth, {
        teamsWebhook: { enabled: true, url: hookUrl, events: ['phase'], debounceSec: 10, publicUrl: 'https://board.kantor.test' },
      });
      await new Promise((r) => setTimeout(r, 80));
      const startReceived = received.length;

      // Simulasikan klik ubah jadwal phase 10x berturut-turut (5x Phase 1 + 5x Phase 2)
      let curEnd1 = p1.end;
      let curEnd2 = p2.end;
      const bumpDay = (iso) => new Date(Date.parse(iso + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
      for (let i = 0; i < 5; i++) {
        curEnd1 = bumpDay(curEnd1);
        await apiReq('PATCH', `/api/phases/${p1.id}`, adminAuth, { end: curEnd1, cascade: false });
      }
      let lastPatch;
      for (let i = 0; i < 5; i++) {
        curEnd2 = bumpDay(curEnd2);
        lastPatch = await apiReq('PATCH', `/api/phases/${p2.id}`, adminAuth, { end: curEnd2, cascade: false });
      }

      // Log aktivitas juga tergabung: hanya 1 entri per phase (total 2, bukan 10!)
      const p1Logs = lastPatch.data.log.filter((l) => l.coalesceKey === 'phase_update' && l.phaseId === p1.id);
      const p2Logs = lastPatch.data.log.filter((l) => l.coalesceKey === 'phase_update' && l.phaseId === p2.id);
      assert.equal(p1Logs.length, 1, '5 edits on Phase 1 must coalesce into 1 log entry');
      assert.equal(p2Logs.length, 1, '5 edits on Phase 2 must coalesce into 1 log entry');

      // Sebelum jeda debounce selesai -> 0 kartu dikirim ke Teams
      assert.equal(received.length, startReceived);

      // Setelah jeda debounce (500ms) -> TEPAT 1 kartu ringkasan grup untuk 10 edit!
      await new Promise((r) => setTimeout(r, 750));
      assert.equal(received.length, startReceived + 1, '10 rapid phase edits across 2 phases must send ONLY 1 grouped Teams card');
      const cardBody = JSON.stringify(received[received.length - 1].attachments[0].content.body);
      assert.ok(cardBody.includes('2 Pembaruan Timeline'));
      assert.ok(cardBody.includes('10 perubahan'));
      assert.ok(cardBody.includes(p1.name));
      assert.ok(cardBody.includes('Phase 2 Grouping'));
    } finally {
      await apiReq('PATCH', '/api/admin/tenants/main', adminAuth, {
        teamsWebhook: { enabled: false, url: '', events: ['blocker', 'comment', 'cr', 'status'] },
      });
      await new Promise((resolve) => mockServer.close(resolve));
    }
  });

  it('deletes removed images/files from storage on desc edit, comment delete, trash purge, and DELETE /api/files while preserving resize width', async () => {
    const adminAuth = basic('admin', 'admin-secret');
    const fakeWebp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from('VP8 ')]);
    const uploadImg = async (name) => {
      const r = await fetch(`${BASE}/api/uploads`, {
        method: 'POST',
        headers: { Authorization: adminAuth, 'X-Tenant': 'main', 'Content-Type': 'image/webp', 'X-Filename': name },
        body: fakeWebp,
      });
      assert.equal(r.status, 200);
      return r.json();
    };

    const st = await apiReq('GET', '/api/state', adminAuth);
    const phaseId = st.data.phases[0].id;
    const tCreate = await apiReq('POST', '/api/tasks', adminAuth, { phaseId, title: 'Media Cleanup Card', status: 'todo' });
    const card = tCreate.data.tasks.find((t) => t.title === 'Media Cleanup Card');

    // 1. Upload image into desc with Notion resize width + dangerous style stripped
    const img1 = await uploadImg('shot-desc.webp');
    const resizedHtml = `<figure class="ne-figure" data-width="42" style="width: 42%"><img src="${img1.url}" alt="shot"><figcaption style="background:url(javascript:alert(1))">Cap</figcaption></figure>`;
    const p1 = await apiReq('PATCH', `/api/tasks/${card.id}`, adminAuth, { desc: resizedHtml });
    const savedDesc = p1.data.tasks.find((t) => t.id === card.id).desc;
    assert.ok(savedDesc.includes('data-width="42"'));
    assert.ok(savedDesc.includes('style="width: 42%"'));
    assert.ok(!savedDesc.includes('javascript:alert'));

    // Removing image from desc deletes it from storage immediately
    await apiReq('PATCH', `/api/tasks/${card.id}`, adminAuth, { desc: '<p>Gambar dihapus</p>' });
    const afterDescDel = await fetch(`${BASE}${img1.url}`, { headers: { Authorization: adminAuth } });
    assert.equal(afterDescDel.status, 404, 'Image removed from desc must be deleted from storage');

    // 2. Deleting an individual attachment on a posted comment deletes ONLY that file from storage; deleting entire comment cleans up remaining files
    const img2a = await uploadImg('shot-comment-a.webp');
    const img2b = await uploadImg('shot-comment-b.webp');
    const cRes = await apiReq('POST', `/api/tasks/${card.id}/comments`, adminAuth, {
      text: 'Lampiran 2 screenshot',
      attachments: [
        { id: img2a.id, url: img2a.url, name: img2a.name, mime: img2a.mime, size: img2a.size, isImage: true },
        { id: img2b.id, url: img2b.url, name: img2b.name, mime: img2b.mime, size: img2b.size, isImage: true },
      ],
    });
    const cId = cRes.data.tasks.find((t) => t.id === card.id).comments[0].id;
    const delOneAtt = await apiReq('DELETE', `/api/tasks/${card.id}/comments/${cId}/attachments/${img2a.id}`, adminAuth, {});
    assert.equal(delOneAtt.status, 200);
    const updatedCmt = delOneAtt.data.tasks.find((t) => t.id === card.id).comments[0];
    assert.equal(updatedCmt.attachments.length, 1);
    assert.equal(updatedCmt.attachments[0].id, img2b.id);
    assert.equal((await fetch(`${BASE}${img2a.url}`, { headers: { Authorization: adminAuth } })).status, 404, 'Individually deleted comment image must be removed from storage');
    assert.equal((await fetch(`${BASE}${img2b.url}`, { headers: { Authorization: adminAuth } })).status, 200, 'Remaining comment image must still exist');

    // Deleting the comment itself cleans up the remaining image from storage
    await apiReq('DELETE', `/api/tasks/${card.id}/comments/${cId}`, adminAuth, {});
    assert.equal((await fetch(`${BASE}${img2b.url}`, { headers: { Authorization: adminAuth } })).status, 404, 'Remaining image on deleted comment must be deleted from storage');

    // Deleting the sole image of an image-only comment removes both file from storage and empty comment
    const imgOnly = await uploadImg('shot-only.webp');
    const cOnlyRes = await apiReq('POST', `/api/tasks/${card.id}/comments`, adminAuth, {
      text: '',
      attachments: [{ id: imgOnly.id, url: imgOnly.url, name: imgOnly.name, mime: imgOnly.mime, size: imgOnly.size, isImage: true }],
    });
    const cOnlyId = cOnlyRes.data.tasks.find((t) => t.id === card.id).comments[0].id;
    const delOnly = await apiReq('DELETE', `/api/tasks/${card.id}/comments/${cOnlyId}/attachments/${imgOnly.id}`, adminAuth, {});
    assert.equal(delOnly.data.tasks.find((t) => t.id === card.id).comments.length, 0, 'Empty comment should be auto-removed when its sole attachment is deleted');
    assert.equal((await fetch(`${BASE}${imgOnly.url}`, { headers: { Authorization: adminAuth } })).status, 404);

    // 3. Soft-delete keeps image in Trash, permanent purge deletes it from storage
    const img3 = await uploadImg('shot-trash.webp');
    await apiReq('PATCH', `/api/tasks/${card.id}`, adminAuth, { desc: `<figure class="ne-figure" data-width="55" style="width: 55%"><img src="${img3.url}"></figure>` });
    await apiReq('DELETE', `/api/tasks/${card.id}`, adminAuth, {});
    const whileInTrash = await fetch(`${BASE}${img3.url}`, { headers: { Authorization: adminAuth } });
    assert.equal(whileInTrash.status, 200, 'Image should remain available while task is recoverable in Trash');

    const trashRes = await apiReq('GET', '/api/trash', adminAuth);
    const trashEntry = trashRes.data.items.find((x) => x.item && x.item.id === card.id);
    assert.ok(trashEntry);
    await apiReq('DELETE', `/api/trash/${trashEntry.id}`, adminAuth, {});
    const afterPurge = await fetch(`${BASE}${img3.url}`, { headers: { Authorization: adminAuth } });
    assert.equal(afterPurge.status, 404, 'Image must be deleted from storage when task is permanently purged from Trash');

    // 4. Direct DELETE /api/files/:tenant/:file removes cancelled draft upload
    const img4 = await uploadImg('shot-draft.webp');
    const delDraft = await fetch(`${BASE}${img4.url}`, { method: 'DELETE', headers: { Authorization: adminAuth } });
    assert.equal(delDraft.status, 200);
    const delDraftData = await delDraft.json();
    assert.equal(delDraftData.deleted, true);
    const afterDraftDel = await fetch(`${BASE}${img4.url}`, { headers: { Authorization: adminAuth } });
    assert.equal(afterDraftDel.status, 404);
  });

  it('supports @mentions for project members and super admins in comments, Inbox, and Teams', async () => {
    const adminAuth = basic('admin', 'admin-secret');
    const dev2Auth = basic('dev2', 'devpass456');

    // Create a project where ONLY dev2 is a member (dev1 is NOT a member), while super admin (admin) is always taggable
    const createProj = await apiReq('POST', '/api/admin/tenants', adminAuth, {
      name: 'Mention Squad',
      members: ['dev2'],
    });
    assert.equal(createProj.status, 200);
    const slug = createProj.data.overview.tenants.find((t) => t.name === 'Mention Squad').slug;

    // dev2 fetches state -> userDirectory contains dev2 (user) + admin (superadmin), NOT dev1
    const st = await apiReq('GET', '/api/state', dev2Auth, null, { 'X-Tenant': slug });
    assert.equal(st.status, 200);
    const dir = st.data.me.userDirectory || [];
    assert.ok(dir.some((u) => u.username === 'dev2' && u.role === 'user'));
    assert.ok(dir.some((u) => u.username === 'admin' && u.role === 'superadmin'));
    assert.ok(!dir.some((u) => u.username === 'dev1'), 'Non-member user must not be taggable in this project');

    const phaseId = st.data.phases[0].id;
    const tRes = await apiReq('POST', '/api/tasks', dev2Auth, { phaseId, title: 'Review PR Mention', status: 'review' }, { 'X-Tenant': slug });
    const card = tRes.data.tasks.find((t) => t.title === 'Review PR Mention');

    // Post comment mentioning @admin, @dev2, and outsider @dev1 -> only valid project members + superadmin stored
    const cRes = await apiReq('POST', `/api/tasks/${card.id}/comments`, dev2Auth, {
      text: 'Tolong cek ya @admin dan @dev2 (bukan @dev1)',
    }, { 'X-Tenant': slug });
    assert.equal(cRes.status, 200);
    const cmt = cRes.data.tasks.find((t) => t.id === card.id).comments[0];
    assert.deepEqual(cmt.mentions, ['admin', 'dev2']);

    // Super admin sees it in Inbox "Untuk Saya" with isMentioned: true
    const adminMine = await apiReq('GET', '/api/notifications?scope=mine', adminAuth, null, { 'X-Tenant': slug });
    const mItem = adminMine.data.items.find((x) => x.taskId === card.id && x.kind === 'comment');
    assert.ok(mItem);
    assert.equal(mItem.isMentioned, true);
    assert.deepEqual(mItem.mentions, ['admin', 'dev2']);

    // @all broadcasts mention to every member & admin in the project (excluding sender self-mention badge)
    const allRes = await apiReq('POST', `/api/tasks/${card.id}/comments`, adminAuth, {
      text: 'Halo @all rilis sore ini jam 16.00 ya!',
    }, { 'X-Tenant': slug });
    assert.equal(allRes.status, 200);
    const allCmt = allRes.data.tasks.find((t) => t.id === card.id).comments[1];
    assert.deepEqual(allCmt.mentions, ['all']);

    const dev2Mine = await apiReq('GET', '/api/notifications?scope=mine', dev2Auth, null, { 'X-Tenant': slug });
    const allNotif = dev2Mine.data.items.find((x) => x.taskId === card.id && Array.isArray(x.mentions) && x.mentions.includes('all'));
    assert.ok(allNotif);
    assert.equal(allNotif.isMentioned, true);
  });

  it('rate limits brute-force login attempts with 429', async () => {
    let hit429 = false;
    for (let i = 0; i < 8; i++) {
      const r = await apiReq('POST', '/api/login', null, { username: 'admin', password: 'wrong' }, { 'X-Forwarded-For': '10.99.0.1' });
      if (r.status === 429) { hit429 = true; break; }
    }
    assert.equal(hit429, true);
  });
});
