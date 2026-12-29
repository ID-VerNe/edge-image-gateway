export const UTILS = `
  // Escape a string for safe insertion into HTML text content or quoted attributes
  function eHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  // Safe decode for URI-encoded path segments (handles already-decoded strings safely)
  function safeDecode(str) {
    if (!str || str.indexOf('%') === -1) return str;
    try { return decodeURIComponent(str); } catch(e) { return str; }
  }

  // Escape a string for safe insertion into a URL path inside an HTML attribute
  function eUrl(str) {
    if (!str) return '';
    return encodeURI(str).replace(/'/g, '%27').replace(/"/g, '%22');
  }

  function showToast(m) {
    const t = document.getElementById('toast'); 
    if (!t) return;
    t.innerText = m; 
    t.style.display = 'block';
    setTimeout(() => t.style.display = 'none', 3000);
  }
  
  // Alias for legacy support
  const toast = showToast;

  function showLoader(m = 'Processing...') { 
    const el = document.getElementById('loader-status');
    if(el) el.innerText = m;
    const loader = document.getElementById('global-loader');
    if(loader) loader.style.display = 'flex'; 
  }

  function hideLoader() { 
    const loader = document.getElementById('global-loader');
    if(loader) loader.style.display = 'none'; 
  }
  
  function showProgress(show) {
    const container = document.getElementById('upload-progress-container');
    const text = document.getElementById('upload-progress-text');
    if(container) container.style.display = show ? 'block' : 'none';
    if(text) text.style.display = show ? 'block' : 'none';
  }
  
  function updateProgress(percent, text) {
    const bar = document.getElementById('upload-progress-bar');
    const txt = document.getElementById('upload-progress-text');
    if(bar) bar.style.width = percent + '%';
    if(txt) txt.innerText = text;
  }
  
  function formatBytes(bytes, decimals = 2) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.max(0, Math.min(sizes.length - 1, Math.floor(Math.log(n) / Math.log(k))));
    return parseFloat((n / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
  }

  async function apiRequest(url, options = {}) {
    const {
      method = 'GET',
      body,
      loaderText = 'Processing...',
      errorFallback = 'Request failed',
      alertPrefix = '',
      validate,
      onSuccess
    } = options;
    showLoader(loaderText);
    try {
      const fetchOpts = { method };
      if (body !== undefined) {
        fetchOpts.headers = { 'Content-Type': 'application/json' };
        fetchOpts.body = JSON.stringify(body);
      }
      const res = await fetch(url, fetchOpts);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || data.message || errorFallback);
      }
      if (validate) {
        const validationError = validate(data, res);
        if (validationError) throw new Error(validationError);
      }
      if (onSuccess) await onSuccess(data, res);
      return data;
    } catch (e) {
      alert(alertPrefix + e.message);
      return null;
    } finally {
      hideLoader();
    }
  }

  async function runBulkFileOp({ loaderText, progressVerb, task, onComplete }) {
    showLoader(loaderText);
    showProgress(true);
    const total = selectedFiles.size;
    const failedItems = [];
    let i = 0;
    for (const p of selectedFiles) {
      updateProgress((i / total) * 100, progressVerb + ' ' + (i + 1) + '/' + total);
      try {
        const ok = await task(p);
        if (ok === false) failedItems.push(p.split('/').pop());
      } catch (e) {
        failedItems.push(p.split('/').pop());
      }
      i++;
    }
    showProgress(false);
    hideLoader();
    if (onComplete) onComplete({ total, failedItems });
    selectedFiles.clear();
    updateBulkToolbar();
    loadFiles(currentPath);
  }

  async function copyWithFeedback(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
      const oldText = btn.tagName === 'INPUT' ? btn.value : btn.innerText;
      const isInput = btn.tagName === 'INPUT';
      
      if (isInput) {
        toast('✓ Copied to clipboard');
      } else {
        btn.innerText = '✓ Copied';
        btn.style.color = '#10B981'; // Emerald-500
        setTimeout(() => {
          btn.innerText = oldText;
          btn.style.color = '';
        }, 1500);
      }
    } catch (err) {
      toast('Failed to copy');
    }
  }
`;

