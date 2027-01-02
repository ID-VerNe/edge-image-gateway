import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { STATE } from '../../src/routes/admin/scripts/state';
import { UTILS } from '../../src/routes/admin/scripts/utils';
import { SELECTION } from '../../src/routes/admin/scripts/selection';
import { RENDER } from '../../src/routes/admin/scripts/render';
import { NAVIGATION } from '../../src/routes/admin/scripts/navigation';

describe('Admin File Browser performance (DOM reuse + 150ms debounce) & session-expiry guard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reuses DOM nodes on debounced search without rewriting container.innerHTML', () => {
    let innerHtmlSetCount = 0;
    const rowNodes: Array<{ dataset: { filePath: string }; hidden: boolean }> = [];
    const emptyStateNode = { id: 'search-empty-state', hidden: true, innerHTML: '' };
    const tableWrapNode = { hidden: false };
    const searchInput = { value: '', focus: vi.fn() };
    const clearBtn = { hidden: true };

    const container: any = {
      className: '',
      _html: '',
      get innerHTML() {
        return this._html;
      },
      set innerHTML(v: string) {
        innerHtmlSetCount++;
        this._html = v;
        rowNodes.length = 0;
        const matches = Array.from(v.matchAll(/data-file-path="([^"]+)"/g));
        for (const match of matches) {
          rowNodes.push({ dataset: { filePath: match[1] }, hidden: false });
        }
      },
      querySelectorAll(sel: string) {
        if (sel === '[data-file-path]') return rowNodes;
        return [];
      },
      querySelector(sel: string) {
        if (sel === '.table-scroll') return tableWrapNode;
        return null;
      },
    };

    const elements: Record<string, any> = {
      'file-container': container,
      'search-empty-state': emptyStateNode,
      'file-search': searchInput,
      'btn-clear-search': clearBtn,
    };

    const fn = new Function(
      'document',
      'window',
      'localStorage',
      'announceStatus',
      'updateBulkToolbar',
      `${STATE}\n${UTILS}\n${SELECTION}\n${RENDER}\n${NAVIGATION}
      return {
        setFiles(list) {
          allFiles = list.map(f => Object.assign({}, f, { _lowerName: f.name.toLowerCase() }));
          renderFileList(allFiles, { preSorted: true });
        },
        filterFiles,
        getVisibleFiles: () => visibleFiles,
        getDomCacheSize: () => fileDomCache.size,
      };`,
    );

    const api = fn(
      {
        getElementById: (id: string) => elements[id] || null,
        querySelectorAll: () => [],
        querySelector: () => null,
      },
      { location: { hash: '', origin: 'https://img.example.com', pathname: '/admin' } },
      { getItem: () => 'list', setItem: () => undefined },
      vi.fn(),
      vi.fn(),
    );

    api.setFiles([
      { name: 'alpha.png', path: 'alpha.png', type: 'file', size: 100 },
      { name: 'beta.jpg', path: 'beta.jpg', type: 'file', size: 200 },
      { name: 'gamma.webp', path: 'gamma.webp', type: 'file', size: 300 },
    ]);

    expect(innerHtmlSetCount).toBe(1);
    expect(api.getDomCacheSize()).toBe(3);
    const firstRowRef = rowNodes[0];

    // Rapid typing should be debounced (150ms)
    api.filterFiles('b');
    api.filterFiles('be');
    api.filterFiles('bet');
    expect(api.getVisibleFiles()).toHaveLength(3); // Not yet applied before 150ms

    vi.advanceTimersByTime(150);

    expect(innerHtmlSetCount).toBe(1); // ZERO innerHTML rewrites during search!
    expect(rowNodes[0]).toBe(firstRowRef); // Exact same DOM node reference reused
    expect(rowNodes[0].hidden).toBe(true); // alpha.png hidden
    expect(rowNodes[1].hidden).toBe(false); // beta.jpg visible
    expect(rowNodes[2].hidden).toBe(true); // gamma.webp hidden
    expect(api.getVisibleFiles().map((f: any) => f.name)).toEqual(['beta.jpg']);
    expect(clearBtn.hidden).toBe(false);

    // Non-matching query shows search-empty-state and hides table without destroying rows
    api.filterFiles('zzz', { immediate: true });
    expect(innerHtmlSetCount).toBe(1);
    expect(tableWrapNode.hidden).toBe(true);
    expect(emptyStateNode.hidden).toBe(false);
    expect(emptyStateNode.innerHTML).toContain('data-action="clear-search"');
  });

  it('classifies session expiry accurately, rejects HTML 200 responses, and does not misclassify STORAGE_AUTH_ERROR or JSON 403', async () => {
    const banner = { hidden: true };
    const msgEl = { textContent: '' };
    const elements: Record<string, any> = {
      'session-expired-banner': banner,
      'session-expired-message': msgEl,
    };

    const fetchMock = vi.fn();
    const loadFilesMock = vi.fn();

    const fn = new Function(
      'document',
      'window',
      'localStorage',
      'fetch',
      'loadFiles',
      'showLoader',
      'hideLoader',
      'showProgress',
      'updateProgress',
      'updateBulkToolbar',
      'showToast',
      `${STATE}\n${UTILS}
      return {
        classifySessionExpiry,
        apiFetch,
        runBulkFileOp,
        selectedFiles,
        isSessionExpired: () => sessionExpired,
      };`,
    );

    const api = fn(
      {
        getElementById: (id: string) => elements[id] || null,
        querySelectorAll: () => [],
        querySelector: () => null,
      },
      { location: { hash: '', origin: 'https://img.example.com', pathname: '/admin' } },
      { getItem: () => null, setItem: () => undefined },
      fetchMock,
      loadFilesMock,
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
    );

    // Classifier matrix
    expect(api.classifySessionExpiry({ status: 401, contentType: 'application/json' })).toBe(true);
    expect(
      api.classifySessionExpiry({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        rawText: '<!DOCTYPE html><html>Sign in</html>',
      }),
    ).toBe(true);
    expect(
      api.classifySessionExpiry({
        status: 200,
        contentType: 'text/plain',
        responseURL: 'https://team.cloudflareaccess.com/cdn-cgi/access/login',
      }),
    ).toBe(true);
    // Upstream storage auth error must NOT be misclassified as admin session expiry
    expect(
      api.classifySessionExpiry({
        status: 401,
        contentType: 'application/json',
        data: { code: 'STORAGE_AUTH_ERROR', error: 'GitHub token invalid' },
      }),
    ).toBe(false);
    // JSON 403 permission error must NOT be misclassified as admin session expiry
    expect(
      api.classifySessionExpiry({
        status: 403,
        contentType: 'application/json',
        data: { error: 'Access denied' },
      }),
    ).toBe(false);

    // apiFetch rejects HTML 200 on /admin/api/* and reveals persistent session banner
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      redirected: true,
      url: 'https://team.cloudflareaccess.com/cdn-cgi/access/login',
      headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'text/html' : null) },
      text: async () => '<!doctype html><html>Cloudflare Access</html>',
    });

    await expect(api.apiFetch('/admin/api/files?prefix=')).rejects.toMatchObject({
      isSessionExpired: true,
    });
    expect(banner.hidden).toBe(false);
    expect(api.isSessionExpired()).toBe(true);

    // runBulkFileOp aborts immediately on session expiry, preserves remaining selectedFiles, and skips loadFiles
    api.selectedFiles.add('a.png');
    api.selectedFiles.add('b.png');
    api.selectedFiles.add('c.png');

    let calls = 0;
    await api.runBulkFileOp({
      loaderText: 'Working...',
      progressVerb: 'Working',
      failureLabel: 'Bulk op',
      successVerb: 'Done',
      task: async () => {
        calls++;
        const err: any = new Error('Session expired');
        err.isSessionExpired = true;
        throw err;
      },
    });

    expect(calls).toBe(1);
    expect(api.selectedFiles.size).toBe(3);
    expect(loadFilesMock).not.toHaveBeenCalled();
  });
});
