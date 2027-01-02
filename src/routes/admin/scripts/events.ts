export const EVENTS = `
  function isEditableTarget(el) {
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
  }

  function isElementVisible(el) {
    if (!el) return false;
    const mainFiles = document.getElementById('main-files');
    if (mainFiles && (mainFiles.hidden || (mainFiles.style && mainFiles.style.display === 'none'))) return false;
    if (el.hidden || (el.style && el.style.display === 'none')) return false;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const cs = window.getComputedStyle(el);
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
    }
    return true;
  }

  function closestActionTarget(target, selector) {
    if (!target) return null;
    const el = target.closest ? target : target.parentElement;
    return el && el.closest ? el.closest(selector) : null;
  }

  function canAcceptFileUpload() {
    const mainFiles = document.getElementById('main-files');
    if (!isElementVisible(mainFiles)) return false;
    if (typeof hasOpenDialog === 'function' && hasOpenDialog()) return false;
    return true;
  }

  // Keyboard shortcuts
  document.addEventListener('keydown', e => {
    const editable = isEditableTarget(document.activeElement) || isEditableTarget(e.target);
    const dialogOpen = typeof hasOpenDialog === 'function' && hasOpenDialog();

    const lb = document.getElementById('lightbox');
    if (lb && (lb.open || lb.hasAttribute('open')) && !editable) {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (typeof navigateLightbox === 'function') navigateLightbox(-1);
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (typeof navigateLightbox === 'function') navigateLightbox(1);
        return;
      }
    }

    if (dialogOpen) return;

    // Focus search with Ctrl+K / Cmd+K (WCAG 2.2 SC 2.1.4)
    if ((e.ctrlKey || e.metaKey) && e.key && e.key.toLowerCase() === 'k' && !editable) {
      const search = document.getElementById('file-search');
      if (isElementVisible(search)) {
        e.preventDefault();
        search.focus();
      }
    }

    // Delete selected with Del
    if (e.key === 'Delete' && selectedFiles.size > 0 && !editable) {
      bulkDelete();
    }
  });

  // Mobile navigation drawer controls
  const mobileMenuBtn = document.getElementById('mobile-menu-btn');
  if (mobileMenuBtn) {
    mobileMenuBtn.addEventListener('click', () => {
      if (typeof toggleMobileDrawer === 'function') toggleMobileDrawer();
    });
  }

  // Delegated retry & session reload handler across admin views
  const adminMainEl = document.getElementById('admin-main');
  if (adminMainEl) {
    adminMainEl.addEventListener('click', e => {
      const reloadBtn = closestActionTarget(e.target, '[data-action="reload-session"]');
      if (reloadBtn && typeof reloadAdminSession === 'function') {
        reloadAdminSession();
        return;
      }
      const retryBtn = closestActionTarget(e.target, '[data-action="retry-load"]');
      if (!retryBtn) return;
      const target = retryBtn.dataset.retryTarget;
      if (target === 'files') loadFiles(currentPath);
      else if (target === 'repos') loadRepos();
      else if (target === 'tokens' && typeof loadTokens === 'function') loadTokens();
      else if (target === 'audit') loadAuditLogs();
    });
  }

  // Folder search input, clear button, and repository selector
  const fileSearchEl = document.getElementById('file-search');
  if (fileSearchEl) {
    fileSearchEl.addEventListener('input', e => {
      if (typeof filterFiles === 'function') {
        filterFiles(e.target.value);
      }
    });
  }

  const clearSearchBtn = document.getElementById('btn-clear-search');
  if (clearSearchBtn) {
    clearSearchBtn.addEventListener('click', () => {
      if (typeof clearSearchFilter === 'function') {
        clearSearchFilter({ focus: true });
      }
    });
  }

  const repoSelectorEl = document.getElementById('repo-selector');
  if (repoSelectorEl) {
    repoSelectorEl.addEventListener('change', e => {
      if (typeof switchRepository === 'function') {
        switchRepository(e.target.value);
      }
    });
  }

  const lightboxEl = document.getElementById('lightbox');
  if (lightboxEl) {
    lightboxEl.addEventListener('click', e => {
      const useSignedBtn = closestActionTarget(e.target, '[data-action="use-signed-links"]');
      if (useSignedBtn && typeof useSignedLinksInLightbox === 'function') {
        useSignedLinksInLightbox(useSignedBtn);
      }
    });
  }

  const dedupeNoticeEl = document.getElementById('dedupe-notice');
  if (dedupeNoticeEl) {
    dedupeNoticeEl.addEventListener('click', e => {
      const el = closestActionTarget(e.target, '[data-action]');
      if (!el) return;
      const action = el.dataset.action;
      if (action === 'dedupe-dismiss') {
        hideDedupeNotice();
      } else if (action === 'dedupe-copy') {
        const copyPath = el.dataset.path || '';
        if (copyPath && typeof copyLink === 'function') copyLink(copyPath);
      } else if (action === 'dedupe-open') {
        const targetPath = el.dataset.path || '';
        const targetRepo = el.dataset.repoId || '';
        const slashIdx = targetPath.lastIndexOf('/');
        const folderPath = slashIdx === -1 ? '' : targetPath.slice(0, slashIdx);
        const repoChanged = Boolean(targetRepo && targetRepo !== (selectedRepoId || currentWriteRepoId));
        if (repoChanged) {
          selectedRepoId = (currentWriteRepoId && targetRepo === currentWriteRepoId) ? '' : targetRepo;
          const sel = document.getElementById('repo-selector');
          if (sel) sel.value = targetRepo;
        }
        hideDedupeNotice();
        loadFiles(folderPath, { repoChanged });
      }
    });
  }

  function hideDedupeNotice() {
    const notice = document.getElementById('dedupe-notice');
    if (notice) {
      notice.hidden = true;
      notice.innerHTML = '';
    }
  }

  function renderDedupeNotice(items) {
    const notice = document.getElementById('dedupe-notice');
    if (!notice || !Array.isArray(items) || items.length === 0) return;
    const first = items[0];
    const safePath = eAttr(first.path || '');
    const safeRepo = eAttr(first.repoId || '');
    const countText = items.length === 1
      ? ('Duplicate content detected — reused existing file <code>' + eHtml(first.path || '') + '</code>' + (first.repoId ? (' in repository <strong>' + eHtml(first.repoId) + '</strong>') : '') + '.')
      : (items.length + ' files matched existing content and were deduplicated (e.g. <code>' + eHtml(first.path || '') + '</code>).');

    notice.innerHTML =
      '<div>' + countText + '</div>' +
      '<div class="dedupe-notice-actions">' +
      '<button type="button" class="btn btn-mini btn-secondary" data-action="dedupe-copy" data-path="' + safePath + '">Copy link</button>' +
      '<button type="button" class="btn btn-mini" data-action="dedupe-open" data-path="' + safePath + '" data-repo-id="' + safeRepo + '">Open folder</button>' +
      '<button type="button" class="btn btn-mini" data-action="dedupe-dismiss" aria-label="Dismiss notice">Dismiss</button>' +
      '</div>';
    notice.hidden = false;
  }

  // Delegated listeners for dynamic Admin UI containers
  const breadcrumbsEl = document.getElementById('breadcrumbs');
  if (breadcrumbsEl) {
    breadcrumbsEl.addEventListener('click', e => {
      const el = closestActionTarget(e.target, '[data-action="load-files"]');
      if (el) loadFiles(el.dataset.path || '');
    });
  }

  const sidebarTreeEl = document.getElementById('file-tree-sidebar');
  if (sidebarTreeEl) {
    sidebarTreeEl.addEventListener('click', e => {
      const el = closestActionTarget(e.target, '[data-action="load-files"]');
      if (el) loadFiles(el.dataset.path || '');
    });
  }

  const fileContainerEl = document.getElementById('file-container');
  if (fileContainerEl) {
    fileContainerEl.addEventListener('change', e => {
      const selectAllCb = closestActionTarget(e.target, 'input[data-action="toggle-select-all"]');
      if (selectAllCb) {
        if (selectAllCb.checked) selectAll();
        else selectNone();
        return;
      }
      const cb = closestActionTarget(e.target, 'input.file-checkbox[data-action="toggle-selection"]');
      if (cb) toggleSelection(cb.dataset.path || '');
    });
    fileContainerEl.addEventListener('click', e => {
      const el = closestActionTarget(e.target, '[data-action]');
      if (!el) return;
      const action = el.dataset.action;
      if (action === 'load-files') loadFiles(el.dataset.path || '');
      else if (action === 'open-lightbox') openLightbox(el.dataset.path || '', el.dataset.url || '');
      else if (action === 'copy-link') copyLink(el.dataset.path || '');
      else if (action === 'share-file') showShareModal(el.dataset.path || '');
      else if (action === 'delete-item') deleteItem(el.dataset.path || '', el.dataset.type || 'file');
      else if (action === 'trigger-upload') {
        if (fi) fi.click();
      }
      else if (action === 'clear-search') {
        if (typeof clearSearchFilter === 'function') {
          clearSearchFilter({ focus: true });
        }
      }
    });
  }

  const repoListEl = document.getElementById('repo-settings-list');
  if (repoListEl) {
    repoListEl.addEventListener('click', e => {
      const el = closestActionTarget(e.target, '[data-action]');
      if (!el) return;
      const action = el.dataset.action;
      const repoId = el.dataset.repoId || '';
      if (action === 'sync-repo') syncRepo(repoId);
      else if (action === 'set-write-repo') setWriteRepo(repoId);
      else if (action === 'edit-repo') showEditRepoModal(repoId);
      else if (action === 'delete-repo') deleteRepo(repoId);
    });
  }

  const tokenListEl = document.getElementById('token-list');
  if (tokenListEl) {
    tokenListEl.addEventListener('click', e => {
      const el = closestActionTarget(e.target, '[data-action="delete-token"]');
      if (el) deleteToken(el.dataset.tokenId || '');
    });
  }

  const resizeBuilderEl = document.getElementById('lightbox-resize-builder');
  if (resizeBuilderEl) {
    resizeBuilderEl.addEventListener('click', e => {
      const presetBtn = closestActionTarget(e.target, '[data-resize-preset]');
      if (presetBtn) {
        if (typeof applyLightboxWidthPreset === 'function') {
          applyLightboxWidthPreset(presetBtn.dataset.resizePreset || '');
        }
        return;
      }
      const resetBtn = closestActionTarget(e.target, '#btn-resize-reset');
      if (resetBtn && typeof resetLightboxResizeControls === 'function') {
        resetLightboxResizeControls();
      }
    });
    const onResizeInput = () => {
      if (typeof updateLightboxCopyFields === 'function') updateLightboxCopyFields();
    };
    resizeBuilderEl.addEventListener('input', onResizeInput);
    resizeBuilderEl.addEventListener('change', onResizeInput);
  }

  const MAX_UPLOAD_SIZE = 25 * 1024 * 1024;
  const ALLOWED_UPLOAD_EXTENSIONS = new Set([
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'bmp', 'ico', 'tiff'
  ]);
  const COMPRESSIBLE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'bmp', 'webp']);
  const MAX_WEBP_PIXELS = 8000000;
  const MAX_WEBP_SIDE = 8000;
  const WEBP_QUALITY = 0.85;

  function updateUploadOptimizeButton() {
    const btn = document.getElementById('toggle-optimize-btn');
    if (!btn) return;
    btn.setAttribute('aria-pressed', String(Boolean(uploadOptimize)));
    btn.classList.toggle('is-active', Boolean(uploadOptimize));
  }

  function toggleUploadOptimize() {
    uploadOptimize = !uploadOptimize;
    try {
      localStorage.setItem('gateway_upload_optimize', String(uploadOptimize));
    } catch (e) {}
    updateUploadOptimizeButton();
    announceStatus(
      uploadOptimize ? 'WebP upload optimization enabled' : 'WebP upload optimization disabled',
      { politeness: 'polite', dedupeKey: 'upload-optimize' }
    );
  }

  function getFileExtension(filename) {
    const clean = String(filename || '').trim();
    const dot = clean.lastIndexOf('.');
    if (dot <= 0 || dot === clean.length - 1) return '';
    return clean.slice(dot + 1).toLowerCase();
  }

  function replaceExtensionWithWebp(filename) {
    const clean = String(filename || 'image').trim() || 'image';
    const dot = clean.lastIndexOf('.');
    if (dot <= 0) return clean + '.webp';
    return clean.slice(0, dot) + '.webp';
  }

  function computeTargetDimensions(width, height, maxPixels = MAX_WEBP_PIXELS, maxSide = MAX_WEBP_SIDE) {
    const w = Number(width);
    const h = Number(height);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
      return { width: 0, height: 0, resized: false };
    }
    let scale = 1;
    if (w > maxSide) scale = Math.min(scale, maxSide / w);
    if (h > maxSide) scale = Math.min(scale, maxSide / h);
    if (w * h > maxPixels) scale = Math.min(scale, Math.sqrt(maxPixels / (w * h)));
    if (scale >= 1) {
      return { width: Math.round(w), height: Math.round(h), resized: false };
    }
    const targetW = Math.max(1, Math.floor(w * scale));
    const targetH = Math.max(1, Math.floor(h * scale));
    return { width: targetW, height: targetH, resized: true };
  }

  function validateUploadFile(file, optimizeEnabled) {
    const name = (file && file.name) || 'file';
    const ext = getFileExtension(name);
    if (!ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
      return {
        ok: false,
        reason: 'Unsupported file type' + (ext ? ' (.' + ext + ')' : '')
      };
    }
    const size = Number(file && file.size);
    if (Number.isFinite(size) && size > MAX_UPLOAD_SIZE) {
      const canTryCompress = Boolean(optimizeEnabled) && COMPRESSIBLE_EXTENSIONS.has(ext);
      if (!canTryCompress) {
        return {
          ok: false,
          reason: 'Exceeds 25MB limit (' + formatBytes(size) + ')'
        };
      }
    }
    return { ok: true, ext };
  }

  async function encodeCanvasToWebpBlob(bitmap, targetW, targetH, quality) {
    if (typeof OffscreenCanvas === 'function') {
      const canvas = new OffscreenCanvas(targetW, targetH);
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, targetW, targetH);
      if (typeof canvas.convertToBlob === 'function') {
        return await canvas.convertToBlob({ type: 'image/webp', quality });
      }
    }
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, targetW, targetH);
      return await new Promise((resolve) => {
        if (typeof canvas.toBlob === 'function') {
          canvas.toBlob((blob) => resolve(blob), 'image/webp', quality);
        } else {
          resolve(null);
        }
      });
    }
    return null;
  }

  async function optimizeImageFile(file) {
    if (!uploadOptimize || !file) {
      return { file, savedBytes: 0, compressed: false };
    }
    const ext = getFileExtension(file.name);
    if (!COMPRESSIBLE_EXTENSIONS.has(ext)) {
      return { file, savedBytes: 0, compressed: false };
    }
    if (typeof createImageBitmap !== 'function') {
      return { file, savedBytes: 0, compressed: false };
    }

    let bitmap = null;
    try {
      bitmap = await createImageBitmap(file);
      const dims = computeTargetDimensions(bitmap.width, bitmap.height);
      if (!dims.width || !dims.height) {
        return { file, savedBytes: 0, compressed: false };
      }
      const blob = await encodeCanvasToWebpBlob(bitmap, dims.width, dims.height, WEBP_QUALITY);
      if (!blob || blob.type !== 'image/webp' || blob.size <= 0 || blob.size >= file.size) {
        return { file, savedBytes: 0, compressed: false };
      }
      const newName = replaceExtensionWithWebp(file.name);
      const optimizedFile = new File([blob], newName, {
        type: 'image/webp',
        lastModified: file.lastModified || Date.now()
      });
      return {
        file: optimizedFile,
        savedBytes: file.size - optimizedFile.size,
        compressed: true
      };
    } catch (e) {
      return { file, savedBytes: 0, compressed: false };
    } finally {
      if (bitmap && typeof bitmap.close === 'function') {
        try { bitmap.close(); } catch (e) {}
      }
    }
  }

  document.addEventListener('paste', async e => {
    if (!canAcceptFileUpload()) return;
    const clipboardData = e.clipboardData || (e.originalEvent && e.originalEvent.clipboardData);
    const items = clipboardData && clipboardData.items ? clipboardData.items : [];
    const files = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      await handleUpload(files);
    }
  });

  async function handleUpload(files) {
    const inputFiles = Array.from(files || []).filter(Boolean);
    if (!inputFiles.length) return;

    const failedUploads = [];
    const validFiles = [];
    for (const f of inputFiles) {
      const check = validateUploadFile(f, uploadOptimize);
      if (!check.ok) {
        failedUploads.push(f.name + ' (' + check.reason + ')');
      } else {
        validFiles.push(f);
      }
    }

    if (validFiles.length === 0) {
      if (fi) fi.value = '';
      const noun = failedUploads.length === 1 ? 'file rejected' : 'files rejected';
      showToast(\`Upload blocked: \${failedUploads.length} \${noun}: \${failedUploads.join(', ')}\`, 'error');
      return;
    }

    showLoader(uploadOptimize ? 'Optimizing images (WebP)...' : 'Uploading...');
    showProgress(true);
    let uploadedCount = 0;
    let newOrCurrentFolderCount = 0;
    let totalSavedBytes = 0;
    const deduplicatedItems = [];
    let abortedBySession = false;
    const loaderStatusEl = document.getElementById('loader-status');

    for (let i = 0; i < validFiles.length; i++) {
      const origFile = validFiles[i];
      let uploadFile = origFile;
      let savedBytes = 0;

      if (uploadOptimize && COMPRESSIBLE_EXTENSIONS.has(getFileExtension(origFile.name))) {
        if (loaderStatusEl) loaderStatusEl.textContent = \`Optimizing \${i + 1}/\${validFiles.length}: \${origFile.name}...\`;
        updateProgress((i / validFiles.length) * 100, \`Optimizing \${i + 1}/\${validFiles.length}: \${origFile.name}\`);
        const opt = await optimizeImageFile(origFile);
        uploadFile = opt.file;
        savedBytes = opt.savedBytes;
      }

      if (uploadFile.size > MAX_UPLOAD_SIZE) {
        failedUploads.push(uploadFile.name + ' (Exceeds 25MB limit after optimization: ' + formatBytes(uploadFile.size) + ')');
        continue;
      }

      if (loaderStatusEl) loaderStatusEl.textContent = 'Uploading...';
      updateProgress((i / validFiles.length) * 100, \`Uploading \${i + 1}/\${validFiles.length}: \${uploadFile.name}\`);

      const fd = new FormData();
      fd.append('file', uploadFile);
      fd.append('targetDir', currentPath);

      try {
        const uploadData = await new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', '/admin/api/upload');
          xhr.upload.onprogress = (e) => {
            if (e.lengthComputable) {
              const filePercent = (e.loaded / e.total) * 100;
              const overallPercent = ((i + (e.loaded / e.total)) / validFiles.length) * 100;
              updateProgress(overallPercent, \`Uploading \${i + 1}/\${validFiles.length}: \${uploadFile.name} (\${Math.round(filePercent)}%)\`);
            }
          };
          xhr.onload = () => {
            const contentType = (xhr.getResponseHeader && xhr.getResponseHeader('content-type')) || '';
            const bodyText = xhr.responseText || '';
            if (typeof classifySessionExpiry === 'function' && classifySessionExpiry({
              status: xhr.status,
              contentType,
              responseURL: xhr.responseURL || '',
              rawText: bodyText,
            })) {
              const err = new Error('Your admin session has expired. Reload to sign in again.');
              err.isSessionExpired = true;
              return reject(err);
            }
            if (xhr.status >= 200 && xhr.status < 300) {
              if (!contentType.toLowerCase().includes('application/json')) {
                return reject(new Error('Unexpected non-JSON upload response'));
              }
              try {
                const parsed = JSON.parse(bodyText);
                if (!parsed || typeof parsed !== 'object' || !parsed.path || !parsed.url || (!parsed.repo && !parsed.repoId)) {
                  return reject(new Error('Invalid upload response payload'));
                }
                return resolve(parsed);
              } catch (parseErr) {
                return reject(new Error('Invalid JSON in upload response'));
              }
            }
            let msg = 'HTTP ' + xhr.status;
            try {
              const d = JSON.parse(bodyText);
              if (d && (d.error || d.message)) msg = d.error || d.message;
            } catch (e) {
              if (contentType.toLowerCase().includes('text/html') || /^\\s*<!doctype\\s+html|^\\s*<html/i.test(bodyText)) {
                msg = 'HTTP ' + xhr.status + ' (unexpected HTML response)';
              }
            }
            reject(new Error(msg));
          };
          xhr.onerror = () => reject(new Error('Network error'));
          xhr.send(fd);
        });
        uploadedCount++;
        totalSavedBytes += savedBytes;
        if (uploadData.deduplicated) {
          deduplicatedItems.push({
            path: uploadData.path,
            url: uploadData.url,
            repoId: uploadData.repoId || uploadData.repo || '',
          });
          const slashIdx = String(uploadData.path || '').lastIndexOf('/');
          const reusedDir = slashIdx === -1 ? '' : uploadData.path.slice(0, slashIdx);
          if (reusedDir === currentPath) {
            newOrCurrentFolderCount++;
          }
        } else {
          newOrCurrentFolderCount++;
        }
      } catch (e) {
        if (e && e.isSessionExpired) {
          abortedBySession = true;
          if (typeof showSessionExpiredBanner === 'function') {
            showSessionExpiredBanner(e.message);
          }
          break;
        }
        console.error('Upload failed for', uploadFile.name, e);
        failedUploads.push(uploadFile.name + ' (' + e.message + ')');
      }
    }

    if (fi) fi.value = '';
    showProgress(false);
    hideLoader();

    if (abortedBySession) return;

    if (deduplicatedItems.length > 0) {
      renderDedupeNotice(deduplicatedItems);
    }

    const savedSuffix = totalSavedBytes > 0 ? \` (saved \${formatBytes(totalSavedBytes)} via WebP)\` : '';
    const dedupeCount = deduplicatedItems.length;
    const newCount = uploadedCount - dedupeCount;
    if (failedUploads.length > 0) {
      const noun = failedUploads.length === 1 ? 'failure' : 'failures';
      const uploadedPart = uploadedCount > 0 ? \`Uploaded \${uploadedCount} \${uploadedCount === 1 ? 'file' : 'files'}\${savedSuffix}; \` : '';
      showToast(\`\${uploadedPart}\${failedUploads.length}/\${inputFiles.length} \${noun}: \${failedUploads.join(', ')}\`, 'error');
    } else if (dedupeCount > 0 && newCount === 0) {
      showToast(
        dedupeCount === 1
          ? \`Reused existing file: \${deduplicatedItems[0].path}\`
          : \`Reused \${dedupeCount} existing files (deduplicated)\`,
        'warning'
      );
    } else if (dedupeCount > 0) {
      showToast(\`Uploaded \${newCount} new, reused \${dedupeCount} existing\${savedSuffix}\`, 'success');
    } else {
      showToast(\`Uploaded \${uploadedCount} \${uploadedCount === 1 ? 'file' : 'files'}\${savedSuffix}\`, 'success');
    }

    if (newOrCurrentFolderCount > 0) {
      loadFiles(currentPath);
      if (typeof loadStats === 'function') loadStats();
    } else if (uploadedCount > 0 && typeof loadStats === 'function') {
      loadStats();
    }
  }

  // Drag and drop support
  const dropzone = document.getElementById('dropzone');
  if (dropzone) {
    let dragDepth = 0;
    const hasFiles = e => Boolean(e.dataTransfer && e.dataTransfer.types && Array.from(e.dataTransfer.types).includes('Files'));
    document.addEventListener('dragenter', e => {
      if (!canAcceptFileUpload()) {
        dragDepth = 0;
        dropzone.style.display = 'none';
        return;
      }
      e.preventDefault();
      if (hasFiles(e)) {
        dragDepth++;
        dropzone.style.display = 'flex';
      }
    });
    document.addEventListener('dragover', e => {
      if (!canAcceptFileUpload()) {
        dragDepth = 0;
        dropzone.style.display = 'none';
        return;
      }
      e.preventDefault();
      if (hasFiles(e)) {
        dropzone.style.display = 'flex';
      }
    });
    document.addEventListener('dragleave', e => {
      e.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        dropzone.style.display = 'none';
      }
    });
    document.addEventListener('dragend', () => {
      dragDepth = 0;
      dropzone.style.display = 'none';
    });
    document.addEventListener('drop', e => {
      dragDepth = 0;
      dropzone.style.display = 'none';
      if (!canAcceptFileUpload()) return;
      e.preventDefault();
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        handleUpload(Array.from(e.dataTransfer.files));
      }
    });
  }

  if (fi) {
    fi.addEventListener('change', () => handleUpload(Array.from(fi.files)));
  }

  // Initial call
  init();
`;
