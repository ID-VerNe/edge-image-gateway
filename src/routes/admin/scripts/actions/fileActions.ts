export const FILE_ACTIONS = `
  let currentLightboxUrl = '';

  function getSelectedFilesAndDirs() {
    if (typeof classifySelectedItems === 'function') {
      return classifySelectedItems();
    }
    const dirSet = new Set((allFiles || []).filter(f => f && f.type === 'dir').map(f => f.path));
    const files = [];
    const dirs = [];
    selectedFiles.forEach(p => {
      if (dirSet.has(p)) dirs.push(p);
      else files.push(p);
    });
    return { files, dirs };
  }

  function updateFolderSkipNotice(elId, dirsCount, filesCount, verb) {
    const notice = document.getElementById(elId);
    if (!notice) return;
    if (dirsCount > 0) {
      notice.textContent = dirsCount + (dirsCount === 1 ? ' folder' : ' folders') + ' will be skipped; ' + verb + ' ' + filesCount + (filesCount === 1 ? ' file' : ' files') + '.';
      notice.hidden = false;
    } else {
      notice.textContent = '';
      notice.hidden = true;
    }
  }

  async function waitForMigrationOrThrow(data, fallbackError) {
    if (!data || !data.taskId || data.taskId === 'noop') return;
    const polled = await pollMigrationTask(data.taskId);
    if (!polled.ok) {
      throw new Error(polled.error || fallbackError);
    }
  }

  function showNewFolderModal() {
    openDialog('newFolderModal');
  }
  function hideNewFolderModal() {
    closeDialog('newFolderModal');
  }

  async function createNewFolder() {
    const modal = document.getElementById('newFolderModal');
    if (typeof clearFormErrors === 'function') clearFormErrors(modal);
    const el = document.getElementById('newFolderName');
    if (!el) return;
    const n = el.value.trim();
    if (!n) {
      const target = typeof setFieldError === 'function' ? setFieldError('newFolderName', 'Please enter a folder name') : el;
      announceStatus('Please enter a folder name', { politeness: 'assertive', dedupeKey: 'form-error' });
      if (target && typeof target.focus === 'function') target.focus();
      return;
    }
    const path = currentPath ? \`\${currentPath}/\${n}\` : n;
    const res = await apiRequest('/admin/api/files/mkdir', {
      method: 'POST',
      body: { path },
      errorFallback: 'Failed to create folder',
      onSuccess: () => {
        showToast('Folder created', 'success');
        loadFiles(path);
      }
    });
    if (res) {
      hideNewFolderModal();
      el.value = '';
    }
  }

  async function deleteItem(p, type) {
    p = safeDecode(p);
    const label = type === 'dir' ? 'folder' : 'file';
    const confirmed = await showConfirm({
      title: 'Delete ' + label,
      message: \`Permanently delete this \${label}? (\${p})\`,
      confirmText: 'Delete',
      danger: true,
    });
    if (!confirmed) return;

    const container = document.getElementById('file-container');
    const run = async () => {
      // 目录删除后端强制要求 confirm=true，缺失时返回 400
      const url = '/admin/api/files/' + encodeURIComponent(p) + (type === 'dir' ? '?type=dir&confirm=true' : '');
      await apiRequest(url, {
        method: 'DELETE',
        loaderText: 'Deleting...',
        errorFallback: 'Delete failed',
        alertPrefix: 'Delete failed: ',
        onSuccess: () => {
          showToast('Item deleted', 'success');
          if (typeof loadStats === 'function') loadStats();
        }
      });
      await loadFiles(currentPath);
    };

    if (typeof withFocusRecovery === 'function') {
      await withFocusRecovery(container, run, {
        itemSelector: 'tbody tr, .grid-item',
        fallbackSelector: '#files-view-heading',
      });
    } else {
      await run();
    }
  }

  async function bulkDelete() {
    if (selectedFiles.size === 0) return;
    const count = selectedFiles.size;
    const confirmed = await showConfirm({
      title: 'Delete selected items',
      message: \`Permanently delete \${count} selected \${count === 1 ? 'item' : 'items'}?\`,
      confirmText: 'Delete All',
      danger: true,
    });
    if (!confirmed) return;

    const container = document.getElementById('file-container');
    const run = async () => {
      await runBulkFileOp({
        loaderText: 'Deleting...',
        progressVerb: 'Deleting',
        failureLabel: 'Bulk delete',
        successVerb: 'Deleted',
        task: async (p) => {
          // 选中集合只存路径，类型从 allFiles 反查；目录删除需 type=dir&confirm=true
          const isDir = (allFiles || []).some(f => f.path === p && f.type === 'dir');
          const url = '/admin/api/files/' + encodeURIComponent(p) + (isDir ? '?type=dir&confirm=true' : '');
          await apiFetch(url, { method: 'DELETE' });
          return true;
        },
      });
      if (typeof loadStats === 'function') loadStats();
    };

    if (typeof withFocusRecovery === 'function') {
      await withFocusRecovery(container, run, {
        itemSelector: 'tbody tr, .grid-item',
        fallbackSelector: '#files-view-heading',
      });
    } else {
      await run();
    }
  }

  function updateBatchRenamePreview() {
    const previewEl = document.getElementById('renamePreview');
    const submitBtn = document.getElementById('btnApplyBatchRename');
    const searchEl = document.getElementById('renameSearch');
    const replaceEl = document.getElementById('renameReplace');
    const s = searchEl ? searchEl.value : '';
    const r = replaceEl ? replaceEl.value : '';
    const { files } = getSelectedFilesAndDirs();

    const changes = [];
    if (s || r) {
      files.forEach(p => {
        const oldName = p.split('/').pop() || p;
        const newName = oldName.replace(s, r);
        if (oldName !== newName) {
          changes.push({ oldName, newName });
        }
      });
    }

    if (submitBtn) {
      submitBtn.disabled = Boolean((s || r) && changes.length === 0);
    }

    if (!previewEl) return;
    if (!s && !r) {
      previewEl.innerHTML = '';
      previewEl.hidden = true;
      return;
    }

    const maxShown = 5;
    const shown = changes.slice(0, maxShown);
    const remaining = changes.length - shown.length;
    const title = 'Preview (' + changes.length + ' of ' + files.length + (files.length === 1 ? ' file' : ' files') + ' will change)';
    const listHtml = shown.length > 0
      ? '<ul class="rename-preview-list">' +
        shown.map(item =>
          '<li class="rename-preview-item"><span class="rename-preview-old">' + eHtml(item.oldName) + '</span><span aria-hidden="true">→</span><span class="rename-preview-new">' + eHtml(item.newName) + '</span></li>'
        ).join('') +
        (remaining > 0 ? '<li class="text-muted" style="font-size:0.75rem;">and ' + remaining + ' more...</li>' : '') +
        '</ul>'
      : '<div class="text-muted" style="font-size:0.75rem;">No selected filenames match this pattern.</div>';

    previewEl.innerHTML = '<div class="rename-preview-title">' + eHtml(title) + '</div>' + listHtml;
    previewEl.hidden = false;
  }

  function showBatchRenameModal() {
    const { files, dirs } = getSelectedFilesAndDirs();
    if (files.length === 0) return;
    const searchEl = document.getElementById('renameSearch');
    const replaceEl = document.getElementById('renameReplace');
    if (searchEl) searchEl.value = '';
    if (replaceEl) replaceEl.value = '';
    updateFolderSkipNotice('renameFolderNotice', dirs.length, files.length, 'renaming');
    updateBatchRenamePreview();
    openDialog('batchRenameModal');
  }
  function hideBatchRenameModal() {
    closeDialog('batchRenameModal');
  }

  async function pollMigrationTask(taskId, timeoutMs = 30000, intervalMs = 500) {
    if (!taskId || taskId === 'noop') return { ok: true };
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const data = await apiFetch('/admin/api/files/migrations/' + encodeURIComponent(taskId));
        if (data.status === 'done') return { ok: true };
        if (data.status === 'failed') return { ok: false, error: data.error || 'Migration failed' };
      } catch (e) {
        return { ok: false, error: (e && e.message) ? e.message : 'Failed to check migration status' };
      }
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    return { ok: false, error: 'Migration timed out' };
  }

  async function applyBatchRename() {
    const modal = document.getElementById('batchRenameModal');
    if (typeof clearFormErrors === 'function') clearFormErrors(modal);
    const searchEl = document.getElementById('renameSearch');
    const replaceEl = document.getElementById('renameReplace');
    const s = searchEl ? searchEl.value : '';
    const r = replaceEl ? replaceEl.value : '';
    if (!s && !r) {
      const target = typeof setFieldError === 'function' ? setFieldError('renameSearch', 'Enter text to find or replace') : searchEl;
      announceStatus('Enter text to find or replace', { politeness: 'assertive', dedupeKey: 'form-error' });
      if (target && typeof target.focus === 'function') target.focus();
      return;
    }

    const { files } = getSelectedFilesAndDirs();
    if (files.length === 0) return;

    hideBatchRenameModal();
    await runBulkFileOp({
      loaderText: 'Renaming...',
      progressVerb: 'Renaming',
      failureLabel: 'Batch rename',
      successVerb: 'Renamed',
      items: files,
      task: async (p) => {
        const oldName = p.split('/').pop();
        const newName = oldName.replace(s, r);
        if (oldName === newName) return 'unchanged';
        const targetPath = p.substring(0, p.lastIndexOf('/') + 1) + newName;
        const data = await apiFetch('/admin/api/files/mutate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'rename',
            path: p,
            newPath: targetPath
          })
        });
        await waitForMigrationOrThrow(data, 'Rename failed');
        return true;
      },
    });
  }

  // Lightbox functions
  function updateLightboxImageAlt(img, name) {
    if (!img) return;
    img.alt = name ? ('Full preview of ' + name) : '';
  }

  function getLightboxFiles() {
    const source = (typeof visibleFiles !== 'undefined' && Array.isArray(visibleFiles) && visibleFiles.length > 0)
      ? visibleFiles
      : (typeof allFiles !== 'undefined' && Array.isArray(allFiles) ? allFiles : []);
    return source.filter(f => f && f.type !== 'dir' && f.name !== '.keep');
  }

  const LIGHTBOX_ALLOWED_FITS = new Set(['cover', 'contain', 'inside', 'fill']);
  const LIGHTBOX_DECIMAL_RE = /^[+-]?\\d+(?:\\.\\d+)?$/;

  function parseLightboxClampedInt(raw, min, max) {
    if (raw === null || raw === undefined) return undefined;
    const trimmed = String(raw).trim();
    if (!LIGHTBOX_DECIMAL_RE.test(trimmed)) return undefined;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return undefined;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  function buildResizedImageUrl(baseUrl, rawOpts = {}) {
    if (!baseUrl) return '';
    const w = parseLightboxClampedInt(rawOpts.w, 16, 4096);
    const h = parseLightboxClampedInt(rawOpts.h, 16, 4096);
    const q = parseLightboxClampedInt(rawOpts.q, 1, 100);
    const hasDims = w !== undefined || h !== undefined;
    const fitRaw = String(rawOpts.fit || '').trim().toLowerCase();
    const fit = hasDims && LIGHTBOX_ALLOWED_FITS.has(fitRaw) ? fitRaw : undefined;
    const enlarge = hasDims && Boolean(rawOpts.enlarge);

    const params = new URLSearchParams();
    if (w !== undefined) params.set('w', String(w));
    if (h !== undefined) params.set('h', String(h));
    if (q !== undefined) params.set('q', String(q));
    if (fit !== undefined) params.set('fit', fit);
    if (enlarge) params.set('enlarge', '1');

    const qs = params.toString();
    return qs ? (baseUrl + '?' + qs) : baseUrl;
  }

  function getLightboxResizeOptions() {
    const wEl = document.getElementById('resize-w');
    const hEl = document.getElementById('resize-h');
    const qEl = document.getElementById('resize-q');
    const fitEl = document.getElementById('resize-fit');
    const enlargeEl = document.getElementById('resize-enlarge');
    return {
      w: wEl ? wEl.value : '',
      h: hEl ? hEl.value : '',
      q: qEl ? qEl.value : '',
      fit: fitEl ? fitEl.value : '',
      enlarge: Boolean(enlargeEl && enlargeEl.checked),
    };
  }

  function syncResizePresetButtons(opts) {
    const builder = document.getElementById('lightbox-resize-builder');
    if (!builder || typeof builder.querySelectorAll !== 'function') return;
    const hasOnlyWidthOrOriginal = !opts.h && !opts.q && !opts.fit && !opts.enlarge;
    const activePreset = hasOnlyWidthOrOriginal ? String(opts.w || '').trim() : '__custom__';
    builder.querySelectorAll('.resize-preset-btn').forEach(btn => {
      const preset = btn.dataset ? String(btn.dataset.resizePreset || '') : '';
      const isActive = preset === activePreset;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    });
  }

  function updateLightboxCopyFields() {
    if (!currentLightboxPath || !currentLightboxUrl) return;
    const name = currentLightboxPath.split('/').pop() || currentLightboxPath;
    const opts = getLightboxResizeOptions();
    syncResizePresetButtons(opts);
    const baseDirectUrl = window.location.origin + currentLightboxUrl;
    const directUrl = buildResizedImageUrl(baseDirectUrl, opts);
    const mdEl = document.getElementById('copy-markdown');
    const rawEl = document.getElementById('copy-raw');
    const htmlEl = document.getElementById('copy-html');
    const bbEl = document.getElementById('copy-bbcode');
    if (mdEl) mdEl.value = \`![\${name}](\${directUrl})\`;
    if (rawEl) rawEl.value = directUrl;
    if (htmlEl) htmlEl.value = \`<img src="\${directUrl}" alt="\${name}">\`;
    if (bbEl) bbEl.value = \`[img]\${directUrl}[/img]\`;
  }

  function resetLightboxResizeControls() {
    const wEl = document.getElementById('resize-w');
    const hEl = document.getElementById('resize-h');
    const qEl = document.getElementById('resize-q');
    const fitEl = document.getElementById('resize-fit');
    const enlargeEl = document.getElementById('resize-enlarge');
    if (wEl) wEl.value = '';
    if (hEl) hEl.value = '';
    if (qEl) qEl.value = '';
    if (fitEl) fitEl.value = '';
    if (enlargeEl) enlargeEl.checked = false;
    updateLightboxCopyFields();
  }

  function applyLightboxWidthPreset(presetWidth) {
    if (!presetWidth) {
      resetLightboxResizeControls();
      return;
    }
    const wEl = document.getElementById('resize-w');
    const hEl = document.getElementById('resize-h');
    if (wEl) wEl.value = String(presetWidth);
    if (hEl) hEl.value = '';
    updateLightboxCopyFields();
  }

  function getLightboxFormatLabel(name) {
    const clean = String(name || '').trim();
    const dot = clean.lastIndexOf('.');
    if (dot === -1 || dot === clean.length - 1) return '';
    return clean.slice(dot + 1).toUpperCase();
  }

  function updateLightboxMetadata(path, dims) {
    const dimsEl = document.getElementById('lightbox-meta-dims');
    const sizeEl = document.getElementById('lightbox-meta-size');
    const fmtEl = document.getElementById('lightbox-meta-format');
    const name = String(path || '').split('/').pop() || String(path || '');
    const fileEntry = (typeof allFiles !== 'undefined' && Array.isArray(allFiles))
      ? allFiles.find(f => f && f.path === path)
      : null;

    if (dimsEl) {
      if (dims && dims.width > 0 && dims.height > 0) {
        dimsEl.textContent = dims.width + ' × ' + dims.height;
        dimsEl.hidden = false;
      } else {
        dimsEl.textContent = '';
        dimsEl.hidden = true;
      }
    }
    if (sizeEl) {
      const sizeVal = fileEntry && Number(fileEntry.size);
      if (Number.isFinite(sizeVal) && sizeVal > 0) {
        sizeEl.textContent = formatBytes(sizeVal);
        sizeEl.hidden = false;
      } else {
        sizeEl.textContent = '';
        sizeEl.hidden = true;
      }
    }
    if (fmtEl) {
      const fmt = getLightboxFormatLabel(name);
      if (fmt) {
        fmtEl.textContent = fmt;
        fmtEl.hidden = false;
      } else {
        fmtEl.textContent = '';
        fmtEl.hidden = true;
      }
    }
  }

  function syncLightboxNavControls(activePath) {
    const files = getLightboxFiles();
    const idx = files.findIndex(f => f.path === activePath);
    const prevBtn = document.getElementById('lightbox-prev');
    const nextBtn = document.getElementById('lightbox-next');
    const counter = document.getElementById('lightbox-counter');
    const hasMultiple = files.length > 1 && idx !== -1;

    if (prevBtn) prevBtn.disabled = !hasMultiple || idx <= 0;
    if (nextBtn) nextBtn.disabled = !hasMultiple || idx >= files.length - 1;
    if (counter) {
      counter.textContent = idx !== -1 && files.length > 0 ? ((idx + 1) + ' / ' + files.length) : '';
    }
  }

  function openLightbox(encodedP, url) {
    const p = safeDecode(encodedP);

    const lb = document.getElementById('lightbox');
    const img = document.getElementById('lightbox-img');
    const filename = document.getElementById('lightbox-filename');
    const loadingEl = document.getElementById('lightbox-loading');
    const errorEl = document.getElementById('lightbox-error');
    const downloadEl = document.getElementById('lightbox-download');

    if (!lb || !img || !filename) return;

    const name = p.split('/').pop() || p;
    currentLightboxPath = p;
    currentLightboxUrl = url;
    filename.textContent = name;
    syncLightboxNavControls(p);
    updateLightboxMetadata(p, null);

    if (downloadEl) {
      downloadEl.href = url;
      downloadEl.setAttribute('download', name);
    }

    if (loadingEl) loadingEl.hidden = false;
    if (errorEl) errorEl.hidden = true;
    img.hidden = true;
    img.onload = () => {
      if (currentLightboxPath !== p) return;
      if (loadingEl) loadingEl.hidden = true;
      if (errorEl) errorEl.hidden = true;
      img.hidden = false;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        updateLightboxMetadata(p, { width: img.naturalWidth, height: img.naturalHeight });
      }
    };
    img.onerror = () => {
      if (currentLightboxPath !== p) return;
      if (loadingEl) loadingEl.hidden = true;
      img.hidden = true;
      if (errorEl) errorEl.hidden = false;
    };
    img.src = '';
    updateLightboxImageAlt(img, name);
    img.src = url;

    // Copy inputs (recomputed with current resize query builder state)
    updateLightboxCopyFields();
    document.getElementById('copy-signed').value = ''; // Clear until generated
    const copySignedBtn = document.getElementById('btn-copy-signed');
    if (copySignedBtn) copySignedBtn.disabled = true;

    if (!lb.open) {
      openDialog('lightbox');
    }
  }

  function navigateLightbox(delta) {
    const files = getLightboxFiles();
    if (files.length <= 1) return;
    const idx = files.findIndex(f => f.path === currentLightboxPath);
    if (idx === -1) return;
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= files.length) return;
    const nextFile = files[nextIdx];
    openLightbox(nextFile.path, '/' + eUrl(nextFile.path));
  }

  function retryLightboxImage() {
    if (!currentLightboxPath || !currentLightboxUrl) return;
    openLightbox(currentLightboxPath, currentLightboxUrl);
  }

  function closeLightbox() {
    const img = document.getElementById('lightbox-img');
    updateLightboxImageAlt(img, '');
    if (img) img.src = '';
    closeDialog('lightbox');
  }

  async function generateSignedUrlForLightbox(btn) {
    if (!currentLightboxPath) return;
    const expiry = document.getElementById('copy-signed-expiry').value;
    const oldText = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '...';
    }

    try {
      const data = await apiFetch('/admin/api/files/sign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: currentLightboxPath, expires: parseInt(expiry, 10) })
      });
      if (data.url) {
        document.getElementById('copy-signed').value = data.url;
        const copyBtn = document.getElementById('btn-copy-signed');
        if (copyBtn) copyBtn.disabled = false;
        showToast('Signed URL Generated', 'success');
      }
    } catch (e) {
      showToast('Failed to generate signed URL: ' + ((e && e.message) || 'Unknown error'), 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = oldText;
      }
    }
  }

  async function copySignedUrlFromLightbox() {
    const input = document.getElementById('copy-signed');
    if (!input || !input.value) return;
    try {
      await navigator.clipboard.writeText(input.value);
      showToast('Signed URL Copied');
    } catch (e) {
      showToast('Failed to copy');
    }
  }

  function showMoveModal() {
    const { files, dirs } = getSelectedFilesAndDirs();
    if (files.length === 0) return;
    updateFolderSkipNotice('moveFolderNotice', dirs.length, files.length, 'moving');
    openDialog('moveModal');
  }
  function hideMoveModal() {
    closeDialog('moveModal');
  }

  async function bulkMove() {
    const el = document.getElementById('moveTargetPath');
    if (!el) return;
    const { files } = getSelectedFilesAndDirs();
    if (files.length === 0) return;
    const targetDir = el.value;
    hideMoveModal();
    await runBulkFileOp({
      loaderText: 'Moving...',
      progressVerb: 'Moving',
      failureLabel: 'Move',
      successVerb: 'Moved',
      items: files,
      task: async (p) => {
        const data = await apiFetch('/admin/api/files/' + encodeURIComponent(p) + '/move', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetDir })
        });
        await waitForMigrationOrThrow(data, 'Move failed');
        return true;
      },
    });
    el.value = '';
  }
`;
