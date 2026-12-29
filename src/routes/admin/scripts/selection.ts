export const SELECTION = `
  let lastAnnouncedSelectionCount = 0;

  function toggleSelection(path) {
    path = safeDecode(path);
    if (selectedFiles.has(path)) selectedFiles.delete(path);
    else selectedFiles.add(path);
    updateBulkToolbar();
  }

  function selectAll() {
    const checkboxes = document.querySelectorAll('.file-checkbox');
    checkboxes.forEach(cb => {
      cb.checked = true;
      const raw = cb.dataset ? cb.dataset.path : undefined;
      if (raw !== undefined) selectedFiles.add(safeDecode(raw));
    });
    updateBulkToolbar();
  }

  function selectNone() {
    selectedFiles.clear();
    document.querySelectorAll('.file-checkbox').forEach(cb => cb.checked = false);
    updateBulkToolbar();
  }

  function selectInvert() {
    const checkboxes = document.querySelectorAll('.file-checkbox');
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
    if (tb) {
      if (countSize > 0) {
        tb.style.display = 'flex';
        const count = document.getElementById('selected-count');
        if (count) count.textContent = countSize + (countSize === 1 ? ' item selected' : ' items selected');
      } else {
        tb.style.display = 'none';
      }
    }

    if (!options.silent && countSize !== lastAnnouncedSelectionCount) {
      const msg = countSize > 0
        ? (countSize + (countSize === 1 ? ' item selected' : ' items selected'))
        : 'Selection cleared';
      announceStatus(msg, { politeness: 'polite', dedupeKey: 'selection' });
    }
    lastAnnouncedSelectionCount = countSize;
  }
`;
