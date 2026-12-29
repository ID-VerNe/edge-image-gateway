export const MODALS = `
  const dialogTriggers = new Map();
  let activeConfirmResolver = null;

  function findFirstFocusable(container) {
    if (!container) return null;
    const selector = 'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
    const candidates = container.querySelectorAll(selector);
    for (const el of candidates) {
      if (el.offsetParent !== null || el.getClientRects().length > 0) {
        return el;
      }
    }
    return null;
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

  function initDialogBehavior(dialog) {
    if (!dialog || dialog.dataset.dialogBound === '1') return;
    dialog.dataset.dialogBound = '1';

    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) {
        closeDialog(dialog.id);
      }
    });

    dialog.addEventListener('close', () => {
      if (dialog.id === 'lightbox') {
        const img = document.getElementById('lightbox-img');
        if (img) {
          img.alt = '';
          img.src = '';
        }
      }
      if (dialog.id === 'confirmModal' && activeConfirmResolver) {
        const resolve = activeConfirmResolver;
        activeConfirmResolver = null;
        resolve(false);
      }
      restoreFocusAfterDialog(dialog);
    });
  }

  function openDialog(id) {
    const dialog = document.getElementById(id);
    if (!dialog) return null;
    initDialogBehavior(dialog);

    if (document.activeElement && document.activeElement !== document.body) {
      dialogTriggers.set(dialog, document.activeElement);
    }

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
      restoreFocusAfterDialog(dialog);
    }
  }

  function hasOpenDialog() {
    return Boolean(document.querySelector('dialog[open]'));
  }

  function showConfirm(options = {}) {
    const {
      title = 'Confirm Action',
      message = 'Are you sure you want to continue?',
      confirmText = 'Confirm',
      cancelText = 'Cancel',
      danger = false,
    } = options;

    return new Promise((resolve) => {
      const dialog = document.getElementById('confirmModal');
      if (!dialog) return resolve(false);

      const titleEl = document.getElementById('confirmModalTitle');
      const msgEl = document.getElementById('confirmModalMessage');
      const inputWrap = document.getElementById('confirmModalInputWrap');
      const cancelBtn = document.getElementById('confirmModalCancel');
      const confirmBtn = document.getElementById('confirmModalConfirm');

      if (titleEl) titleEl.textContent = title;
      if (msgEl) msgEl.textContent = message;
      if (inputWrap) inputWrap.style.display = 'none';
      if (cancelBtn) cancelBtn.textContent = cancelText;
      if (confirmBtn) {
        confirmBtn.textContent = confirmText;
        confirmBtn.disabled = false;
        confirmBtn.className = danger ? 'btn btn-danger' : 'btn btn-primary';
      }

      activeConfirmResolver = resolve;

      const finish = (accepted) => {
        if (!activeConfirmResolver) return;
        const r = activeConfirmResolver;
        activeConfirmResolver = null;
        closeDialog('confirmModal');
        r(accepted);
      };

      if (cancelBtn) cancelBtn.onclick = () => finish(false);
      if (confirmBtn) confirmBtn.onclick = () => finish(true);

      openDialog('confirmModal');
    });
  }

  function showPromptConfirm(options = {}) {
    const {
      title = 'Confirm Deletion',
      message = '',
      expectedValue = '',
      inputLabel = 'Type the identifier to confirm',
      confirmText = 'Delete',
      cancelText = 'Cancel',
      danger = true,
    } = options;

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
      if (inputWrap) inputWrap.style.display = 'flex';
      if (inputLabelEl) inputLabelEl.textContent = inputLabel;
      if (inputEl) {
        inputEl.value = '';
        inputEl.placeholder = expectedValue;
      }
      if (cancelBtn) cancelBtn.textContent = cancelText;
      if (confirmBtn) {
        confirmBtn.textContent = confirmText;
        confirmBtn.disabled = true;
        confirmBtn.className = danger ? 'btn btn-danger' : 'btn btn-primary';
      }

      activeConfirmResolver = resolve;

      const finish = (accepted) => {
        if (!activeConfirmResolver) return;
        const r = activeConfirmResolver;
        activeConfirmResolver = null;
        closeDialog('confirmModal');
        r(accepted);
      };

      if (inputEl) {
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
      if (confirmBtn) confirmBtn.onclick = () => {
        if (!inputEl || inputEl.value === expectedValue) finish(true);
      };

      openDialog('confirmModal');
    });
  }

  function openMobileDrawer() {
    const sidebar = document.getElementById('admin-sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    const menuBtn = document.getElementById('mobile-menu-btn');
    if (sidebar) sidebar.classList.add('drawer-open');
    if (backdrop) {
      backdrop.hidden = false;
      backdrop.classList.add('open');
    }
    if (menuBtn) {
      menuBtn.setAttribute('aria-expanded', 'true');
      menuBtn.setAttribute('aria-label', 'Close navigation menu');
    }
  }

  function closeMobileDrawer() {
    const sidebar = document.getElementById('admin-sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    const menuBtn = document.getElementById('mobile-menu-btn');
    if (sidebar) sidebar.classList.remove('drawer-open');
    if (backdrop) {
      backdrop.classList.remove('open');
      backdrop.hidden = true;
    }
    if (menuBtn) {
      menuBtn.setAttribute('aria-expanded', 'false');
      menuBtn.setAttribute('aria-label', 'Open navigation menu');
    }
  }

  function toggleMobileDrawer() {
    const sidebar = document.getElementById('admin-sidebar');
    if (sidebar && sidebar.classList.contains('drawer-open')) {
      closeMobileDrawer();
    } else {
      openMobileDrawer();
    }
  }
`;
