export const MODALS = `
  const dialogTriggers = new Map();
  const openDialogStack = [];
  let activeConfirmResolver = null;

  function isFocusableVisible(el) {
    if (!el || !el.isConnected || typeof el.focus !== 'function') return false;
    if (el.disabled) return false;
    if (el.offsetParent !== null) return true;
    return typeof el.getClientRects === 'function' && el.getClientRects().length > 0;
  }

  function findFirstFocusable(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return null;
    const selector = 'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
    const candidates = container.querySelectorAll(selector);
    for (const el of candidates) {
      if (isFocusableVisible(el)) {
        return el;
      }
    }
    return null;
  }

  // Shared focus-recovery helpers for async rerenders (WCAG 2.2 SC 2.4.3)
  function captureFocusContext(container, itemSelector = 'tr, .grid-item, .stat-card, .tree-item, .breadcrumb-item') {
    const active = document.activeElement;
    if (!container || !active || !container.contains(active)) {
      return { hadFocus: false, index: -1 };
    }
    const items = Array.from(container.querySelectorAll(itemSelector));
    let index = -1;
    for (let i = 0; i < items.length; i++) {
      if (items[i] === active || items[i].contains(active)) {
        index = i;
        break;
      }
    }
    const dataset = active.dataset || {};
    return {
      hadFocus: true,
      index,
      action: dataset.action || '',
      repoId: dataset.repoId || '',
      tokenId: dataset.tokenId || '',
      path: dataset.path !== undefined ? dataset.path : null,
    };
  }

  function focusNextLogicalTarget(container, context, options = {}) {
    if (!context || !context.hadFocus) return false;
    const active = document.activeElement;
    const activeInContainer = Boolean(container && active && container.contains(active));
    const activeLost = !active || active === document.body || !active.isConnected;
    if (!activeLost && !activeInContainer) {
      return false;
    }
    if (hasOpenDialog()) {
      const topDialog = openDialogStack[openDialogStack.length - 1];
      if (!topDialog || !container || !topDialog.contains(container)) {
        return false;
      }
    }

    const focusIfPossible = (el) => {
      if (el && el.isConnected && typeof el.focus === 'function') {
        el.focus({ preventScroll: false });
        return true;
      }
      return false;
    };

    if (container && typeof container.querySelector === 'function') {
      if (context.repoId) {
        const safeId = context.repoId.replace(/"/g, '\\"');
        if (context.action) {
          const exact = container.querySelector('[data-repo-id="' + safeId + '"][data-action="' + context.action + '"]');
          if (isFocusableVisible(exact) && focusIfPossible(exact)) return true;
        }
        const anyRepoBtn = container.querySelector('[data-repo-id="' + safeId + '"]');
        if (isFocusableVisible(anyRepoBtn) && focusIfPossible(anyRepoBtn)) return true;
      }
      if (context.tokenId) {
        const safeTid = context.tokenId.replace(/"/g, '\\"');
        const exactToken = container.querySelector('[data-token-id="' + safeTid + '"]');
        if (isFocusableVisible(exactToken) && focusIfPossible(exactToken)) return true;
      }
      if (context.path !== null && context.path !== undefined && context.action) {
        const safeP = String(context.path).replace(/"/g, '\\"');
        const exactPath = container.querySelector('[data-action="' + context.action + '"][data-path="' + safeP + '"]');
        if (isFocusableVisible(exactPath) && focusIfPossible(exactPath)) return true;
      }

      const itemSelector = options.itemSelector || 'tbody tr, .grid-item, .stat-card, .tree-item, .breadcrumb-item';
      const items = Array.from(container.querySelectorAll(itemSelector));
      if (items.length > 0 && context.index >= 0) {
        const targetItem = items[Math.min(context.index, items.length - 1)] || items[items.length - 1];
        const nextBtn = (targetItem && isFocusableVisible(targetItem) && targetItem.matches('button, a, input, select, textarea'))
          ? targetItem
          : findFirstFocusable(targetItem);
        if (focusIfPossible(nextBtn)) return true;
      }

      const firstInContainer = findFirstFocusable(container);
      if (focusIfPossible(firstInContainer)) return true;
    }

    if (options.fallbackSelector) {
      const heading = document.querySelector(options.fallbackSelector);
      if (focusIfPossible(heading)) return true;
    }
    const main = document.getElementById('admin-main');
    return focusIfPossible(main);
  }

  async function withFocusRecovery(container, fn, options = {}) {
    const context = captureFocusContext(container, options.itemSelector);
    const result = await fn();
    if (!options.shouldRestore || options.shouldRestore()) {
      focusNextLogicalTarget(container, context, options);
    }
    return result;
  }

  // Dialog-aware live regions (WCAG 2.2 SC 4.1.3)
  function ensureDialogLiveRegions(dialog) {
    if (!dialog) return { polite: null, assertive: null };
    let polite = dialog.querySelector('[data-dialog-live="polite"]');
    if (!polite) {
      polite = document.createElement('div');
      polite.className = 'sr-only';
      polite.setAttribute('role', 'status');
      polite.setAttribute('aria-live', 'polite');
      polite.setAttribute('aria-atomic', 'true');
      polite.setAttribute('data-dialog-live', 'polite');
      dialog.appendChild(polite);
    }
    let assertive = dialog.querySelector('[data-dialog-live="assertive"]');
    if (!assertive) {
      assertive = document.createElement('div');
      assertive.className = 'sr-only';
      assertive.setAttribute('role', 'alert');
      assertive.setAttribute('aria-live', 'assertive');
      assertive.setAttribute('aria-atomic', 'true');
      assertive.setAttribute('data-dialog-live', 'assertive');
      dialog.appendChild(assertive);
    }
    return { polite, assertive };
  }

  function clearDialogLiveRegions(dialog) {
    if (!dialog || typeof dialog.querySelectorAll !== 'function') return;
    dialog.querySelectorAll('[data-dialog-live]').forEach(el => {
      el.textContent = '';
    });
  }

  function getActiveDialogLiveRegion(politeness) {
    while (openDialogStack.length > 0) {
      const top = openDialogStack[openDialogStack.length - 1];
      const isOpen = top && top.isConnected && (top.open || top.hasAttribute('open'));
      if (!isOpen) {
        openDialogStack.pop();
        continue;
      }
      const regions = ensureDialogLiveRegions(top);
      return politeness === 'assertive' ? regions.assertive : regions.polite;
    }
    return null;
  }

  function removeDialogFromStack(dialog) {
    const idx = openDialogStack.lastIndexOf(dialog);
    if (idx !== -1) openDialogStack.splice(idx, 1);
  }

  function restoreFocusAfterDialog(dialog) {
    const trigger = dialogTriggers.get(dialog);
    dialogTriggers.delete(dialog);
    if (trigger && trigger.isConnected && typeof trigger.focus === 'function') {
      trigger.focus();
      return;
    }
    const main = document.getElementById('admin-main');
    if (main && typeof main.focus === 'function') {
      main.focus();
    }
  }

  function reparentSidebarToAside() {
    const aside = document.getElementById('admin-sidebar');
    const nav = document.querySelector('.sidebar-content');
    const menuBtn = document.getElementById('mobile-menu-btn');
    if (aside && nav && nav.parentElement !== aside) {
      const footer = aside.querySelector('.sidebar-footer');
      if (footer) aside.insertBefore(nav, footer);
      else aside.appendChild(nav);
    }
    if (menuBtn) {
      menuBtn.setAttribute('aria-expanded', 'false');
      menuBtn.setAttribute('aria-label', 'Open navigation menu');
    }
  }

  function handleDialogCloseCleanup(dialog) {
    removeDialogFromStack(dialog);
    clearDialogLiveRegions(dialog);
    if (typeof clearFormErrors === 'function') clearFormErrors(dialog);

    const form = typeof dialog.querySelector === 'function' ? dialog.querySelector('form') : null;
    if (form && typeof form.reset === 'function') {
      form.reset();
    }

    if (dialog.id === 'lightbox') {
      const img = document.getElementById('lightbox-img');
      if (img) {
        img.alt = '';
        img.src = '';
      }
      const loading = document.getElementById('lightbox-loading');
      const error = document.getElementById('lightbox-error');
      const dimsEl = document.getElementById('lightbox-meta-dims');
      if (loading) loading.hidden = true;
      if (error) error.hidden = true;
      if (dimsEl) {
        dimsEl.textContent = '';
        dimsEl.hidden = true;
      }
      if (typeof resetLightboxResizeControls === 'function') {
        resetLightboxResizeControls();
      }
    }
    if (dialog.id === 'addTokenModal') {
      const tokenVal = document.getElementById('tokenValue');
      const tokenDisplay = document.getElementById('tokenDisplay');
      const btnGen = document.getElementById('btnGenerateToken');
      const btnCancel = document.getElementById('btnAddTokenCancel');
      if (tokenVal) tokenVal.textContent = '';
      if (tokenDisplay) tokenDisplay.style.display = 'none';
      if (btnGen) btnGen.style.display = 'inline-flex';
      if (btnCancel) btnCancel.textContent = 'Cancel';
    }
    if (dialog.id === 'shareModal') {
      const shareUrl = document.getElementById('shareUrl');
      const shareResult = document.getElementById('shareResult');
      const btnShare = document.getElementById('btn-generate-share');
      if (shareUrl) shareUrl.value = '';
      if (shareResult) shareResult.style.display = 'none';
      if (btnShare) btnShare.textContent = 'Generate & Copy';
    }
    if (dialog.id === 'mobile-nav-dialog') {
      reparentSidebarToAside();
    }
    if (dialog.id === 'confirmModal' && activeConfirmResolver) {
      const resolve = activeConfirmResolver;
      activeConfirmResolver = null;
      resolve(false);
    }
    restoreFocusAfterDialog(dialog);
  }

  function initDialogBehavior(dialog) {
    if (!dialog || dialog.dataset.dialogBound === '1') return;
    dialog.dataset.dialogBound = '1';

    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) {
        closeDialog(dialog.id);
      }
    });

    dialog.addEventListener('input', (e) => {
      const target = e.target;
      if (target && target.id && target.getAttribute && target.getAttribute('aria-invalid') === 'true') {
        if (typeof clearFieldError === 'function') clearFieldError(target.id);
      }
    });

    dialog.addEventListener('close', () => {
      handleDialogCloseCleanup(dialog);
    });
  }

  function openDialog(id) {
    const dialog = document.getElementById(id);
    if (!dialog) return null;
    initDialogBehavior(dialog);
    if (typeof clearFormErrors === 'function') clearFormErrors(dialog);
    ensureDialogLiveRegions(dialog);

    if (document.activeElement && document.activeElement !== document.body) {
      dialogTriggers.set(dialog, document.activeElement);
    }

    removeDialogFromStack(dialog);
    openDialogStack.push(dialog);

    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
      dialog.style.display = 'flex';
    }

    const first = findFirstFocusable(dialog);
    if (first && typeof first.focus === 'function') {
      first.focus();
    } else if (typeof dialog.focus === 'function') {
      dialog.focus();
    }
    return dialog;
  }

  function closeDialog(id) {
    const dialog = document.getElementById(id);
    if (!dialog) return;
    if (typeof dialog.close === 'function') {
      if (dialog.open) dialog.close();
    } else {
      dialog.removeAttribute('open');
      dialog.style.display = 'none';
      handleDialogCloseCleanup(dialog);
    }
  }

  function hasOpenDialog() {
    return Boolean(document.querySelector('dialog[open]'));
  }

  function openConfirmModal(opts) {
    const {
      title,
      message,
      confirmText,
      cancelText,
      danger,
      requireInput = false,
      expectedValue = '',
      inputLabel = 'Type the identifier to confirm',
    } = opts;

    return new Promise((resolve) => {
      const dialog = document.getElementById('confirmModal');
      if (!dialog) return resolve(false);

      const titleEl = document.getElementById('confirmModalTitle');
      const msgEl = document.getElementById('confirmModalMessage');
      const inputWrap = document.getElementById('confirmModalInputWrap');
      const inputLabelEl = document.getElementById('confirmModalInputLabel');
      const inputEl = document.getElementById('confirmModalInput');
      const cancelBtn = document.getElementById('confirmModalCancel');
      const confirmBtn = document.getElementById('confirmModalConfirm');

      if (titleEl) titleEl.textContent = title;
      if (msgEl) msgEl.textContent = message;
      if (inputWrap) inputWrap.style.display = requireInput ? 'flex' : 'none';
      if (requireInput && inputLabelEl) inputLabelEl.textContent = inputLabel;
      if (inputEl) {
        inputEl.value = '';
        inputEl.placeholder = requireInput ? expectedValue : '';
        inputEl.oninput = null;
        inputEl.onkeydown = null;
      }
      if (cancelBtn) cancelBtn.textContent = cancelText;
      if (confirmBtn) {
        confirmBtn.textContent = confirmText;
        confirmBtn.disabled = Boolean(requireInput);
        confirmBtn.className = danger ? 'btn btn-danger' : 'btn btn-primary';
      }

      activeConfirmResolver = resolve;

      const finish = (accepted) => {
        if (!activeConfirmResolver) return;
        const r = activeConfirmResolver;
        activeConfirmResolver = null;
        if (inputEl) {
          inputEl.oninput = null;
          inputEl.onkeydown = null;
        }
        if (cancelBtn) cancelBtn.onclick = null;
        if (confirmBtn) confirmBtn.onclick = null;
        closeDialog('confirmModal');
        r(accepted);
      };

      if (requireInput && inputEl) {
        inputEl.oninput = () => {
          if (confirmBtn) confirmBtn.disabled = inputEl.value !== expectedValue;
        };
        inputEl.onkeydown = (e) => {
          if (e.key === 'Enter' && inputEl.value === expectedValue) {
            e.preventDefault();
            finish(true);
          }
        };
      }
      if (cancelBtn) cancelBtn.onclick = () => finish(false);
      if (confirmBtn) {
        confirmBtn.onclick = () => {
          if (!requireInput || !inputEl || inputEl.value === expectedValue) {
            finish(true);
          }
        };
      }

      openDialog('confirmModal');
    });
  }

  function showConfirm(options = {}) {
    return openConfirmModal({
      title: options.title ?? 'Confirm Action',
      message: options.message ?? 'Are you sure you want to continue?',
      confirmText: options.confirmText ?? 'Confirm',
      cancelText: options.cancelText ?? 'Cancel',
      danger: options.danger ?? false,
      requireInput: false,
    });
  }

  function showPromptConfirm(options = {}) {
    return openConfirmModal({
      title: options.title ?? 'Confirm Deletion',
      message: options.message ?? '',
      expectedValue: options.expectedValue ?? '',
      inputLabel: options.inputLabel ?? 'Type the identifier to confirm',
      confirmText: options.confirmText ?? 'Delete',
      cancelText: options.cancelText ?? 'Cancel',
      danger: options.danger ?? true,
      requireInput: true,
    });
  }

  function openMobileDrawer() {
    const dialog = document.getElementById('mobile-nav-dialog');
    const mount = document.getElementById('mobile-nav-mount');
    const nav = document.querySelector('.sidebar-content');
    const menuBtn = document.getElementById('mobile-menu-btn');
    if (mount && nav && nav.parentElement !== mount) {
      mount.appendChild(nav);
    }
    if (menuBtn) {
      menuBtn.setAttribute('aria-controls', 'mobile-nav-dialog');
      menuBtn.setAttribute('aria-expanded', 'true');
      menuBtn.setAttribute('aria-label', 'Close navigation menu');
    }
    if (dialog) {
      openDialog('mobile-nav-dialog');
    }
  }

  function closeMobileDrawer() {
    const dialog = document.getElementById('mobile-nav-dialog');
    if (dialog && (dialog.open || dialog.hasAttribute('open'))) {
      closeDialog('mobile-nav-dialog');
    } else {
      reparentSidebarToAside();
    }
  }

  function toggleMobileDrawer() {
    const dialog = document.getElementById('mobile-nav-dialog');
    if (dialog && (dialog.open || dialog.hasAttribute('open'))) {
      closeMobileDrawer();
    } else {
      openMobileDrawer();
    }
  }

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const mobileNavMq = window.matchMedia('(max-width: 768px)');
    const onMobileNavMqChange = (e) => {
      if (!e.matches) {
        closeMobileDrawer();
        reparentSidebarToAside();
      }
    };
    if (typeof mobileNavMq.addEventListener === 'function') {
      mobileNavMq.addEventListener('change', onMobileNavMqChange);
    } else if (typeof mobileNavMq.addListener === 'function') {
      mobileNavMq.addListener(onMobileNavMqChange);
    }
  }
`;
