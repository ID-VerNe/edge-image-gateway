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
    return (typeof allFiles !== 'undefined' && Array.isArray(allFiles) ? allFiles : [])
      .filter(f => f && f.type !== 'dir' && f.name !== '.keep');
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

    if (!lb || !img || !filename) return;

    const name = p.split('/').pop() || p;
    currentLightboxPath = p;
    currentLightboxUrl = url;
    filename.textContent = name;
    syncLightboxNavControls(p);

    if (loadingEl) loadingEl.hidden = false;
    if (errorEl) errorEl.hidden = true;
    img.hidden = true;
    img.onload = () => {
      if (currentLightboxPath !== p) return;
      if (loadingEl) loadingEl.hidden = true;
      if (errorEl) errorEl.hidden = true;
      img.hidden = false;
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

    // Copy inputs
    const directUrl = window.location.origin + url;
    document.getElementById('copy-markdown').value = \`![\${name}](\${directUrl})\`;
    document.getElementById('copy-raw').value = directUrl;
    document.getElementById('copy-html').value = \`<img src="\${directUrl}" alt="\${name}">\`;
    document.getElementById('copy-bbcode').value = \`[img]\${directUrl}[/img]\`;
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
