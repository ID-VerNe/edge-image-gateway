export const FILE_ACTIONS = `
  function showNewFolderModal() {
    const modal = document.getElementById('newFolderModal');
    if(modal) modal.style.display = 'flex';
  }
  function hideNewFolderModal() {
    const modal = document.getElementById('newFolderModal');
    if(modal) modal.style.display = 'none';
  }

  async function createNewFolder() {
    const el = document.getElementById('newFolderName');
    if(!el) return;
    const n = el.value;
    if(!n) return;
    const path = currentPath ? \`\${currentPath}/\${n}\` : n;
    await apiRequest('/admin/api/files/mkdir', {
      method: 'POST',
      body: { path },
      errorFallback: 'Failed to create folder',
      onSuccess: () => loadFiles(path)
    });
    hideNewFolderModal();
    el.value = '';
  }

  async function deleteItem(p, type) {
    p = safeDecode(p);
    if(!confirm(\`Permanently delete this \${type}?\`)) return;
    // 目录删除后端强制要求 confirm=true，缺失时返回 400
    const url = '/admin/api/files/' + encodeURIComponent(p) + (type === 'dir' ? '?type=dir&confirm=true' : '');
    await apiRequest(url, {
      method: 'DELETE',
      loaderText: 'Deleting...',
      errorFallback: 'Delete failed',
      alertPrefix: 'Delete failed: ',
      onSuccess: () => showToast('Item deleted')
    });
    loadFiles(currentPath);
  }

  async function bulkDelete() {
    if (selectedFiles.size === 0) return;
    if(!confirm(\`Permanently delete \${selectedFiles.size} items?\`)) return;
    await runBulkFileOp({
      loaderText: 'Deleting...',
      progressVerb: 'Deleting',
      task: async (p) => {
        // 选中集合只存路径，类型从 allFiles 反查；目录删除需 type=dir&confirm=true
        const isDir = (allFiles || []).some(f => f.path === p && f.type === 'dir');
        const url = '/admin/api/files/' + encodeURIComponent(p) + (isDir ? '?type=dir&confirm=true' : '');
        const res = await fetch(url, { method: 'DELETE' });
        return res.ok;
      },
      onComplete: ({ total, failedItems }) => {
        if (failedItems.length > 0) {
          alert(\`Bulk delete finished with \${failedItems.length}/\${total} failure(es):\\n\\n\${failedItems.join(', ')}\`);
        }
      }
    });
  }

  function showBatchRenameModal() {
    if (selectedFiles.size === 0) return;
    const modal = document.getElementById('batchRenameModal');
    if(modal) modal.style.display = 'flex';
  }
  function hideBatchRenameModal() {
    const modal = document.getElementById('batchRenameModal');
    if(modal) modal.style.display = 'none';
  }

  async function pollMigrationTask(taskId, timeoutMs = 30000, intervalMs = 500) {
    if (!taskId || taskId === 'noop') return { ok: true };
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await fetch('/admin/api/files/migrations/' + encodeURIComponent(taskId));
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        return { ok: false, error: errData.error || 'Failed to check migration status' };
      }
      const data = await res.json().catch(() => ({}));
      if (data.status === 'done') return { ok: true };
      if (data.status === 'failed') return { ok: false, error: data.error || 'Migration failed' };
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    return { ok: false, error: 'Migration timed out' };
  }

  async function applyBatchRename() {
    const s = document.getElementById('renameSearch').value;
    const r = document.getElementById('renameReplace').value;
    if(!s && !r) return;

    hideBatchRenameModal();
    const failureDetails = [];
    await runBulkFileOp({
      loaderText: 'Renaming...',
      progressVerb: 'Renaming',
      task: async (p) => {
        const oldName = p.split('/').pop();
        const newName = oldName.replace(s, r);
        if (oldName === newName) return true;
        const targetPath = p.substring(0, p.lastIndexOf('/') + 1) + newName;
        const res = await fetch('/admin/api/files/mutate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'rename',
            path: p,
            newPath: targetPath
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          failureDetails.push(\`\${oldName}: \${data.error || 'Rename failed'}\`);
          return false;
        }
        if (!data.taskId || data.taskId === 'noop') return true;
        const polled = await pollMigrationTask(data.taskId);
        if (!polled.ok) {
          failureDetails.push(\`\${oldName}: \${polled.error || 'Rename failed'}\`);
          return false;
        }
        return true;
      },
      onComplete: ({ total, failedItems }) => {
        if (failedItems.length > 0) {
          const summary = failureDetails.length > 0 ? failureDetails.join('\\n') : failedItems.join(', ');
          alert(\`Batch rename finished with \${failedItems.length}/\${total} failure(s):\\n\\n\${summary}\`);
        }
      }
    });
  }

  // Lightbox functions
  function openLightbox(encodedP, url) {
    const p = safeDecode(encodedP);

    const lb = document.getElementById('lightbox');
    const img = document.getElementById('lightbox-img');
    const filename = document.getElementById('lightbox-filename');

    if(!lb || !img || !filename) return;

    filename.textContent = p.split('/').pop();
    img.src = url;

    // Copy inputs
    const directUrl = window.location.origin + url;
    document.getElementById('copy-markdown').value = \`![\${p.split('/').pop()}](\${directUrl})\`;
    document.getElementById('copy-raw').value = directUrl;
    document.getElementById('copy-html').value = \`<img src="\${directUrl}" alt="\${p.split('/').pop()}">\`;
    document.getElementById('copy-bbcode').value = \`[img]\${directUrl}[/img]\`;
    document.getElementById('copy-signed').value = ''; // Clear until generated
    const copySignedBtn = document.getElementById('btn-copy-signed');
    if (copySignedBtn) copySignedBtn.disabled = true;

    lb.style.display = 'flex';
    currentLightboxPath = p;
  }

  function closeLightbox() {
    const lb = document.getElementById('lightbox');
    if(lb) lb.style.display = 'none';
  }

  async function generateSignedUrlForLightbox(btn) {
    if(!currentLightboxPath) return;
    const expiry = document.getElementById('copy-signed-expiry').value;
    const oldText = btn ? btn.innerText : '';
    if (btn) {
      btn.disabled = true;
      btn.innerText = '...';
    }

    try {
      const res = await fetch('/admin/api/files/sign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: currentLightboxPath, expires: parseInt(expiry) })
      });
      const data = await res.json().catch(() => ({}));
      if(data.url) {
        document.getElementById('copy-signed').value = data.url;
        const copyBtn = document.getElementById('btn-copy-signed');
        if (copyBtn) copyBtn.disabled = false;
        showToast('Signed URL Generated');
      }
    } catch(e) {
      alert('Failed to generate signed URL');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerText = oldText;
      }
    }
  }

  async function copySignedUrlFromLightbox() {
    const input = document.getElementById('copy-signed');
    if(!input || !input.value) return;
    try {
      await navigator.clipboard.writeText(input.value);
      showToast('Signed URL Copied');
    } catch (e) {
      showToast('Failed to copy');
    }
  }

  function showMoveModal() {
    if (selectedFiles.size === 0) return;
    const modal = document.getElementById('moveModal');
    if(modal) modal.style.display = 'flex';
  }
  function hideMoveModal() {
    const modal = document.getElementById('moveModal');
    if(modal) modal.style.display = 'none';
  }

  async function bulkMove() {
    const el = document.getElementById('moveTargetPath');
    if(!el) return;
    const targetDir = el.value;
    hideMoveModal();
    const failureDetails = [];
    await runBulkFileOp({
      loaderText: 'Moving...',
      progressVerb: 'Moving',
      task: async (p) => {
        const fileName = p.split('/').pop();
        const res = await fetch('/admin/api/files/' + encodeURIComponent(p) + '/move', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetDir })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          failureDetails.push(\`\${fileName}: \${data.error || 'Move failed'}\`);
          return false;
        }
        if (!data.taskId || data.taskId === 'noop') return true;
        const polled = await pollMigrationTask(data.taskId);
        if (!polled.ok) {
          failureDetails.push(\`\${fileName}: \${polled.error || 'Move failed'}\`);
          return false;
        }
        return true;
      },
      onComplete: ({ total, failedItems }) => {
        el.value = '';
        if (failedItems.length > 0) {
          const summary = failureDetails.length > 0 ? failureDetails.join('\\n') : failedItems.join(', ');
          alert(\`Bulk move finished with \${failedItems.length}/\${total} failure(s):\\n\\n\${summary}\`);
        }
      }
    });
  }
`;