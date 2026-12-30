import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import app from '../../src/index';
import { PARTIALS } from '../../src/routes/admin/partials';
import { CSS } from '../../src/routes/admin/styles';
import { SCRIPTS } from '../../src/routes/admin/scripts';
import { UTILS } from '../../src/routes/admin/scripts/utils';
import { MODALS } from '../../src/routes/admin/scripts/modals';
import { NAVIGATION } from '../../src/routes/admin/scripts/navigation';
import { RENDER } from '../../src/routes/admin/scripts/render';
import { SELECTION } from '../../src/routes/admin/scripts/selection';
import { FILE_ACTIONS } from '../../src/routes/admin/scripts/actions/fileActions';
import { REPO_ACTIONS } from '../../src/routes/admin/scripts/actions/repoActions';
import { SHARE_ACTIONS } from '../../src/routes/admin/scripts/actions/shareActions';
import { TOKEN_ACTIONS } from '../../src/routes/admin/scripts/actions/tokenActions';
import { renderIcon, renderIconButton, renderNavButton } from '../../src/routes/admin/uiHelpers';
import {
  renderTextField,
  renderSelectField,
  renderTextareaField,
  renderFieldsetGroup,
  renderCopyField,
  renderCapacityField,
} from '../../src/routes/admin/formHelpers';
import { generateHMAC } from '../../src/utils/hmac';

