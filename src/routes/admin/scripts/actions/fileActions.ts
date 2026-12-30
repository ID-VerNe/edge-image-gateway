export const FILE_ACTIONS = `
  function showNewFolderModal() {
    openDialog('newFolderModal');
  }
  function hideNewFolderModal() {
    closeDialog('newFolderModal');
  }

  async function createNewFolder() {
    const el = document.getElementById('newFolderName');
    if (!el) return;
    const n = el.value.trim();
    if (!n) {
      showToast('Please enter a folder name', 'warning');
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

  async function deleteItem(p, type) {
    p = safeDecode(p);
    const label = type === 'dir' ? 'folder' : 'file';
    const confirmed = await showConfirm({
      title: 'Delete ' + label,
      message: \`Permanently delete this \${label}? (\${p})\`,
      confirmText: 'Delete',
      danger: true,
    });
    if (!confirmed) return;

    // 目录删除后端强制要求 confirm=true，缺失时返回 400
    const url = '/admin/api/files/' + encodeURIComponent(p) + (type === 'dir' ? '?type=dir&confirm=true' : '');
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
    loadFiles(currentPath);
  }

  async function bulkDelete() {
    if (selectedFiles.size === 0) return;
    const count = selectedFiles.size;
    const confirmed = await showConfirm({
      title: 'Delete selected items',
      message: \`Permanently delete \${count} selected \${count === 1 ? 'item' : 'items'}?\`,
      confirmText: 'Delete All',
      danger: true,
    });
    if (!confirmed) return;

    await runBulkFileOp({
      loaderText: 'Deleting...',
      progressVerb: 'Deleting',
      task: async (p) => {
        // 选中集合只存路径，类型从 allFiles 反查；目录删除需 type=dir&confirm=true
        const isDir = (allFiles || []).some(f => f.path === p && f.type === 'dir');
        const url = '/admin/api/files/' + encodeURIComponent(p) + (isDir ? '?type=dir&confirm=true' : '');
        await apiFetch(url, { method: 'DELETE' });
        return true;
      },
      onComplete: ({ total, failedItems }) => {
        if (failedItems.length > 0) {
          const noun = failedItems.length === 1 ? 'failure' : 'failures';
          const details = failedItems.map(item => item.name + ' (' + item.error + ')').join(', ');
          showToast(\`Bulk delete finished with \${failedItems.length}/\${total} \${noun}: \${details}\`, 'error');
        } else {
          showToast(\`Deleted \${total} \${total === 1 ? 'item' : 'items'}\`, 'success');
        }
        if (typeof loadStats === 'function') loadStats();
      }
    });
  }

  function showBatchRenameModal() {
    if (selectedFiles.size === 0) return;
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
    const s = document.getElementById('renameSearch').value;
    const r = document.getElementById('renameReplace').value;
    if (!s && !r) {
      showToast('Enter text to find or replace', 'warning');
      return;
    }

    hideBatchRenameModal();
    await runBulkFileOp({
      loaderText: 'Renaming...',
      progressVerb: 'Renaming',
      task: async (p) => {
        const oldName = p.split('/').pop();
        const newName = oldName.replace(s, r);
        if (oldName === newName) return true;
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
        if (!data.taskId || data.taskId === 'noop') return true;
        const polled = await pollMigrationTask(data.taskId);
        if (!polled.ok) {
          throw new Error(polled.error || 'Rename failed');
        }
        return true;
      },
      onComplete: ({ total, failedItems }) => {
        if (failedItems.length > 0) {
          const noun = failedItems.length === 1 ? 'failure' : 'failures';
          const details = failedItems.map(item => item.name + ' (' + item.error + ')').join(', ');
          showToast(\`Batch rename finished with \${failedItems.length}/\${total} \${noun}: \${details}\`, 'error');
        } else if (total > 0) {
          showToast(\`Renamed \${total} \${total === 1 ? 'item' : 'items'}\`, 'success');
        }
      }
    });
  }

  // Lightbox functions
  function updateLightboxImageAlt(img, name) {
    if (!img) return;
    img.alt = name ? ('Full preview of ' + name) : '';
  }

  function openLightbox(encodedP, url) {
    const p = safeDecode(encodedP);

    const lb = document.getElementById('lightbox');
    const img = document.getElementById('lightbox-img');
    const filename = document.getElementById('lightbox-filename');

    if (!lb || !img || !filename) return;

    const name = p.split('/').pop() || p;
    filename.textContent = name;
    img.src = '';
    updateLightboxImageAlt(img, name);
    img.src = url;

    // Copy inputs
    const directUrl = window.location.origin + url;
    document.getElementById('copy-markdown').value = \`![\${name}](\${directUrl})\`;
    document.getElementById('copy-raw').value = directUrl;
    document.getElementById('copy-html').value = \`<img src="\${directUrl}" alt="\${name}">\`;
    document.getElementById('copy-bbcode').value = \`[img]\${directUrl}[/img]\`;
    document.getElementById('copy-signed').value = ''; // Clear until generated
    const copySignedBtn = document.getElementById('btn-copy-signed');
    if (copySignedBtn) copySignedBtn.disabled = true;

    currentLightboxPath = p;
    openDialog('lightbox');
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
    if (selectedFiles.size === 0) return;
    openDialog('moveModal');
  }
  function hideMoveModal() {
    closeDialog('moveModal');
  }

  async function bulkMove() {
    const el = document.getElementById('moveTargetPath');
    if (!el) return;
    const targetDir = el.value;
    hideMoveModal();
    await runBulkFileOp({
      loaderText: 'Moving...',
      progressVerb: 'Moving',
      task: async (p) => {
        const data = await apiFetch('/admin/api/files/' + encodeURIComponent(p) + '/move', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetDir })
        });
        if (!data.taskId || data.taskId === 'noop') return true;
        const polled = await pollMigrationTask(data.taskId);
        if (!polled.ok) {
          throw new Error(polled.error || 'Move failed');
        }
        return true;
      },
      onComplete: ({ total, failedItems }) => {
        el.value = '';
        if (failedItems.length > 0) {
          const noun = failedItems.length === 1 ? 'failure' : 'failures';
          const details = failedItems.map(item => item.name + ' (' + item.error + ')').join(', ');
          showToast(\`Move finished with \${failedItems.length}/\${total} \${noun}: \${details}\`, 'error');
        } else {
          showToast(\`Moved \${total} \${total === 1 ? 'item' : 'items'}\`, 'success');
        }
      }
    });
  }
`;
