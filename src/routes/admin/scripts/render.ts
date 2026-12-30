export const RENDER = `
  function renderFileCheckbox(f) {
    const isDir = f.type === 'dir';
    const safePath = eAttr(f.path);
    const label = 'Select ' + (isDir ? 'folder' : 'file') + ' ' + f.name;
    return '<input type="checkbox" class="file-checkbox" aria-label="' + eAttr(label) + '" data-action="toggle-selection" data-path="' + safePath + '"' + (selectedFiles.has(f.path) ? ' checked' : '') + '>';
  }

  function renderFileList(files) {
    const container = document.getElementById('file-container');
    if (!container) return;
    const filteredFiles = (files || []).filter(f => f.name !== '.keep');
    filteredFiles.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'dir' ? -1 : 1)));
    visibleFiles = filteredFiles;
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
        container.innerHTML =
          '<div class="empty-state">' +
          '<div class="empty-state-icon">' + renderIconSvg('upload', 40) + '</div>' +
          '<h2 class="empty-state-title">This folder is empty</h2>' +
          '<p class="empty-state-desc">Upload images using the button below, drag and drop files here, or paste from your clipboard.</p>' +
          '<button type="button" class="btn btn-primary" data-action="trigger-upload">' + renderIconSvg('plus', 16) + ' Add file</button>' +
          '</div>';
      }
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
          <tr>
            <td class="col-select">\${renderFileCheckbox(f)}</td>
            <td class="col-icon" aria-hidden="true" style="font-size: 1.25rem;">\${isDir ? '📁' : '🖼️'}</td>
            <td class="truncate"><button type="button" class="file-name" \${actionAttrs}>\${eHtml(f.name)}</button></td>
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
        '</table></div>';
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
            <label class="grid-checkbox-hit">\${renderFileCheckbox(f)}</label>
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
      }).join('');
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
    viewMode = viewMode === 'list' ? 'grid' : 'list';
    localStorage.setItem('gateway_view_mode', viewMode);
    updateViewToggleButton();
    const searchInput = document.getElementById('file-search');
    const query = searchInput ? searchInput.value : '';
    filterFiles(query, { silent: true });
    announceStatus('Switched to ' + viewMode + ' view', { politeness: 'polite', dedupeKey: 'view-mode' });
  }
`;
