export const RENDER = `
  function buildAdminPreviewUrl(path, params = {}) {
    const qs = new URLSearchParams();
    qs.set('path', String(path || ''));
    if (typeof selectedRepoId === 'string' && selectedRepoId) {
      qs.set('repoId', selectedRepoId);
    }
    if (params && typeof params === 'object') {
      Object.keys(params).forEach(k => {
        const val = params[k];
        if (val !== undefined && val !== null && val !== '') {
          qs.set(k, String(val));
        }
      });
    }
    return '/admin/api/files/preview?' + qs.toString();
  }

  function formatProtectionReason(reason) {
    if (reason === 'strict_path') return 'Private path requires signed URL';
    if (reason === 'lockdown') return 'Emergency lockdown enabled';
    if (reason === 'signature_enabled') return 'Signature protection enabled';
    return reason || 'Protected asset';
  }

  function renderProtectedBadge(f, extraClass) {
    if (!f || !f.isProtected) return '';
    const reason = formatProtectionReason(f.protectionReason);
    const cls = extraClass ? ('protected-badge ' + extraClass) : 'protected-badge';
    return '<span class="' + cls + '" title="' + eAttr(reason) + '">' + renderIconSvg('lock', 12) + ' Protected</span>';
  }

  function renderSearchEmptyStateHtml(query) {
    return '<div>No files match &ldquo;' + eHtml(query) + '&rdquo;.</div>' +
      '<button type="button" class="btn btn-secondary btn-mini" data-action="clear-search">Clear search</button>';
  }

  function renderFileCheckbox(f) {
    const isDir = f.type === 'dir';
    const safePath = eAttr(f.path);
    const label = 'Select ' + (isDir ? 'folder' : 'file') + ' ' + f.name;
    return '<input type="checkbox" class="file-checkbox" aria-label="' + eAttr(label) + '" data-action="toggle-selection" data-path="' + safePath + '"' + (selectedFiles.has(f.path) ? ' checked' : '') + '>';
  }

  function renderFileList(files, options = {}) {
    const container = document.getElementById('file-container');
    if (!container) return;
    let filteredFiles;
    if (options && options.preSorted) {
      filteredFiles = Array.isArray(files) ? files : [];
    } else {
      filteredFiles = (files || []).filter(f => f.name !== '.keep');
      filteredFiles.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'dir' ? -1 : 1)));
    }
    visibleFiles = filteredFiles;
    if (typeof fileDomCache !== 'undefined' && fileDomCache && typeof fileDomCache.clear === 'function') {
      fileDomCache.clear();
    }

    container.className = viewMode === 'list' ? 'file-list-card' : 'file-grid';
    if (!filteredFiles.length) {
      container.innerHTML =
        '<div class="empty-state">' +
        '<div class="empty-state-icon">' + renderIconSvg('upload', 40) + '</div>' +
        '<h2 class="empty-state-title">This folder is empty</h2>' +
        '<p class="empty-state-desc">Upload images using the button below, drag and drop files here, or paste from your clipboard.</p>' +
        '<button type="button" class="btn btn-primary" data-action="trigger-upload">' + renderIconSvg('plus', 16) + ' Add file</button>' +
        '</div>';
      if (typeof syncSelectAllCheckbox === 'function') syncSelectAllCheckbox();
      return;
    }

    if (viewMode === 'list') {
      let rows = '';
      filteredFiles.forEach(f => {
        const isDir = f.type === 'dir';
        const safePath = eAttr(f.path);
        const epUrl = eUrl(f.path);
        const actionAttrs = isDir
          ? 'data-action="load-files" data-path="' + safePath + '"'
          : 'data-action="open-lightbox" data-path="' + safePath + '" data-url="/' + epUrl + '"';

        const rowActions = isDir
          ? renderActionButton('Open', 'Open folder ' + f.name, 'btn btn-mini', 'data-action="load-files" data-path="' + safePath + '"') +
            renderDeleteIconBtn(safePath, f.name, 'dir')
          : renderActionButton('Copy', 'Copy link for ' + f.name, 'btn btn-mini btn-secondary', 'data-action="copy-link" data-path="' + safePath + '"') +
            renderActionButton('Share', 'Share ' + f.name, 'btn btn-mini', 'data-action="share-file" data-path="' + safePath + '"') +
            renderDeleteIconBtn(safePath, f.name, 'file');

        rows += \`
          <tr data-file-path="\${safePath}">
            <td class="col-select">\${renderFileCheckbox(f)}</td>
            <td class="col-icon" aria-hidden="true" style="font-size: 1.25rem;">\${isDir ? '📁' : '🖼️'}</td>
            <td class="truncate"><span class="file-name-cell"><button type="button" class="file-name" \${actionAttrs}>\${eHtml(f.name)}</button>\${renderProtectedBadge(f, '')}</span></td>
            <td class="col-size text-muted">\${isDir ? '-' : formatBytes(f.size)}</td>
            <td class="col-type text-muted">\${eHtml(f.type)}</td>
            <td class="col-actions"><div class="file-row-actions">\${rowActions}</div></td>
          </tr>
        \`;
      });
      container.innerHTML =
        '<div class="table-scroll"><table class="file-table" aria-label="Files">' +
        '<thead><tr>' +
        '<th scope="col" class="col-select"><input type="checkbox" id="select-all-checkbox" class="select-all-checkbox" aria-label="Select all items" data-action="toggle-select-all"></th>' +
        '<th scope="col" class="col-icon"><span class="sr-only">Icon</span></th>' +
        '<th scope="col">Name</th>' +
        '<th scope="col" class="col-size">Size</th>' +
        '<th scope="col" class="col-type">Type</th>' +
        '<th scope="col" class="col-actions" style="text-align:right;">Actions</th>' +
        '</tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table></div>' +
        '<div id="search-empty-state" class="empty-state" hidden></div>';
    } else {
      container.innerHTML = filteredFiles.map(f => {
        const isDir = f.type === 'dir';
        const safePath = eAttr(f.path);
        const epUrl = eUrl(f.path);
        const previewBtnLabel = isDir ? ('Open folder ' + f.name) : ('Preview ' + f.name);
        const previewUrl = isDir ? '' : buildAdminPreviewUrl(f.path, { w: 300, q: 70 });
        const previewTrigger = isDir
          ? \`<button type="button" class="grid-preview-btn" aria-label="\${eAttr(previewBtnLabel)}" data-action="load-files" data-path="\${safePath}"><span class="grid-preview" aria-hidden="true">📁</span></button>\`
          : \`<button type="button" class="grid-preview-btn" aria-label="\${eAttr(previewBtnLabel)}" data-action="open-lightbox" data-path="\${safePath}" data-url="/\${epUrl}"><img class="grid-preview" src="\${eAttr(previewUrl)}" alt="Preview of \${eAttr(f.name)}" loading="lazy"></button>\`;

        return \`
          <div class="grid-item" data-file-path="\${safePath}">
            <label class="grid-checkbox-hit">\${renderFileCheckbox(f)}</label>
            \${renderProtectedBadge(f, 'grid-protected-badge')}
            \${previewTrigger}
            <div class="grid-info">
              <div class="grid-name" title="\${eAttr(f.name)}">\${eHtml(f.name)}</div>
              <div class="grid-actions">
                \${isDir
                  ? renderActionButton('Open', 'Open folder ' + f.name, 'btn btn-mini', 'style="flex:1" data-action="load-files" data-path="' + safePath + '"')
                  : renderActionButton('Copy', 'Copy link for ' + f.name, 'btn btn-mini btn-secondary', 'style="flex:1" data-action="copy-link" data-path="' + safePath + '"') +
                    renderActionButton('Share', 'Share ' + f.name, 'btn btn-mini', 'style="flex:1" data-action="share-file" data-path="' + safePath + '"')
                }
                \${renderDeleteIconBtn(safePath, f.name, isDir ? 'dir' : 'file')}
              </div>
            </div>
          </div>
        \`;
      }).join('') + '<div id="search-empty-state" class="empty-state" style="grid-column: 1 / -1;" hidden></div>';
    }

    if (typeof fileDomCache !== 'undefined' && fileDomCache && typeof container.querySelectorAll === 'function') {
      container.querySelectorAll('[data-file-path]').forEach(el => {
        const p = el.dataset && el.dataset.filePath;
        if (p) fileDomCache.set(p, el);
      });
    }
    if (typeof syncSelectAllCheckbox === 'function') syncSelectAllCheckbox();
  }

  function updateViewToggleButton() {
    const btn = document.getElementById('toggle-view-btn');
    if (!btn) return;
    btn.innerHTML = viewMode === 'list'
      ? renderIconSvg('grid', 16) + ' Grid View'
      : renderIconSvg('list', 16) + ' List View';
  }

  function toggleViewMode() {
    if (typeof cancelFilterDebounce === 'function') cancelFilterDebounce();
    viewMode = viewMode === 'list' ? 'grid' : 'list';
    localStorage.setItem('gateway_view_mode', viewMode);
    updateViewToggleButton();
    renderFileList(allFiles, { preSorted: true });
    const searchInput = document.getElementById('file-search');
    const query = searchInput ? searchInput.value : '';
    if (query.trim()) {
      filterFiles(query, { silent: true, immediate: true });
    }
    announceStatus('Switched to ' + viewMode + ' view', { politeness: 'polite', dedupeKey: 'view-mode' });
  }
`;
