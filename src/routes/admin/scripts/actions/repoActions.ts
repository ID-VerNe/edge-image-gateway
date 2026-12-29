export const REPO_ACTIONS = `
  function showAddRepoModal() {
    const modal = document.getElementById('addRepoModal');
    if(modal) {
      document.getElementById('repoOwner').value = window.DEFAULT_GITHUB_USER || '';
      document.getElementById('repoName').value = window.DEFAULT_GITHUB_REPO || '';
      document.getElementById('repoBranch').value = 'main';
      document.getElementById('repoSecret').value = 'GITHUB_TOKEN';
      modal.style.display = 'flex';
    }
  }
  function hideAddRepoModal() {
    const modal = document.getElementById('addRepoModal');
    if(modal) modal.style.display = 'none';
  }

  async function addRepo() {
    const body = {
      id: document.getElementById('repoId').value,
      owner: document.getElementById('repoOwner').value,
      name: document.getElementById('repoName').value,
      branch: document.getElementById('repoBranch').value,
      tokenSecretName: document.getElementById('repoSecret').value
    };
    await apiRequest('/admin/api/repos', {
      method: 'POST',
      body,
      errorFallback: 'Failed to register repo',
      onSuccess: async (data) => {
        await loadRepos(data);
        await loadStats();
        hideAddRepoModal();
      }
    });
  }

  async function setWriteRepo(rawId) {
    const repoId = safeDecode(rawId);
    await apiRequest('/admin/api/repos/route/write', {
      method: 'POST',
      body: { repo: repoId },
      loaderText: 'Switching write target...',
      errorFallback: 'Failed to switch write target',
      onSuccess: async (data) => {
        await loadRepos(data);
        await loadFiles('');
        showToast('Write target switched to ' + repoId);
      }
    });
  }

  function showEditRepoModal(raw) {
    let repo = raw;
    if (typeof raw === 'string') {
      const decoded = safeDecode(raw);
      const found = (repos || []).find(r => r.id === raw || r.id === decoded);
      if (found) {
        repo = found;
      } else {
        try { repo = JSON.parse(decoded); } catch(e) { return; }
      }
    }
    if (!repo || typeof repo !== 'object') return;
    const modal = document.getElementById('editRepoModal');
    if(modal) {
      document.getElementById('editRepoOldId').value = repo.id;
      document.getElementById('editRepoId').value = repo.id;
      document.getElementById('editRepoOwner').value = repo.owner;
      document.getElementById('editRepoName').value = repo.name;
      document.getElementById('editRepoBranch').value = repo.branch;
      document.getElementById('editRepoCapacity').value = repo.capacityLimitBytes;
      modal.style.display = 'flex';
    }
  }

  function hideEditRepoModal() {
    const modal = document.getElementById('editRepoModal');
    if(modal) modal.style.display = 'none';
  }

  async function updateRepo() {
    const oldId = document.getElementById('editRepoOldId').value;
    const body = {
      newId: document.getElementById('editRepoId').value,
      owner: document.getElementById('editRepoOwner').value,
      name: document.getElementById('editRepoName').value,
      branch: document.getElementById('editRepoBranch').value,
      capacityLimitBytes: parseInt(document.getElementById('editRepoCapacity').value)
    };
    await apiRequest(\`/admin/api/repos/\${encodeURIComponent(oldId)}\`, {
      method: 'PUT',
      body,
      loaderText: 'Updating repo...',
      errorFallback: 'Update failed',
      onSuccess: async (data) => {
        await loadRepos(data);
        hideEditRepoModal();
        showToast('Repository updated');
      }
    });
  }

  async function deleteRepo(rawId) {
    const id = safeDecode(rawId);
    const confirmText = prompt('This will delete the repository mapping from the database. The GitHub repository will NOT be touched. \\nType the repository ID "' + id + '" to confirm deletion:');
    if (confirmText !== id) {
      if (confirmText !== null) alert('Confirmation failed. ID mismatch.');
      return;
    }

    await apiRequest(\`/admin/api/repos/\${encodeURIComponent(id)}\`, {
      method: 'DELETE',
      loaderText: 'Deleting mapping...',
      errorFallback: 'Delete failed',
      onSuccess: async (data) => {
        await loadRepos(data);
        await loadStats();
        showToast('Repository mapping deleted');
      }
    });
  }

  async function purgeCache() {
    if(!confirm('Purge all edge cache?')) return;
    await apiRequest('/admin/api/cache/purge', {
      method: 'POST',
      loaderText: 'Purging...',
      errorFallback: 'Purge failed',
      alertPrefix: 'Cache purge failed: ',
      validate: (data) => (!data.success ? (data.message || data.error || 'Purge failed') : null),
      onSuccess: (data) => showToast(data.message || 'Cache purge requested')
    });
  }

  async function syncRepo(rawId) {
    const id = safeDecode(rawId);
    await apiRequest(\`/admin/api/repos/\${encodeURIComponent(id)}/sync\`, {
      method: 'POST',
      loaderText: 'Syncing with GitHub...',
      errorFallback: 'Sync failed',
      onSuccess: async (data) => {
        await loadRepos(data);
        await loadStats();
        showToast(\`Synced: \${data.fileCount} files, \${(data.sizeBytes / (1024*1024)).toFixed(2)} MB\`);
      }
    });
  }
`;