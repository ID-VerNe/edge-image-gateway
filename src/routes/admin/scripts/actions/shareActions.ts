export const SHARE_ACTIONS = `
  async function copyLink(p) {
    const path = safeDecode(p);
    try {
      await navigator.clipboard.writeText(window.location.origin + '/' + eUrl(path));
      showToast('Copied');
    } catch (e) {
      showToast('Failed to copy');
    }
  }

  function showShareModal(path) {
    path = safeDecode(path);
    const modal = document.getElementById('shareModal');
    if(!modal) return;
    document.getElementById('shareFilePath').value = path;
    document.getElementById('shareResult').style.display = 'none';
    document.getElementById('btn-generate-share').innerText = 'Generate & Copy';
    modal.style.display = 'flex';
  }

  function hideShareModal() {
    const modal = document.getElementById('shareModal');
    if(modal) modal.style.display = 'none';
  }

  async function generateShareLink() {
    const path = document.getElementById('shareFilePath').value;
    const expires = parseInt(document.getElementById('shareExpiry').value);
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

        await navigator.clipboard.writeText(data.url);
        showToast('Signed URL copied to clipboard');
        btn.innerText = 'Copy Again';
      }
    });
  }
`;
