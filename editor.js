'use strict';
(() => {
  /* ======================= UTIL FORMAT & KOMPRESI GAMBAR ======================= */
  function formatBytes(n) {
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1048576).toFixed(2)} MB`;
  }

  function decodeImage(blob) {
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(blob).then((bmp) => ({
        width: bmp.width,
        height: bmp.height,
        draw: (ctx, w, h) => { ctx.drawImage(bmp, 0, 0, w, h); if (bmp.close) bmp.close(); },
      }));
    }
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve({
          width: img.naturalWidth || img.width,
          height: img.naturalHeight || img.height,
          draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
        });
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Gagal membaca gambar')); };
      img.src = url;
    });
  }

  function canvasToBlob(canvas, mime, quality) {
    return new Promise((resolve) => {
      canvas.toBlob((b) => resolve(b), mime, quality);
    });
  }

  async function compressImageFile(file) {
    const origSize = file.size || 0;
    const origName = file.name || `screenshot-${Date.now()}.png`;
    // Pertahankan GIF animasi bila masih di bawah 3 MB
    if (file.type === 'image/gif' && origSize <= 3 * 1024 * 1024) {
      return { blob: file, mime: 'image/gif', name: origName, originalSize: origSize, compressedSize: origSize };
    }
    const decoded = await decodeImage(file);
    const MAX_DIM = 1600;
    let w = decoded.width;
    let h = decoded.height;
    if (w > MAX_DIM || h > MAX_DIM) {
      const ratio = Math.min(MAX_DIM / w, MAX_DIM / h);
      w = Math.max(1, Math.round(w * ratio));
      h = Math.max(1, Math.round(h * ratio));
    }

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    decoded.draw(ctx, w, h);

    let targetMime = 'image/webp';
    let out = await canvasToBlob(canvas, 'image/webp', 0.82);
    if (!out || out.type !== 'image/webp') {
      targetMime = 'image/jpeg';
      out = await canvasToBlob(canvas, 'image/jpeg', 0.82);
    }
    if (out && out.size > 850 * 1024) {
      const smaller = await canvasToBlob(canvas, targetMime, 0.68);
      if (smaller && smaller.size < out.size) out = smaller;
    }

    // Jika file asli sudah WebP/JPEG kecil dan tidak perlu resize, pakai yang lebih hemat
    const ext = targetMime === 'image/webp' ? 'webp' : 'jpg';
    const baseName = origName.replace(/\.[^.]+$/, '') || 'image';
    if (!out || (decoded.width <= MAX_DIM && decoded.height <= MAX_DIM && (file.type === 'image/webp' || file.type === 'image/jpeg') && file.size <= out.size)) {
      return { blob: file, mime: file.type, name: origName, originalSize: origSize, compressedSize: origSize };
    }
    return {
      blob: out,
      mime: targetMime,
      name: `${baseName}.${ext}`,
      originalSize: origSize,
      compressedSize: out.size,
    };
  }

  async function uploadFileToBoard(file, { tenantSlug, onToast } = {}) {
    const isImg = /^image\//i.test(file.type || '');
    let sendBlob = file;
    let sendMime = file.type || 'application/octet-stream';
    let sendName = file.name || 'file';
    let origSize = file.size || 0;

    if (isImg) {
      if (file.type === 'image/svg+xml') {
        throw new Error('SVG tidak diizinkan demi keamanan. Gunakan PNG/JPG/WebP.');
      }
      const comp = await compressImageFile(file);
      sendBlob = comp.blob;
      sendMime = comp.mime;
      sendName = comp.name;
      origSize = comp.originalSize;
    } else if (origSize > 10 * 1024 * 1024) {
      throw new Error('Ukuran file maksimal 10 MB');
    }

    const res = await fetch('/api/uploads', {
      method: 'POST',
      headers: {
        'X-Tenant': tenantSlug || 'main',
        'Content-Type': sendMime,
        'X-Filename': encodeURIComponent(sendName),
      },
      body: sendBlob,
    });
    let data = null;
    try { data = await res.json(); } catch (_) { /* ignore */ }
    if (!res.ok) throw new Error((data && data.error) || `Gagal mengunggah (${res.status})`);

    if (onToast) {
      if (isImg && origSize > data.size + 4096) {
        onToast(`Gambar dikompres (${formatBytes(origSize)} → ${formatBytes(data.size)}) & diunggah`);
      } else {
        onToast(`${isImg ? 'Gambar' : 'File'} "${sendName}" berhasil diunggah`);
      }
    }
    return { ...data, originalSize: origSize };
  }

  /* ======================= LIGHTBOX GAMBAR FULLSCREEN ======================= */
  function openLightbox(src, caption = '') {
    let overlay = document.getElementById('ne-lightbox');
    if (overlay) overlay.remove();

    overlay = document.createElement('div');
    overlay.id = 'ne-lightbox';
    overlay.className = 'ne-lightbox';
    overlay.innerHTML = `
      <div class="ne-lb-top">
        <span class="ne-lb-cap"></span>
        <div class="ne-lb-actions">
          <a class="btn xs" target="_blank" rel="noopener noreferrer" download>Unduh ↗</a>
          <button type="button" class="btn xs">Tutup (Esc)</button>
        </div>
      </div>
      <div class="ne-lb-stage"><img alt="" /></div>
    `;
    overlay.querySelector('.ne-lb-cap').textContent = caption || 'Pratinjau Gambar';
    const img = overlay.querySelector('img');
    img.src = src;
    img.alt = caption || 'Gambar';
    const dl = overlay.querySelector('a');
    dl.href = src;

    const close = () => {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
    };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    document.addEventListener('keydown', onKey);
    overlay.querySelector('button').addEventListener('click', close);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay || e.target.classList.contains('ne-lb-stage')) close();
    });
    document.body.appendChild(overlay);
  }

  /* ======================= HTML CONVERTER & SANITIZER ======================= */
  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
  const escHtml = (s) => String(s || '').replace(/[&<>"]/g, (c) => ESC_MAP[c]);

  function plainTextToHtml(text) {
    const t = String(text || '').trim();
    if (!t) return '';
    // Jika sudah mengandung tag HTML blok/inline yang valid, biarkan sebagai rich HTML
    if (/<(p|div|h[1-3]|ul|ol|li|table|blockquote|pre|figure|img|hr|strong|em|b|i|u|s|code|a)\b/i.test(t)) {
      return t;
    }
    const linkify = (line) => escHtml(line).replace(/(https?:\/\/[^\s<>"]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
    return t.split(/\n{2,}/).map((para) => `<p>${para.split('\n').map(linkify).join('<br>')}</p>`).join('');
  }

  function cleanEditorHtml(rootEl) {
    const clone = rootEl.cloneNode(true);
    // Buang elemen kontrol UI sementara (tombol hover hapus/zoom/baris tabel)
    clone.querySelectorAll('.ne-ui-only, .ne-uploading').forEach((el) => el.remove());
    // Sinkronkan attribute checked pada checkbox agar tersimpan di innerHTML
    clone.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
      if (cb.checked) cb.setAttribute('checked', 'checked');
      else cb.removeAttribute('checked');
    });
    // Pastikan link aman & terbuka di tab baru
    clone.querySelectorAll('a').forEach((a) => {
      const href = a.getAttribute('href') || '';
      if (/^\s*(javascript|vbscript):/i.test(href)) a.setAttribute('href', '#');
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
    });
    // Buang tag berbahaya
    clone.querySelectorAll('script, iframe, object, embed, style, svg').forEach((el) => el.remove());
    const html = clone.innerHTML.trim();
    const plain = (clone.textContent || '').trim();
    if (!plain && !clone.querySelector('img, table, hr, .ne-file, .ne-todo')) return '';
    return html;
  }

  /* ======================= NOTION RICH DOCUMENT EDITOR ======================= */
  const SLASH_ITEMS = [
    { key: 'text', icon: 'T', title: 'Teks', sub: 'Paragraf biasa', keywords: 'text paragraf p' },
    { key: 'h1', icon: 'H1', title: 'Heading 1', sub: 'Judul bagian besar', keywords: 'h1 heading judul' },
    { key: 'h2', icon: 'H2', title: 'Heading 2', sub: 'Sub-judul sedang', keywords: 'h2 heading subjudul' },
    { key: 'h3', icon: 'H3', title: 'Heading 3', sub: 'Sub-judul kecil', keywords: 'h3 heading' },
    { key: 'todo', icon: '☑', title: 'To-do List', sub: 'Checklist yang bisa dicentang', keywords: 'todo checklist centang task' },
    { key: 'ul', icon: '•', title: 'Bullet List', sub: 'Daftar poin sederhana', keywords: 'bullet list ul poin' },
    { key: 'ol', icon: '1.', title: 'Numbered List', sub: 'Daftar bernomor urut', keywords: 'number ol urutan list' },
    { key: 'table', icon: '⊞', title: 'Tabel', sub: 'Tabel editable (+ baris & kolom)', keywords: 'table tabel grid matriks' },
    { key: 'callout', icon: '💡', title: 'Callout', sub: 'Kotak catatan sorotan ala Notion', keywords: 'callout info note catatan box' },
    { key: 'quote', icon: '❝', title: 'Quote', sub: 'Kutipan bergaris samping', keywords: 'quote kutipan blockquote' },
    { key: 'code', icon: '</>', title: 'Code Block', sub: 'Potongan kode / JSON / log', keywords: 'code kode snippet pre' },
    { key: 'hr', icon: '—', title: 'Divider', sub: 'Garis pemisah bagian', keywords: 'divider garis hr separator' },
    { key: 'image', icon: '🖼', title: 'Gambar', sub: 'Upload gambar (otomatis kompres WebP)', keywords: 'image gambar foto screenshot upload' },
    { key: 'file', icon: '📎', title: 'Lampiran File', sub: 'Upload PDF, XLSX, DOCX, ZIP, dll.', keywords: 'file lampiran attachment pdf dokumen' },
  ];

  function createNotionEditor({ value = '', placeholder = 'Ketik "/" untuk menyisipkan heading, tabel, checklist, gambar, atau tempel (Ctrl+V) screenshot langsung di sini…', tenantSlug = 'main', onSave, onToast }) {
    const wrap = document.createElement('div');
    wrap.className = 'ne-wrap';

    const statusPill = document.createElement('span');
    statusPill.className = 'ne-save-status';
    statusPill.textContent = 'Tersimpan';

    const imgInput = document.createElement('input');
    imgInput.type = 'file';
    imgInput.accept = 'image/png,image/jpeg,image/webp,image/gif';
    imgInput.multiple = true;
    imgInput.hidden = true;

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.pdf,.txt,.csv,.json,.zip,.doc,.docx,.xls,.xlsx,.ppt,.pptx,image/*';
    fileInput.multiple = true;
    fileInput.hidden = true;

    /* --- Compact Top Toolbar --- */
    const tb = document.createElement('div');
    tb.className = 'ne-toolbar';
    const mkTbBtn = (label, title, onClick, cls = '') => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = ('ne-tb-btn ' + cls).trim();
      b.title = title;
      b.textContent = label;
      b.addEventListener('mousedown', (e) => e.preventDefault()); // jaga seleksi teks
      b.addEventListener('click', onClick);
      return b;
    };
    const mkSep = () => {
      const s = document.createElement('span');
      s.className = 'ne-tb-sep';
      return s;
    };

    /* --- Editable Document Canvas --- */
    const editor = document.createElement('div');
    editor.className = 'ne-editor';
    editor.contentEditable = 'true';
    editor.spellcheck = true;
    editor.dataset.placeholder = placeholder;
    editor.innerHTML = plainTextToHtml(value);

    /* --- Floating Selection Bubble Toolbar --- */
    const bubble = document.createElement('div');
    bubble.className = 'ne-bubble';
    bubble.hidden = true;
    [
      ['B', 'Bold (Cmd/Ctrl+B)', () => execInline('bold'), 'is-bold'],
      ['I', 'Italic (Cmd/Ctrl+I)', () => execInline('italic'), 'is-italic'],
      ['U', 'Underline (Cmd/Ctrl+U)', () => execInline('underline'), 'is-under'],
      ['S', 'Strikethrough', () => execInline('strikeThrough'), 'is-strike'],
      ['<>', 'Inline Code', () => toggleInlineCode(), 'is-mono'],
      ['🖍', 'Sorot Teks', () => toggleHighlight(), ''],
      ['🔗', 'Tambah Link', () => promptLink(), ''],
    ].forEach(([lbl, ttl, fn, cls]) => bubble.appendChild(mkTbBtn(lbl, ttl, fn, cls)));

    /* --- Floating Table Controls --- */
    const tblBar = document.createElement('div');
    tblBar.className = 'ne-table-bar';
    tblBar.hidden = true;
    let activeTable = null;
    let activeCell = null;

    const tblBtn = (lbl, ttl, fn, danger = false) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn xs' + (danger ? ' danger' : '');
      b.title = ttl;
      b.textContent = lbl;
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', fn);
      return b;
    };
    tblBar.append(
      tblBtn('+ Baris', 'Tambah baris di bawah', () => modifyTable('addRow')),
      tblBtn('+ Kolom', 'Tambah kolom di kanan', () => modifyTable('addCol')),
      tblBtn('− Baris', 'Hapus baris aktif', () => modifyTable('delRow')),
      tblBtn('− Kolom', 'Hapus kolom aktif', () => modifyTable('delCol')),
      tblBtn('Hapus Tabel', 'Hapus seluruh tabel', () => modifyTable('delTable'), true),
    );

    /* --- Slash Command Floating Menu --- */
    const slashMenu = document.createElement('div');
    slashMenu.className = 'ne-slash-menu';
    slashMenu.hidden = true;
    let slashOpen = false;
    let slashQuery = '';
    let slashRange = null;
    let slashIdx = 0;

    /* --- Auto-save State --- */
    let lastSavedHtml = cleanEditorHtml(editor);
    let saveTimer = null;
    let saving = false;
    let pendingFlush = false;
    let dirty = false;
    let justResizedUntil = 0;

    async function flushSave(force = false) {
      clearTimeout(saveTimer);
      saveTimer = null;
      const html = cleanEditorHtml(editor);
      if (!force && html === lastSavedHtml) {
        dirty = false;
        statusPill.textContent = 'Tersimpan';
        statusPill.classList.remove('is-dirty');
        return;
      }
      if (saving) {
        pendingFlush = true;
        return;
      }
      saving = true;
      pendingFlush = false;
      statusPill.textContent = 'Menyimpan…';
      try {
        if (onSave) await onSave(html);
        lastSavedHtml = html;
        dirty = false;
        statusPill.textContent = 'Tersimpan ✓';
        statusPill.classList.remove('is-dirty');
      } catch (e) {
        statusPill.textContent = 'Gagal simpan';
        statusPill.classList.add('is-dirty');
        if (onToast) onToast(e.message || 'Gagal menyimpan deskripsi', true);
      } finally {
        saving = false;
        if (pendingFlush) {
          pendingFlush = false;
          flushSave(false);
        }
      }
    }

    function scheduleSave() {
      dirty = true;
      statusPill.textContent = 'Mengetik…';
      statusPill.classList.add('is-dirty');
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => flushSave(false), 2200);
    }

    /* --- Formatting & Block Insertion Helpers --- */
    function focusEditor() {
      if (document.activeElement !== editor && !editor.contains(document.activeElement)) {
        editor.focus();
      }
    }

    function execInline(cmd, val = null) {
      focusEditor();
      document.execCommand(cmd, false, val);
      scheduleSave();
      updateBubblePos();
    }

    function toggleInlineCode() {
      focusEditor();
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return;
      const range = sel.getRangeAt(0);
      const ancestor = range.commonAncestorContainer.nodeType === 1
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement;
      const existingCode = ancestor && ancestor.closest('code');
      if (existingCode && editor.contains(existingCode) && !existingCode.closest('pre')) {
        const txt = document.createTextNode(existingCode.textContent);
        existingCode.replaceWith(txt);
      } else {
        const text = sel.toString() || 'kode';
        const code = document.createElement('code');
        code.textContent = text;
        range.deleteContents();
        range.insertNode(code);
        range.setStartAfter(code);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      scheduleSave();
      bubble.hidden = true;
    }

    function toggleHighlight() {
      focusEditor();
      const cur = document.queryCommandValue('hiliteColor') || '';
      const isLit = cur && cur !== 'transparent' && cur !== 'rgba(0, 0, 0, 0)';
      document.execCommand('hiliteColor', false, isLit ? 'transparent' : '#fef08a');
      scheduleSave();
    }

    function promptLink() {
      focusEditor();
      const sel = window.getSelection();
      const savedRange = sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
      const url = prompt('Masukkan URL link (https://...):', 'https://');
      if (!url || !url.trim()) return;
      let cleanUrl = url.trim();
      if (!/^https?:\/\//i.test(cleanUrl)) cleanUrl = 'https://' + cleanUrl;
      if (savedRange && sel) {
        sel.removeAllRanges();
        sel.addRange(savedRange);
      }
      if (sel && sel.isCollapsed) {
        const a = document.createElement('a');
        a.href = cleanUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = cleanUrl;
        insertNodeAtCaret(a);
      } else {
        document.execCommand('createLink', false, cleanUrl);
      }
      scheduleSave();
      bubble.hidden = true;
    }

    function insertNodeAtCaret(node, trailingPara = false) {
      focusEditor();
      const sel = window.getSelection();
      let range;
      if (sel && sel.rangeCount && editor.contains(sel.anchorNode)) {
        range = sel.getRangeAt(0);
      } else {
        range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
      }
      range.deleteContents();
      range.insertNode(node);

      if (trailingPara) {
        const p = document.createElement('p');
        p.innerHTML = '<br>';
        node.after(p);
        const r2 = document.createRange();
        r2.setStart(p, 0);
        r2.collapse(true);
        if (sel) { sel.removeAllRanges(); sel.addRange(r2); }
      } else {
        const r2 = document.createRange();
        r2.setStartAfter(node);
        r2.collapse(true);
        if (sel) { sel.removeAllRanges(); sel.addRange(r2); }
      }
      scheduleSave();
    }

    function insertTodoItem(afterEl = null) {
      const div = document.createElement('div');
      div.className = 'ne-todo';
      div.innerHTML = '<input type="checkbox" class="ne-todo-cb" contenteditable="false" /><span class="ne-todo-txt"><br></span>';
      if (afterEl) {
        afterEl.after(div);
      } else {
        insertNodeAtCaret(div, false);
      }
      const txtSpan = div.querySelector('.ne-todo-txt');
      const r = document.createRange();
      r.selectNodeContents(txtSpan);
      r.collapse(true);
      const sel = window.getSelection();
      if (sel) { sel.removeAllRanges(); sel.addRange(r); }
      scheduleSave();
      return div;
    }

    function insertTable(rows = 3, cols = 3) {
      const holder = document.createElement('div');
      holder.className = 'ne-table-wrap';
      const tbl = document.createElement('table');
      tbl.className = 'ne-table';
      const thead = document.createElement('thead');
      const trH = document.createElement('tr');
      for (let c = 0; c < cols; c++) {
        const th = document.createElement('th');
        th.textContent = `Kolom ${c + 1}`;
        trH.appendChild(th);
      }
      thead.appendChild(trH);
      const tbody = document.createElement('tbody');
      for (let r = 0; r < rows - 1; r++) {
        const tr = document.createElement('tr');
        for (let c = 0; c < cols; c++) {
          const td = document.createElement('td');
          td.innerHTML = '<br>';
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      tbl.append(thead, tbody);
      holder.appendChild(tbl);
      insertNodeAtCaret(holder, true);
      const firstTh = tbl.querySelector('th');
      if (firstTh) {
        const r = document.createRange();
        r.selectNodeContents(firstTh);
        const sel = window.getSelection();
        if (sel) { sel.removeAllRanges(); sel.addRange(r); }
      }
    }

    function insertCallout() {
      const box = document.createElement('div');
      box.className = 'ne-callout';
      box.innerHTML = '<span class="ne-callout-ic" contenteditable="false">💡</span><div class="ne-callout-body">Tulis catatan penting di sini…</div>';
      insertNodeAtCaret(box, true);
      const body = box.querySelector('.ne-callout-body');
      const r = document.createRange();
      r.selectNodeContents(body);
      const sel = window.getSelection();
      if (sel) { sel.removeAllRanges(); sel.addRange(r); }
    }

    function insertCodeBlock() {
      const pre = document.createElement('pre');
      pre.className = 'ne-code';
      const code = document.createElement('code');
      code.textContent = '// tulis kode atau JSON di sini';
      pre.appendChild(code);
      insertNodeAtCaret(pre, true);
      const r = document.createRange();
      r.selectNodeContents(code);
      const sel = window.getSelection();
      if (sel) { sel.removeAllRanges(); sel.addRange(r); }
    }

    function applyBlockCommand(key) {
      focusEditor();
      if (key === 'text') document.execCommand('formatBlock', false, 'P');
      else if (key === 'h1') document.execCommand('formatBlock', false, 'H1');
      else if (key === 'h2') document.execCommand('formatBlock', false, 'H2');
      else if (key === 'h3') document.execCommand('formatBlock', false, 'H3');
      else if (key === 'ul') document.execCommand('insertUnorderedList', false, null);
      else if (key === 'ol') document.execCommand('insertOrderedList', false, null);
      else if (key === 'quote') document.execCommand('formatBlock', false, 'BLOCKQUOTE');
      else if (key === 'hr') insertNodeAtCaret(document.createElement('hr'), true);
      else if (key === 'todo') insertTodoItem();
      else if (key === 'table') insertTable(3, 3);
      else if (key === 'callout') insertCallout();
      else if (key === 'code') insertCodeBlock();
      else if (key === 'image') imgInput.click();
      else if (key === 'file') fileInput.click();
      scheduleSave();
    }

    /* --- Build Top Toolbar Buttons --- */
    tb.append(
      mkTbBtn('H1', 'Heading 1', () => applyBlockCommand('h1')),
      mkTbBtn('H2', 'Heading 2', () => applyBlockCommand('h2')),
      mkTbBtn('H3', 'Heading 3', () => applyBlockCommand('h3')),
      mkSep(),
      mkTbBtn('B', 'Bold (Cmd/Ctrl+B)', () => execInline('bold'), 'is-bold'),
      mkTbBtn('I', 'Italic (Cmd/Ctrl+I)', () => execInline('italic'), 'is-italic'),
      mkTbBtn('U', 'Underline (Cmd/Ctrl+U)', () => execInline('underline'), 'is-under'),
      mkTbBtn('S', 'Strikethrough', () => execInline('strikeThrough'), 'is-strike'),
      mkTbBtn('<>', 'Inline Code', () => toggleInlineCode(), 'is-mono'),
      mkSep(),
      mkTbBtn('•', 'Bullet List', () => applyBlockCommand('ul')),
      mkTbBtn('1.', 'Numbered List', () => applyBlockCommand('ol')),
      mkTbBtn('☑', 'To-do Checklist', () => applyBlockCommand('todo')),
      mkTbBtn('⊞', 'Sisipkan Tabel', () => applyBlockCommand('table')),
      mkTbBtn('❝', 'Quote', () => applyBlockCommand('quote')),
      mkTbBtn('💡', 'Callout Box', () => applyBlockCommand('callout')),
      mkTbBtn('{ }', 'Code Block', () => applyBlockCommand('code'), 'is-mono'),
      mkSep(),
      mkTbBtn('🖼 Gambar', 'Upload Gambar (kompres otomatis)', () => imgInput.click(), 'is-media'),
      mkTbBtn('📎 File', 'Upload File / Lampiran', () => fileInput.click(), 'is-media'),
      statusPill,
    );

    /* --- Upload & Embed Files/Images into Editor --- */
    async function handleFilesUpload(fileList) {
      const files = Array.from(fileList || []);
      if (!files.length) return;
      for (const file of files) {
        const placeholderEl = document.createElement('div');
        placeholderEl.className = 'ne-uploading';
        placeholderEl.contentEditable = 'false';
        placeholderEl.textContent = /^image\//i.test(file.type || '')
          ? `Mengompres & mengunggah "${file.name || 'gambar'}"…`
          : `Mengunggah "${file.name || 'file'}"…`;
        insertNodeAtCaret(placeholderEl, false);
        try {
          const uploaded = await uploadFileToBoard(file, { tenantSlug, onToast });
          if (uploaded.isImage) {
            const fig = document.createElement('figure');
            fig.className = 'ne-figure';
            fig.contentEditable = 'false';
            fig.dataset.width = '55';
            fig.style.width = '55%';
            const img = document.createElement('img');
            img.src = uploaded.url;
            img.alt = uploaded.name;
            img.loading = 'lazy';
            const cap = document.createElement('figcaption');
            cap.contentEditable = 'true';
            cap.dataset.placeholder = 'Tulis keterangan gambar (opsional)…';
            cap.textContent = uploaded.name;
            fig.append(img, cap);
            decorateMediaNode(fig);
            placeholderEl.replaceWith(fig);
            const afterP = document.createElement('p');
            afterP.innerHTML = '<br>';
            fig.after(afterP);
          } else {
            const card = document.createElement('div');
            card.className = 'ne-file';
            card.contentEditable = 'false';
            const a = document.createElement('a');
            a.href = uploaded.url;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.className = 'ne-file-link';
            a.innerHTML = `<span class="ne-file-ic">📎</span><span class="ne-file-name">${escHtml(uploaded.name)}</span><span class="ne-file-size">${escHtml(formatBytes(uploaded.size))}</span>`;
            card.appendChild(a);
            decorateMediaNode(card);
            placeholderEl.replaceWith(card);
            const afterP = document.createElement('p');
            afterP.innerHTML = '<br>';
            card.after(afterP);
          }
          await flushSave(true);
        } catch (err) {
          placeholderEl.remove();
          if (onToast) onToast(err.message || 'Gagal mengunggah file', true);
        }
      }
    }

    const IMG_PRESETS = [
      ['S', 32, 'Kecil (32%)'],
      ['M', 55, 'Sedang (55%)'],
      ['L', 80, 'Besar (80%)'],
      ['Full', 100, 'Lebar penuh (100%)'],
    ];

    function applyFigureWidth(fig, pct) {
      const clamped = Math.max(20, Math.min(100, Math.round(pct)));
      fig.dataset.width = String(clamped);
      fig.style.width = `${clamped}%`;
      fig.querySelectorAll('.ne-size-btn').forEach((b) => {
        const target = Number(b.dataset.pct);
        b.classList.toggle('is-active', Math.abs(target - clamped) <= 4);
      });
    }

    function decorateMediaNode(node) {
      if (node.tagName === 'FIGURE') {
        // Pulihkan ukuran tersimpan atau default rapi (55%) agar gambar tidak memenuhi layar
        const savedPct = Number(node.dataset.width);
        if (Number.isFinite(savedPct) && savedPct >= 20 && savedPct <= 100) {
          node.style.width = `${Math.round(savedPct)}%`;
        } else if (!node.style.width) {
          node.dataset.width = '55';
          node.style.width = '55%';
        }
        if (node.querySelector('.ne-media-bar')) return;

        // Floating toolbar ala Notion (S / M / L / Full + Zoom + Hapus)
        const bar = document.createElement('div');
        bar.className = 'ne-media-bar ne-ui-only';
        bar.contentEditable = 'false';

        const curPct = Number(node.dataset.width) || 55;
        IMG_PRESETS.forEach(([lbl, pct, ttl]) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'ne-size-btn' + (Math.abs(pct - curPct) <= 4 ? ' is-active' : '');
          b.dataset.pct = String(pct);
          b.title = ttl;
          b.textContent = lbl;
          b.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            applyFigureWidth(node, pct);
            flushSave(true);
          });
          bar.appendChild(b);
        });

        const zoomBtn = document.createElement('button');
        zoomBtn.type = 'button';
        zoomBtn.className = 'ne-size-btn';
        zoomBtn.title = 'Lihat gambar ukuran penuh';
        zoomBtn.textContent = '🔍';
        zoomBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const img = node.querySelector('img');
          const cap = node.querySelector('figcaption');
          if (img) openLightbox(img.src, cap ? cap.textContent : img.alt);
        });
        bar.appendChild(zoomBtn);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'ne-size-btn is-del';
        delBtn.title = 'Hapus gambar dari tiket & storage';
        delBtn.textContent = '×';
        delBtn.addEventListener('click', async (e) => {
          e.preventDefault();
          e.stopPropagation();
          node.remove();
          await flushSave(true);
          if (onToast) onToast('Gambar dihapus dari tiket & storage');
        });
        bar.appendChild(delBtn);

        // Live width badge saat drag resize
        const sizeBadge = document.createElement('span');
        sizeBadge.className = 'ne-resize-badge ne-ui-only';
        sizeBadge.hidden = true;

        // Left & Right drag resize handles ala Notion
        const makeHandle = (side) => {
          const handle = document.createElement('div');
          handle.className = `ne-resize-handle is-${side} ne-ui-only`;
          handle.title = 'Tarik kiri/kanan untuk ubah ukuran gambar';
          handle.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const editorW = Math.max(240, editor.clientWidth - 8);
            const startX = e.clientX;
            const startW = node.getBoundingClientRect().width;
            node.classList.add('is-resizing');
            sizeBadge.hidden = false;

            const onMove = (ev) => {
              const dx = ev.clientX - startX;
              const delta = side === 'right' ? dx : -dx;
              const nextW = Math.max(120, Math.min(editorW, startW + delta));
              const pct = Math.max(20, Math.min(100, Math.round((nextW / editorW) * 100)));
              applyFigureWidth(node, pct);
              sizeBadge.textContent = `${pct}%`;
            };
            const onUp = () => {
              window.removeEventListener('pointermove', onMove);
              window.removeEventListener('pointerup', onUp);
              window.removeEventListener('pointercancel', onUp);
              node.classList.remove('is-resizing');
              sizeBadge.hidden = true;
              justResizedUntil = Date.now() + 260;
              flushSave(true);
            };
            window.addEventListener('pointermove', onMove);
            window.addEventListener('pointerup', onUp);
            window.addEventListener('pointercancel', onUp);
          });
          return handle;
        };

        node.append(bar, sizeBadge, makeHandle('left'), makeHandle('right'));
        return;
      }

      if (node.querySelector('.ne-media-del')) return;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'ne-media-del ne-ui-only';
      del.title = 'Hapus lampiran dari tiket & storage';
      del.textContent = '×';
      del.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        node.remove();
        await flushSave(true);
        if (onToast) onToast('Lampiran dihapus dari tiket & storage');
      });
      node.appendChild(del);
    }

    function decorateAllMedia() {
      editor.querySelectorAll('figure.ne-figure, div.ne-file').forEach(decorateMediaNode);
    }
    decorateAllMedia();

    imgInput.addEventListener('change', () => {
      if (imgInput.files && imgInput.files.length) handleFilesUpload(imgInput.files);
      imgInput.value = '';
    });
    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files.length) handleFilesUpload(fileInput.files);
      fileInput.value = '';
    });

    /* --- Paste & Drag-Drop Images/Files --- */
    editor.addEventListener('paste', (e) => {
      const dt = e.clipboardData;
      if (!dt) return;
      const imgFiles = [];
      if (dt.items) {
        for (const item of dt.items) {
          if (item.kind === 'file') {
            const f = item.getAsFile();
            if (f) imgFiles.push(f);
          }
        }
      } else if (dt.files && dt.files.length) {
        imgFiles.push(...dt.files);
      }
      if (imgFiles.length) {
        e.preventDefault();
        handleFilesUpload(imgFiles);
      }
    });

    let dragDepth = 0;
    wrap.addEventListener('dragenter', (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
        dragDepth++;
        wrap.classList.add('is-file-drag');
      }
    });
    wrap.addEventListener('dragover', (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
    });
    wrap.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) wrap.classList.remove('is-file-drag');
    });
    wrap.addEventListener('drop', (e) => {
      dragDepth = 0;
      wrap.classList.remove('is-file-drag');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        e.preventDefault();
        handleFilesUpload(e.dataTransfer.files);
      }
    });

    /* --- Table Editing Controls --- */
    function updateTableBar() {
      const sel = window.getSelection();
      const node = sel && sel.anchorNode ? (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement) : null;
      const cell = node && editor.contains(node) ? node.closest('td, th') : null;
      const tbl = cell ? cell.closest('table') : null;
      if (!tbl || !cell) {
        activeTable = null;
        activeCell = null;
        tblBar.hidden = true;
        return;
      }
      activeTable = tbl;
      activeCell = cell;
      const wrapRect = wrap.getBoundingClientRect();
      const tblRect = tbl.getBoundingClientRect();
      tblBar.style.top = `${Math.max(4, tblRect.top - wrapRect.top - 32)}px`;
      tblBar.style.left = `${Math.max(8, tblRect.left - wrapRect.left)}px`;
      tblBar.hidden = false;
    }

    function modifyTable(action) {
      if (!activeTable || !activeCell) return;
      const tr = activeCell.closest('tr');
      const colIdx = Array.from(tr.children).indexOf(activeCell);
      const tbody = activeTable.querySelector('tbody') || activeTable;

      if (action === 'addRow') {
        const newTr = document.createElement('tr');
        for (let i = 0; i < tr.children.length; i++) {
          const td = document.createElement('td');
          td.innerHTML = '<br>';
          newTr.appendChild(td);
        }
        if (tr.parentElement.tagName === 'THEAD') tbody.prepend(newTr);
        else tr.after(newTr);
      } else if (action === 'addCol') {
        activeTable.querySelectorAll('tr').forEach((row) => {
          const isHead = row.parentElement.tagName === 'THEAD';
          const cell = document.createElement(isHead ? 'th' : 'td');
          cell.innerHTML = isHead ? `Kolom ${row.children.length + 1}` : '<br>';
          const ref = row.children[colIdx];
          if (ref) ref.after(cell);
          else row.appendChild(cell);
        });
      } else if (action === 'delRow') {
        if (tr.parentElement.tagName === 'THEAD') return;
        if (tbody.querySelectorAll('tr').length <= 1) return;
        tr.remove();
      } else if (action === 'delCol') {
        if (tr.children.length <= 1) return;
        activeTable.querySelectorAll('tr').forEach((row) => {
          if (row.children[colIdx]) row.children[colIdx].remove();
        });
      } else if (action === 'delTable') {
        const holder = activeTable.closest('.ne-table-wrap') || activeTable;
        holder.remove();
        tblBar.hidden = true;
      }
      scheduleSave();
      updateTableBar();
    }

    /* --- Floating Selection Bubble Position --- */
    function updateBubblePos() {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount || !editor.contains(sel.anchorNode)) {
        bubble.hidden = true;
        return;
      }
      const txt = sel.toString().trim();
      if (!txt) { bubble.hidden = true; return; }
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      const wrapRect = wrap.getBoundingClientRect();
      if (!rect.width && !rect.height) { bubble.hidden = true; return; }
      bubble.hidden = false;
      const bw = bubble.offsetWidth || 220;
      const left = Math.max(8, Math.min(wrapRect.width - bw - 8, rect.left - wrapRect.left + rect.width / 2 - bw / 2));
      const top = Math.max(4, rect.top - wrapRect.top - 40);
      bubble.style.left = `${left}px`;
      bubble.style.top = `${top}px`;
    }

    /* --- Slash Command Menu Logic --- */
    function filteredSlash() {
      const q = slashQuery.trim().toLowerCase();
      if (!q) return SLASH_ITEMS;
      return SLASH_ITEMS.filter((it) =>
        it.title.toLowerCase().includes(q) || it.keywords.includes(q) || it.sub.toLowerCase().includes(q),
      );
    }

    function closeSlash() {
      slashOpen = false;
      slashQuery = '';
      slashRange = null;
      slashMenu.hidden = true;
    }

    function renderSlashMenu() {
      const list = filteredSlash();
      if (!list.length) {
        slashMenu.innerHTML = '<div class="ne-slash-empty">Perintah tidak ditemukan</div>';
        return;
      }
      if (slashIdx >= list.length) slashIdx = 0;
      slashMenu.replaceChildren(
        ...list.map((it, idx) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'ne-slash-item' + (idx === slashIdx ? ' is-active' : '');
          btn.innerHTML = `<span class="ne-slash-ic">${escHtml(it.icon)}</span><span class="ne-slash-txt"><strong>${escHtml(it.title)}</strong><small>${escHtml(it.sub)}</small></span>`;
          btn.addEventListener('mousedown', (e) => {
            e.preventDefault();
            pickSlashItem(it);
          });
          return btn;
        }),
      );
    }

    function openSlashAtCaret() {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return;
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      const wrapRect = wrap.getBoundingClientRect();
      slashOpen = true;
      slashIdx = 0;
      renderSlashMenu();
      slashMenu.hidden = false;
      const top = Math.min(wrapRect.height - 60, Math.max(40, rect.bottom - wrapRect.top + 6));
      const left = Math.max(8, Math.min(wrapRect.width - 250, rect.left - wrapRect.left));
      slashMenu.style.top = `${top}px`;
      slashMenu.style.left = `${left}px`;
    }

    function pickSlashItem(item) {
      // Hapus teks "/query" yang memicu slash menu
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        const node = sel.anchorNode;
        if (node && node.nodeType === 3) {
          const offset = sel.anchorOffset;
          const before = node.textContent.slice(0, offset);
          const slashPos = before.lastIndexOf('/');
          if (slashPos >= 0) {
            const r = document.createRange();
            r.setStart(node, slashPos);
            r.setEnd(node, offset);
            r.deleteContents();
            sel.removeAllRanges();
            sel.addRange(r);
          }
        }
      }
      closeSlash();
      applyBlockCommand(item.key);
    }

    function checkSlashTrigger() {
      const sel = window.getSelection();
      if (!sel || !sel.isCollapsed || !sel.rangeCount || !editor.contains(sel.anchorNode)) {
        if (slashOpen) closeSlash();
        return;
      }
      const node = sel.anchorNode;
      if (node.nodeType !== 3) {
        if (slashOpen) closeSlash();
        return;
      }
      const before = node.textContent.slice(0, sel.anchorOffset);
      const m = before.match(/(?:^|\s)\/([a-zA-Z0-9-]{0,20})$/);
      if (m) {
        slashQuery = m[1];
        if (!slashOpen) openSlashAtCaret();
        else renderSlashMenu();
      } else if (slashOpen) {
        closeSlash();
      }
    }

    /* --- Editor Interactions (Keys, Checkbox, Image Click Lightbox) --- */
    editor.addEventListener('input', () => {
      scheduleSave();
      checkSlashTrigger();
    });

    editor.addEventListener('click', (e) => {
      if (Date.now() < justResizedUntil) return;
      const img = e.target.closest('figure.ne-figure img, img');
      if (img && editor.contains(img)) {
        const fig = img.closest('figure');
        const cap = fig && fig.querySelector('figcaption') ? fig.querySelector('figcaption').textContent : img.alt;
        openLightbox(img.src, cap);
        return;
      }
      const cb = e.target.closest('input.ne-todo-cb');
      if (cb && editor.contains(cb)) {
        const todo = cb.closest('.ne-todo');
        if (todo) todo.classList.toggle('is-checked', cb.checked);
        flushSave(true);
        return;
      }
      updateTableBar();
    });

    editor.addEventListener('keyup', () => {
      updateBubblePos();
      updateTableBar();
    });
    editor.addEventListener('mouseup', () => {
      setTimeout(() => { updateBubblePos(); updateTableBar(); }, 10);
    });

    editor.addEventListener('keydown', (e) => {
      if (slashOpen) {
        const list = filteredSlash();
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          slashIdx = (slashIdx + 1) % Math.max(1, list.length);
          renderSlashMenu();
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          slashIdx = (slashIdx - 1 + Math.max(1, list.length)) % Math.max(1, list.length);
          renderSlashMenu();
          return;
        }
        if (e.key === 'Enter' && list.length) {
          e.preventDefault();
          pickSlashItem(list[slashIdx]);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          closeSlash();
          return;
        }
      }

      // Cmd/Ctrl+S simpan langsung
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        flushSave(true);
        return;
      }
      // Cmd/Ctrl+E inline code
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        toggleInlineCode();
        return;
      }

      // Tab navigasi antar sel tabel
      if (e.key === 'Tab' && activeCell && activeTable) {
        e.preventDefault();
        const cells = Array.from(activeTable.querySelectorAll('th, td'));
        const i = cells.indexOf(activeCell);
        const next = e.shiftKey ? cells[i - 1] : cells[i + 1];
        if (next) {
          const r = document.createRange();
          r.selectNodeContents(next);
          r.collapse(false);
          const sel = window.getSelection();
          if (sel) { sel.removeAllRanges(); sel.addRange(r); }
          updateTableBar();
        } else if (!e.shiftKey) {
          modifyTable('addRow');
        }
        return;
      }

      // Enter di dalam To-do item -> lanjut to-do baru, atau keluar jika kosong
      if (e.key === 'Enter' && !e.shiftKey) {
        const sel = window.getSelection();
        const anchor = sel && sel.anchorNode ? (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement) : null;
        const todo = anchor && editor.contains(anchor) ? anchor.closest('.ne-todo') : null;
        if (todo) {
          e.preventDefault();
          const txt = (todo.querySelector('.ne-todo-txt')?.textContent || '').trim();
          if (!txt) {
            const p = document.createElement('p');
            p.innerHTML = '<br>';
            todo.replaceWith(p);
            const r = document.createRange();
            r.setStart(p, 0);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);
          } else {
            insertTodoItem(todo);
          }
          scheduleSave();
        }
      }
    });

    editor.addEventListener('blur', () => {
      setTimeout(() => {
        if (!wrap.contains(document.activeElement)) {
          bubble.hidden = true;
          closeSlash();
          if (dirty) flushSave(false);
        }
      }, 150);
    });

    wrap.append(tb, editor, bubble, tblBar, slashMenu, imgInput, fileInput);
    return {
      el: wrap,
      flushSave,
      getHtml: () => cleanEditorHtml(editor),
    };
  }

  window.NotionEditor = {
    createNotionEditor,
    uploadFileToBoard,
    compressImageFile,
    openLightbox,
    formatBytes,
  };
})();
