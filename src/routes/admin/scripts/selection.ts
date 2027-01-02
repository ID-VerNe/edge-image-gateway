export const SELECTION = `
  let lastAnnouncedSelectionCount = 0;

  function classifySelectedItems() {
    const dirSet = new Set(
      (typeof allFiles !== 'undefined' && Array.isArray(allFiles) ? allFiles : [])
        .filter(f => f && f.type === 'dir')
        .map(f => f.path)
    );
    const files = [];
    const dirs = [];
    selectedFiles.forEach(p => {
      if (dirSet.has(p)) dirs.push(p);
      else files.push(p);
    });
    return { files, dirs };
  }

  function getVisibleFileCheckboxes() {
    return Array.from(document.querySelectorAll('.file-checkbox')).filter(cb => {
      const row = cb.closest ? cb.closest('tr, .grid-item') : null;
      return !row || !row.hidden;
    });
  }

  function syncSelectAllCheckbox() {
    const selectAllCb = document.getElementById('select-all-checkbox');
    if (!selectAllCb) return;
    const checkboxes = getVisibleFileCheckboxes();
    if (checkboxes.length === 0) {
      selectAllCb.checked = false;
      selectAllCb.indeterminate = false;
      return;
    }
    const checkedCount = checkboxes.filter(cb => cb.checked).length;
    selectAllCb.checked = checkedCount === checkboxes.length;
    selectAllCb.indeterminate = checkedCount > 0 && checkedCount < checkboxes.length;
  }

  function toggleSelection(path) {
    path = safeDecode(path);
    if (selectedFiles.has(path)) selectedFiles.delete(path);
    else selectedFiles.add(path);
    updateBulkToolbar();
  }

  function selectAll() {
    const checkboxes = getVisibleFileCheckboxes();
    checkboxes.forEach(cb => {
      cb.checked = true;
      const raw = cb.dataset ? cb.dataset.path : undefined;
      if (raw !== undefined) selectedFiles.add(safeDecode(raw));
    });
    updateBulkToolbar();
  }

  function selectNone() {
    selectedFiles.clear();
    document.querySelectorAll('.file-checkbox').forEach(cb => { cb.checked = false; });
    updateBulkToolbar();
  }

  function selectInvert() {
    const checkboxes = getVisibleFileCheckboxes();
    checkboxes.forEach(cb => {
      const raw = cb.dataset ? cb.dataset.path : undefined;
      if (raw === undefined) return;
      const path = safeDecode(raw);
      if (selectedFiles.has(path)) {
        selectedFiles.delete(path);
        cb.checked = false;
      } else {
        selectedFiles.add(path);
        cb.checked = true;
      }
    });
    updateBulkToolbar();
  }

  function clearSelection() {
    selectNone();
  }

  function updateBulkToolbar(options = {}) {
    const tb = document.getElementById('bulk-toolbar');
    const countSize = selectedFiles.size;
    const { files, dirs } = classifySelectedItems();
    const moveBtn = document.getElementById('btn-bulk-move');
    const renameBtn = document.getElementById('btn-bulk-rename');

    if (tb) {
      if (countSize > 0) {
        tb.hidden = false;
        tb.style.display = 'flex';
        const count = document.getElementById('selected-count');
        if (count) {
          if (dirs.length > 0 && files.length > 0) {
            count.textContent = countSize + ' items selected (' +
              dirs.length + (dirs.length === 1 ? ' folder' : ' folders') + ', ' +
              files.length + (files.length === 1 ? ' file' : ' files') + ')';
          } else if (dirs.length > 0 && files.length === 0) {
            count.textContent = dirs.length + (dirs.length === 1 ? ' folder' : ' folders') + ' selected (Move & Rename apply to files only)';
          } else {
            count.textContent = countSize + (countSize === 1 ? ' item selected' : ' items selected');
          }
        }
      } else {
        tb.hidden = true;
        tb.style.display = 'none';
      }
    }

    const disableFileOps = files.length === 0;
    const disabledHint = disableFileOps ? 'Folders cannot be moved or renamed' : '';
    if (moveBtn) {
      moveBtn.disabled = disableFileOps;
      moveBtn.title = disabledHint;
    }
    if (renameBtn) {
      renameBtn.disabled = disableFileOps;
      renameBtn.title = disabledHint;
    }

    syncSelectAllCheckbox();
    if (typeof syncStickyToolbarHeight === 'function') syncStickyToolbarHeight();

    if (!options.silent && countSize !== lastAnnouncedSelectionCount) {
      const msg = countSize > 0
        ? (countSize + (countSize === 1 ? ' item selected' : ' items selected'))
        : 'Selection cleared';
      announceStatus(msg, { politeness: 'polite', dedupeKey: 'selection' });
    }
    lastAnnouncedSelectionCount = countSize;
  }
`;