describe('HTML Semantics, WCAG 2.2 Accessibility & Responsive Admin UI', () => {
  describe('Page language, landmarks & headings (WCAG 2.2 SC 3.1.1, 1.3.1)', () => {
    it('renders landing page / with lang="en" and a single <main> landmark', async () => {
      const ctx = createExecutionContext();
      const res = await app.fetch(new Request('http://localhost/'), {} as any, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('<html lang="en">');
      expect((html.match(/<main\b/g) || []).length).toBe(1);
      expect(html).toContain('<h1>');
      expect(html).toContain('--text-2: #475569;');
      expect(html).toContain('--primary-text: #A5B4FC;');
    });

    it('renders /admin with lang="en", one <main>, labeled <nav> regions, and ordered headings', async () => {
      const env = {
        ENVIRONMENT: 'production',
        ADMIN_EMAILS: 'admin@example.test',
        SIGN_SECRET: 'inert-test-secret-at-least-16-chars',
      } as any;
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const sig = await generateHMAC(`session:admin@example.test|${exp}`, env.SIGN_SECRET);
      const cookie = `admin_session=admin@example.test.${exp}.${sig}`;

      const ctx = createExecutionContext();
      const res = await app.fetch(
        new Request('https://localhost/admin', { headers: { Cookie: cookie } }),
        env,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      const html = await res.text();

      expect(html).toContain('<html lang="en">');
      expect(html).not.toContain('lang="zh-CN"');
      expect((html.match(/<main\b/g) || []).length).toBe(1);
      expect(html).toContain('aria-label="Admin navigation"');
      expect(html).toContain('aria-label="Breadcrumb"');
      expect(html).toContain('<section class="admin-view" id="main-files"');
      expect(html).toContain('<section class="admin-view" id="main-repos"');
      expect(html).not.toContain('id="main-providers"');
      expect(html).not.toContain('id="nav-providers"');
      expect(html).toContain('<section class="admin-view" id="main-tokens"');
      expect(html).toContain('<section class="admin-view" id="main-audit"');
      expect(html).toContain('<h1');
      expect(html).toContain('<h2');
      expect(html).not.toMatch(/<h[34]\b/);
    });
  });

  describe('Native semantic buttons, icons & images (WCAG 2.2 SC 2.1.1, 1.1.1, 4.1.2)', () => {
    it('renders header logo as <a href="/admin"> and sidebar/breadcrumbs/file triggers as native buttons', () => {
      const header = PARTIALS.header('admin@example.test', 'Gateway');
      expect(header).toContain('<a class="logo" href="/admin">');
      expect(header).toContain('id="mobile-menu-btn"');
      expect(header).toContain('aria-label="Open navigation menu"');
      expect(header).not.toContain('<div class="logo"');

      const sidebar = PARTIALS.sidebar('Gateway');
      expect(sidebar).not.toContain('<div class="tree-item');
      expect(sidebar).toContain('<button type="button"');
      expect(sidebar).toContain('aria-current="page"');

      expect(RENDER).not.toContain('<a class="file-name"');
      expect(RENDER).toContain('<button type="button" class="file-name"');
      expect(RENDER).toContain('<button type="button" class="grid-preview-btn"');
      expect(RENDER).toContain('alt="Preview of ');
      expect(RENDER).toContain('renderDeleteIconBtn(');
    });

    it('emits aria-hidden="true" and focusable="false" on decorative SVGs via uiHelpers', () => {
      const svg = renderIcon('home', 18);
      expect(svg).toContain('aria-hidden="true"');
      expect(svg).toContain('focusable="false"');

      const btn = renderIconButton({
        ariaLabel: 'Close dialog',
        icon: 'close',
      });
      expect(btn).toContain('type="button"');
      expect(btn).toContain('aria-label="Close dialog"');

      const navBtn = renderNavButton({
        icon: 'audit',
        label: 'Audit Logs',
        active: true,
      });
      expect(navBtn).toContain('aria-current="page"');

      const allPartials = Object.values(PARTIALS)
        .map((v) => (typeof v === 'function' ? v('a@b.c', 'App') : v))
        .join('\n');
      const svgs = allPartials.match(/<svg\b[^>]*>/g) || [];
      expect(svgs.length).toBeGreaterThan(0);
      for (const tag of svgs) {
        expect(tag).toContain('aria-hidden="true"');
      }
    });

    it('syncs #lightbox-img alt text in openLightbox and closeLightbox', () => {
      expect(PARTIALS.modals).toContain('id="lightbox-img" class="lightbox-img" src="" alt=""');
      expect(PARTIALS.modals).toContain('aria-label="Close lightbox"');
      expect(FILE_ACTIONS).toContain("img.alt = name ? ('Full preview of ' + name) : ''");
    });
  });

  describe('Accessible forms & persistent visible labels (WCAG 2.2 SC 1.3.1, 3.3.2)', () => {
    it('emits explicit <label for> and aria-describedby via formHelpers', () => {
      const tf = renderTextField({
        id: 'repoId',
        label: 'Repository ID',
        hint: 'Unique ID',
      });
      expect(tf).toContain('for="repoId"');
      expect(tf).toContain('id="repoId"');
      expect(tf).toContain('aria-describedby="repoId-hint"');

      const sf = renderSelectField({
        id: 'shareExpiry',
        label: 'Expiration',
        options: [{ value: '60', label: '1m' }],
      });
      expect(sf).toContain('for="shareExpiry"');

      const ta = renderTextareaField({
        id: 'providerSettings',
        label: 'Settings',
        hint: 'JSON',
        hintId: 'providerSettingsHint',
      });
      expect(ta).toContain('aria-describedby="providerSettingsHint"');

      const fs = renderFieldsetGroup({
        legend: 'Permissions',
        content: '<div>ok</div>',
      });
      expect(fs).toContain('<fieldset');
      expect(fs).toContain('<legend class="form-legend">Permissions</legend>');

      const cf = renderCopyField({ id: 'copy-markdown', label: 'Markdown' });
      expect(cf).toContain('for="copy-markdown"');

      const cap = renderCapacityField({
        valueId: 'editRepoCapacity',
        unitId: 'editRepoCapacityUnit',
        label: 'Capacity Limit',
      });
      expect(cap).toContain('for="editRepoCapacity"');
      expect(cap).toContain('for="editRepoCapacityUnit"');
    });

    it('associates all modal inputs/selects/textareas and #file-search with labels and uses fieldsets', () => {
      expect(PARTIALS.mainFiles).toContain(
        '<label for="file-search" class="sr-only">Search files</label>',
      );
      expect(PARTIALS.modals).toContain('<legend class="form-legend">Permissions</legend>');
      expect(PARTIALS.modals).toContain(
        '<legend class="form-legend">Signed URL (Temporary)</legend>',
      );
      expect(PARTIALS.modals).toContain('for="copy-signed-expiry"');
      expect(PARTIALS.modals).toContain('for="copy-signed"');
      expect(PARTIALS.modals).toContain('for="renameSearch"');
      expect(PARTIALS.modals).toContain('for="renameReplace"');
      expect(PARTIALS.modals).toContain('for="newFolderName"');
      expect(PARTIALS.modals).toContain('for="moveTargetPath"');
      expect(PARTIALS.modals).toContain('for="repoId"');
      expect(PARTIALS.modals).toContain('for="editRepoStatus"');
      expect(PARTIALS.modals).toContain('id="editRepoStatus"');
      expect(PARTIALS.modals).toContain('id="btnCopyToken"');
      expect(RENDER).toContain('function renderFileCheckbox(');
      expect(RENDER).toContain('aria-label="\' + eAttr(label)');
    });
  });

  describe('Native <dialog> modals, live announcer hub & zero native alert/confirm/prompt', () => {
    it('migrates all admin modals and lightbox to <dialog> with aria-labelledby and top-layer popovers', () => {
      for (const id of [
        'lightbox',
        'confirmModal',
        'batchRenameModal',
        'addTokenModal',
        'newFolderModal',
        'moveModal',
        'addRepoModal',
        'editRepoModal',
        'shareModal',
      ]) {
        expect(PARTIALS.modals).toMatch(new RegExp(`<dialog[^>]*id="${id}"[^>]*aria-labelledby=`));
      }
      expect(PARTIALS.modals).toContain('id="toast" popover="manual"');
      expect(PARTIALS.modals).toContain('id="global-loader" popover="manual"');
      expect(PARTIALS.modals).toContain(
        'id="sr-status" class="sr-only" role="status" aria-live="polite" aria-atomic="true"',
      );
      expect(PARTIALS.modals).toContain(
        'id="sr-alert" class="sr-only" role="alert" aria-live="assertive" aria-atomic="true"',
      );
      expect(PARTIALS.modals).toContain('role="progressbar"');
    });

    it('contains zero native alert(), confirm(), or prompt() calls across admin scripts', () => {
      for (const mod of [
        UTILS,
        MODALS,
        NAVIGATION,
        RENDER,
        SELECTION,
        FILE_ACTIONS,
        REPO_ACTIONS,
        SHARE_ACTIONS,
        TOKEN_ACTIONS,
        SCRIPTS,
      ]) {
        expect(mod).not.toMatch(/\b(alert|confirm|prompt)\s*\(/);
      }
    });

    it('removes failure(es) typo and wires announcer to selection, progress, toasts, and token generation', () => {
      expect(SCRIPTS).not.toContain('failure(es)');
      expect(UTILS).toContain('function announceStatus(');
      expect(UTILS).toContain("bar.setAttribute('aria-valuenow'");
      expect(SELECTION).toContain('Selection cleared');
      expect(TOKEN_ACTIONS).toContain('New API token generated');
    });
  });

  describe('WCAG AA semantic contrast tokens, dark mode & responsive UX', () => {
    it('defines role-split contrast tokens and responsive breakpoints without hardcoded light hex overrides', () => {
      expect(CSS).toContain('color-scheme: light dark;');
      expect(CSS).toContain('--text-2: #475569;');
      expect(CSS).toContain('--primary-text: #4338CA;');
      expect(CSS).toContain('--primary-text: #A5B4FC;');
      expect(CSS).toContain('--warning-text: #B45309;');
      expect(CSS).toContain('--warning-text: #FBBF24;');
      expect(CSS).toContain('--badge-info-bg: #E1F0FA;');
      expect(CSS).toContain('--badge-info-text: #0550AE;');
      expect(CSS).toContain('@media (max-width: 1024px)');
      expect(CSS).toContain('@media (max-width: 768px)');
      expect(CSS).toContain('dialog.mobile-nav-dialog');
      expect(CSS).toContain('#main-audit table');
      expect(CSS).toContain('#main-audit td.audit-cell-action');
      expect(CSS).toContain('.tree-item svg');
      expect(CSS).toContain('flex-shrink: 0;');

      expect(PARTIALS.mainFiles).not.toContain('#fffbdd');
      expect(PARTIALS.modals).not.toContain('#fffbdd');
      expect(TOKEN_ACTIONS).not.toContain('#e1f0fa');
      expect(TOKEN_ACTIONS).not.toContain('#0969da');
      expect(TOKEN_ACTIONS).not.toContain('#57606a');
    });

    it('uses semantic tables for files and API tokens, 24px/32px checkbox targets, contextual labels, and <form novalidate> modals', () => {
      expect(RENDER).toContain(
        '<div class="table-scroll"><table class="file-table" aria-label="Files">',
      );
      expect(RENDER).toContain('<th scope="col">Name</th>');
      expect(RENDER).toContain('grid-checkbox-hit');
      expect(RENDER).not.toContain('position:absolute;top:10px;left:10px');
      expect(CSS).toContain('.grid-checkbox-hit');
      expect(CSS).toContain('.file-checkbox,');
      expect(TOKEN_ACTIONS).toContain(
        '<div class="table-scroll"><table class="token-table" aria-label="API tokens">',
      );
      expect(TOKEN_ACTIONS).toContain('<th scope="col">Token Detail</th>');
      expect(UTILS).toContain('function renderActionButton(');
      expect(PARTIALS.modals).toContain('id="btn-copy-signed"');
      expect(PARTIALS.modals).toContain('aria-label="Copy Generated Signed URL"');
      expect(PARTIALS.modals).toContain('aria-label="Copy generated API token"');
      for (const handler of [
        'applyBatchRename()',
        'generateToken()',
        'createNewFolder()',
        'bulkMove()',
        'addRepo()',
        'updateRepo()',
      ]) {
        expect(PARTIALS.modals).toContain(
          `<form novalidate onsubmit="event.preventDefault(); ${handler}">`,
        );
      }
    });

    it('supports list view actions, client-side view toggle, empty-search recovery, hash routing, and in-place Set Active', () => {
      expect(RENDER).toContain('file-row-actions');
      expect(RENDER).toContain('data-action="clear-search"');
      expect(RENDER).not.toContain('loadFiles(currentPath);');
      expect(NAVIGATION).toContain("window.addEventListener('hashchange'");
      expect(NAVIGATION).toContain('parseHashRoute');
      expect(NAVIGATION).toContain('All Files');
      expect(NAVIGATION).toContain('formatAuditAction');
      expect(REPO_ACTIONS).not.toContain("await loadFiles('')");
    });
  });
});
