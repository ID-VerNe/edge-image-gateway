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

  // Delegated retry handler across admin views
  const adminMainEl = document.getElementById('admin-main');
  if (adminMainEl) {
    adminMainEl.addEventListener('click', e => {
      const retryBtn = closestActionTarget(e.target, '[data-action="retry-load"]');
      if (!retryBtn) return;
      const target = retryBtn.dataset.retryTarget;
      if (target === 'files') loadFiles(currentPath);
      else if (target === 'repos') loadRepos();
      else if (target === 'tokens' && typeof loadTokens === 'function') loadTokens();
      else if (target === 'audit') loadAuditLogs();
    });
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
        const searchInput = document.getElementById('file-search');
        if (searchInput) {
          searchInput.value = '';
          searchInput.focus();
        }
        renderFileList(allFiles);
        announceStatus('Search cleared', { politeness: 'polite', dedupeKey: 'filter' });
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

  document.addEventListener('paste', async e => {
    if (!canAcceptFileUpload()) return;
    const clipboardData = e.clipboardData || (e.originalEvent && e.originalEvent.clipboardData);
    const items = clipboardData && clipboardData.items ? clipboardData.items : [];
    const files = [];
    for (const item of items) {
      if (item.kind === 'file') {
        files.push(item.getAsFile());
      }
    }
    if (files.length > 0) {
      await handleUpload(files);
    }
  });

  async function handleUpload(files) {
    if (!files.length) return;

    showLoader('Uploading...');
    showProgress(true);
    const failedUploads = [];

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      updateProgress((i / files.length) * 100, \`Uploading \${i + 1}/\${files.length}: \${f.name}\`);

      const fd = new FormData();
      fd.append('file', f);
      fd.append('targetDir', currentPath);

      try {
        await new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', '/admin/api/upload');
          xhr.upload.onprogress = (e) => {
            if (e.lengthComputable) {
              const filePercent = (e.loaded / e.total) * 100;
              const overallPercent = ((i + (e.loaded / e.total)) / files.length) * 100;
              updateProgress(overallPercent, \`Uploading \${i + 1}/\${files.length}: \${f.name} (\${Math.round(filePercent)}%)\`);
            }
          };
          xhr.onload = () => {
            if (xhr.status < 400) return resolve();
            let msg = 'HTTP ' + xhr.status;
            try {
              const d = JSON.parse(xhr.responseText);
              if (d.error) msg = d.error;
            } catch (e) {}
            reject(new Error(msg));
          };
          xhr.onerror = () => reject(new Error('Network error'));
          xhr.send(fd);
        });
      } catch (e) {
        console.error('Upload failed for', f.name, e);
        failedUploads.push(f.name + ' (' + e.message + ')');
      }
    }

    fi.value = '';
    showProgress(false);
    hideLoader();

    if (failedUploads.length > 0) {
      const noun = failedUploads.length === 1 ? 'failure' : 'failures';
      showToast(\`Upload finished with \${failedUploads.length}/\${files.length} \${noun}: \${failedUploads.join(', ')}\`, 'error');
    } else {
      showToast(\`Uploaded \${files.length} \${files.length === 1 ? 'file' : 'files'}\`, 'success');
    }

    loadFiles(currentPath);
    if (typeof loadStats === 'function') loadStats();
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
