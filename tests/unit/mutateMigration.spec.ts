import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnvironment } from '../../src/types/env';
import mutateApi from '../../src/routes/admin/api/files/mutate';
import { dbService } from '../../src/services/database';

function buildApp(opts: { tokenInfo?: any; userEmail?: string } = {}) {
  const app = new Hono<AppEnvironment>();
  app.use('*', async (c, next) => {
    if (opts.tokenInfo) c.set('tokenInfo', opts.tokenInfo);
    c.set('user', { email: opts.userEmail ?? 'admin@example.com' });
    await next();
  });
  app.route('/admin/api/files', mutateApi);
  return app;
}

describe('enqueueMigrationTask shared helper (POST /mutate rename & POST /:path/move)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('POST /mutate (action=rename) returns noop when path === newPath without touching DB', async () => {
    const upsertSpy = vi.spyOn(dbService, 'upsertTask').mockResolvedValue({ success: true } as any);
    const app = buildApp();
    const ctx = createExecutionContext();

    const res = await app.fetch(
      new Request('http://localhost/admin/api/files/mutate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'rename',
          path: 'album/a.jpg',
          newPath: 'album/a.jpg',
        }),
      }),
      { DB: {} } as any,
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, taskId: 'noop' });
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it('POST /:path/move returns noop when sourcePath === targetPath without touching DB', async () => {
    const upsertSpy = vi.spyOn(dbService, 'upsertTask').mockResolvedValue({ success: true } as any);
    const app = buildApp();
    const ctx = createExecutionContext();

    const res = await app.fetch(
      new Request('http://localhost/admin/api/files/album/a.jpg/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetDir: 'album' }),
      }),
      { DB: {} } as any,
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, taskId: 'noop' });
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it('rejects out-of-prefix paths with HTTP 403 on both /mutate rename and /:path/move', async () => {
    const upsertSpy = vi.spyOn(dbService, 'upsertTask').mockResolvedValue({ success: true } as any);
    const app = buildApp({
      tokenInfo: { pathPrefix: '/allowed' },
      userEmail: 'token:scoped',
    });

    const ctx1 = createExecutionContext();
    const res1 = await app.fetch(
      new Request('http://localhost/admin/api/files/mutate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'rename',
          path: 'allowed/a.jpg',
          newPath: 'forbidden/a.jpg',
        }),
      }),
      { DB: {} } as any,
      ctx1,
    );
    await waitOnExecutionContext(ctx1);
    expect(res1.status).toBe(403);

    const ctx2 = createExecutionContext();
    const res2 = await app.fetch(
      new Request('http://localhost/admin/api/files/allowed/a.jpg/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetDir: 'forbidden' }),
      }),
      { DB: {} } as any,
      ctx2,
    );
    await waitOnExecutionContext(ctx2);
    expect(res2.status).toBe(403);
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it('persists pending MigrationTask and schedules waitUntil on both /mutate rename and /:path/move', async () => {
    const upsertSpy = vi.spyOn(dbService, 'upsertTask').mockResolvedValue({ success: true } as any);
    vi.spyOn(dbService, 'getTask').mockResolvedValue(null);
    const app = buildApp({ userEmail: 'ops@example.com' });

    const ctx1 = createExecutionContext();
    const res1 = await app.fetch(
      new Request('http://localhost/admin/api/files/mutate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'rename',
          path: 'a/old.png',
          newPath: 'a/new.png',
        }),
      }),
      { DB: {} } as any,
      ctx1,
    );
    await waitOnExecutionContext(ctx1);

    expect(res1.status).toBe(200);
    const body1: any = await res1.json();
    expect(body1).toMatchObject({ success: true, status: 'pending' });
    expect(typeof body1.taskId).toBe('string');
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id: body1.taskId,
        sourcePath: 'a/old.png',
        targetPath: 'a/new.png',
        status: 'pending',
        createdBy: 'ops@example.com',
      }),
    );

    const ctx2 = createExecutionContext();
    const res2 = await app.fetch(
      new Request('http://localhost/admin/api/files/a/old.png/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetDir: 'b' }),
      }),
      { DB: {} } as any,
      ctx2,
    );
    await waitOnExecutionContext(ctx2);

    expect(res2.status).toBe(200);
    const body2: any = await res2.json();
    expect(body2).toMatchObject({ success: true, status: 'pending' });
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id: body2.taskId,
        sourcePath: 'a/old.png',
        targetPath: 'b/old.png',
        status: 'pending',
        createdBy: 'ops@example.com',
      }),
    );
  });

  it('returns 503 DB_UNAVAILABLE without calling upsertTask when DB binding is absent', async () => {
    const upsertSpy = vi.spyOn(dbService, 'upsertTask').mockResolvedValue({ success: true } as any);
    const app = buildApp();
    const ctx = createExecutionContext();

    const res = await app.fetch(
      new Request('http://localhost/admin/api/files/a/old.png/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetDir: 'b' }),
      }),
      {} as any,
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(503);
    const body: any = await res.json();
    expect(body).toEqual({
      error: 'Database (D1) is not configured for this deployment',
      code: 'DB_UNAVAILABLE',
      retryable: false,
    });
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it('fails migration immediately without retries when sourcePath resolves to a directory array', async () => {
    const tasks = new Map<string, any>();
    const upsertSpy = vi.spyOn(dbService, 'upsertTask').mockImplementation(async (_db, task) => {
      tasks.set(task.id, { ...task });
      return { success: true } as any;
    });
    vi.spyOn(dbService, 'getTask').mockImplementation(async (_db, id) => tasks.get(id) ?? null);
    vi.spyOn(dbService, 'recordAudit').mockResolvedValue({ success: true } as any);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify([{ name: 'child.png', path: 'album/child.png', type: 'file' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const app = buildApp({ userEmail: 'ops@example.com' });
    const ctx = createExecutionContext();

    const res = await app.fetch(
      new Request('http://localhost/admin/api/files/mutate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'rename',
          path: 'album',
          newPath: 'album-renamed',
        }),
      }),
      {
        DB: {},
        GITHUB_USER: 'owner',
        GITHUB_REPO: 'repo',
        GITHUB_BRANCH: 'main',
        GITHUB_TOKEN: 'ghp_test',
      } as any,
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const finalTask = tasks.get(body.taskId);
    expect(finalTask?.status).toBe('failed');
    expect(finalTask?.error).toBe('Folders cannot be moved or renamed');
    expect(upsertSpy).toHaveBeenCalled();
  });
});
