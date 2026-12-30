import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { AppEnvironment } from '../../src/types/env';
import uploadApi from '../../src/routes/admin/api/upload';
import { githubService } from '../../src/services/github';
import { ResolvedRepo } from '../../src/services/repoRouter';
import { FILE_ACTIONS } from '../../src/routes/admin/scripts/actions/fileActions';
import { UTILS } from '../../src/routes/admin/scripts/utils';
import { MODALS } from '../../src/routes/admin/scripts/modals';

const VALID_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00,
]);

const baseEnv = {
  GITHUB_USER: 'owner',
  GITHUB_REPO: 'repo',
  GITHUB_BRANCH: 'main',
  GITHUB_TOKEN: 'ghp_super_secret_token_123456',
  APP_URL: 'https://img.example.com',
} as any;

const makeUploadApp = () => {
  const app = new Hono<AppEnvironment>();
  app.route('/admin/api/upload', uploadApi);
  return app;
};

const makePngForm = () => {
  const form = new FormData();
  form.append('file', new File([VALID_PNG], 'sample.png', { type: 'image/png' }));
  form.append('targetDir', 'uploads');
  return form;
};

describe('Structured upload errors (POST /admin/api/upload)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns HTTP 413 with structured error when Content-Length exceeds 25MB', async () => {
    const app = makeUploadApp();
    const res = await app.fetch(
      new Request('http://localhost/admin/api/upload', {
        method: 'POST',
        headers: { 'Content-Length': String(26 * 1024 * 1024) },
        body: 'tiny',
      }),
      baseEnv,
      { waitUntil: () => {} } as any,
    );

    expect(res.status).toBe(413);
    const data = (await res.json()) as any;
    expect(data).toEqual({
      error: 'File too large (max 25MB)',
      code: 'FILE_TOO_LARGE',
      retryable: false,
    });
  });

  it('returns HTTP 413 with structured error when parsed file.size exceeds 25MB without Content-Length header', async () => {
    const app = makeUploadApp();
    const oversized = new File([new Uint8Array(25 * 1024 * 1024 + 1)], 'huge.png', {
      type: 'image/png',
    });
    const form = new FormData();
    form.append('file', oversized);

    const res = await app.fetch(
      new Request('http://localhost/admin/api/upload', {
        method: 'POST',
        body: form,
      }),
      baseEnv,
      { waitUntil: () => {} } as any,
    );

    expect(res.status).toBe(413);
    const data = (await res.json()) as any;
    expect(data.code).toBe('FILE_TOO_LARGE');
    expect(data.retryable).toBe(false);
    expect(typeof data.error).toBe('string');
  });

  it('maps upstream GitHub HTTP statuses to structured { error, code, retryable } responses without leaking tokens', async () => {
    const app = makeUploadApp();
    const cases: Array<{
      upstreamStatus: number;
      headers?: Record<string, string>;
      body: any;
      expectedStatus: number;
      expectedCode: string;
      expectedRetryable: boolean;
    }> = [
      {
        upstreamStatus: 401,
        body: {
          message: 'Bad credentials for Bearer ghp_super_secret_token_123456',
        },
        expectedStatus: 401,
        expectedCode: 'STORAGE_AUTH_ERROR',
        expectedRetryable: false,
      },
      {
        upstreamStatus: 403,
        headers: { 'X-RateLimit-Remaining': '0' },
        body: { message: 'API rate limit exceeded' },
        expectedStatus: 429,
        expectedCode: 'STORAGE_RATE_LIMITED',
        expectedRetryable: true,
      },
      {
        upstreamStatus: 403,
        body: { message: 'Resource not accessible by integration' },
        expectedStatus: 403,
        expectedCode: 'STORAGE_FORBIDDEN',
        expectedRetryable: false,
      },
      {
        upstreamStatus: 409,
        body: { message: 'Conflict on branch' },
        expectedStatus: 409,
        expectedCode: 'STORAGE_CONFLICT',
        expectedRetryable: true,
      },
      {
        upstreamStatus: 422,
        body: { message: 'Invalid request' },
        expectedStatus: 422,
        expectedCode: 'STORAGE_UNPROCESSABLE',
        expectedRetryable: false,
      },
      {
        upstreamStatus: 503,
        body: { message: 'Service Unavailable' },
        expectedStatus: 502,
        expectedCode: 'STORAGE_UPSTREAM_ERROR',
        expectedRetryable: true,
      },
    ];

    for (const tc of cases) {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify(tc.body), {
          status: tc.upstreamStatus,
          headers: tc.headers,
        }),
      );

      const res = await app.fetch(
        new Request('http://localhost/admin/api/upload', {
          method: 'POST',
          body: makePngForm(),
        }),
        baseEnv,
        { waitUntil: () => {} } as any,
      );

      expect(res.status, `upstream=${tc.upstreamStatus}`).toBe(tc.expectedStatus);
      const data = (await res.json()) as any;
      expect(data.code).toBe(tc.expectedCode);
      expect(data.retryable).toBe(tc.expectedRetryable);
      expect(typeof data.error).toBe('string');
      expect(data.error).not.toContain('ghp_super_secret_token_123456');
    }
  });

  it('classifies caught network errors as 502 retryable and unknown errors as 500 without leaking secrets or stacks', async () => {
    const app = makeUploadApp();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
      new TypeError('fetch failed: network timeout ghp_secret999'),
    );
    const res1 = await app.fetch(
      new Request('http://localhost/admin/api/upload', {
        method: 'POST',
        body: makePngForm(),
      }),
      baseEnv,
      { waitUntil: () => {} } as any,
    );
    expect(res1.status).toBe(502);
    const data1 = (await res1.json()) as any;
    expect(data1.code).toBe('STORAGE_NETWORK_ERROR');
    expect(data1.retryable).toBe(true);
    expect(data1.error).not.toContain('ghp_secret999');

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
      new Error('unexpected internal crash with ghp_secret999'),
    );
    const res2 = await app.fetch(
      new Request('http://localhost/admin/api/upload', {
        method: 'POST',
        body: makePngForm(),
      }),
      baseEnv,
      { waitUntil: () => {} } as any,
    );
    expect(res2.status).toBe(500);
    const data2 = (await res2.json()) as any;
    expect(data2.code).toBe('UPLOAD_INTERNAL_ERROR');
    expect(data2.retryable).toBe(false);
    expect(data2.error).toBe('Upload failed');
    errSpy.mockRestore();
  });
});

