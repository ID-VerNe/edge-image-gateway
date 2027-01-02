import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnvironment } from '../../src/types/env';
import adminApp from '../../src/routes/admin';
import repoApi from '../../src/routes/admin/api/repos';
import { dbService } from '../../src/services/database';
import * as repoMigration from '../../src/services/repoMigration';
import { invalidateRepoCache } from '../../src/services/repoRouter';
import { generateHMAC } from '../../src/utils/hmac';

function createRepoApp() {
  const app = new Hono<AppEnvironment>();
  app.use('*', async (c, next) => {
    c.set('user', { email: 'admin@example.test' });
    await next();
  });
  app.route('/repos', repoApi);
  return app;
}

describe('Repo migration routes, write-target validation & removed dead admin endpoints', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    invalidateRepoCache();
  });

  describe('GET /admin/api/repos/migrations/:jobId', () => {
    it('returns 200 with persisted migration job state and progress counters from D1', async () => {
      vi.spyOn(dbService, 'getTask').mockResolvedValue({
        id: 'job-123',
        sourcePath: 'dir/file-05.png',
        targetPath: '',
        status: 'paused',
        fileSize: 0,
        sourceRepoId: 'repo-old',
        targetRepoId: 'repo-new',
        totalFiles: 25,
        migratedFiles: 10,
        failedFiles: 1,
        error: JSON.stringify([{ path: 'dir/bad.png', reason: '403' }]),
        startTime: 1700000000000,
        lastUpdate: 1700000060000,
      });

      const app = createRepoApp();
      const res = await app.fetch(new Request('http://localhost/repos/migrations/job-123'), {
        DB: {},
      } as any);

      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body).toEqual({
        jobId: 'job-123',
        sourceRepo: 'repo-old',
        targetRepo: 'repo-new',
        status: 'paused',
        cursor: 'dir/file-05.png',
        total: 25,
        migrated: 10,
        failed: 1,
        errors: [{ path: 'dir/bad.png', reason: '403' }],
        errorCount: 1,
        startedAt: 1700000000000,
        updatedAt: 1700000060000,
      });
    });

    it('returns 404 when migration job is absent in D1', async () => {
      vi.spyOn(dbService, 'getTask').mockResolvedValue(null);
      const app = createRepoApp();
      const res = await app.fetch(new Request('http://localhost/repos/migrations/missing-job'), {
        DB: {},
      } as any);
      expect(res.status).toBe(404);
    });
  });

  describe('POST /admin/api/repos/:id/migrate validation', () => {
    const makeReposDb = (repos: any[]) => ({
      batch: async () => [{ results: repos }, { results: [] }, { results: [] }],
      prepare: () => ({
        bind: () => ({
          run: async () => ({ success: true }),
          first: async () => null,
          all: async () => ({ results: [] }),
        }),
        all: async () => ({ results: repos }),
      }),
    });

    it('rejects self-targeted, same-physical-repo, non-active target, and unknown repos without mutating state', async () => {
      const db = makeReposDb([
        {
          id: 'repo-src',
          owner: 'org',
          name: 'bucket-1',
          branch: 'main',
          status: 'active',
          created_at: '',
          used_bytes: 100,
          file_count: 1,
          capacity_limit_bytes: 1000,
          token_secret_name: 'GITHUB_TOKEN',
        },
        {
          id: 'repo-alias',
          owner: 'ORG',
          name: 'BUCKET-1',
          branch: 'MAIN',
          status: 'active',
          created_at: '',
          used_bytes: 100,
          file_count: 1,
          capacity_limit_bytes: 1000,
          token_secret_name: 'GITHUB_TOKEN',
        },
        {
          id: 'repo-ro',
          owner: 'org',
          name: 'bucket-2',
          branch: 'main',
          status: 'readonly',
          created_at: '',
          used_bytes: 0,
          file_count: 0,
          capacity_limit_bytes: 1000,
          token_secret_name: 'GITHUB_TOKEN',
        },
      ]);
      const upsertSpy = vi.spyOn(dbService, 'upsertRepo');
      const saveSpy = vi.spyOn(repoMigration, 'saveJob');
      const migrateSpy = vi.spyOn(repoMigration, 'migrateRepo');
      const app = createRepoApp();

      const req = (sourceId: string, body: any) =>
        app.fetch(
          new Request(`http://localhost/repos/${sourceId}/migrate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
          { DB: db } as any,
          { waitUntil: () => {} } as any,
        );

      // Missing / empty targetRepo -> 400
      expect((await req('repo-src', { targetRepo: '   ' })).status).toBe(400);
      // Self-targeted -> 400
      expect((await req('repo-src', { targetRepo: 'repo-src' })).status).toBe(400);
      // Unknown source -> 404
      expect((await req('missing-src', { targetRepo: 'repo-ro' })).status).toBe(404);
      // Unknown target -> 404
      expect((await req('repo-src', { targetRepo: 'missing-dst' })).status).toBe(404);
      // Same physical coordinates -> 400
      expect((await req('repo-src', { targetRepo: 'repo-alias' })).status).toBe(400);
      // Non-active target -> 400
      expect((await req('repo-src', { targetRepo: 'repo-ro' })).status).toBe(400);

      expect(upsertSpy).not.toHaveBeenCalled();
      expect(saveSpy).not.toHaveBeenCalled();
      expect(migrateSpy).not.toHaveBeenCalled();
    });
  });

  describe('POST /admin/api/repos/migrations/:jobId/resume', () => {
    it('resumes a paused job from its persisted source_path cursor and schedules migrateRepo', async () => {
      vi.spyOn(dbService, 'getTask').mockResolvedValue({
        id: 'job-456',
        sourcePath: 'album/img-10.jpg',
        targetPath: '',
        status: 'paused',
        fileSize: 0,
        sourceRepoId: 'repo-a',
        targetRepoId: 'repo-b',
        totalFiles: 30,
        migratedFiles: 10,
        failedFiles: 1,
        error: JSON.stringify([{ path: 'album/bad.jpg', reason: '500' }]),
        startTime: 1700000000000,
        lastUpdate: 1700000050000,
      });
      const saveSpy = vi.spyOn(repoMigration, 'saveJob').mockResolvedValue(undefined);
      const migrateSpy = vi.spyOn(repoMigration, 'migrateRepo').mockResolvedValue(undefined);

      const app = createRepoApp();
      const ctx = createExecutionContext();
      const res = await app.fetch(
        new Request('http://localhost/repos/migrations/job-456/resume', {
          method: 'POST',
        }),
        { DB: {} } as any,
        ctx,
      );
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        success: true,
        jobId: 'job-456',
        status: 'running',
        cursor: 'album/img-10.jpg',
      });
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: 'job-456',
          sourceRepo: 'repo-a',
          targetRepo: 'repo-b',
          status: 'running',
          cursor: 'album/img-10.jpg',
          total: 30,
          migrated: 10,
          failed: 1,
          errors: [{ path: 'album/bad.jpg', reason: '500' }],
        }),
        expect.anything(),
      );
      expect(migrateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: 'job-456',
          cursor: 'album/img-10.jpg',
          status: 'running',
          total: 30,
          migrated: 10,
          failed: 1,
        }),
        expect.anything(),
      );
    });

    it('returns 400 when attempting to resume a job that is not paused', async () => {
      vi.spyOn(dbService, 'getTask').mockResolvedValue({
        id: 'job-done',
        sourcePath: 'z.jpg',
        targetPath: '',
        status: 'done',
        fileSize: 0,
        sourceRepoId: 'repo-a',
        targetRepoId: 'repo-b',
        totalFiles: 5,
        migratedFiles: 5,
        failedFiles: 0,
        error: null,
        startTime: 1700000000000,
        lastUpdate: 1700000050000,
      });

      const app = createRepoApp();
      const res = await app.fetch(
        new Request('http://localhost/repos/migrations/job-done/resume', {
          method: 'POST',
        }),
        { DB: {} } as any,
      );
      expect(res.status).toBe(400);
    });
  });

  describe('POST /admin/api/repos/route/write validation', () => {
    const createMockDb = (repos: any[]) => ({
      batch: async () => [{ results: repos }, { results: [] }, { results: [] }],
      prepare: () => ({
        bind: () => ({
          run: async () => ({ success: true }),
          first: async () => null,
          all: async () => ({ results: [] }),
        }),
        all: async () => ({ results: repos }),
      }),
    });

    it('rejects unknown repo with 404 and non-active repo with 400, while allowing active repo or fallback', async () => {
      const db = createMockDb([
        {
          id: 'repo-active',
          owner: 'o',
          name: 'a',
          branch: 'main',
          status: 'active',
          created_at: '',
          used_bytes: 0,
          file_count: 0,
          capacity_limit_bytes: 1000,
          token_secret_name: 'GITHUB_TOKEN',
        },
        {
          id: 'repo-ro',
          owner: 'o',
          name: 'b',
          branch: 'main',
          status: 'readonly',
          created_at: '',
          used_bytes: 0,
          file_count: 0,
          capacity_limit_bytes: 1000,
          token_secret_name: 'GITHUB_TOKEN',
        },
      ]);
      const app = createRepoApp();

      const r404 = await app.fetch(
        new Request('http://localhost/repos/route/write', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repo: 'nonexistent' }),
        }),
        { DB: db } as any,
        { waitUntil: () => {} } as any,
      );
      expect(r404.status).toBe(404);

      const r400 = await app.fetch(
        new Request('http://localhost/repos/route/write', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repo: 'repo-ro' }),
        }),
        { DB: db } as any,
        { waitUntil: () => {} } as any,
      );
      expect(r400.status).toBe(400);

      const r200Active = await app.fetch(
        new Request('http://localhost/repos/route/write', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repo: 'repo-active' }),
        }),
        { DB: db } as any,
        { waitUntil: () => {} } as any,
      );
      expect(r200Active.status).toBe(200);

      const r200Fallback = await app.fetch(
        new Request('http://localhost/repos/route/write', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repo: 'fallback' }),
        }),
        { DB: db } as any,
        { waitUntil: () => {} } as any,
      );
      expect(r200Fallback.status).toBe(200);
    });
  });

  describe('Removed dead admin endpoints return HTTP 404', () => {
    it('returns 404 for /api/providers, /api/stats/cache/purge, and /api/backfill/start', async () => {
      const env = {
        ADMIN_EMAILS: 'admin@example.test',
        SIGN_SECRET: 'inert-test-secret-at-least-16-chars',
      } as any;
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const sig = await generateHMAC(`session:admin@example.test|${exp}`, env.SIGN_SECRET);
      const cookie = `admin_session=admin@example.test.${exp}.${sig}`;

      const providersRes = await adminApp.fetch(
        new Request('https://localhost/api/providers', {
          headers: { Cookie: cookie },
        }),
        env,
        { waitUntil: () => {} } as any,
      );
      expect(providersRes.status).toBe(404);

      const statsPurgeRes = await adminApp.fetch(
        new Request('https://localhost/api/stats/cache/purge', {
          method: 'POST',
          headers: {
            Cookie: cookie,
            Origin: 'https://localhost',
            'Sec-Fetch-Site': 'same-origin',
            'Content-Type': 'application/json',
          },
        }),
        env,
        { waitUntil: () => {} } as any,
      );
      expect(statsPurgeRes.status).toBe(404);

      const backfillRes = await adminApp.fetch(
        new Request('https://localhost/api/backfill/start', {
          method: 'POST',
          headers: {
            Cookie: cookie,
            Origin: 'https://localhost',
            'Sec-Fetch-Site': 'same-origin',
            'Content-Type': 'application/json',
          },
        }),
        env,
        { waitUntil: () => {} } as any,
      );
      expect(backfillRes.status).toBe(404);
    });
  });
});
