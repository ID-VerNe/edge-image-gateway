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
    showLoader();
    try {
      const res = await fetch('/admin/api/files/mkdir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path })
      });
      const data = await res.json().catch(() => ({}));
      if(!res.ok) throw new Error(data.error || 'Failed to create folder');
      loadFiles(path);
    } catch(e) { alert(e.message); }
    hideLoader();
    hideNewFolderModal();
    el.value = '';
  }

  async function deleteItem(p, type) {
    try { p = decodeURIComponent(p); } catch(e) {}
    if(!confirm(\`Permanently delete this \${type}?\`)) return;
    showLoader('Deleting...');
    try {
      // 目录删除后端强制要求 confirm=true，缺失时返回 400
      const url = '/admin/api/files/' + encodeURIComponent(p) + (type === 'dir' ? '?type=dir&confirm=true' : '');
      const res = await fetch(url, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Delete failed');
      showToast(\`Item deleted\`);
    } catch(e) {
      alert('Delete failed: ' + e.message);
    }
    hideLoader();
    loadFiles(currentPath);
  }

  async function bulkDelete() {
    if (selectedFiles.size === 0) return;
    if(!confirm(\`Permanently delete \${selectedFiles.size} items?\`)) return;
    showLoader('Deleting...');
    showProgress(true);
    const total = selectedFiles.size;
    const failedItems = [];
    let i = 0;
    for (const p of selectedFiles) {
      updateProgress((i / total) * 100, \`Deleting \${i+1}/\${total}\`);
      try {
        // 选中集合只存路径，类型从 allFiles 反查；目录删除需 type=dir&confirm=true
        const isDir = (allFiles || []).some(f => f.path === p && f.type === 'dir');
        const url = '/admin/api/files/' + encodeURIComponent(p) + (isDir ? '?type=dir&confirm=true' : '');
        const res = await fetch(url, { method: 'DELETE' });
        if (!res.ok) failedItems.push(p.split('/').pop());
      } catch(e) { failedItems.push(p.split('/').pop()); }
      i++;
    }
    showProgress(false);
    hideLoader();
    if (failedItems.length > 0) {
      alert(\`Bulk delete finished with \${failedItems.length}/\${total} failure(es):\\n\\n\${failedItems.join(', ')}\`);
    }
    selectedFiles.clear();
    updateBulkToolbar();
    loadFiles(currentPath);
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

  async function applyBatchRename() {
    const s = document.getElementById('renameSearch').value;
    const r = document.getElementById('renameReplace').value;
    if(!s && !r) return;

    hideBatchRenameModal();
    showLoader('Renaming...');
    showProgress(true);
    let i = 0;
    for (const p of selectedFiles) {
      updateProgress((i / selectedFiles.size) * 100, \`Renaming \${i+1}/\${selectedFiles.size}\`);
      const oldName = p.split('/').pop();
      const newName = oldName.replace(s, r);
      if (oldName !== newName) {
        try {
          const targetPath = p.substring(0, p.lastIndexOf('/') + 1) + newName;
          await fetch('/admin/api/files/mutate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'rename',
              path: p,
              newPath: targetPath
            })
          });
        } catch(e) {}
      }
      i++;
    }
    showProgress(false);
    hideLoader();
    selectedFiles.clear();
    updateBulkToolbar();
    loadFiles(currentPath);
  }

  // Lightbox functions
  function openLightbox(encodedP, url) {
    let p = encodedP;
    try { p = decodeURIComponent(encodedP); } catch(e) {}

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

    lb.style.display = 'flex';
    currentLightboxPath = p;
  }

  function closeLightbox() {
    const lb = document.getElementById('lightbox');
    if(lb) lb.style.display = 'none';
  }

  async function generateSignedUrlForLightbox() {
    if(!currentLightboxPath) return;
    const expiry = document.getElementById('copy-signed-expiry').value;
    const btn = event.target;
    btn.disabled = true;
    const oldText = btn.innerText;
    btn.innerText = '...';

    try {
      const res = await fetch('/admin/api/files/sign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: currentLightboxPath, expires: parseInt(expiry) })
      });
      const data = await res.json();
      if(data.url) {
        document.getElementById('copy-signed').value = data.url;
        document.getElementById('btn-copy-signed').disabled = false;
        showToast('Signed URL Generated');
      }
    } catch(e) { alert('Failed to generate signed URL'); }
    btn.disabled = false;
    btn.innerText = oldText;
  }

  function copySignedUrlFromLightbox() {
    const input = document.getElementById('copy-signed');
    if(!input.value) return;
    input.select();
    document.execCommand('copy');
    showToast('Signed URL Copied');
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
    showLoader('Moving...');
    showProgress(true);
    let i = 0;
    for (const p of selectedFiles) {
      updateProgress((i / selectedFiles.size) * 100, \`Moving \${i+1}/\${selectedFiles.size}\`);
      try {
        await fetch('/admin/api/files/' + encodeURIComponent(p) + '/move', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetDir })
        });
      } catch(e) {}
      i++;
    }
    showProgress(false);
    hideLoader();
    el.value = '';
    selectedFiles.clear();
    updateBulkToolbar();
    loadFiles(currentPath);
  }
`;