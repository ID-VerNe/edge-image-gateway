export const TOKEN_ACTIONS = `
  let isGeneratingToken = false;

  function showAddTokenModal() {
    const modal = document.getElementById('addTokenModal');
    const form = modal && typeof modal.querySelector === 'function' ? modal.querySelector('form') : null;
    if (form && typeof form.reset === 'function') form.reset();
    const nameEl = document.getElementById('tokenName');
    const readEl = document.getElementById('scopeRead');
    const writeEl = document.getElementById('scopeWrite');
    const deleteEl = document.getElementById('scopeDelete');
    const prefixEl = document.getElementById('tokenPathPrefix');
    const expiresEl = document.getElementById('tokenExpires');
    const tokenVal = document.getElementById('tokenValue');
    if (nameEl) nameEl.value = '';
    if (readEl) readEl.checked = true;
    if (writeEl) writeEl.checked = true;
    if (deleteEl) deleteEl.checked = false;
    if (prefixEl) prefixEl.value = '';
    if (expiresEl) expiresEl.value = '';
    if (tokenVal) tokenVal.textContent = '';
    document.getElementById('tokenDisplay').style.display = 'none';
    document.getElementById('btnGenerateToken').style.display = 'inline-flex';
    document.getElementById('btnAddTokenCancel').textContent = 'Cancel';
    openDialog('addTokenModal');
  }

  function hideAddTokenModal() {
    closeDialog('addTokenModal');
  }

  async function generateToken() {
    const btnGenerate = document.getElementById('btnGenerateToken');
    if (isGeneratingToken || (btnGenerate && btnGenerate.style.display === 'none')) {
      return;
    }
    const modal = document.getElementById('addTokenModal');
    if (typeof clearFormErrors === 'function') clearFormErrors(modal);

    const nameEl = document.getElementById('tokenName');
    const name = nameEl ? nameEl.value.trim() : '';
    if (!name) {
      const target = typeof setFieldError === 'function' ? setFieldError('tokenName', 'Please enter a token name') : nameEl;
      announceStatus('Please enter a token name', { politeness: 'assertive', dedupeKey: 'form-error' });
      if (target && typeof target.focus === 'function') target.focus();
      return;
    }

    const scopes = [];
    if (document.getElementById('scopeRead').checked) scopes.push('read');
    if (document.getElementById('scopeWrite').checked) scopes.push('write');
    if (document.getElementById('scopeDelete').checked) scopes.push('delete');

    const pathPrefix = document.getElementById('tokenPathPrefix').value.trim();
    const expiresInDays = document.getElementById('tokenExpires').value;

    isGeneratingToken = true;
    try {
      await apiRequest('/admin/api/stats/tokens', {
        method: 'POST',
        body: { name, scopes, pathPrefix, expiresInDays },
        loaderText: 'Generating token...',
        errorFallback: 'Failed to generate token',
        onSuccess: (data) => {
          document.getElementById('tokenValue').textContent = data.token;
          document.getElementById('tokenDisplay').style.display = 'block';
          const cancelBtn = document.getElementById('btnAddTokenCancel');
          if (cancelBtn) cancelBtn.textContent = 'Close';
          const copyBtn = document.getElementById('btnCopyToken');
          if (copyBtn && typeof copyBtn.focus === 'function') {
            copyBtn.focus();
          } else if (cancelBtn && typeof cancelBtn.focus === 'function') {
            cancelBtn.focus();
          }
          if (btnGenerate) btnGenerate.style.display = 'none';
          announceStatus('New API token generated. Save this token now.', { politeness: 'polite', dedupeKey: 'token-generated' });
          loadTokens();
        }
      });
    } finally {
      isGeneratingToken = false;
    }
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

    const container = document.getElementById('token-list');
    const run = async () => {
      await apiRequest(\`/admin/api/stats/tokens/\${encodeURIComponent(id)}\`, {
        method: 'DELETE',
        loaderText: 'Revoking token...',
        errorFallback: 'Failed to revoke token',
        onSuccess: async () => {
          await loadTokens();
          showToast('Token revoked', 'success');
        }
      });
    };

    if (typeof withFocusRecovery === 'function') {
      await withFocusRecovery(container, run, {
        itemSelector: 'tbody tr',
        fallbackSelector: '#tokens-view-heading',
      });
    } else {
      await run();
    }
  }

  async function loadTokens() {
    const container = document.getElementById('token-list');
    try {
      const tokens = await apiFetch('/admin/api/stats/tokens');
      renderTokenList(Array.isArray(tokens) ? tokens : []);
    } catch (e) {
      renderErrorState(container, 'Failed to load API tokens: ' + ((e && e.message) || 'Unknown error'), 'tokens', {
        isSessionExpired: Boolean(e && e.isSessionExpired),
      });
    }
  }

  function renderTokenList(tokens) {
    const container = document.getElementById('token-list');
    if (!container) return;
    const focusCtx = typeof captureFocusContext === 'function'
      ? captureFocusContext(container, 'tbody tr')
      : null;

    if (!tokens.length) {
      container.innerHTML = '<div class="empty-state">No active tokens</div>';
      if (focusCtx && typeof focusNextLogicalTarget === 'function') {
        focusNextLogicalTarget(container, focusCtx, { itemSelector: 'tbody tr', fallbackSelector: '#tokens-view-heading' });
      }
      return;
    }

    let rows = '';
    tokens.forEach(t => {
      const scopesBadge = (t.permissions || ['read', 'write', 'delete']).map(s => \`<span class="badge-scope">\${eHtml(s)}</span>\`).join('');
      const prefixText = t.pathPrefix ? \`<div class="text-muted" style="font-size:0.75rem;margin-top:2px;">Limit: <code>\${eHtml(t.pathPrefix)}</code></div>\` : '';
      const isExpired = t.expiresAt && new Date(t.expiresAt).getTime() < Date.now();
      const expiresText = t.expiresAt ? \`<div class="\${isExpired ? 'text-danger' : 'text-muted'}" style="font-size:0.75rem;">Exp: \${new Date(t.expiresAt).toLocaleString()}</div>\` : '';
      const lastUsedText = t.lastUsedAt ? \`<div class="text-muted" style="font-size:0.75rem;">Used: \${new Date(t.lastUsedAt).toLocaleString()}</div>\` : '';
      const safeTokenId = eHtml(t.id);
      const preview = t.preview || (t.id ? t.id.substring(0, 8) + '****' : '');

      rows += \`
        <tr>
          <td>
            <div style="font-weight:600; margin-bottom:0.25rem;">\${eHtml(t.name)}</div>
            <div>\${scopesBadge}</div>
            \${prefixText}
          </td>
          <td>
            <div class="file-meta">Created: \${new Date(t.createdAt).toLocaleString()}</div>
            \${expiresText}
            \${lastUsedText}
          </td>
          <td class="text-muted" style="font-family:monospace;">\${eHtml(preview)}</td>
          <td>
            \${renderActionButton('Revoke', 'Revoke token ' + t.name, 'btn btn-mini btn-danger', \`data-action="delete-token" data-token-id="\${safeTokenId}"\`)}
          </td>
        </tr>
      \`;
    });
    container.innerHTML =
      '<div class="table-scroll"><table class="token-table" aria-label="API tokens">' +
      '<thead><tr>' +
      '<th scope="col">Token Detail</th>' +
      '<th scope="col">Status</th>' +
      '<th scope="col">ID Prefix</th>' +
      '<th scope="col">Action</th>' +
      '</tr></thead>' +
      '<tbody>' + rows + '</tbody>' +
      '</table></div>';

    if (focusCtx && typeof focusNextLogicalTarget === 'function') {
      focusNextLogicalTarget(container, focusCtx, { itemSelector: 'tbody tr', fallbackSelector: '#tokens-view-heading' });
    }
  }
`;