describe('githubService.getFileContentBase64 (>1 MB fallback)', () => {
  const repo: ResolvedRepo = {
    meta: {
      id: 'r1',
      owner: 'owner',
      name: 'repo',
      branch: 'main',
      status: 'active',
      createdAt: '2026-01-01T00:00:00Z',
      sizeBytes: 0,
      fileCount: 0,
      capacityLimitBytes: 1024 * 1024 * 1024,
      tokenSecretName: 'GITHUB_TOKEN',
    },
    token: 'ghp_test',
  };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns stripped inline base64 when content is present', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await githubService.getFileContentBase64('a.png', repo, {
      name: 'a.png',
      path: 'a.png',
      sha: 'sha-1',
      size: 5,
      url: '',
      html_url: '',
      git_url: '',
      download_url: '',
      type: 'file',
      content: 'aGVs\nbG8=\n',
      encoding: 'base64',
    });

    expect(result).toBe('aGVsbG8=');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('falls back to Git Blobs API when content is omitted for >1 MB files', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ content: 'YmxvYg==\n', encoding: 'base64' }), {
        status: 200,
      }),
    );

    const result = await githubService.getFileContentBase64('big.png', repo, {
      name: 'big.png',
      path: 'big.png',
      sha: 'sha-big-1',
      size: 2 * 1024 * 1024,
      url: '',
      html_url: '',
      git_url: '',
      download_url: '',
      type: 'file',
      content: '',
      encoding: 'none',
    });

    expect(result).toBe('YmxvYg==');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/git/blobs/sha-big-1');
  });

  it('falls back to fetchRaw and safely base64-encodes a >1.5 MB payload when Git Blobs API fails', async () => {
    const largeBytes = new Uint8Array(1.5 * 1024 * 1024);
    for (let i = 0; i < largeBytes.length; i++) largeBytes[i] = i & 0xff;

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('not found', { status: 404 })) // Git Blobs API fails
      .mockResolvedValueOnce(new Response(largeBytes, { status: 200 })); // fetchRaw succeeds

    const result = await githubService.getFileContentBase64('huge.png', repo, {
      name: 'huge.png',
      path: 'huge.png',
      sha: 'sha-huge',
      size: largeBytes.length,
      url: '',
      html_url: '',
      git_url: '',
      download_url: '',
      type: 'file',
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(result.length).toBe(Math.ceil(largeBytes.length / 3) * 4);
  });
});

