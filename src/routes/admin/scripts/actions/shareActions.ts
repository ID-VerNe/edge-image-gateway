export const SHARE_ACTIONS = `
  async function copyLink(p) {
    const path = safeDecode(p);
    const fileEntry = (typeof allFiles !== 'undefined' && Array.isArray(allFiles))
      ? allFiles.find(f => f && f.path === path)
      : null;
    if (fileEntry && fileEntry.isProtected) {
      if (typeof canSignAssets !== 'undefined' && canSignAssets) {
        try {
          const data = await apiFetch('/admin/api/files/sign', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path, expires: 86400 }),
          });
          if (data && data.url) {
            await navigator.clipboard.writeText(data.url);
            showToast('Signed link copied (24h)', 'success');
            return;
          }
        } catch (e) {
          if (e && e.isSessionExpired) return;
          showShareModal(path);
          showToast('Protected asset: generate a signed link', 'warning');
          return;
        }
      } else {
        showShareModal(path);
        showToast('Protected asset requires a signed link', 'warning');
        return;
      }
    }
    try {
      await navigator.clipboard.writeText(window.location.origin + '/' + eUrl(path));
      showToast('Copied', 'success');
    } catch (e) {
      showToast('Failed to copy');
    }
  }

  function showShareModal(path) {
    path = safeDecode(path);
    document.getElementById('shareFilePath').value = path;
    const urlArea = document.getElementById('shareUrl');
    if (urlArea) urlArea.value = '';
    document.getElementById('shareResult').style.display = 'none';
    document.getElementById('btn-generate-share').textContent = 'Generate & Copy';
    openDialog('shareModal');
  }

  function hideShareModal() {
    closeDialog('shareModal');
  }

  async function copyShareUrl(btn) {
    const urlArea = document.getElementById('shareUrl');
    if (!urlArea || !urlArea.value) return;
    await copyWithFeedback(urlArea.value, btn);
  }

  async function generateShareLink() {
    const path = document.getElementById('shareFilePath').value;
    const expires = parseInt(document.getElementById('shareExpiry').value, 10);
    const btn = document.getElementById('btn-generate-share');

    await apiRequest('/admin/api/files/sign', {
      method: 'POST',
      body: { path, expires },
      loaderText: 'Generating signature...',
      errorFallback: 'Failed to sign',
      onSuccess: async (data) => {
        const urlArea = document.getElementById('shareUrl');
        urlArea.value = data.url;
        document.getElementById('shareResult').style.display = 'block';

        try {
          await navigator.clipboard.writeText(data.url);
          showToast('Signed URL copied to clipboard', 'success');
        } catch (e) {
          showToast('Signed URL generated', 'success');
        }
        btn.textContent = 'Regenerate';
      }
    });
  }
`;
