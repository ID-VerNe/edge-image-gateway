export const NAVIGATION = `
  let allFiles = [];
  let selectedRepoId = '';
  let currentWriteRepoId = '';
  let currentRepoMeta = null;
  let canSignAssets = false;
  let isApplyingHash = false;
  let filterAnnounceTimer = null;
  let filterDebounceTimer = null;

  function parseHashRoute(rawHash) {
    const h = String(rawHash || '').replace(/^#/, '');
    const qIdx = h.indexOf('?');
    const pathPart = qIdx === -1 ? h : h.slice(0, qIdx);
    const queryPart = qIdx === -1 ? '' : h.slice(qIdx + 1);
    const params = new URLSearchParams(queryPart);
    const repo = params.get('repo') || '';

    if (pathPart.startsWith('view=')) {
      const view = pathPart.slice(5);
      if (['repos', 'tokens', 'audit', 'files'].includes(view)) {
        return { view, path: '', repo };
      }
    }
    if (pathPart.startsWith('files/')) {
      return { view: 'files', path: safeDecode(pathPart.slice(6)), repo };
    }
    if (pathPart === 'files' || pathPart === '') {
      return { view: 'files', path: '', repo };
    }
    // Backward compatibility with legacy #<folder/path> hashes
    return { view: 'files', path: safeDecode(pathPart), repo };
  }

  function buildFilesHash(path, repoId) {
    const base = path ? ('files/' + path) : (repoId ? 'files' : '');
    if (repoId) {
      return base + '?repo=' + encodeURIComponent(repoId);
    }
    return base;
  }

  function syncUrlHash(targetHash) {
    const normalized = targetHash ? ('#' + targetHash.replace(/^#/, '')) : '';
    if (window.location.hash === normalized) return;
    isApplyingHash = true;
    window.location.hash = normalized;
    setTimeout(() => { isApplyingHash = false; }, 0);
  }

  async function applyRouteFromHash(options = {}) {
    const route = parseHashRoute(window.location.hash);
    if (route.view === 'files') {
      const nextRepo = route.repo || '';
      const repoChanged = nextRepo !== selectedRepoId;
      selectedRepoId = nextRepo;
      const selector = document.getElementById('repo-selector');
      if (selector && selectedRepoId) {
        selector.value = selectedRepoId;
      }
      await loadFiles(route.path, { fromHash: true, repoChanged });
    } else {
      switchView(route.view, { fromHash: true, skipRepoFetch: Boolean(options.initial) });
    }
  }

  function renderStatsFromRepos(repoList) {
    const list = Array.isArray(repoList) ? repoList : [];
    let totalSizeBytes = 0;
    let totalFiles = 0;
    list.forEach(r => {
      totalSizeBytes += (r && r.sizeBytes) || 0;
      totalFiles += (r && r.fileCount) || 0;
    });
    const elRepos = document.getElementById('stat-repos');
    const elFiles = document.getElementById('stat-files');
    const elSize = document.getElementById('stat-size');
    if (elRepos) elRepos.textContent = list.length;
    if (elFiles) elFiles.textContent = totalFiles;
    if (elSize) elSize.textContent = formatBytes(totalSizeBytes);
  }

  function setStatsError() {
    const elRepos = document.getElementById('stat-repos');
    const elFiles = document.getElementById('stat-files');
    const elSize = document.getElementById('stat-size');
    if (elRepos) elRepos.textContent = 'Err';
    if (elFiles) elFiles.textContent = 'Err';
    if (elSize) elSize.textContent = 'Err';
  }

  async function init() {
    if (typeof updateViewToggleButton === 'function') {
      updateViewToggleButton();
    }
    if (typeof updateUploadOptimizeButton === 'function') {
      updateUploadOptimizeButton();
    }
    if (typeof initStickyToolbarObserver === 'function') {
      initStickyToolbarObserver();
    }
    window.addEventListener('hashchange', () => {
      if (isApplyingHash) return;
      applyRouteFromHash();
    });
    await Promise.all([applyRouteFromHash({ initial: true }), loadRepos()]);
  }

  async function loadStats() {
    try {
      const data = await apiFetch('/admin/api/stats');
      const elRepos = document.getElementById('stat-repos');
      const elFiles = document.getElementById('stat-files');
      const elSize = document.getElementById('stat-size');
      if (elRepos) elRepos.textContent = data.repoCount;
      if (elFiles) elFiles.textContent = data.totalFiles;
      if (elSize) elSize.textContent = formatBytes(data.totalSizeBytes);
    } catch (e) {
      setStatsError();
    }
  }

  let loadFilesRequestId = 0;
  let loadFilesAbortController = null;

  function formatRepoStatusLabel(repo, writeRepoId) {
    if (!repo) return '';
    if (repo.id === writeRepoId) return 'Active write';
    const raw = String(repo.status || 'active').toLowerCase();
    if (raw === 'readonly') return 'Read-only';
    return raw.charAt(0).toUpperCase() + raw.slice(1);
  }

  function renderRepoSelector(repoList, writeRepoId) {
    const wrap = document.getElementById('repo-selector-wrap');
    const select = document.getElementById('repo-selector');
    if (!wrap || !select) return;
    const list = Array.isArray(repoList) ? repoList : [];
    if (list.length <= 1) {
      wrap.hidden = true;
      select.innerHTML = '';
      return;
    }
    const activeVal = selectedRepoId || writeRepoId || (list[0] && list[0].id) || '';
    select.innerHTML = list.map(r => {
      const label = r.id + ' (' + formatRepoStatusLabel(r, writeRepoId) + ')';
      const selectedAttr = r.id === activeVal ? ' selected' : '';
      return '<option value="' + eAttr(r.id) + '"' + selectedAttr + '>' + eHtml(label) + '</option>';
    }).join('');
    wrap.hidden = false;
  }

  function updateRepoReadonlyBanner() {
    const banner = document.getElementById('repo-readonly-banner');
    if (!banner) return;
    const meta = currentRepoMeta;
    const effectiveRepoId = (meta && meta.repoId) || selectedRepoId || currentWriteRepoId;
    const isWriteTarget = meta ? Boolean(meta.isWriteTarget) : (!selectedRepoId || selectedRepoId === currentWriteRepoId);
    if (!effectiveRepoId || isWriteTarget) {
      banner.hidden = true;
      banner.textContent = '';
      return;
    }
    const statusLabel = meta && meta.repoStatus ? String(meta.repoStatus) : 'read-only';
    const writeTargetHint = currentWriteRepoId
      ? (' New uploads go to active repository "' + currentWriteRepoId + '".')
      : ' New uploads go to the active write repository.';
    banner.textContent = 'Viewing repository "' + effectiveRepoId + '" (' + statusLabel + ').' + writeTargetHint;
    banner.hidden = false;
  }

  async function switchRepository(repoId) {
    const nextId = String(repoId || '').trim();
    const targetRepo = (currentWriteRepoId && nextId === currentWriteRepoId) ? '' : nextId;
    if (targetRepo === selectedRepoId) return;
    selectedRepoId = targetRepo;
    await loadFiles('', { repoChanged: true });
    announceStatus(
      'Switched to repository ' + (nextId || currentWriteRepoId || 'default'),
      { politeness: 'polite', dedupeKey: 'repo-switch' }
    );
  }

  async function loadRepos(data = null) {
    const list = document.getElementById('repo-settings-list');
    const focusCtx = typeof captureFocusContext === 'function'
      ? captureFocusContext(list, '.stat-card')
      : null;
    try {
      if (!data) {
        data = await apiFetch('/admin/api/repos');
      }

      repos = data.repos || [];
      renderStatsFromRepos(repos);
      const currentWriteId = data.currentWriteId || '';
      currentWriteRepoId = currentWriteId;
      renderRepoSelector(repos, currentWriteId);
      updateRepoReadonlyBanner();

      if (!list) return;
      if (!repos.length) {
        list.innerHTML = '<div class="empty-state">No repositories configured.</div>';
        if (focusCtx && typeof focusNextLogicalTarget === 'function') {
          focusNextLogicalTarget(list, focusCtx, { itemSelector: '.stat-card', fallbackSelector: '#repos-view-heading' });
        }
        return;
      }

      list.innerHTML = repos.map(repo => {
        const isCurrentWrite = repo.id === currentWriteId;
        const isFallback = repo.id === 'fallback';
        const usagePercent = Math.min(100, (repo.sizeBytes / (repo.capacityLimitBytes || 1)) * 100);
        const progressColor = usagePercent > 90 ? 'var(--danger)' : (usagePercent > 70 ? 'var(--warning)' : 'var(--success)');
        const progressTextClass = usagePercent > 90 ? 'text-danger' : (usagePercent > 70 ? 'text-warning' : 'text-success');
        const safeRepoId = eAttr(repo.id);

        return \`
          <div class="stat-card" style="position:relative; \${isCurrentWrite ? 'border-color: var(--primary);' : ''}">
            \${isCurrentWrite ? '<div style="position:absolute; top:0; right:1.5rem; background:var(--primary); color:var(--primary-on-fill); font-size:0.65rem; padding:2px 8px; border-radius:0 0 6px 6px; font-weight:700; text-transform:uppercase;">Active Write Target</div>' : ''}
            <div style="display:flex; justify-content:space-between; align-items:start; gap:0.75rem; flex-wrap:wrap; margin-bottom:1.25rem;">
              <div>
                <div style="font-size:1.125rem; font-weight:700; letter-spacing:-0.01em; margin-bottom:0.25rem;">\${eHtml(repo.id)}</div>
                <div class="text-muted" style="font-size:0.8125rem;">\${eHtml(repo.owner)}/\${eHtml(repo.name)} • \${eHtml(repo.branch)}</div>
              </div>
              <div style="display:flex; gap:0.5rem; flex-wrap:wrap;">
                \${renderActionButton('Sync', 'Sync repository ' + repo.id, 'btn btn-mini', 'data-action="sync-repo" data-repo-id="' + safeRepoId + '"')}
                \${!isCurrentWrite ? (repo.status === 'active'
                  ? renderActionButton('Set Active', 'Set Active write target to ' + repo.id, 'btn btn-mini', 'data-action="set-write-repo" data-repo-id="' + safeRepoId + '"')
                  : \`<button type="button" class="btn btn-mini" disabled title="Only active repositories can be set as the write target" aria-label="Set Active write target to \${safeRepoId} (unavailable: only active repositories can be set as the write target)">Set Active</button>\`) : ''}
                \${!isFallback ? \`
                  \${renderActionButton('Edit', 'Edit repository ' + repo.id, 'btn btn-mini', 'data-action="edit-repo" data-repo-id="' + safeRepoId + '"')}
                  \${renderActionButton('Delete', 'Delete repository ' + repo.id, 'btn btn-mini btn-danger', 'data-action="delete-repo" data-repo-id="' + safeRepoId + '"')}
                \` : ''}
              </div>
            </div>

            <div style="display:flex; justify-content:space-between; font-size:0.75rem; margin-bottom:0.5rem; font-weight:600;">
              <span class="text-muted">Usage: \${formatBytes(repo.sizeBytes)} / \${formatBytes(repo.capacityLimitBytes)}</span>
              <span class="\${progressTextClass}">\${usagePercent.toFixed(1)}%</span>
            </div>
            <div class="progress-bg">
              <div class="progress-fill" style="width:\${usagePercent}%; background:\${progressColor}"></div>
            </div>

            <div class="text-muted" style="margin-top:1rem; display:flex; align-items:center; gap:0.5rem; font-size:0.75rem; font-weight:600;">
              <span aria-hidden="true" style="display:inline-block; width:8px; height:8px; border-radius:50%; background:\${repo.status === 'active' ? 'var(--success)' : 'var(--danger)'};"></span>
              \${eHtml(String(repo.status || 'active').toUpperCase())}
            </div>
          </div>
        \`;
      }).join('');
      if (focusCtx && typeof focusNextLogicalTarget === 'function') {
        focusNextLogicalTarget(list, focusCtx, { itemSelector: '.stat-card', fallbackSelector: '#repos-view-heading' });
      }
    } catch (e) {
      setStatsError();
      renderErrorState(list, 'Failed to load repositories: ' + ((e && e.message) || 'Unknown error'), 'repos', {
        isSessionExpired: Boolean(e && e.isSessionExpired),
      });
    }
  }

  function cancelFilterDebounce() {
    if (filterDebounceTimer) {
      clearTimeout(filterDebounceTimer);
      filterDebounceTimer = null;
    }
    if (filterAnnounceTimer) {
      clearTimeout(filterAnnounceTimer);
      filterAnnounceTimer = null;
    }
  }

  function syncClearSearchButton(value) {
    const clearBtn = document.getElementById('btn-clear-search');
    if (clearBtn) {
      clearBtn.hidden = !String(value || '').length;
    }
  }

  function clearSearchFilter(options = {}) {
    cancelFilterDebounce();
    const searchInput = document.getElementById('file-search');
    if (searchInput) {
      searchInput.value = '';
      if (options.focus && typeof searchInput.focus === 'function') {
        searchInput.focus();
      }
    }
    syncClearSearchButton('');
    applyFileFilter('', { silent: true });
    if (!options.silent) {
      announceStatus('Search cleared', { politeness: 'polite', dedupeKey: 'filter' });
    }
  }

  async function loadFiles(path = '', options = {}) {
    path = safeDecode(path || '');
    const normalized = path.replace(/^\\/+|\\/+$/g, '');
    const pathChanged = normalized !== currentPath;
    const repoChanged = Boolean(options.repoChanged);
    currentPath = normalized;

    const container = document.getElementById('file-container');
    const sidebarTree = document.getElementById('file-tree-sidebar');
    const breadcrumbsEl = document.getElementById('breadcrumbs');
    const fileFocusCtx = typeof captureFocusContext === 'function'
      ? captureFocusContext(container, 'tbody tr, .grid-item')
      : null;
    const navFocusCtx = {
      hadFocus: Boolean(
        (fileFocusCtx && fileFocusCtx.hadFocus) ||
        (sidebarTree && document.activeElement && sidebarTree.contains(document.activeElement)) ||
        (breadcrumbsEl && document.activeElement && breadcrumbsEl.contains(document.activeElement))
      ),
      index: fileFocusCtx ? fileFocusCtx.index : -1,
    };

    cancelFilterDebounce();
    if (pathChanged || repoChanged) {
      const searchInput = document.getElementById('file-search');
      if (searchInput) searchInput.value = '';
      syncClearSearchButton('');
    }

    if (!options.fromHash) {
      syncUrlHash(buildFilesHash(currentPath, selectedRepoId));
    }

    if (!options.preserveSelection) {
      selectedFiles.clear();
      if (typeof updateBulkToolbar === 'function') updateBulkToolbar({ silent: true });
    }
    renderBreadcrumbs();
    switchView('files', { fromHash: true });

    const reqId = ++loadFilesRequestId;
    if (loadFilesAbortController) {
      loadFilesAbortController.abort();
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    loadFilesAbortController = controller;

    if (container) container.innerHTML = '<div class="empty-state">Loading storage...</div>';
    try {
      const fetchOpts = controller ? { signal: controller.signal } : {};
      const repoQuery = selectedRepoId ? ('&repoId=' + encodeURIComponent(selectedRepoId)) : '';
      const data = await apiFetch('/admin/api/files?prefix=' + encodeURIComponent(currentPath) + repoQuery, fetchOpts);
      if (reqId !== loadFilesRequestId) return;

      canSignAssets = Boolean(data.canSign);
      currentRepoMeta = {
        repoId: data.repoId || selectedRepoId || currentWriteRepoId || '',
        repoStatus: data.repoStatus || 'active',
        isWriteTarget: data.isWriteTarget !== false,
      };
      updateRepoReadonlyBanner();

      const prepared = (data.files || [])
        .filter(f => f && f.name !== '.keep')
        .map(f => Object.assign({}, f, { _lowerName: String(f.name || '').toLowerCase() }));
      prepared.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'dir' ? -1 : 1)));
      allFiles = prepared;

      renderFileList(allFiles, { preSorted: true });
      const searchInput = document.getElementById('file-search');
      const activeSearch = searchInput ? searchInput.value : '';
      if (!pathChanged && !repoChanged && activeSearch.trim()) {
        applyFileFilter(activeSearch, { silent: true });
      }
      renderSidebarTree(allFiles);
      if (typeof focusNextLogicalTarget === 'function' && navFocusCtx.hadFocus) {
        const targetCtx = (fileFocusCtx && fileFocusCtx.hadFocus && !pathChanged)
          ? fileFocusCtx
          : { hadFocus: true, index: 0 };
        focusNextLogicalTarget(container, targetCtx, {
          itemSelector: 'tbody tr, .grid-item',
          fallbackSelector: '#files-view-heading',
        });
      }
      if (!allFiles.length) {
        announceStatus('Directory is empty', { politeness: 'polite', dedupeKey: 'files-empty' });
      }
    } catch (e) {
      if ((e && e.name === 'AbortError') || reqId !== loadFilesRequestId) return;
      renderErrorState(container, 'Failed to load storage: ' + ((e && e.message) || 'Unknown error'), 'files', {
        isSessionExpired: Boolean(e && e.isSessionExpired),
      });
    }
  }

  function applyFileFilter(query, options = {}) {
    const rawQuery = String(query || '').trim();
    const q = rawQuery.toLowerCase();
    const nextVisible = [];
    const visiblePaths = new Set();
    const hasDomCache = typeof fileDomCache !== 'undefined' && fileDomCache && fileDomCache.size > 0;

    for (let i = 0; i < allFiles.length; i++) {
      const f = allFiles[i];
      if (!f || f.name === '.keep') continue;
      const lower = typeof f._lowerName === 'string' ? f._lowerName : String(f.name || '').toLowerCase();
      const matches = !q || lower.includes(q);
      if (hasDomCache) {
        const el = fileDomCache.get(f.path);
        if (el) el.hidden = !matches;
      }
      if (matches) {
        nextVisible.push(f);
        visiblePaths.add(f.path);
      }
    }

    visibleFiles = nextVisible;

    let selectionPruned = false;
    selectedFiles.forEach(p => {
      if (!visiblePaths.has(p)) {
        selectedFiles.delete(p);
        selectionPruned = true;
      }
    });

    const container = document.getElementById('file-container');
    if (container && hasDomCache) {
      const tableWrap = container.querySelector('.table-scroll');
      if (tableWrap) {
        tableWrap.hidden = Boolean(q && nextVisible.length === 0);
      }
      const emptyEl = document.getElementById('search-empty-state');
      if (emptyEl) {
        if (q && nextVisible.length === 0) {
          emptyEl.innerHTML = typeof renderSearchEmptyStateHtml === 'function'
            ? renderSearchEmptyStateHtml(rawQuery)
            : ('<div>No files match &ldquo;' + eHtml(rawQuery) + '&rdquo;.</div>');
          emptyEl.hidden = false;
        } else {
          emptyEl.hidden = true;
        }
      }
    }

    if (typeof syncSelectAllCheckbox === 'function') syncSelectAllCheckbox();
    if (selectionPruned && typeof updateBulkToolbar === 'function') {
      updateBulkToolbar({ silent: true });
    }

    if (!options.silent) {
      if (filterAnnounceTimer) clearTimeout(filterAnnounceTimer);
      filterAnnounceTimer = setTimeout(() => {
        if (q) {
          announceStatus(
            nextVisible.length === 0
              ? 'No files match ' + rawQuery
              : nextVisible.length + ' matching ' + (nextVisible.length === 1 ? 'item' : 'items'),
            { politeness: 'polite', dedupeKey: 'filter' }
          );
        }
      }, 300);
    }
  }

  function filterFiles(query, options = {}) {
    syncClearSearchButton(query);
    if (filterDebounceTimer) {
      clearTimeout(filterDebounceTimer);
      filterDebounceTimer = null;
    }
    if (options && options.immediate) {
      applyFileFilter(query, options);
      return;
    }
    filterDebounceTimer = setTimeout(() => {
      filterDebounceTimer = null;
      applyFileFilter(query, options);
    }, 150);
  }

  function renderSidebarTree(currentFiles) {
    const treeContainer = document.getElementById('file-tree-sidebar');
    if (!treeContainer) return;

    const folders = (currentFiles || []).filter(f => f.type === 'dir');
    const pathParts = currentPath ? currentPath.split('/') : [];
    const filesViewActive = !document.getElementById('main-files')?.hidden;

    let html = \`
      <button type="button" class="tree-item root \${filesViewActive && !currentPath ? 'active' : ''}" \${filesViewActive && !currentPath ? 'aria-current="page"' : ''} data-action="load-files" data-path="">
        \${renderIconSvg('home', 18)}
        <span>All Files</span>
      </button>
    \`;

    let build = '';
    pathParts.forEach((p, i) => {
      build += (i === 0 ? '' : '/') + p;
      const isCurrentLeaf = filesViewActive && i === pathParts.length - 1;
      html += \`
        <button type="button" class="tree-item \${isCurrentLeaf ? 'active' : ''}" \${isCurrentLeaf ? 'aria-current="page"' : ''} style="padding-left: \${((i + 1) * 1.25)}rem" data-action="load-files" data-path="\${eAttr(build)}">
          \${renderIconSvg('folder', 16)}
          <span class="truncate">\${eHtml(p)}</span>
        </button>
      \`;
    });

    folders.forEach(f => {
      html += \`
        <button type="button" class="tree-item" style="padding-left: \${((pathParts.length + 1) * 1.25)}rem" data-action="load-files" data-path="\${eAttr(f.path)}">
          \${renderIconSvg('folder', 16)}
          <span class="truncate">\${eHtml(f.name)}</span>
        </button>
      \`;
    });

    treeContainer.innerHTML = html;
  }

  function renderBreadcrumbs() {
    const bc = document.getElementById('breadcrumbs');
    if (!bc) return;
    const parts = currentPath ? currentPath.split('/') : [];
    if (!parts.length) {
      bc.innerHTML = '<span class="breadcrumb-item current" aria-current="page">All Files</span>';
      return;
    }

    let html = '<button type="button" class="breadcrumb-item" data-action="load-files" data-path="">All Files</button>';
    let build = '';
    parts.forEach((p, i) => {
      build += (i === 0 ? '' : '/') + p;
      const isLast = i === parts.length - 1;
      html += '<span class="breadcrumb-sep" aria-hidden="true">/</span>';
      if (isLast) {
        html += '<span class="breadcrumb-item current" aria-current="page">' + eHtml(p) + '</span>';
      } else {
        html += '<button type="button" class="breadcrumb-item" data-action="load-files" data-path="' + eAttr(build) + '">' + eHtml(p) + '</button>';
      }
    });
    bc.innerHTML = html;
  }

  function switchView(v, options = {}) {
    document.querySelectorAll('.admin-view').forEach(section => {
      section.hidden = true;
    });
    const target = document.getElementById('main-' + v);
    if (target) target.hidden = false;

    document.querySelectorAll('.sidebar-content .tree-item').forEach(i => {
      i.classList.remove('active');
      i.removeAttribute('aria-current');
    });

    if (v === 'repos') {
      const settingsNav = document.getElementById('nav-settings');
      if (settingsNav) {
        settingsNav.classList.add('active');
        settingsNav.setAttribute('aria-current', 'page');
      }
      if (!options.fromHash) syncUrlHash('view=repos');
      if (!options.skipRepoFetch) {
        loadRepos();
        if (typeof renderStatsFromRepos !== 'function') loadStats();
      }
    } else if (v === 'tokens') {
      const tokensNav = document.getElementById('nav-tokens');
      if (tokensNav) {
        tokensNav.classList.add('active');
        tokensNav.setAttribute('aria-current', 'page');
      }
      if (!options.fromHash) syncUrlHash('view=tokens');
      if (typeof loadTokens === 'function') loadTokens();
    } else if (v === 'audit') {
      const auditNav = document.getElementById('nav-audit');
      if (auditNav) {
        auditNav.classList.add('active');
        auditNav.setAttribute('aria-current', 'page');
      }
      if (!options.fromHash) syncUrlHash('view=audit');
      loadAuditLogs();
    } else if (v === 'files') {
      if (!options.fromHash) syncUrlHash(buildFilesHash(currentPath, selectedRepoId));
      renderSidebarTree(allFiles);
    }

    if (typeof closeMobileDrawer === 'function') {
      closeMobileDrawer();
    }
    if (typeof syncStickyToolbarHeight === 'function') {
      syncStickyToolbarHeight();
    }
  }

  const AUDIT_ACTION_LABELS = {
    UPLOAD_FILE: 'Uploaded file',
    DELETE_FILE: 'Deleted file',
    DELETE_FILES_BATCH: 'Batch deleted files',
    DELETE_DIR: 'Deleted folder',
    MKDIR: 'Created folder',
    MOVE_FILE: 'Moved file',
    RENAME_FILE: 'Renamed file',
    CREATE_TOKEN: 'Created API token',
    DELETE_TOKEN: 'Revoked API token',
    ADD_REPO: 'Registered repository',
    UPDATE_REPO: 'Updated repository',
    DELETE_REPO: 'Deleted repository',
    SYNC_REPO: 'Synced repository',
    ADD_PROVIDER: 'Added provider',
    UPDATE_PROVIDER: 'Updated provider',
    DELETE_PROVIDER: 'Deleted provider',
    PURGE_CACHE: 'Purged cache',
  };

  const AUDIT_DETAIL_LABELS = {
    path: 'Path',
    size: 'Size',
    repoId: 'Repository',
    providerId: 'Provider',
    source: 'From',
    target: 'To',
    deletedCount: 'Files deleted',
    isApi: 'Via API',
  };

  function formatAuditAction(action) {
    const raw = String(action || '');
    const upper = raw.toUpperCase();
    if (AUDIT_ACTION_LABELS[upper]) return AUDIT_ACTION_LABELS[upper];
    return raw.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
  }

  function formatAuditKey(key) {
    if (AUDIT_DETAIL_LABELS[key]) return AUDIT_DETAIL_LABELS[key];
    return String(key).replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase());
  }

  async function loadAuditLogs() {
    const list = document.getElementById('audit-log-list');
    if (!list) return;
    try {
      const data = await apiFetch('/admin/api/audit');
      const logs = data.logs || [];

      if (logs.length === 0) {
        list.innerHTML = '<tr><td colspan="5" style="padding:3rem; text-align:center;" class="text-muted">No activity recorded.</td></tr>';
        announceStatus('No audit activity recorded', { politeness: 'polite', dedupeKey: 'audit-empty' });
        return;
      }

      list.innerHTML = logs.map(log => {
        let details = '';
        for (const k in log) {
          if (!['ts', 'user', 'action', 'ip'].includes(k)) {
            let val = log[k];
            if (k.toLowerCase().includes('size')) {
              val = formatBytes(parseInt(val, 10));
            } else if (typeof val === 'boolean') {
              val = val ? 'Yes' : 'No';
            }
            details += \`<div style="display:inline-block; margin-right:0.75rem;"><span class="text-muted" style="font-size:0.75rem; font-weight:600;">\${eHtml(formatAuditKey(k))}:</span> <span style="font-weight:500;">\${eHtml(String(val))}</span></div>\`;
          }
        }

        const actionLower = String(log.action || '').toLowerCase();
        let actionBadge = 'badge-primary';
        if (actionLower.includes('delete') || actionLower.includes('revoke')) actionBadge = 'badge-danger';
        if (actionLower.includes('upload') || actionLower.includes('create') || actionLower.includes('add') || actionLower.includes('mkdir')) actionBadge = 'badge-success';
        if (actionLower.includes('sync') || actionLower.includes('edit') || actionLower.includes('update') || actionLower.includes('move')) actionBadge = 'badge-warning';

        return \`
          <tr>
            <td class="audit-cell-time text-muted" data-label="Time" style="white-space:nowrap;">\${new Date(log.ts).toLocaleString()}</td>
            <td class="audit-cell-user text-primary" data-label="User" style="font-weight:600;">\${eHtml(log.user)}</td>
            <td class="audit-cell-action" data-label="Action"><span class="badge \${actionBadge}">\${eHtml(formatAuditAction(log.action))}</span></td>
            <td class="audit-cell-ip text-muted" data-label="IP Address" style="font-family:monospace; font-size:0.75rem;">\${eHtml(log.ip)}</td>
            <td class="audit-cell-details" data-label="Details">\${details}</td>
          </tr>
        \`;
      }).join('');
    } catch (e) {
      const expired = Boolean(e && e.isSessionExpired);
      const msg = expired
        ? ((e && e.message) || 'Session expired. Reload to sign in.')
        : ('Failed to retrieve audit logs: ' + ((e && e.message) || 'Unknown error'));
      const btnHtml = expired
        ? '<button type="button" class="btn btn-primary btn-mini" data-action="reload-session">Sign in again</button>'
        : '<button type="button" class="btn btn-secondary btn-mini" data-action="retry-load" data-retry-target="audit">Retry</button>';
      list.innerHTML = '<tr><td colspan="5"><div class="error-banner" role="alert"><div class="error-banner-msg">' + eHtml(msg) + '</div>' + btnHtml + '</div></td></tr>';
      announceStatus(msg, { politeness: 'assertive', dedupeKey: 'error-audit' });
    }
  }
`;
