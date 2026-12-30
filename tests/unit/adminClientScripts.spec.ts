import { describe, it, expect } from 'vitest';
import { UTILS } from '../../src/routes/admin/scripts/utils';
import { NAVIGATION } from '../../src/routes/admin/scripts/navigation';
import { SELECTION } from '../../src/routes/admin/scripts/selection';
import { EVENTS } from '../../src/routes/admin/scripts/events';
import { FILE_ACTIONS } from '../../src/routes/admin/scripts/actions/fileActions';
import { REPO_ACTIONS } from '../../src/routes/admin/scripts/actions/repoActions';
import { SHARE_ACTIONS } from '../../src/routes/admin/scripts/actions/shareActions';
import { TOKEN_ACTIONS } from '../../src/routes/admin/scripts/actions/tokenActions';

describe('Admin Client Script Robustness & Helper Consolidation', () => {
  it('defines safeDecode, apiRequest, and runBulkFileOp in utils.ts and removes duplicate safeDecode from navigation.ts', () => {
    expect(UTILS).toContain('function safeDecode(str)');
    expect(UTILS).toContain('async function apiRequest(url, options = {})');
    expect(UTILS).toContain('async function runBulkFileOp(');
    expect(NAVIGATION).not.toContain('function safeDecode(');
  });

  it('guards formatBytes against negative, zero, and non-finite inputs', () => {
    expect(UTILS).toContain('!Number.isFinite(n) || n <= 0');
    expect(UTILS).toContain('Math.max(0, Math.min(sizes.length - 1');
  });

  it('eliminates inline decodeURIComponent try/catch blocks outside utils.ts', () => {
    for (const mod of [
      NAVIGATION,
      SELECTION,
      FILE_ACTIONS,
      REPO_ACTIONS,
      SHARE_ACTIONS,
      TOKEN_ACTIONS,
    ]) {
      expect(mod).not.toContain('decodeURIComponent(');
    }
  });

  it('reads dataset.path in selectAll and selectInvert instead of regex-parsing onchange', () => {
    expect(SELECTION).not.toContain("getAttribute('onchange')");
    expect(SELECTION).toContain('cb.dataset.path');
  });

  it('tracks drag depth with a clamped counter and resets on drop/dragend in events.ts', () => {
    expect(EVENTS).toContain('let dragDepth = 0');
    expect(EVENTS).toContain("document.addEventListener('dragenter'");
    expect(EVENTS).toContain("document.addEventListener('dragleave'");
    expect(EVENTS).toContain("document.addEventListener('dragend'");
    expect(EVENTS).toContain('Math.max(0, dragDepth - 1)');
    expect(EVENTS).not.toContain('e.target === dropzone');
  });

  it('sequences loadFiles with a monotonic request ID and AbortController, ignoring AbortError', () => {
    expect(NAVIGATION).toContain('loadFilesRequestId');
    expect(NAVIGATION).toContain('loadFilesAbortController');
    expect(NAVIGATION).toContain('new AbortController()');
    expect(NAVIGATION).toContain("e.name === 'AbortError'");
  });

  it('encodes path with eUrl and handles clipboard rejections in copyLink', () => {
    expect(SHARE_ACTIONS).toContain('async function copyLink(p)');
    expect(SHARE_ACTIONS).toContain('eUrl(path)');
    expect(SHARE_ACTIONS).toContain("showToast('Failed to copy')");
  });

  it('encodes oldId with encodeURIComponent in updateRepo', () => {
    expect(REPO_ACTIONS).toContain('/admin/api/repos/${encodeURIComponent(oldId)}');
    expect(REPO_ACTIONS).not.toContain('/admin/api/repos/${oldId}');
  });

  it('routes action mutations through apiRequest and batch file operations through runBulkFileOp', () => {
    expect(FILE_ACTIONS).toContain('await apiRequest(');
    expect(FILE_ACTIONS).toContain('await runBulkFileOp(');
    expect(REPO_ACTIONS).toContain('await apiRequest(');
    expect(SHARE_ACTIONS).toContain('await apiRequest(');
    expect(TOKEN_ACTIONS).toContain('await apiRequest(');
  });

  it('guards paste and drag-drop uploads to the Files view when no dialog is open', () => {
    expect(EVENTS).toContain('function canAcceptFileUpload()');
    expect(EVENTS).toContain('if (!canAcceptFileUpload()) return;');
  });

  it('provides folder classification, rename preview, migration polling helper, and filter selection pruning', () => {
    expect(SELECTION).toContain('function classifySelectedItems()');
    expect(SELECTION).toContain('function syncSelectAllCheckbox()');
    expect(FILE_ACTIONS).toContain('function updateBatchRenamePreview()');
    expect(FILE_ACTIONS).toContain('async function waitForMigrationOrThrow(');
    expect(NAVIGATION).toContain('selectedFiles.delete(p)');
  });

  it('splits share modal actions into Copy Link and Regenerate', () => {
    expect(SHARE_ACTIONS).toContain('async function copyShareUrl(btn)');
    expect(SHARE_ACTIONS).toContain('Regenerate');
  });
});
