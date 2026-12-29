import { describe, it, expect } from 'vitest';
import { CSS } from '../../src/routes/admin/styles';
import { EVENTS } from '../../src/routes/admin/scripts/events';

describe('Admin UI Accessibility (Focus-Visible & Keyboard Shortcuts)', () => {
  describe('Focus-visible CSS (WCAG 2.2 SC 2.4.7 / C40 / C45)', () => {
    it('removes outline: none from :focus rules', () => {
      expect(CSS).not.toMatch(/:focus\s*\{[^}]*outline:\s*none/i);
    });

    it('defines a shared two-color :focus-visible indicator across interactive controls', () => {
      expect(CSS).toContain(':focus-visible');
      expect(CSS).toContain('outline: 2px solid var(--primary);');
      expect(CSS).toContain('outline-offset: 2px;');
      expect(CSS).toContain('box-shadow: 0 0 0 4px var(--surface);');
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

    it('closes add/edit provider modals on Escape', () => {
      expect(EVENTS).toContain('hideAddProviderModal()');
      expect(EVENTS).toContain('hideEditProviderModal()');
    });
  });
});