describe('Admin UI batch move/rename polling & failure reporting (fileActions.ts)', () => {
  const jsonRes = (body: any, ok = true, status = ok ? 200 : 400) => ({
    ok,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  });

  const makeEl = (extra: Record<string, any> = {}) => ({
    style: { display: 'none' },
    classList: { add: () => {}, remove: () => {} },
    setAttribute: () => {},
    textContent: '',
    ...extra,
  });

  const createScriptSandbox = (fetchImpl: (url: string, opts?: any) => Promise<any>) => {
    const toasts: Array<{ message: string; variant: string }> = [];
    const elements: Record<string, any> = {
      renameSearch: { value: 'old' },
      renameReplace: { value: 'new' },
      moveTargetPath: { value: 'archive' },
      batchRenameModal: makeEl(),
      moveModal: makeEl(),
      toast: makeEl(),
      'loader-status': makeEl(),
      'global-loader': makeEl(),
      'upload-progress-container': makeEl(),
      'upload-progress-bar': makeEl({ style: { width: '0%' } }),
      'upload-progress-text': makeEl(),
    };
    const selectedFiles = new Set<string>();
    const document = { getElementById: (id: string) => elements[id] || null };
    const openDialog = () => {};
    const closeDialog = () => {};
    const updateBulkToolbar = () => {};
    const loadFiles = async () => {};

    const factory = new Function(
      'fetch',
      'document',
      'openDialog',
      'closeDialog',
      'selectedFiles',
      'currentPath',
      'allFiles',
      'updateBulkToolbar',
      'loadFiles',
      'onToast',
      `${UTILS}
      const _origShowToast = showToast;
      showToast = (m, variant = 'info') => { onToast(m, variant); return _origShowToast(m, variant); };
      ${FILE_ACTIONS}
      return { pollMigrationTask, applyBatchRename, bulkMove };`,
    );

    const api = factory(
      fetchImpl,
      document,
      openDialog,
      closeDialog,
      selectedFiles,
      '',
      [],
      updateBulkToolbar,
      loadFiles,
      (message: string, variant: string) => toasts.push({ message, variant }),
    );
    return { api, toasts, selectedFiles, elements };
  };

  it('pollMigrationTask skips noop, polls until done/failed, and enforces bounded timeout', async () => {
    let calls = 0;
    const { api } = createScriptSandbox(async (url: string) => {
      calls++;
      if (url.includes('t-done')) {
        return jsonRes({ status: calls >= 2 ? 'done' : 'pending' });
      }
      if (url.includes('t-fail')) {
        return jsonRes({ status: 'failed', error: 'Copy failed (422)' });
      }
      return jsonRes({ status: 'pending' });
    });

    expect(await api.pollMigrationTask('noop', 50, 5)).toEqual({ ok: true });
    expect(calls).toBe(0);

    expect(await api.pollMigrationTask('t-done', 500, 5)).toEqual({ ok: true });
    expect(calls).toBe(2);

    expect(await api.pollMigrationTask('t-fail', 500, 5)).toEqual({
      ok: false,
      error: 'Copy failed (422)',
    });

    expect(await api.pollMigrationTask('t-stuck', 20, 5)).toEqual({
      ok: false,
      error: 'Migration timed out',
    });
  });

  it('bulkMove checks res.ok, skips noop polling, polls active tasks, and reports per-file failure reasons', async () => {
    const polledUrls: string[] = [];
    const { api, toasts, selectedFiles } = createScriptSandbox(async (url: string) => {
      if (url.includes('/move')) {
        if (url.includes('ok.png')) return jsonRes({ success: true, taskId: 'task-ok' });
        if (url.includes('same.png')) return jsonRes({ success: true, taskId: 'noop' });
        if (url.includes('bad-req.png')) return jsonRes({ error: 'Access denied' }, false, 403);
        if (url.includes('fail-bg.png')) return jsonRes({ success: true, taskId: 'task-fail' });
      }
      polledUrls.push(url);
      if (url.includes('task-ok')) return jsonRes({ status: 'done' });
      if (url.includes('task-fail'))
        return jsonRes({ status: 'failed', error: 'Source file not found' });
      return jsonRes({ status: 'done' });
    });

    selectedFiles.add('dir/ok.png');
    selectedFiles.add('archive/same.png');
    selectedFiles.add('dir/bad-req.png');
    selectedFiles.add('dir/fail-bg.png');

    await api.bulkMove();

    expect(polledUrls).toContain('/admin/api/files/migrations/task-ok');
    expect(polledUrls).toContain('/admin/api/files/migrations/task-fail');
    expect(polledUrls.some((u) => u.includes('noop'))).toBe(false);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].variant).toBe('error');
    expect(toasts[0].message).toContain('2/4 failures');
    expect(toasts[0].message).toContain('bad-req.png (Access denied)');
    expect(toasts[0].message).toContain('fail-bg.png (Source file not found)');
  });

  it('applyBatchRename polls active tasks and reports per-file failures', async () => {
    const { api, toasts, selectedFiles } = createScriptSandbox(async (url: string, opts?: any) => {
      if (url === '/admin/api/files/mutate') {
        const body = JSON.parse(opts.body);
        if (body.path === 'dir/old-1.png') return jsonRes({ success: true, taskId: 'ren-1' });
        return jsonRes({ error: 'Invalid path' }, false, 400);
      }
      return jsonRes({ status: 'failed', error: 'Target conflict' });
    });

    selectedFiles.add('dir/old-1.png');
    selectedFiles.add('dir/old-2.png');

    await api.applyBatchRename();

    expect(toasts).toHaveLength(1);
    expect(toasts[0].variant).toBe('error');
    expect(toasts[0].message).toContain('2/2 failures');
    expect(toasts[0].message).toContain('old-1.png (Target conflict)');
    expect(toasts[0].message).toContain('old-2.png (Invalid path)');
  });

  it('runBulkFileOp tracks unchanged items separately from processed items', async () => {
    const { api, toasts, selectedFiles } = createScriptSandbox(async () =>
      jsonRes({ success: true, taskId: 'noop' }),
    );

    selectedFiles.add('dir/keep.png');
    await api.applyBatchRename();

    expect(toasts).toHaveLength(1);
    expect(toasts[0].variant).toBe('info');
    expect(toasts[0].message).toContain('No filenames changed (1 unchanged)');
  });

  it('openConfirmModal supports showConfirm and showPromptConfirm Enter confirmation with listener cleanup', async () => {
    const listeners = new Map<string, Set<(...args: any[]) => void>>();
    const makeInteractiveEl = (id: string, extra: Record<string, any> = {}) => {
      const el: any = {
        id,
        dataset: {} as Record<string, string>,
        style: { display: 'none' },
        classList: {
          _set: new Set<string>(),
          add(c: string) {
            this._set.add(c);
          },
          remove(c: string) {
            this._set.delete(c);
          },
          toggle(c: string, force?: boolean) {
            if (force === undefined) {
              if (this._set.has(c)) this._set.delete(c);
              else this._set.add(c);
            } else if (force) this._set.add(c);
            else this._set.delete(c);
          },
        },
        textContent: '',
        value: '',
        placeholder: '',
        disabled: false,
        open: false,
        attributes: {} as Record<string, string>,
        setAttribute(k: string, v: string) {
          this.attributes[k] = v;
        },
        removeAttribute(k: string) {
          delete this.attributes[k];
        },
        focus() {},
        select() {},
        showModal() {
          this.open = true;
        },
        close() {
          this.open = false;
          this.dispatchEvent({ type: 'close' });
        },
        addEventListener(type: string, fn: (...args: any[]) => void) {
          const key = `${id}:${type}`;
          if (!listeners.has(key)) listeners.set(key, new Set());
          listeners.get(key)!.add(fn);
        },
        removeEventListener(type: string, fn: (...args: any[]) => void) {
          listeners.get(`${id}:${type}`)?.delete(fn);
        },
        dispatchEvent(evt: any) {
          for (const fn of Array.from(listeners.get(`${id}:${evt.type}`) || [])) {
            fn(evt);
          }
        },
        querySelector() {
          return null;
        },
        querySelectorAll() {
          return [];
        },
        appendChild() {},
        ...extra,
      };
      return el;
    };

    const modalEl = makeInteractiveEl('confirmModal');
    const titleEl = makeInteractiveEl('confirmModalTitle');
    const msgEl = makeInteractiveEl('confirmModalMessage');
    const okEl = makeInteractiveEl('confirmModalConfirm');
    const cancelEl = makeInteractiveEl('confirmModalCancel');
    const inputWrapEl = makeInteractiveEl('confirmModalInputWrap');
    const inputLabelEl = makeInteractiveEl('confirmModalInputLabel');
    const inputEl = makeInteractiveEl('confirmModalInput');
    const els: Record<string, any> = {
      confirmModal: modalEl,
      confirmModalTitle: titleEl,
      confirmModalMessage: msgEl,
      confirmModalConfirm: okEl,
      confirmModalCancel: cancelEl,
      confirmModalInputWrap: inputWrapEl,
      confirmModalInputLabel: inputLabelEl,
      confirmModalInput: inputEl,
    };

    const doc = {
      getElementById: (id: string) => els[id] || null,
      activeElement: null,
      addEventListener: () => {},
      createElement: (tag: string) => makeInteractiveEl(tag),
      querySelectorAll: () => [],
      querySelector: () => null,
      body: { contains: () => true },
    };
    const win = {
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      addEventListener: () => {},
    };

    const factory = new Function(
      'document',
      'window',
      `${MODALS}
      return { showConfirm, showPromptConfirm };`,
    );
    const modalApi = factory(doc, win);

    const confirmPromise = modalApi.showConfirm({
      title: 'Delete?',
      message: 'Confirm deletion',
      confirmText: 'Delete',
      danger: true,
    });
    expect(modalEl.open).toBe(true);
    expect(okEl.textContent).toBe('Delete');
    okEl.onclick();
    expect(await confirmPromise).toBe(true);
    expect(okEl.onclick).toBeNull();

    const promptPromise = modalApi.showPromptConfirm({
      title: 'Confirm Repo',
      message: 'Type DELETE',
      expectedValue: 'DELETE',
    });
    expect(okEl.disabled).toBe(true);
    inputEl.value = 'DELETE';
    inputEl.oninput();
    expect(okEl.disabled).toBe(false);
    inputEl.onkeydown({ key: 'Enter', preventDefault: () => {} });
    expect(await promptPromise).toBe(true);
    expect(inputEl.onkeydown).toBeNull();
  });
});
