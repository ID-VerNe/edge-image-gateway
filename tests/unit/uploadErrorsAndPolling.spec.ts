import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { AppEnvironment } from '../../src/types/env';
import uploadApi from '../../src/routes/admin/api/upload';
import { githubService } from '../../src/services/github';
import { ResolvedRepo } from '../../src/services/repoRouter';
import { FILE_ACTIONS } from '../../src/routes/admin/scripts/actions/fileActions';
import { UTILS } from '../../src/routes/admin/scripts/utils';

const VALID_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);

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
      { waitUntil: () => {} } as any
    );

    expect(res.status).toBe(413);
    const data = await res.json() as any;
    expect(data).toEqual({
      error: 'File too large (max 25MB)',
      code: 'FILE_TOO_LARGE',
      retryable: false,
    });
  });

  it('returns HTTP 413 with structured error when parsed file.size exceeds 25MB without Content-Length header', async () => {
    const app = makeUploadApp();
    const oversized = new File([new Uint8Array(25 * 1024 * 1024 + 1)], 'huge.png', { type: 'image/png' });
    const form = new FormData();
    form.append('file', oversized);

    const res = await app.fetch(
      new Request('http://localhost/admin/api/upload', { method: 'POST', body: form }),
      baseEnv,
      { waitUntil: () => {} } as any
    );

    expect(res.status).toBe(413);
    const data = await res.json() as any;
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
        body: { message: 'Bad credentials for Bearer ghp_super_secret_token_123456' },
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
        new Response(JSON.stringify(tc.body), { status: tc.upstreamStatus, headers: tc.headers })
      );

      const res = await app.fetch(
        new Request('http://localhost/admin/api/upload', { method: 'POST', body: makePngForm() }),
        baseEnv,
        { waitUntil: () => {} } as any
      );

      expect(res.status, `upstream=${tc.upstreamStatus}`).toBe(tc.expectedStatus);
      const data = await res.json() as any;
      expect(data.code).toBe(tc.expectedCode);
      expect(data.retryable).toBe(tc.expectedRetryable);
      expect(typeof data.error).toBe('string');
      expect(data.error).not.toContain('ghp_super_secret_token_123456');
    }
  });

  it('classifies caught network errors as 502 retryable and unknown errors as 500 without leaking secrets or stacks', async () => {
    const app = makeUploadApp();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('fetch failed: network timeout ghp_secret999'));
    const res1 = await app.fetch(
      new Request('http://localhost/admin/api/upload', { method: 'POST', body: makePngForm() }),
      baseEnv,
      { waitUntil: () => {} } as any
    );
    expect(res1.status).toBe(502);
    const data1 = await res1.json() as any;
    expect(data1.code).toBe('STORAGE_NETWORK_ERROR');
    expect(data1.retryable).toBe(true);
    expect(data1.error).not.toContain('ghp_secret999');

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('unexpected internal crash with ghp_secret999'));
    const res2 = await app.fetch(
      new Request('http://localhost/admin/api/upload', { method: 'POST', body: makePngForm() }),
      baseEnv,
      { waitUntil: () => {} } as any
    );
    expect(res2.status).toBe(500);
    const data2 = await res2.json() as any;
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
      new Response(JSON.stringify({ content: 'YmxvYg==\n', encoding: 'base64' }), { status: 200 })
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

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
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
  const createScriptSandbox = (fetchImpl: (url: string, opts?: any) => Promise<any>) => {
    const alerts: string[] = [];
    const elements: Record<string, any> = {
      renameSearch: { value: 'old' },
      renameReplace: { value: 'new' },
      moveTargetPath: { value: 'archive' },
      batchRenameModal: { style: { display: 'flex' } },
      moveModal: { style: { display: 'flex' } },
      'loader-status': { innerText: '' },
      'global-loader': { style: { display: 'none' } },
      'upload-progress-container': { style: { display: 'none' } },
      'upload-progress-bar': { style: { width: '0%' } },
      'upload-progress-text': { style: { display: 'none' }, innerText: '' },
    };
    const selectedFiles = new Set<string>();
    const document = { getElementById: (id: string) => elements[id] || null };
    const alert = (msg: string) => alerts.push(msg);
    const updateBulkToolbar = () => {};
    const loadFiles = () => {};

    const factory = new Function(
      'fetch',
      'document',
      'alert',
      'selectedFiles',
      'currentPath',
      'allFiles',
      'updateBulkToolbar',
      'loadFiles',
      `${UTILS}\n${FILE_ACTIONS}\nreturn { pollMigrationTask, applyBatchRename, bulkMove };`
    );

    const api = factory(fetchImpl, document, alert, selectedFiles, '', [], updateBulkToolbar, loadFiles);
    return { api, alerts, selectedFiles, elements };
  };

  it('pollMigrationTask skips noop, polls until done/failed, and enforces bounded timeout', async () => {
    let calls = 0;
    const { api } = createScriptSandbox(async (url: string) => {
      calls++;
      if (url.includes('t-done')) {
        return { ok: true, json: async () => ({ status: calls >= 2 ? 'done' : 'pending' }) };
      }
      if (url.includes('t-fail')) {
        return { ok: true, json: async () => ({ status: 'failed', error: 'Copy failed (422)' }) };
      }
      return { ok: true, json: async () => ({ status: 'pending' }) };
    });

    expect(await api.pollMigrationTask('noop', 50, 5)).toEqual({ ok: true });
    expect(calls).toBe(0);

    expect(await api.pollMigrationTask('t-done', 500, 5)).toEqual({ ok: true });
    expect(calls).toBe(2);

    expect(await api.pollMigrationTask('t-fail', 500, 5)).toEqual({ ok: false, error: 'Copy failed (422)' });

    expect(await api.pollMigrationTask('t-stuck', 20, 5)).toEqual({ ok: false, error: 'Migration timed out' });
  });

  it('bulkMove checks res.ok, skips noop polling, polls active tasks, and alerts per-file failure reasons', async () => {
    const polledUrls: string[] = [];
    const { api, alerts, selectedFiles } = createScriptSandbox(async (url: string) => {
      if (url.includes('/move')) {
        if (url.includes('ok.png')) return { ok: true, json: async () => ({ success: true, taskId: 'task-ok' }) };
        if (url.includes('same.png')) return { ok: true, json: async () => ({ success: true, taskId: 'noop' }) };
        if (url.includes('bad-req.png')) return { ok: false, json: async () => ({ error: 'Access denied' }) };
        if (url.includes('fail-bg.png')) return { ok: true, json: async () => ({ success: true, taskId: 'task-fail' }) };
      }
      polledUrls.push(url);
      if (url.includes('task-ok')) return { ok: true, json: async () => ({ status: 'done' }) };
      if (url.includes('task-fail')) return { ok: true, json: async () => ({ status: 'failed', error: 'Source file not found' }) };
      return { ok: true, json: async () => ({ status: 'done' }) };
    });

    selectedFiles.add('dir/ok.png');
    selectedFiles.add('archive/same.png');
    selectedFiles.add('dir/bad-req.png');
    selectedFiles.add('dir/fail-bg.png');

    await api.bulkMove();

    expect(polledUrls).toContain('/admin/api/files/migrations/task-ok');
    expect(polledUrls).toContain('/admin/api/files/migrations/task-fail');
    expect(polledUrls.some(u => u.includes('noop'))).toBe(false);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('2/4 failure(s)');
    expect(alerts[0]).toContain('bad-req.png: Access denied');
    expect(alerts[0]).toContain('fail-bg.png: Source file not found');
  });

  it('applyBatchRename polls active tasks and reports per-file failures', async () => {
    const { api, alerts, selectedFiles } = createScriptSandbox(async (url: string, opts?: any) => {
      if (url === '/admin/api/files/mutate') {
        const body = JSON.parse(opts.body);
        if (body.path === 'dir/old-1.png') return { ok: true, json: async () => ({ success: true, taskId: 'ren-1' }) };
        return { ok: false, json: async () => ({ error: 'Invalid path' }) };
      }
      return { ok: true, json: async () => ({ status: 'failed', error: 'Target conflict' }) };
    });

    selectedFiles.add('dir/old-1.png');
    selectedFiles.add('dir/old-2.png');

    await api.applyBatchRename();

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('2/2 failure(s)');
    expect(alerts[0]).toContain('old-1.png: Target conflict');
    expect(alerts[0]).toContain('old-2.png: Invalid path');
  });
});
