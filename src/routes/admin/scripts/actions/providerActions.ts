export const PROVIDER_ACTIONS = `
  // ============ Provider Management ============

  let providers = [];
  let currentWriteProviderId = null;

  async function loadProviders() {
    const container = document.getElementById('provider-list');
    try {
      const data = await apiFetch('/admin/api/providers');
      providers = data.providers || [];
      currentWriteProviderId = data.currentWriteId || null;
      renderProviders();
    } catch (e) {
      renderErrorState(container, 'Failed to load providers: ' + ((e && e.message) || 'Unknown error'), 'providers');
    }
  }

  function renderProviders() {
    const container = document.getElementById('provider-list');
    if (!container) return;

    if (!providers.length) {
      container.innerHTML = '<div class="empty-state">No storage providers configured. Click "Add Provider" to get started.</div>';
      announceStatus('No storage providers configured', { politeness: 'polite', dedupeKey: 'providers-empty' });
      return;
    }

    container.innerHTML = providers.map(p => {
      const isWrite = p.id === currentWriteProviderId;
      const usagePercent = Math.min(100, ((p.usedBytes || 0) / (p.capacityLimitBytes || 1)) * 100);
      const progressColor = usagePercent > 90 ? 'var(--danger)' : (usagePercent > 70 ? 'var(--warning)' : 'var(--success)');
      const progressTextClass = usagePercent > 90 ? 'text-danger' : (usagePercent > 70 ? 'text-warning' : 'text-success');
      const typeIcon = '🐙';
      const safeProviderId = eAttr(p.id);

      return \`
        <div class="stat-card" style="position:relative; \${isWrite ? 'border-color: var(--primary);' : ''}">
          \${isWrite ? '<div style="position:absolute; top:0; right:1.5rem; background:var(--primary); color:var(--primary-on-fill); font-size:0.65rem; padding:2px 8px; border-radius:0 0 6px 6px; font-weight:700; text-transform:uppercase;">Active Write</div>' : ''}
          <div style="display:flex; justify-content:space-between; align-items:start; gap:0.75rem; flex-wrap:wrap; margin-bottom:1.25rem;">
            <div>
              <div style="display:flex; align-items:center; gap:0.5rem;">
                <span style="font-size:1.5rem;" aria-hidden="true">\${typeIcon}</span>
                <div>
                  <div style="font-size:1.125rem; font-weight:700; letter-spacing:-0.01em;">\${eHtml(p.name)}</div>
                  <div class="text-muted" style="font-size:0.8125rem;">\${eHtml(p.id)} • \${eHtml(p.type)}</div>
                </div>
              </div>
            </div>
            <div style="display:flex; gap:0.5rem; flex-wrap:wrap;">
              \${!isWrite ? \`<button type="button" class="btn btn-mini" data-action="set-write-provider" data-provider-id="\${safeProviderId}">Set Active</button>\` : ''}
              <button type="button" class="btn btn-mini" data-action="edit-provider" data-provider-id="\${safeProviderId}">Edit</button>
              <button type="button" class="btn btn-mini btn-danger" data-action="delete-provider" data-provider-id="\${safeProviderId}">Delete</button>
            </div>
          </div>

          <div style="display:flex; justify-content:space-between; font-size:0.75rem; margin-bottom:0.5rem; font-weight:600;">
            <span class="text-muted">Usage: \${formatBytes(p.usedBytes || 0)} / \${formatBytes(p.capacityLimitBytes)}</span>
            <span class="\${progressTextClass}">\${usagePercent.toFixed(1)}%</span>
          </div>
          <div class="progress-bg">
            <div class="progress-fill" style="width:\${usagePercent}%; background:\${progressColor}"></div>
          </div>

          <div class="text-muted" style="margin-top:1rem; display:flex; align-items:center; gap:0.5rem; font-size:0.75rem; font-weight:600;">
            <span aria-hidden="true" style="display:inline-block; width:8px; height:8px; border-radius:50%; background:\${p.status === 'active' ? 'var(--success)' : 'var(--danger)'};"></span>
            \${eHtml(String(p.status || 'active').toUpperCase())}
          </div>
        </div>
      \`;
    }).join('');
  }

  function showAddProviderModal() {
    document.getElementById('providerId').value = '';
    document.getElementById('providerName').value = '';
    document.getElementById('providerType').value = 'github';
    document.getElementById('providerGhOwner').value = window.DEFAULT_GITHUB_USER || '';
    document.getElementById('providerGhRepo').value = window.DEFAULT_GITHUB_REPO || '';
    document.getElementById('providerGhBranch').value = 'main';
    document.getElementById('providerGhSecret').value = 'GITHUB_TOKEN';
    document.getElementById('providerSettings').value = '';
    const adv = document.getElementById('addProviderAdvanced');
    if (adv) adv.open = false;
    toggleProviderSettingsHint();
    openDialog('addProviderModal');
  }

  function hideAddProviderModal() {
    closeDialog('addProviderModal');
  }

  function toggleProviderSettingsHint() {
    const type = document.getElementById('providerType').value;
    const hint = document.getElementById('providerSettingsHint');
    const examples = {
      github: '{\\n  "owner": "your-org",\\n  "repo": "your-repo",\\n  "branch": "main",\\n  "tokenSecretName": "GITHUB_TOKEN"\\n}',
    };
    if (hint) hint.textContent = 'Example: ' + (examples[type] || '{}');
  }

  function buildProviderSettingsFromForm(prefix, rawJsonStr) {
    const structured = {
      owner: (document.getElementById(prefix + 'GhOwner')?.value || '').trim(),
      repo: (document.getElementById(prefix + 'GhRepo')?.value || '').trim(),
      branch: (document.getElementById(prefix + 'GhBranch')?.value || '').trim() || 'main',
      tokenSecretName: (document.getElementById(prefix + 'GhSecret')?.value || '').trim() || 'GITHUB_TOKEN',
    };

    const trimmedJson = String(rawJsonStr || '').trim();
    if (!trimmedJson) {
      const cleaned = {};
      if (structured.owner) cleaned.owner = structured.owner;
      if (structured.repo) cleaned.repo = structured.repo;
      if (structured.branch) cleaned.branch = structured.branch;
      if (structured.tokenSecretName) cleaned.tokenSecretName = structured.tokenSecretName;
      return { ok: true, settings: cleaned };
    }

    try {
      const parsed = JSON.parse(trimmedJson);
      return { ok: true, settings: { ...structured, ...parsed } };
    } catch (e) {
      return { ok: false, error: 'Invalid JSON in Advanced Settings' };
    }
  }

  async function addProvider() {
    const id = document.getElementById('providerId').value.trim();
    const name = document.getElementById('providerName').value.trim();
    const type = document.getElementById('providerType').value;
    const settingsStr = document.getElementById('providerSettings').value;

    if (!id || !name) {
      showToast('Provider ID and Display Name are required', 'warning');
      return;
    }

    const built = buildProviderSettingsFromForm('provider', settingsStr);
    if (!built.ok) {
      showToast(built.error, 'error');
      return;
    }

    const body = { id, name, type, settings: built.settings };

    await apiRequest('/admin/api/providers', {
      method: 'POST',
      body,
      loaderText: 'Creating provider...',
      errorFallback: 'Failed to create provider',
      onSuccess: async () => {
        await loadProviders();
        hideAddProviderModal();
        showToast('Provider created: ' + body.name, 'success');
      }
    });
  }

  function showEditProviderModal(raw) {
    let p = raw;
    if (typeof raw === 'string') {
      const decoded = safeDecode(raw);
      const found = (providers || []).find(item => item.id === raw || item.id === decoded);
      if (found) {
        p = found;
      } else {
        try { p = JSON.parse(decoded); } catch(e) { return; }
      }
    }
    if (!p || typeof p !== 'object') return;
    const settings = p.settings || {};
    document.getElementById('editProviderId').value = p.id;
    document.getElementById('editProviderName').value = p.name;
    document.getElementById('editProviderType').value = p.type;
    document.getElementById('editProviderStatus').value = p.status || 'active';

    const cap = bytesToCapacityUnit(p.capacityLimitBytes || 5368709120);
    document.getElementById('editProviderCapacity').value = cap.value;
    const unitEl = document.getElementById('editProviderCapacityUnit');
    if (unitEl) unitEl.value = cap.unit;

    document.getElementById('editProviderGhOwner').value = settings.owner || '';
    document.getElementById('editProviderGhRepo').value = settings.repo || '';
    document.getElementById('editProviderGhBranch').value = settings.branch || 'main';
    document.getElementById('editProviderGhSecret').value = settings.tokenSecretName || 'GITHUB_TOKEN';
    document.getElementById('editProviderSettings').value = '';
    const adv = document.getElementById('editProviderAdvanced');
    if (adv) adv.open = false;

    openDialog('editProviderModal');
  }

  function hideEditProviderModal() {
    closeDialog('editProviderModal');
  }

  async function updateProvider() {
    const id = document.getElementById('editProviderId').value;
    const capVal = document.getElementById('editProviderCapacity').value;
    const capUnitEl = document.getElementById('editProviderCapacityUnit');
    const capacityLimitBytes = capacityUnitToBytes(capVal, capUnitEl ? capUnitEl.value : 'GB');
    if (!Number.isFinite(capacityLimitBytes)) {
      showToast('Please enter a valid positive capacity', 'warning');
      return;
    }

    const settingsStr = document.getElementById('editProviderSettings').value;
    const built = buildProviderSettingsFromForm('editProvider', settingsStr);
    if (!built.ok) {
      showToast(built.error, 'error');
      return;
    }

    const body = {
      name: document.getElementById('editProviderName').value.trim(),
      type: document.getElementById('editProviderType').value,
      status: document.getElementById('editProviderStatus').value,
      capacityLimitBytes,
      settings: built.settings
    };

    await apiRequest(\`/admin/api/providers/\${encodeURIComponent(id)}\`, {
      method: 'PUT',
      body,
      loaderText: 'Updating provider...',
      errorFallback: 'Update failed',
      onSuccess: async () => {
        await loadProviders();
        hideEditProviderModal();
        showToast('Provider updated', 'success');
      }
    });
  }

  async function setWriteProvider(rawId) {
    const id = safeDecode(rawId);
    await apiRequest(\`/admin/api/providers/\${encodeURIComponent(id)}/route/write\`, {
      method: 'POST',
      loaderText: 'Switching write target...',
      errorFallback: 'Failed to switch',
      onSuccess: (data) => {
        currentWriteProviderId = data.currentWriteId;
        renderProviders();
        showToast('Write target switched to ' + id, 'success');
      }
    });
  }

  async function deleteProvider(rawId) {
    const id = safeDecode(rawId);
    const confirmed = await showPromptConfirm({
      title: 'Delete Storage Provider',
      message: 'This removes the storage provider configuration from the gateway.',
      expectedValue: id,
      inputLabel: 'Type "' + id + '" to confirm deletion',
      confirmText: 'Delete Provider',
      danger: true,
    });
    if (!confirmed) return;

    await apiRequest(\`/admin/api/providers/\${encodeURIComponent(id)}\`, {
      method: 'DELETE',
      loaderText: 'Deleting provider...',
      errorFallback: 'Delete failed',
      onSuccess: async () => {
        await loadProviders();
        showToast('Provider deleted', 'success');
      }
    });
  }
`;
