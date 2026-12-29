export const TOKEN_ACTIONS = `
  function showAddTokenModal() {
    document.getElementById('tokenName').value = '';
    document.getElementById('tokenDisplay').style.display = 'none';
    document.getElementById('btnGenerateToken').style.display = 'inline-flex';
    document.getElementById('btnAddTokenCancel').textContent = 'Cancel';
    openDialog('addTokenModal');
  }

  function hideAddTokenModal() {
    closeDialog('addTokenModal');
  }

  async function generateToken() {
    const name = document.getElementById('tokenName').value.trim();
    if (!name) {
      showToast('Please enter a token name', 'warning');
      return;
    }

    const scopes = [];
    if (document.getElementById('scopeRead').checked) scopes.push('read');
    if (document.getElementById('scopeWrite').checked) scopes.push('write');
    if (document.getElementById('scopeDelete').checked) scopes.push('delete');

    const pathPrefix = document.getElementById('tokenPathPrefix').value.trim();
    const expiresInDays = document.getElementById('tokenExpires').value;

    await apiRequest('/admin/api/stats/tokens', {
      method: 'POST',
      body: { name, scopes, pathPrefix, expiresInDays },
      loaderText: 'Generating token...',
      errorFallback: 'Failed to generate token',
      onSuccess: (data) => {
        document.getElementById('tokenValue').textContent = data.token;
        document.getElementById('tokenDisplay').style.display = 'block';
        document.getElementById('btnGenerateToken').style.display = 'none';
        document.getElementById('btnAddTokenCancel').textContent = 'Close';
        announceStatus('New API token generated. Save this token now.', { politeness: 'polite', dedupeKey: 'token-generated' });
        loadTokens();
      }
    });
  }

  async function deleteToken(id) {
    id = safeDecode(id);
    const confirmed = await showConfirm({
      title: 'Revoke API Token',
      message: 'Are you sure you want to revoke this token? External tools using it will stop working.',
      confirmText: 'Revoke',
      danger: true,
    });
    if (!confirmed) return;

    await apiRequest(\`/admin/api/stats/tokens/\${encodeURIComponent(id)}\`, {
      method: 'DELETE',
      loaderText: 'Revoking token...',
      errorFallback: 'Failed to revoke token',
      onSuccess: () => {
        loadTokens();
        showToast('Token revoked', 'success');
      }
    });
  }

  async function loadTokens() {
    const container = document.getElementById('token-list');
    try {
      const tokens = await apiFetch('/admin/api/stats/tokens');
      renderTokenList(Array.isArray(tokens) ? tokens : []);
    } catch (e) {
      renderErrorState(container, 'Failed to load API tokens: ' + ((e && e.message) || 'Unknown error'), 'tokens');
    }
  }

  function renderTokenList(tokens) {
    const container = document.getElementById('token-list');
    if (!container) return;

    if (!tokens.length) {
      container.innerHTML = '<div class="empty-state">No active tokens</div>';
      return;
    }

    let html = '<div class="token-row header"><div>Token Detail</div><div>Status</div><div>ID Prefix</div><div>Action</div></div>';
    tokens.forEach(t => {
      const scopesBadge = (t.permissions || ['read', 'write', 'delete']).map(s => \`<span class="badge-scope">\${eHtml(s)}</span>\`).join('');
      const prefixText = t.pathPrefix ? \`<div class="text-muted" style="font-size:0.75rem;margin-top:2px;">Limit: <code>\${eHtml(t.pathPrefix)}</code></div>\` : '';
      const isExpired = t.expiresAt && new Date(t.expiresAt).getTime() < Date.now();
      const expiresText = t.expiresAt ? \`<div class="\${isExpired ? 'text-danger' : 'text-muted'}" style="font-size:0.75rem;">Exp: \${new Date(t.expiresAt).toLocaleString()}</div>\` : '';
      const lastUsedText = t.lastUsedAt ? \`<div class="text-muted" style="font-size:0.75rem;">Used: \${new Date(t.lastUsedAt).toLocaleString()}</div>\` : '';
      const safeTokenId = eHtml(t.id);
      const preview = t.preview || (t.id ? t.id.substring(0, 8) + '****' : '');

      html += \`
        <div class="token-row">
          <div>
            <div style="font-weight:600; margin-bottom:0.25rem;">\${eHtml(t.name)}</div>
            <div>\${scopesBadge}</div>
            \${prefixText}
          </div>
          <div>
            <div class="file-meta">Created: \${new Date(t.createdAt).toLocaleString()}</div>
            \${expiresText}
            \${lastUsedText}
          </div>
          <div class="text-muted" style="font-family:monospace;">\${eHtml(preview)}</div>
          <div>
            <button type="button" class="btn btn-mini btn-danger" data-action="delete-token" data-token-id="\${safeTokenId}">Revoke</button>
          </div>
        </div>
      \`;
    });
    container.innerHTML = html;
  }
`;
