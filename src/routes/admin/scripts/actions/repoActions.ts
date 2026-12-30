export const REPO_ACTIONS = `
  function showAddRepoModal() {
    document.getElementById('repoId').value = '';
    document.getElementById('repoOwner').value = window.DEFAULT_GITHUB_USER || '';
    document.getElementById('repoName').value = window.DEFAULT_GITHUB_REPO || '';
    document.getElementById('repoBranch').value = 'main';
    document.getElementById('repoSecret').value = 'GITHUB_TOKEN';
    openDialog('addRepoModal');
  }
  function hideAddRepoModal() {
    closeDialog('addRepoModal');
  }

  async function addRepo() {
    const modal = document.getElementById('addRepoModal');
    if (typeof clearFormErrors === 'function') clearFormErrors(modal);
    const body = {
      id: document.getElementById('repoId').value.trim(),
      owner: document.getElementById('repoOwner').value.trim(),
      name: document.getElementById('repoName').value.trim(),
      branch: document.getElementById('repoBranch').value.trim(),
      tokenSecretName: document.getElementById('repoSecret').value.trim()
    };
    const invalid = [];
    if (!body.id) invalid.push(setFieldError('repoId', 'Repository ID is required'));
    if (!body.owner) invalid.push(setFieldError('repoOwner', 'GitHub Owner is required'));
    if (!body.name) invalid.push(setFieldError('repoName', 'GitHub Repository Name is required'));
    if (invalid.length > 0) {
      announceStatus('Please fill in all required repository fields', { politeness: 'assertive', dedupeKey: 'form-error' });
      const first = invalid.find(Boolean);
      if (first && typeof first.focus === 'function') first.focus();
      return;
    }
    await apiRequest('/admin/api/repos', {
      method: 'POST',
      body,
      errorFallback: 'Failed to register repo',
      onSuccess: async (data) => {
        await loadRepos(data);
        await loadStats();
        hideAddRepoModal();
        showToast('Repository registered', 'success');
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
        showToast('Write target switched to ' + repoId, 'success');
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
    document.getElementById('editRepoOldId').value = repo.id;
    document.getElementById('editRepoId').value = repo.id;
    document.getElementById('editRepoOwner').value = repo.owner;
    document.getElementById('editRepoName').value = repo.name;
    document.getElementById('editRepoBranch').value = repo.branch;
    const statusEl = document.getElementById('editRepoStatus');
    if (statusEl) statusEl.value = repo.status || 'active';
    const cap = bytesToCapacityUnit(repo.capacityLimitBytes);
    document.getElementById('editRepoCapacity').value = cap.value;
    const unitEl = document.getElementById('editRepoCapacityUnit');
    if (unitEl) unitEl.value = cap.unit;
    openDialog('editRepoModal');
  }

  function hideEditRepoModal() {
    closeDialog('editRepoModal');
  }

  async function updateRepo() {
    const modal = document.getElementById('editRepoModal');
    if (typeof clearFormErrors === 'function') clearFormErrors(modal);
    const oldId = document.getElementById('editRepoOldId').value;
    const capVal = document.getElementById('editRepoCapacity').value;
    const capUnitEl = document.getElementById('editRepoCapacityUnit');
    const capacityLimitBytes = capacityUnitToBytes(capVal, capUnitEl ? capUnitEl.value : 'GB');
    if (!Number.isFinite(capacityLimitBytes)) {
      const target = setFieldError('editRepoCapacity', 'Please enter a valid positive capacity');
      announceStatus('Please enter a valid positive capacity', { politeness: 'assertive', dedupeKey: 'form-error' });
      if (target && typeof target.focus === 'function') target.focus();
      return;
    }

    const statusEl = document.getElementById('editRepoStatus');
    const body = {
      newId: document.getElementById('editRepoId').value.trim(),
      owner: document.getElementById('editRepoOwner').value.trim(),
      name: document.getElementById('editRepoName').value.trim(),
      branch: document.getElementById('editRepoBranch').value.trim(),
      status: statusEl ? statusEl.value : undefined,
      capacityLimitBytes
    };
    await apiRequest(\`/admin/api/repos/\${encodeURIComponent(oldId)}\`, {
      method: 'PUT',
      body,
      loaderText: 'Updating repo...',
      errorFallback: 'Update failed',
      onSuccess: async (data) => {
        await loadRepos(data);
        hideEditRepoModal();
        showToast('Repository updated', 'success');
      }
    });
  }

  async function deleteRepo(rawId) {
    const id = safeDecode(rawId);
    const confirmed = await showPromptConfirm({
      title: 'Delete Repository Mapping',
      message: 'This removes the repository mapping from the database. The GitHub repository itself will NOT be touched.',
      expectedValue: id,
      inputLabel: 'Type "' + id + '" to confirm deletion',
      confirmText: 'Delete Mapping',
      danger: true,
    });
    if (!confirmed) return;

    await apiRequest(\`/admin/api/repos/\${encodeURIComponent(id)}\`, {
      method: 'DELETE',
      loaderText: 'Deleting mapping...',
      errorFallback: 'Delete failed',
      onSuccess: async (data) => {
        await loadRepos(data);
        await loadStats();
        showToast('Repository mapping deleted', 'success');
      }
    });
  }

  async function purgeCache() {
    const confirmed = await showConfirm({
      title: 'Purge Edge Cache',
      message: 'Purge all cached images from Cloudflare edge?',
      confirmText: 'Purge Cache',
      danger: true,
    });
    if (!confirmed) return;

    await apiRequest('/admin/api/cache/purge', {
      method: 'POST',
      loaderText: 'Purging...',
      errorFallback: 'Purge failed',
      alertPrefix: 'Cache purge failed: ',
      validate: (data) => (!data.success ? (data.message || data.error || 'Purge failed') : null),
      onSuccess: (data) => showToast(data.message || 'Cache purge requested', 'success')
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
        showToast(\`Synced: \${data.fileCount} files, \${(data.sizeBytes / (1024*1024)).toFixed(2)} MB\`, 'success');
      }
    });
  }
`;
