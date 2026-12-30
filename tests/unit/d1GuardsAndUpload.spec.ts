import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnvironment } from '../../src/types/env';
import repoApi from '../../src/routes/admin/api/repos';
import statsApi from '../../src/routes/admin/api/stats';
import auditApi from '../../src/routes/admin/api/audit';
import mutateApi from '../../src/routes/admin/api/files/mutate';
import uploadApi from '../../src/routes/admin/api/upload';
import { githubService } from '../../src/services/github';
import { invalidateRepoCache } from '../../src/services/repoRouter';
import { NAVIGATION } from '../../src/routes/admin/scripts/navigation';
import { FILE_ACTIONS } from '../../src/routes/admin/scripts/actions/fileActions';
import { PARTIALS } from '../../src/routes/admin/partials';

const createTestAdminApiApp = () => {
  const app = new Hono<AppEnvironment>();
  app.use('*', async (c, next) => {
    c.set('user', { email: 'admin@example.test' });
    await next();
  });
  app.route('/repos', repoApi);
  app.route('/stats', statsApi);
  app.route('/audit', auditApi);
  app.route('/files', mutateApi);
  app.route('/upload', uploadApi);
  return app;
};

describe('Shared requireD1 middleware & Admin API error unification', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    invalidateRepoCache();
  });

  const expectedBody = {
    error: 'Database (D1) is not configured for this deployment',
    code: 'DB_UNAVAILABLE',
    retryable: false,
  };

  it('returns HTTP 503 DB_UNAVAILABLE on all D1-dependent Admin API routes when DB is unset', async () => {
    const app = createTestAdminApiApp();
    const envWithoutDb: any = {
      GITHUB_USER: 'u',
      GITHUB_REPO: 'r',
      GITHUB_BRANCH: 'main',
      GITHUB_TOKEN: 'ghp_test',
    };
    const ctx: any = { waitUntil: () => {} };

    const createRepoSpy = vi.spyOn(githubService, 'createRepository');
    const putFileSpy = vi.spyOn(githubService, 'putFile');

    const guardedRequests: Request[] = [
      new Request('http://localhost/audit'),
      new Request('http://localhost/stats/tokens'),
      new Request('http://localhost/stats/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'ci' }),
      }),
      new Request('http://localhost/stats/tokens/gt_12345678', { method: 'DELETE' }),
      new Request('http://localhost/files/mutate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'rename', path: 'a.png', newPath: 'b.png' }),
      }),
      new Request('http://localhost/files/a.png/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetDir: 'sub' }),
      }),
      new Request('http://localhost/files/migrations/task-1'),
      new Request('http://localhost/repos/route/write', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo: 'fallback' }),
      }),
      new Request('http://localhost/repos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'v2', owner: 'u', name: 'r2' }),
      }),
      new Request('http://localhost/repos/v2', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'readonly' }),
      }),
      new Request('http://localhost/repos/v2/sync', { method: 'POST' }),
      new Request('http://localhost/repos/v2', { method: 'DELETE' }),
      new Request('http://localhost/repos/v2/migrate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetRepo: 'v3' }),
      }),
      new Request('http://localhost/repos/migrations/job-1'),
      new Request('http://localhost/repos/migrations/job-1/resume', { method: 'POST' }),
    ];

    for (const req of guardedRequests) {
      const res = await app.fetch(req, envWithoutDb, ctx);
      expect(res.status, `${req.method} ${req.url}`).toBe(503);
      expect(await res.json(), `${req.method} ${req.url}`).toEqual(expectedBody);
    }

    expect(createRepoSpy).not.toHaveBeenCalled();
    expect(putFileSpy).not.toHaveBeenCalled();
  });

  it('keeps read-only and GitHub-only routes operational without DB', async () => {
    const app = createTestAdminApiApp();
    const envWithoutDb: any = {
      GITHUB_USER: 'u',
      GITHUB_REPO: 'r',
      GITHUB_BRANCH: 'main',
      GITHUB_TOKEN: 'ghp_test',
    };
    const ctx: any = { waitUntil: () => {} };

    vi.spyOn(githubService, 'putFile').mockResolvedValue(new Response('{}', { status: 201 }));
    vi.spyOn(githubService, 'getFile').mockResolvedValue({
      name: 'a.png',
      path: 'a.png',
      sha: 'sha1',
      size: 10,
      url: '',
      html_url: '',
      git_url: '',
      download_url: '',
      type: 'file',
    });
    vi.spyOn(githubService, 'deleteFile').mockResolvedValue(new Response('{}', { status: 200 }));

    const statsRes = await app.fetch(new Request('http://localhost/stats'), envWithoutDb, ctx);
    expect(statsRes.status).toBe(200);

    const reposRes = await app.fetch(new Request('http://localhost/repos'), envWithoutDb, ctx);
    expect(reposRes.status).toBe(200);

    const mkdirRes = await app.fetch(
      new Request('http://localhost/files/mkdir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'folder-a' }),
      }),
      envWithoutDb,
      ctx,
    );
    expect(mkdirRes.status).toBe(200);

    const delRes = await app.fetch(
      new Request('http://localhost/files/a.png', { method: 'DELETE' }),
      envWithoutDb,
      ctx,
    );
    expect(delRes.status).toBe(200);
  });

  it('returns structured { error, code, retryable } on upload validation errors and accepts image/vnd.microsoft.icon for .ico', async () => {
    const app = createTestAdminApiApp();
    const envWithoutDb: any = {
      GITHUB_USER: 'u',
      GITHUB_REPO: 'r',
      GITHUB_BRANCH: 'main',
      GITHUB_TOKEN: 'ghp_test',
    };
    const ctx: any = { waitUntil: () => {} };

    // 1. Unsupported extension
    const fdExt = new FormData();
    fdExt.append('file', new File(['hello'], 'notes.txt', { type: 'text/plain' }));
    const resExt = await app.fetch(
      new Request('http://localhost/upload', { method: 'POST', body: fdExt }),
      envWithoutDb,
      ctx,
    );
    expect(resExt.status).toBe(400);
    expect(await resExt.json()).toMatchObject({
      error: expect.any(String),
      code: 'UNSUPPORTED_FILE_EXTENSION',
      retryable: false,
    });

    // 2. Content mismatch
    const fdMismatch = new FormData();
    fdMismatch.append('file', new File(['not-a-png'], 'bad.png', { type: 'image/png' }));
    const resMismatch = await app.fetch(
      new Request('http://localhost/upload', { method: 'POST', body: fdMismatch }),
      envWithoutDb,
      ctx,
    );
    expect(resMismatch.status).toBe(400);
    expect(await resMismatch.json()).toEqual({
      error: 'File content does not match extension',
      code: 'MIME_CONTENT_MISMATCH',
      retryable: false,
    });

    // 3. Valid .ico with browser MIME image/vnd.microsoft.icon succeeds
    vi.spyOn(githubService, 'putFile').mockResolvedValue(new Response('{}', { status: 201 }));
    const icoBytes = new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10]);
    const fdIco = new FormData();
    fdIco.append('file', new File([icoBytes], 'favicon.ico', { type: 'image/vnd.microsoft.icon' }));
    const resIco = await app.fetch(
      new Request('http://localhost/upload', { method: 'POST', body: fdIco }),
      envWithoutDb,
      ctx,
    );
    expect(resIco.status).toBe(200);
  });

  it('returns currentWriteId on repo mutations and renders UI guards for non-active repos & edit statuses', async () => {
    const reposRows = [
      {
        id: 'repo-1',
        owner: 'o',
        name: 'n1',
        branch: 'main',
        status: 'active',
        created_at: '',
        used_bytes: 0,
        file_count: 0,
        capacity_limit_bytes: 1000,
        token_secret_name: 'GITHUB_TOKEN',
      },
    ];
    let currentWrite = 'repo-1';
    const mockDb: any = {
      batch: async () => [
        { results: reposRows },
        { results: [] },
        { results: currentWrite ? [{ value: currentWrite }] : [] },
      ],
      prepare: (sql: string) => ({
        bind: (...args: any[]) => ({
          run: async () => {
            if (sql.includes('INSERT INTO system_config')) {
              currentWrite = args[1];
            }
            return { success: true };
          },
          first: async () => null,
          all: async () => ({ results: [] }),
        }),
        all: async () => ({ results: reposRows }),
      }),
    };

    const app = createTestAdminApiApp();
    const ctx: any = { waitUntil: () => {} };

    const putRes = await app.fetch(
      new Request('http://localhost/repos/repo-1', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'full' }),
      }),
      { DB: mockDb } as any,
      ctx,
    );
    expect(putRes.status).toBe(200);
    const putBody: any = await putRes.json();
    expect(putBody.currentWriteId).toBe('repo-1');
    expect(Array.isArray(putBody.repos)).toBe(true);

    // UI guards & refresh wiring
    expect(NAVIGATION).toContain(
      'disabled title="Only active repositories can be set as the write target"',
    );
    expect(NAVIGATION).toContain("if (v === 'repos')");
    expect(NAVIGATION).toContain('loadRepos();');
    expect(NAVIGATION).toContain('loadStats();');
    expect(FILE_ACTIONS).toContain("if (typeof loadStats === 'function') loadStats();");

    const modalsHtml = PARTIALS.modals;
    expect(modalsHtml).toContain('<option value="full">Full</option>');
    expect(modalsHtml).toContain('<option value="inactive">Inactive</option>');
  });
});
