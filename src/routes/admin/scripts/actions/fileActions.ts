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

  function appendRepoIdQuery(baseUrl, repoId) {
    if (!repoId) return baseUrl;
    const sep = baseUrl.includes('?') ? '&' : '?';
    return baseUrl + sep + 'repoId=' + encodeURIComponent(repoId);
  }

  async function deleteItem(p, type) {
    p = safeDecode(p);
    const label = type === 'dir' ? 'folder' : 'file';
    const activeRepo = selectedRepoId || (currentRepoMeta && !currentRepoMeta.isWriteTarget ? currentRepoMeta.repoId : '');
    const repoSuffix = activeRepo && currentRepoMeta && !currentRepoMeta.isWriteTarget
      ? (' in repository "' + activeRepo + '"')
      : '';
    const confirmed = await showConfirm({
      title: 'Delete ' + label,
      message: \`Permanently delete this \${label}\${repoSuffix}? (\${p})\`,
      confirmText: 'Delete',
      danger: true,
    });
    if (!confirmed) return;

    const container = document.getElementById('file-container');
    const run = async () => {
      // 目录删除后端强制要求 confirm=true，缺失时返回 400
      let url = '/admin/api/files/' + encodeURIComponent(p) + (type === 'dir' ? '?type=dir&confirm=true' : '');
      url = appendRepoIdQuery(url, selectedRepoId);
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
    const activeRepo = selectedRepoId || (currentRepoMeta && !currentRepoMeta.isWriteTarget ? currentRepoMeta.repoId : '');
    const repoSuffix = activeRepo && currentRepoMeta && !currentRepoMeta.isWriteTarget
      ? (' from repository "' + activeRepo + '"')
      : '';
    const confirmed = await showConfirm({
      title: 'Delete selected items',
      message: \`Permanently delete \${count} selected \${count === 1 ? 'item' : 'items'}\${repoSuffix}?\`,
      confirmText: 'Delete All',
      danger: true,
    });
    if (!confirmed) return;

    const container = document.getElementById('file-container');
    const run = async () => {
      const { files, dirs } = getSelectedFilesAndDirs();
      const totalItems = files.length + dirs.length;
      if (totalItems === 0) return;

      showLoader('Deleting...');
      showProgress(true);
      let completed = 0;
      let successCount = 0;
      const failedItems = [];
      let abortedBySession = false;

      const MAX_BATCH = 50;
      try {
        for (let offset = 0; offset < files.length; offset += MAX_BATCH) {
          const chunk = files.slice(offset, offset + MAX_BATCH);
          const batchEnd = Math.min(files.length, offset + chunk.length);
          updateProgress(
            (completed / totalItems) * 100,
            \`Deleting files \${offset + 1}-\${batchEnd} of \${files.length}...\`
          );
          try {
            const payload = { paths: chunk };
            if (selectedRepoId) payload.repoId = selectedRepoId;
            const res = await apiFetch('/admin/api/files/batch-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
            const deletedList = Array.isArray(res && res.deleted) ? res.deleted : [];
            const failedList = Array.isArray(res && res.failed) ? res.failed : [];
            deletedList.forEach(p => {
              selectedFiles.delete(p);
              successCount++;
            });
            failedList.forEach(item => {
              const failedPath = (item && item.path) || '';
              const reason = (item && item.error) || 'Failed';
              failedItems.push((failedPath ? failedPath.split('/').pop() : 'file') + ' (' + reason + ')');
            });
          } catch (e) {
            if (e && e.isSessionExpired) {
              abortedBySession = true;
              break;
            }
            chunk.forEach(p => {
              failedItems.push((p.split('/').pop() || p) + ' (' + ((e && e.message) || 'Failed') + ')');
            });
          }
          completed += chunk.length;
        }

        if (!abortedBySession) {
          for (let i = 0; i < dirs.length; i++) {
            const dirPath = dirs[i];
            updateProgress(
              (completed / totalItems) * 100,
              \`Deleting folder \${i + 1}/\${dirs.length}: \${dirPath.split('/').pop() || dirPath}\`
            );
            try {
              const url = appendRepoIdQuery(
                '/admin/api/files/' + encodeURIComponent(dirPath) + '?type=dir&confirm=true',
                selectedRepoId
              );
              await apiFetch(url, { method: 'DELETE' });
              selectedFiles.delete(dirPath);
              successCount++;
            } catch (e) {
              if (e && e.isSessionExpired) {
                abortedBySession = true;
                break;
              }
              failedItems.push((dirPath.split('/').pop() || dirPath) + ' (' + ((e && e.message) || 'Failed') + ')');
            }
            completed++;
          }
        }
      } finally {
        showProgress(false);
        hideLoader();
        if (typeof updateBulkToolbar === 'function') updateBulkToolbar({ silent: true });
      }

      if (abortedBySession) return;

      if (failedItems.length > 0) {
        const prefix = successCount > 0 ? \`Deleted \${successCount}; \` : '';
        const preview = failedItems.slice(0, 3).join(', ') + (failedItems.length > 3 ? \` and \${failedItems.length - 3} more\` : '');
        showToast(\`\${prefix}\${failedItems.length} failed: \${preview}\`, 'error');
      } else if (successCount > 0) {
        showToast(\`Deleted \${successCount} \${successCount === 1 ? 'item' : 'items'}\`, 'success');
      }

      await loadFiles(currentPath, { preserveSelection: selectedFiles.size > 0 });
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
    let directUrl;
    if (typeof lightboxSignedUrl === 'string' && lightboxSignedUrl) {
      const signedParts = lightboxSignedUrl.split('?');
      const signedBase = signedParts[0];
      const existingQs = new URLSearchParams(signedParts[1] || '');
      const resized = buildResizedImageUrl(signedBase, opts);
      const resizedQIdx = resized.indexOf('?');
      if (resizedQIdx !== -1) {
        const resizeParams = new URLSearchParams(resized.slice(resizedQIdx + 1));
        resizeParams.forEach((v, k) => existingQs.set(k, v));
      }
      const mergedQs = existingQs.toString();
      directUrl = mergedQs ? (signedBase + '?' + mergedQs) : signedBase;
    } else {
      const baseDirectUrl = window.location.origin + currentLightboxUrl;
      directUrl = buildResizedImageUrl(baseDirectUrl, opts);
    }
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

  async function inspectLightboxPreviewError(previewUrl, activePath) {
    const errorMsgEl = document.getElementById('lightbox-error-msg');
    const retryBtn = document.getElementById('btn-lightbox-retry');
    let msg = 'Failed to load image preview.';
    let isExpired = false;

    try {
      const res = await fetch(previewUrl, { method: 'GET', credentials: 'same-origin' });
      if (currentLightboxPath !== activePath) return;
      const contentType = res.headers ? (res.headers.get('content-type') || '') : '';
      let bodyText = '';
      if (!res.ok || contentType.includes('text/html') || contentType.includes('application/json')) {
        bodyText = await res.text().catch(() => '');
      }
      if (typeof classifySessionExpiry === 'function' && classifySessionExpiry({
        status: res.status,
        contentType,
        redirected: Boolean(res.redirected),
        responseURL: res.url || '',
        rawText: bodyText,
      })) {
        isExpired = true;
        msg = 'Your admin session has expired. Reload to sign in again.';
        if (typeof showSessionExpiredBanner === 'function') showSessionExpiredBanner(msg);
      } else if (res.status === 403) {
        msg = 'Access denied by token path prefix restriction.';
      } else if (res.status === 404) {
        msg = 'Image file was not found in this repository.';
      } else if (res.status >= 500) {
        msg = 'Upstream storage returned an error (' + res.status + '). Click Retry to try again.';
      }
    } catch (e) {
      msg = 'Network error while loading image preview.';
    }

    if (currentLightboxPath !== activePath) return;
    if (errorMsgEl) errorMsgEl.textContent = msg;
    if (retryBtn) {
      retryBtn.textContent = isExpired ? 'Sign in again' : 'Retry';
    }
  }

  function openLightbox(encodedP, url, extraPreviewParams = {}) {
    const p = safeDecode(encodedP);

    const lb = document.getElementById('lightbox');
    const img = document.getElementById('lightbox-img');
    const filename = document.getElementById('lightbox-filename');
    const loadingEl = document.getElementById('lightbox-loading');
    const errorEl = document.getElementById('lightbox-error');
    const errorMsgEl = document.getElementById('lightbox-error-msg');
    const retryBtn = document.getElementById('btn-lightbox-retry');
    const downloadEl = document.getElementById('lightbox-download');
    const protectedBadge = document.getElementById('lightbox-protected-badge');
    const protectedBanner = document.getElementById('lightbox-protected-banner');
    const protectedMsg = document.getElementById('lightbox-protected-banner-msg');
    const useSignedBtn = document.getElementById('btn-lightbox-use-signed');

    if (!lb || !img || !filename) return;

    const name = p.split('/').pop() || p;
    currentLightboxPath = p;
    currentLightboxUrl = url;
    lightboxSignedUrl = '';
    filename.textContent = name;
    syncLightboxNavControls(p);
    updateLightboxMetadata(p, null);

    const fileEntry = (typeof allFiles !== 'undefined' && Array.isArray(allFiles))
      ? allFiles.find(f => f && f.path === p)
      : null;
    const isProtected = Boolean(fileEntry && fileEntry.isProtected);
    const readableReason = typeof formatProtectionReason === 'function'
      ? formatProtectionReason(fileEntry && fileEntry.protectionReason)
      : ((fileEntry && fileEntry.protectionReason) || 'Protected asset');
    if (protectedBadge) {
      protectedBadge.hidden = !isProtected;
      if (isProtected) {
        protectedBadge.title = readableReason;
      }
    }
    if (protectedBanner) {
      protectedBanner.hidden = !isProtected;
      if (isProtected && protectedMsg) {
        protectedMsg.textContent = readableReason + ' — unsigned public links return 403.';
      }
      if (useSignedBtn) {
        useSignedBtn.hidden = !canSignAssets;
        useSignedBtn.textContent = 'Use Signed Links';
        useSignedBtn.disabled = false;
      }
    }

    const previewUrl = typeof buildAdminPreviewUrl === 'function'
      ? buildAdminPreviewUrl(p, extraPreviewParams)
      : url;
    const downloadUrl = typeof buildAdminPreviewUrl === 'function'
      ? buildAdminPreviewUrl(p, { download: 1 })
      : url;

    if (downloadEl) {
      downloadEl.href = downloadUrl;
      downloadEl.setAttribute('download', name);
    }

    if (loadingEl) loadingEl.hidden = false;
    if (errorEl) errorEl.hidden = true;
    if (errorMsgEl) errorMsgEl.textContent = 'Failed to load image preview.';
    if (retryBtn) retryBtn.textContent = 'Retry';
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
      inspectLightboxPreviewError(previewUrl, p);
    };
    img.src = '';
    updateLightboxImageAlt(img, name);
    img.src = previewUrl;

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
    if (sessionExpired && typeof reloadAdminSession === 'function') {
      reloadAdminSession();
      return;
    }
    if (!currentLightboxPath || !currentLightboxUrl) return;
    openLightbox(currentLightboxPath, currentLightboxUrl, { _retry: Date.now() });
  }

  async function useSignedLinksInLightbox(btn) {
    if (!currentLightboxPath) return;
    const expiryEl = document.getElementById('copy-signed-expiry');
    const expiry = expiryEl ? parseInt(expiryEl.value, 10) : 86400;
    const oldText = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Signing...';
    }
    try {
      const data = await apiFetch('/admin/api/files/sign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: currentLightboxPath, expires: expiry || 86400 })
      });
      if (data && data.url) {
        lightboxSignedUrl = data.url;
        const signedInput = document.getElementById('copy-signed');
        if (signedInput) signedInput.value = data.url;
        const copyBtn = document.getElementById('btn-copy-signed');
        if (copyBtn) copyBtn.disabled = false;
        updateLightboxCopyFields();
        showToast('Copy fields switched to signed links', 'success');
        if (btn) btn.textContent = 'Using Signed Links';
      }
    } catch (e) {
      showToast('Failed to generate signed URL: ' + ((e && e.message) || 'Unknown error'), 'error');
      if (btn) btn.textContent = oldText;
    } finally {
      if (btn) btn.disabled = false;
    }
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
