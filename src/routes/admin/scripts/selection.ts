export const SELECTION = `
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

  function updateBulkToolbar() {
    const tb = document.getElementById('bulk-toolbar');
    if (!tb) return;
    if (selectedFiles.size > 0) {
      tb.style.display = 'flex';
      const count = document.getElementById('selected-count');
      if(count) count.innerText = \`\${selectedFiles.size} items selected\`;
    } else {
      tb.style.display = 'none';
    }
  }
`;