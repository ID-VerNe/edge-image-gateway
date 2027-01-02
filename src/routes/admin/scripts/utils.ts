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

  // Attribute-safe escaping helper
  function eAttr(str) {
    return eHtml(str);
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

  // Shared client-side decorative SVG icon helper
  function renderIconSvg(name, size = 16) {
    const paths = {
      home: '<path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path><polyline points="9 22 9 12 15 12 15 22"></polyline>',
      folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>',
      grid: '<rect x="3" y="3" width="7" height="7"></rect><rect x="14" y="3" width="7" height="7"></rect><rect x="14" y="14" width="7" height="7"></rect><rect x="3" y="14" width="7" height="7"></rect>',
      list: '<line x1="8" y1="6" x2="21" y2="6"></line><line x1="8" y1="12" x2="21" y2="12"></line><line x1="8" y1="18" x2="21" y2="18"></line><line x1="3" y1="6" x2="3.01" y2="6"></line><line x1="3" y1="12" x2="3.01" y2="12"></line><line x1="3" y1="18" x2="3.01" y2="18"></line>',
      trash: '<path d="M3 6h18"></path><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"></path><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"></path>',
      upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line>',
      plus: '<line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line>',
      lock: '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path>',
      close: '<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>',
    };
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + (paths[name] || '') + '</svg>';
  }

  function renderActionButton(label, ariaLabel, className, attrs = '') {
    return '<button type="button" class="' + eAttr(className) + '" aria-label="' + eAttr(ariaLabel) + '"' + (attrs ? ' ' + attrs : '') + '>' + eHtml(label) + '</button>';
  }

  function renderDeleteIconBtn(safePath, name, type) {
    const label = 'Delete ' + (type === 'dir' ? 'folder' : 'file') + ' ' + name;
    return '<button type="button" class="btn btn-mini btn-danger" aria-label="' + eAttr(label) + '" title="' + eAttr(label) + '" data-action="delete-item" data-path="' + safePath + '" data-type="' + eAttr(type) + '">' + renderIconSvg('trash', 14) + '</button>';
  }

  // Accessible inline form validation helpers (WCAG 2.2 SC 3.3.1 / ARIA21)
  function setFieldError(inputId, message) {
    const input = document.getElementById(inputId);
    const errEl = document.getElementById(inputId + '-error');
    if (input) {
      input.setAttribute('aria-invalid', 'true');
      const errId = inputId + '-error';
      const existing = (input.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
      if (!existing.includes(errId)) {
        existing.push(errId);
        input.setAttribute('aria-describedby', existing.join(' '));
      }
    }
    if (errEl) {
      errEl.textContent = String(message || '');
      errEl.hidden = !message;
    }
    return input;
  }

  function clearFieldError(inputId) {
    if (!inputId) return;
    const input = document.getElementById(inputId);
    const errEl = document.getElementById(inputId + '-error');
    const errId = inputId + '-error';
    if (input) {
      input.removeAttribute('aria-invalid');
      const existing = (input.getAttribute('aria-describedby') || '').split(/\s+/).filter(id => id && id !== errId);
      if (existing.length > 0) input.setAttribute('aria-describedby', existing.join(' '));
      else input.removeAttribute('aria-describedby');
    }
    if (errEl) {
      errEl.textContent = '';
      errEl.hidden = true;
    }
  }

  function clearFormErrors(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return;
    container.querySelectorAll('[aria-invalid="true"]').forEach(el => {
      if (el.id) clearFieldError(el.id);
      else el.removeAttribute('aria-invalid');
    });
    container.querySelectorAll('.field-error').forEach(el => {
      el.textContent = '';
      el.hidden = true;
    });
  }

  // Sticky toolbar height synchronization for scroll-padding-top (WCAG 2.2 SC 2.4.11)
  let stickyToolbarResizeObserver = null;

  function syncStickyToolbarHeight() {
    const main = document.getElementById('admin-main');
    if (!main || !main.style) return;
    const activeView = document.querySelector('.admin-view:not([hidden])');
    if (!activeView) return;
    const stickyEl = activeView.querySelector('.sticky-toolbar-stack') || activeView.querySelector('.toolbar');
    if (!stickyEl) return;
    const rect = typeof stickyEl.getBoundingClientRect === 'function' ? stickyEl.getBoundingClientRect() : null;
    const h = Math.ceil((rect && rect.height) || stickyEl.offsetHeight || 72);
    if (h > 0) {
      main.style.setProperty('--sticky-toolbar-height', h + 'px');
    }
  }

  function initStickyToolbarObserver() {
    syncStickyToolbarHeight();
    if (typeof ResizeObserver !== 'function' || stickyToolbarResizeObserver) return;
    stickyToolbarResizeObserver = new ResizeObserver(() => {
      syncStickyToolbarHeight();
    });
    document.querySelectorAll('.sticky-toolbar-stack, .admin-view > .toolbar').forEach(el => {
      stickyToolbarResizeObserver.observe(el);
    });
  }

  function bytesToCapacityUnit(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return { value: 5, unit: 'GB' };
    const gb = 1024 * 1024 * 1024;
    const mb = 1024 * 1024;
    if (n >= gb) {
      return { value: parseFloat((n / gb).toFixed(2)), unit: 'GB' };
    }
    return { value: parseFloat((n / mb).toFixed(2)), unit: 'MB' };
  }

  function capacityUnitToBytes(value, unit) {
    const num = parseFloat(value);
    if (!Number.isFinite(num) || num <= 0) return NaN;
    const multiplier = unit === 'MB' ? 1024 * 1024 : 1024 * 1024 * 1024;
    return Math.round(num * multiplier);
  }

  // Centralized ARIA live announcer hub (WCAG 2.2 SC 4.1.3)
  const srTimers = {};
  const srLastAnnouncedAt = {};

  function announceStatus(message, options = {}) {
    if (!message) return;
    const politeness = options.politeness === 'assertive' ? 'assertive' : 'polite';
    const dedupeKey = options.dedupeKey || politeness;
    const throttleMs = options.throttleMs || 0;
    const now = Date.now();
    if (throttleMs > 0 && srLastAnnouncedAt[dedupeKey] && (now - srLastAnnouncedAt[dedupeKey]) < throttleMs) {
      return;
    }
    srLastAnnouncedAt[dedupeKey] = now;

    const targetId = politeness === 'assertive' ? 'sr-alert' : 'sr-status';
    const dialogNode = typeof getActiveDialogLiveRegion === 'function'
      ? getActiveDialogLiveRegion(politeness)
      : null;
    const node = dialogNode || document.getElementById(targetId);
    if (!node) return;

    const timerKey = dialogNode ? ('dialog-' + politeness) : targetId;
    if (srTimers[timerKey]) clearTimeout(srTimers[timerKey]);
    node.textContent = '';
    srTimers[timerKey] = setTimeout(() => {
      node.textContent = String(message);
    }, 50);
  }

  function setTopLayerVisible(el, visible, visibleClass) {
    if (!el) return;
    if (visible) {
      if (visibleClass) el.classList.add(visibleClass);
      el.style.display = visibleClass === 'loader-visible' ? 'flex' : 'block';
      if (typeof el.showPopover === 'function') {
        try {
          if (!el.matches(':popover-open')) el.showPopover();
        } catch (e) {}
      }
    } else {
      if (typeof el.hidePopover === 'function') {
        try {
          if (el.matches(':popover-open')) el.hidePopover();
        } catch (e) {}
      }
      if (visibleClass) el.classList.remove(visibleClass);
      el.style.display = 'none';
    }
  }

  let toastHideTimer = null;

  function showToast(m, variant = 'info') {
    const t = document.getElementById('toast');
    if (toastHideTimer) {
      clearTimeout(toastHideTimer);
      toastHideTimer = null;
    }
    if (t) {
      t.textContent = m;
      t.className = 'toast-' + variant;
      setTopLayerVisible(t, true, 'toast-visible');
      const duration = variant === 'error' ? 5000 : 3200;
      toastHideTimer = setTimeout(() => {
        setTopLayerVisible(t, false, 'toast-visible');
        toastHideTimer = null;
      }, duration);
    }
    announceStatus(m, { politeness: variant === 'error' ? 'assertive' : 'polite', dedupeKey: 'toast' });
  }

  // Alias for legacy support
  const toast = showToast;

  function showLoader(m = 'Processing...') {
    const el = document.getElementById('loader-status');
    if (el) el.textContent = m;
    const loader = document.getElementById('global-loader');
    setTopLayerVisible(loader, true, 'loader-visible');
    announceStatus(m, { politeness: 'polite', dedupeKey: 'loader' });
  }

  function hideLoader() {
    const loader = document.getElementById('global-loader');
    setTopLayerVisible(loader, false, 'loader-visible');
  }

  let lastProgressFileKey = '';
  let lastProgressMilestone = -1;

  function showProgress(show) {
    const container = document.getElementById('upload-progress-container');
    const text = document.getElementById('upload-progress-text');
    const bar = document.getElementById('upload-progress-bar');
    if (container) container.style.display = show ? 'block' : 'none';
    if (text) text.style.display = show ? 'block' : 'none';
    if (!show) {
      lastProgressFileKey = '';
      lastProgressMilestone = -1;
      if (bar) {
        bar.style.width = '0%';
        bar.setAttribute('aria-valuenow', '0');
      }
      if (text) text.textContent = '';
    }
  }

  function updateProgress(percent, text) {
    const clamped = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    const bar = document.getElementById('upload-progress-bar');
    const txt = document.getElementById('upload-progress-text');
    if (bar) {
      bar.style.width = clamped + '%';
      bar.setAttribute('aria-valuenow', String(clamped));
    }
    if (txt) txt.textContent = text;

    const fileKey = String(text || '').replace(/\s*\(\d+%\)\s*$/, '');
    const milestone = Math.floor(clamped / 25) * 25;
    if (fileKey && fileKey !== lastProgressFileKey) {
      lastProgressFileKey = fileKey;
      lastProgressMilestone = milestone;
      announceStatus(text, { politeness: 'polite', dedupeKey: 'progress' });
    } else if (milestone > lastProgressMilestone && milestone > 0) {
      lastProgressMilestone = milestone;
      announceStatus(text, { politeness: 'polite', dedupeKey: 'progress' });
    }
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

  let sessionExpired = false;
  const STORAGE_AUTH_ERROR_CODES = new Set(['STORAGE_AUTH_ERROR', 'STORAGE_FORBIDDEN']);
  const SESSION_EXPIRED_MESSAGE = 'Your admin session has expired. Sign in again to continue.';

  function isStorageAuthError(data) {
    return Boolean(data && typeof data.code === 'string' && STORAGE_AUTH_ERROR_CODES.has(data.code));
  }

  function isLoginRedirectUrl(responseUrl) {
    if (!responseUrl) return false;
    const lower = String(responseUrl).toLowerCase();
    return lower.includes('/cdn-cgi/access/login') ||
      lower.includes('cloudflareaccess.com') ||
      lower.includes('/login');
  }

  function isHtmlPayload(contentType, rawText) {
    const ct = String(contentType || '').toLowerCase();
    if (ct.includes('text/html')) return true;
    const trimmed = String(rawText || '').trim().toLowerCase();
    return trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html');
  }

  function classifySessionExpiry({ status, contentType, redirected, responseURL, data, rawText }) {
    if (isStorageAuthError(data)) return false;
    if (status === 401) return true;
    if (isLoginRedirectUrl(responseURL)) return true;
    if (isHtmlPayload(contentType, rawText)) return true;
    if (redirected && !String(contentType || '').toLowerCase().includes('application/json')) {
      return true;
    }
    return false;
  }

  function showSessionExpiredBanner(message) {
    sessionExpired = true;
    const banner = document.getElementById('session-expired-banner');
    const msgEl = document.getElementById('session-expired-message');
    const text = message || SESSION_EXPIRED_MESSAGE;
    if (msgEl) msgEl.textContent = text;
    if (banner) {
      banner.hidden = false;
    }
    announceStatus(text, { politeness: 'assertive', dedupeKey: 'session-expired' });
    if (typeof syncStickyToolbarHeight === 'function') syncStickyToolbarHeight();
  }

  function reloadAdminSession() {
    const hash = window.location.hash || '';
    if (window.location.pathname === '/admin') {
      window.location.reload();
    } else {
      window.location.assign('/admin' + hash);
    }
  }

  function createSessionExpiredError(status, data) {
    showSessionExpiredBanner(SESSION_EXPIRED_MESSAGE);
    const err = new Error(SESSION_EXPIRED_MESSAGE);
    err.status = status || 401;
    err.data = data || null;
    err.isSessionExpired = true;
    return err;
  }

  // Shared client API fetch with Content-Type check, session-expiry guard, Retry-After handling, and structured errors
  async function apiFetch(url, options = {}) {
    const res = await fetch(url, options);
    const contentType = (res.headers && typeof res.headers.get === 'function')
      ? (res.headers.get('content-type') || '')
      : '';
    let data = null;
    let rawText = '';

    if (contentType.includes('application/json')) {
      data = await res.json().catch(() => null);
    } else {
      rawText = await res.text().catch(() => '');
      if (rawText) {
        try { data = JSON.parse(rawText); } catch (e) { data = null; }
      }
    }

    const isApiCall = String(url || '').includes('/admin/api');
    if (isApiCall && classifySessionExpiry({
      status: res.status,
      contentType,
      redirected: Boolean(res.redirected),
      responseURL: res.url || '',
      data,
      rawText,
    })) {
      throw createSessionExpiredError(res.status, data);
    }

    if (!res.ok) {
      const retryAfterHeader = (res.headers && typeof res.headers.get === 'function')
        ? res.headers.get('retry-after')
        : null;
      const retryAfter = (data && data.retryAfter) || (retryAfterHeader ? parseInt(retryAfterHeader, 10) : null);
      const safeRaw = (!isHtmlPayload(contentType, rawText) && !/^\\s*</.test(rawText)) ? rawText.trim() : '';
      let msg = (data && (data.error || data.message)) || safeRaw || ('HTTP ' + res.status);
      if (res.status === 429 && retryAfter) {
        msg = msg + ' (retry in ' + retryAfter + 's)';
      }
      const err = new Error(msg);
      err.status = res.status;
      err.retryAfter = retryAfter;
      err.data = data;
      throw err;
    }

    if (isApiCall && data === null && res.status !== 204) {
      const err = new Error('Unexpected non-JSON response (HTTP ' + res.status + ')');
      err.status = res.status;
      err.data = null;
      throw err;
    }

    return data !== null ? data : {};
  }

  function renderErrorState(container, message, retryTarget, options = {}) {
    if (!container) return;
    const isExpired = Boolean(options.isSessionExpired || sessionExpired);
    const displayMsg = isExpired ? SESSION_EXPIRED_MESSAGE : (message || 'Request failed');
    const safeMsg = eHtml(displayMsg);
    const safeTarget = eAttr(retryTarget || '');
    const actionBtn = isExpired
      ? '<button type="button" class="btn btn-primary btn-mini" data-action="reload-session">Sign in again</button>'
      : (safeTarget ? '<button type="button" class="btn btn-secondary btn-mini" data-action="retry-load" data-retry-target="' + safeTarget + '">Retry</button>' : '');
    container.innerHTML =
      '<div class="error-banner" role="alert">' +
      '<div class="error-banner-msg">' + safeMsg + '</div>' +
      actionBtn +
      '</div>';
    announceStatus(displayMsg, { politeness: 'assertive', dedupeKey: 'error-' + retryTarget });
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
      const data = await apiFetch(url, fetchOpts);
      if (validate) {
        const validationError = validate(data);
        if (validationError) throw new Error(validationError);
      }
      if (onSuccess) await onSuccess(data);
      return data;
    } catch (e) {
      const data = (e && e.data) || {};
      const msg = (e && e.message) ? e.message : (data.error || data.message || errorFallback);
      showToast(alertPrefix + msg, 'error');
      return null;
    } finally {
      hideLoader();
    }
  }

  async function runBulkFileOp({ loaderText, progressVerb, failureLabel, successVerb, items: customItems, task, onComplete }) {
    showLoader(loaderText);
    showProgress(true);
    const items = Array.isArray(customItems) ? customItems : Array.from(selectedFiles);
    const total = items.length;
    const failedItems = [];
    const failedPaths = new Set();
    let changedCount = 0;
    let unchangedCount = 0;
    let abortedBySessionExpiry = false;
    let i = 0;
    for (const p of items) {
      const name = p.split('/').pop() || p;
      updateProgress((i / total) * 100, progressVerb + ' ' + (i + 1) + '/' + total + ': ' + name);
      try {
        const result = await task(p);
        if (result === false) {
          failedItems.push({ path: p, name, error: 'Operation failed' });
          failedPaths.add(p);
        } else if (result === 'unchanged') {
          unchangedCount++;
        } else {
          changedCount++;
        }
      } catch (e) {
        if (e && e.isSessionExpired) {
          abortedBySessionExpiry = true;
          for (let j = i; j < items.length; j++) {
            failedPaths.add(items[j]);
          }
          break;
        }
        failedItems.push({ path: p, name, error: (e && e.message) ? e.message : 'Operation failed' });
        failedPaths.add(p);
      }
      i++;
    }
    showProgress(false);
    hideLoader();

    selectedFiles = failedPaths;
    updateBulkToolbar();
    if (abortedBySessionExpiry) {
      showToast(SESSION_EXPIRED_MESSAGE, 'error');
      return;
    }
    await loadFiles(currentPath, { preserveSelection: true });

    if (onComplete) {
      onComplete({ total, changedCount, unchangedCount, failedItems });
    } else if (failedItems.length > 0) {
      const label = failureLabel || progressVerb;
      const summary = failedItems.map(item => item.name + ' (' + item.error + ')').join(', ');
      showToast(label + ' finished with ' + failedItems.length + '/' + total + ' failure' + (failedItems.length === 1 ? '' : 's') + ': ' + summary, 'error');
    } else if (total > 0) {
      if (unchangedCount > 0 && changedCount === 0) {
        showToast('No filenames changed (' + unchangedCount + ' unchanged)', 'info');
      } else if (unchangedCount > 0) {
        const prefix = successVerb || (progressVerb + ' completed for');
        showToast(prefix + ' ' + changedCount + ' ' + (changedCount === 1 ? 'item' : 'items') + ' (' + unchangedCount + ' unchanged)', 'success');
      } else if (successVerb) {
        showToast(successVerb + ' ' + total + ' ' + (total === 1 ? 'item' : 'items'), 'success');
      } else {
        showToast(progressVerb + ' completed for ' + total + ' item' + (total === 1 ? '' : 's'), 'success');
      }
    }
  }

  async function copyWithFeedback(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
      const isInput = btn && btn.tagName === 'INPUT';

      if (!btn || isInput) {
        showToast('Copied to clipboard', 'success');
      } else {
        const oldText = btn.textContent;
        btn.textContent = 'Copied';
        btn.classList.add('is-copied');
        announceStatus('Copied to clipboard', { politeness: 'polite', dedupeKey: 'copy' });
        setTimeout(() => {
          btn.textContent = oldText;
          btn.classList.remove('is-copied');
        }, 1500);
      }
    } catch (err) {
      showToast('Failed to copy', 'error');
    }
  }
`;
