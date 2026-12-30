import { describe, it, expect } from 'vitest';
import { CSS } from '../../src/routes/admin/styles';
import { EVENTS } from '../../src/routes/admin/scripts/events';
import { MODALS } from '../../src/routes/admin/scripts/modals';
import { PARTIALS } from '../../src/routes/admin/partials';
import { UTILS } from '../../src/routes/admin/scripts/utils';
import { TOKEN_ACTIONS } from '../../src/routes/admin/scripts/actions/tokenActions';
import { renderTextField, renderCapacityField } from '../../src/routes/admin/formHelpers';

describe('Admin UI Accessibility (Focus-Visible & Keyboard Shortcuts)', () => {
  describe('Focus-visible CSS (WCAG 2.2 SC 2.4.7 / C40 / C45)', () => {
    it('removes outline: none from :focus rules', () => {
      expect(CSS).not.toMatch(/:focus\s*\{[^}]*outline:\s*none/i);
    });

    it('defines a shared two-color :focus-visible indicator using --focus-ring and --focus-halo across interactive controls', () => {
      expect(CSS).toContain(':focus-visible');
      expect(CSS).toContain('--focus-ring: #4F46E5;');
      expect(CSS).toContain('--focus-ring: #818CF8;');
      expect(CSS).toContain('outline: 2px solid var(--focus-ring);');
      expect(CSS).toContain('outline-offset: 2px;');
      expect(CSS).toContain('box-shadow: 0 0 0 4px var(--focus-halo, var(--surface));');
      expect(CSS).toContain('.table-scroll:focus-visible');
      expect(CSS).toContain('dialog#lightbox');
      for (const selector of [
        'a:focus-visible',
        'button:focus-visible',
        'input:focus-visible',
        'select:focus-visible',
        'textarea:focus-visible',
        '[tabindex]:not([tabindex="-1"]):focus-visible',
        '.btn:focus-visible',
        '.tree-item:focus-visible',
        '.breadcrumb-item:focus-visible',
        '.file-name:focus-visible',
      ]) {
        expect(CSS).toContain(selector);
      }
    });
  });

  describe('Semantic contrast tokens, sticky toolbar reflow & keyboard-scrollable regions', () => {
    it('defines WCAG 1.4.11 non-text contrast tokens and .is-copied semantic feedback classes', () => {
      expect(CSS).toContain('--control-border: #64748B;');
      expect(CSS).toContain('--lightbox-border: #94A3B8;');
      expect(CSS).toContain('--lightbox-success-text: #4ADE80;');
      expect(CSS).toContain('.btn.is-copied');
      expect(CSS).toContain('.lightbox-sidebar .btn.is-copied');
      expect(UTILS).toContain("btn.classList.add('is-copied')");
      expect(UTILS).toContain("btn.classList.remove('is-copied')");
      expect(UTILS).not.toContain('#2da44e');
    });

    it('wraps Files sticky toolbars in .sticky-toolbar-stack with ResizeObserver sync and short-viewport reflow', () => {
      expect(PARTIALS.mainFiles).toContain('<div class="sticky-toolbar-stack">');
      expect(CSS).toContain('.sticky-toolbar-stack');
      expect(CSS).toContain('scroll-padding-top: calc(var(--sticky-toolbar-height, 72px) + 12px);');
      expect(CSS).toContain('@media (max-width: 768px), (max-height: 500px)');
      expect(UTILS).toContain('function syncStickyToolbarHeight()');
      expect(UTILS).toContain('function initStickyToolbarObserver()');
    });

    it('makes audit table container keyboard-focusable with region role and header scopes', () => {
      expect(PARTIALS.mainAudit).toContain(
        '<div class="file-list-card table-scroll" tabindex="0" role="region" aria-label="Audit logs table">',
      );
      expect(PARTIALS.mainAudit).toContain('<th scope="col">Time</th>');
      expect(PARTIALS.mainAudit).toContain('<th scope="col">Action</th>');
    });
  });

  describe('Native mobile nav dialog, dialog-aware live regions & focus recovery', () => {
    it('uses native <dialog id="mobile-nav-dialog"> without legacy #sidebar-backdrop', () => {
      const headerHtml = PARTIALS.header('admin@example.com', 'Edge Image Gateway');
      expect(PARTIALS.modals).toContain('<dialog id="mobile-nav-dialog" class="mobile-nav-dialog"');
      expect(headerHtml).toContain('aria-controls="mobile-nav-dialog"');
      expect(PARTIALS.modals).not.toContain('id="sidebar-backdrop"');
      expect(MODALS).toContain("document.getElementById('mobile-nav-dialog')");
      expect(MODALS).toContain("window.matchMedia('(max-width: 768px)')");
    });

    it('routes announcements into top-layer dialog live regions when a modal is open', () => {
      expect(MODALS).toContain('function ensureDialogLiveRegions(dialog)');
      expect(MODALS).toContain('function getActiveDialogLiveRegion(politeness)');
      expect(MODALS).toContain('function clearDialogLiveRegions(dialog)');
      expect(UTILS).toContain("typeof getActiveDialogLiveRegion === 'function'");
    });

    it('provides deterministic focus recovery helpers and moves focus to #btnCopyToken before hiding #btnGenerateToken', () => {
      expect(MODALS).toContain('function captureFocusContext(');
      expect(MODALS).toContain('function focusNextLogicalTarget(');
      expect(MODALS).toContain('async function withFocusRecovery(');
      const focusIdx = TOKEN_ACTIONS.indexOf('copyBtn.focus()');
      const hideIdx = TOKEN_ACTIONS.indexOf("btnGenerate.style.display = 'none'");
      expect(focusIdx).toBeGreaterThan(-1);
      expect(hideIdx).toBeGreaterThan(focusIdx);
    });

    it('renders required field indicators and inline validation error slots in formHelpers', () => {
      const textHtml = renderTextField({ id: 'sampleField', label: 'Sample', required: true });
      expect(textHtml).toContain('required aria-required="true"');
      expect(textHtml).toContain('<span class="required-marker" aria-hidden="true">*</span>');
      expect(textHtml).toContain('<span class="sr-only"> (required)</span>');
      expect(textHtml).toContain('<p id="sampleField-error" class="field-error" hidden></p>');

      const capHtml = renderCapacityField({
        valueId: 'sampleCap',
        unitId: 'sampleCapUnit',
        label: 'Capacity',
        required: true,
      });
      expect(capHtml).toContain('required aria-required="true"');
      expect(capHtml).toContain('<p id="sampleCap-error" class="field-error" hidden></p>');
    });
  });

  describe('Keyboard shortcuts & editable target guards (WCAG 2.2 SC 2.1.4)', () => {
    it('replaces bare / shortcut with Ctrl+K / Cmd+K and guards against editable targets', () => {
      expect(EVENTS).not.toContain("e.key === '/'");
      expect(EVENTS).toContain("(e.ctrlKey || e.metaKey) && e.key && e.key.toLowerCase() === 'k'");
      expect(EVENTS).toContain('function isEditableTarget(el)');
      expect(EVENTS).toContain("tag === 'INPUT'");
      expect(EVENTS).toContain("tag === 'TEXTAREA'");
      expect(EVENTS).toContain("tag === 'SELECT'");
      expect(EVENTS).toContain('el.isContentEditable');
      expect(EVENTS).toContain('isElementVisible(search)');
    });

    it('handles Escape via native <dialog> showModal() and blocks shortcuts while a dialog is open', () => {
      expect(PARTIALS.modals).toContain('<dialog class="modal" id="addRepoModal"');
      expect(PARTIALS.modals).toContain('<dialog class="modal" id="editRepoModal"');
      expect(MODALS).toContain('dialog.showModal()');
      expect(MODALS).toContain('function hasOpenDialog()');
      expect(EVENTS).toContain('hasOpenDialog()');
      expect(EVENTS).toContain('if (dialogOpen) return;');
    });
  });
});
