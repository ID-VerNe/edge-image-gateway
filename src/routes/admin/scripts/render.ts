export const RENDER = `
  function renderFileCheckbox(f, extraStyle = '') {
    const isDir = f.type === 'dir';
    const safePath = eAttr(f.path);
    const label = 'Select ' + (isDir ? 'folder' : 'file') + ' ' + f.name;
    const styleAttr = extraStyle ? ' style="' + extraStyle + '"' : '';
    return '<input type="checkbox" class="file-checkbox"' + styleAttr + ' aria-label="' + eAttr(label) + '" data-action="toggle-selection" data-path="' + safePath + '"' + (selectedFiles.has(f.path) ? ' checked' : '') + '>';
  }

  function renderFileList(files) {
    const container = document.getElementById('file-container');
    if (!container) return;
    const filteredFiles = (files || []).filter(f => f.name !== '.keep');
    const searchInput = document.getElementById('file-search');
    const activeQuery = searchInput ? searchInput.value.trim() : '';

    container.className = viewMode === 'list' ? 'file-list-card' : 'file-grid';
    if (!filteredFiles.length) {
      if (activeQuery) {
        container.innerHTML =
          '<div class="empty-state">' +
          '<div>No files match &ldquo;' + eHtml(activeQuery) + '&rdquo;.</div>' +
          '<button type="button" class="btn btn-secondary btn-mini" data-action="clear-search">Clear search</button>' +
          '</div>';
      } else {
        container.innerHTML = '<div class="empty-state">Directory is empty</div>';
      }
      return;
    }

    filteredFiles.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'dir' ? -1 : 1)));

    if (viewMode === 'list') {
      let html = '<div class="file-row header"><div></div><div></div><div>Name</div><div class="col-size">Size</div><div class="col-type">Type</div><div class="col-actions" style="text-align:right;">Actions</div></div>';
      filteredFiles.forEach(f => {
        const isDir = f.type === 'dir';
        const safePath = eAttr(f.path);
        const epUrl = eUrl(f.path);
        const actionAttrs = isDir
          ? 'data-action="load-files" data-path="' + safePath + '"'
          : 'data-action="open-lightbox" data-path="' + safePath + '" data-url="/' + epUrl + '"';

        const rowActions = isDir
          ? '<button type="button" class="btn btn-mini" data-action="load-files" data-path="' + safePath + '">Open</button>' + renderDeleteIconBtn(safePath, f.name, 'dir')
          : '<button type="button" class="btn btn-mini btn-secondary" data-action="copy-link" data-path="' + safePath + '">Copy</button>' +
            '<button type="button" class="btn btn-mini" data-action="share-file" data-path="' + safePath + '">Share</button>' +
            renderDeleteIconBtn(safePath, f.name, 'file');

        html += \`
          <div class="file-row">
            <div>\${renderFileCheckbox(f)}</div>
            <div style="font-size: 1.25rem; display: flex; align-items: center; justify-content: center;" aria-hidden="true">\${isDir ? '📁' : '🖼️'}</div>
            <div class="truncate"><button type="button" class="file-name" \${actionAttrs}>\${eHtml(f.name)}</button></div>
            <div class="col-size text-muted">\${isDir ? '-' : formatBytes(f.size)}</div>
            <div class="col-type text-muted">\${eHtml(f.type)}</div>
            <div class="file-row-actions">\${rowActions}</div>
          </div>
        \`;
      });
      container.innerHTML = html;
    } else {
      container.innerHTML = filteredFiles.map(f => {
        const isDir = f.type === 'dir';
        const safePath = eAttr(f.path);
        const epUrl = eUrl(f.path);
        const previewBtnLabel = isDir ? ('Open folder ' + f.name) : ('Preview ' + f.name);
        const previewTrigger = isDir
          ? \`<button type="button" class="grid-preview-btn" aria-label="\${eAttr(previewBtnLabel)}" data-action="load-files" data-path="\${safePath}"><span class="grid-preview" aria-hidden="true">📁</span></button>\`
          : \`<button type="button" class="grid-preview-btn" aria-label="\${eAttr(previewBtnLabel)}" data-action="open-lightbox" data-path="\${safePath}" data-url="/\${epUrl}"><img class="grid-preview" src="/\${epUrl}?w=300&q=70" alt="Preview of \${eAttr(f.name)}" loading="lazy"></button>\`;

        return \`
          <div class="grid-item">
            \${renderFileCheckbox(f, 'position:absolute; top:0.75rem; left:0.75rem; z-index:10;')}
            \${previewTrigger}
            <div class="grid-info">
              <div class="grid-name" title="\${eAttr(f.name)}">\${eHtml(f.name)}</div>
              <div class="grid-actions">
                \${isDir
                  ? \`<button type="button" class="btn btn-mini" style="flex:1" data-action="load-files" data-path="\${safePath}">Open</button>\`
                  : \`
                    <button type="button" class="btn btn-mini btn-secondary" style="flex:1" data-action="copy-link" data-path="\${safePath}">Copy</button>
                    <button type="button" class="btn btn-mini" style="flex:1" data-action="share-file" data-path="\${safePath}">Share</button>
                    \`
                }
                \${renderDeleteIconBtn(safePath, f.name, isDir ? 'dir' : 'file')}
              </div>
            </div>
          </div>
        \`;
      }).join('');
    }
  }

  function updateViewToggleButton() {
    const btn = document.getElementById('toggle-view-btn');
    if (!btn) return;
    btn.innerHTML = viewMode === 'list'
      ? renderIconSvg('grid', 16) + ' Grid View'
      : renderIconSvg('list', 16) + ' List View';
  }

  function toggleViewMode() {
    viewMode = viewMode === 'list' ? 'grid' : 'list';
    localStorage.setItem('gateway_view_mode', viewMode);
    updateViewToggleButton();
    const searchInput = document.getElementById('file-search');
    const query = searchInput ? searchInput.value : '';
    filterFiles(query, { silent: true });
    announceStatus('Switched to ' + viewMode + ' view', { politeness: 'polite', dedupeKey: 'view-mode' });
  }
`;
