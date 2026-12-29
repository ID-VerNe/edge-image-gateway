import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { AppEnvironment } from '../../src/types/env';
import mutateApi, {
  MigrationTask,
  runMigration,
  sanitizeMigrationError,
} from '../../src/routes/admin/api/files/mutate';
import { githubService } from '../../src/services/github';
import { dbService } from '../../src/services/database';
import * as repoRouter from '../../src/services/repoRouter';

const makeRepo = (id: string): repoRouter.ResolvedRepo => ({
  meta: {
    id,
    owner: 'owner',
    name: `repo-${id}`,
    branch: 'main',
    status: 'active',
    createdAt: '2026-01-01T00:00:00Z',
    sizeBytes: 0,
    fileCount: 1,
    capacityLimitBytes: 1024 * 1024 * 1024,
    tokenSecretName: 'GITHUB_TOKEN',
  },
  token: 'ghp_testtoken1234567890',
});

const createMockMigrationDB = () => {
  const tasks = new Map<string, MigrationTask>();
  const batchCalls: any[][] = [];

  const db: any = {
    tasks,
    batchCalls,
    prepare: (sql: string) => ({
      bind: (...args: any[]) => ({
        sql,
        args,
        first: async () => null,
        all: async () => ({ results: [] }),
        run: async () => ({ success: true, meta: { changes: 1 } }),
      }),
    }),
    batch: async (stmts: any[]) => {
      batchCalls.push(stmts);
      return [];
    },
  };

  return db;
};

describe('Single-file move optimization (runMigration)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('POST /mutate (action=rename): uses 1 getFile, 1 resolveForRead, 0 fileExists, and <=2 upsertTask writes after creation', async () => {
    const db = createMockMigrationDB();
    const waitUntilPromises: Promise<any>[] = [];

    const sourceRepo = makeRepo('src');
    const targetRepo = makeRepo('dst');

    const resolveReadSpy = vi.spyOn(repoRouter, 'resolveForRead').mockResolvedValue(sourceRepo);
    const resolveWriteSpy = vi.spyOn(repoRouter, 'resolveForWrite').mockResolvedValue(targetRepo);
    const getFileSpy = vi.spyOn(githubService, 'getFile').mockResolvedValue({
      name: 'a.png',
      path: 'dir/a.png',
      sha: 'sha-src-1',
      size: 2048,
      url: '',
      html_url: '',
      git_url: '',
      download_url: '',
      type: 'file',
      content: 'aGVsbG8=\n',
      encoding: 'base64',
    });
    const putFileSpy = vi.spyOn(githubService, 'putFile').mockResolvedValue(
      new Response(JSON.stringify({ content: { sha: 'sha-dst-1' } }), {
        status: 201,
      }),
    );
    const fileExistsSpy = vi.spyOn(githubService, 'fileExists').mockResolvedValue(true);
    const deleteFileSpy = vi.spyOn(githubService, 'deleteFile').mockResolvedValue(
      new Response(JSON.stringify({ commit: { sha: 'c1' } }), {
        status: 200,
      }),
    );

    const persistedStatuses: string[] = [];
    const upsertSpy = vi.spyOn(dbService, 'upsertTask').mockImplementation(async (_db, task) => {
      persistedStatuses.push(task.status);
      db.tasks.set(task.id, { ...task });
      return {} as any;
    });
    vi.spyOn(dbService, 'getTask').mockImplementation(async (_db, id) => {
      const t = db.tasks.get(id);
      return t ? { ...t } : null;
    });

    const app = new Hono<AppEnvironment>();
    app.use('*', async (c, next) => {
      c.set('user', { email: 'admin@example.com' } as any);
      await next();
    });
    app.route('/admin/api/files', mutateApi);

    const res = await app.fetch(
      new Request('http://localhost/admin/api/files/mutate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'rename',
          path: 'dir/a.png',
          newPath: 'dir/b.png',
        }),
      }),
      { DB: db } as any,
      {
        waitUntil: (p: Promise<any>) => {
          waitUntilPromises.push(p);
        },
      } as any,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.taskId).toBeTruthy();

    await Promise.all(waitUntilPromises);

    expect(getFileSpy).toHaveBeenCalledTimes(1);
    expect(resolveReadSpy).toHaveBeenCalledTimes(1);
    expect(resolveWriteSpy).toHaveBeenCalledTimes(1);
    expect(putFileSpy).toHaveBeenCalledTimes(1);
    expect(putFileSpy.mock.calls[0][2]).toBe('aGVsbG8='); // stripped newline
    expect(fileExistsSpy).not.toHaveBeenCalled();
    expect(deleteFileSpy).toHaveBeenCalledTimes(1);
    expect(deleteFileSpy.mock.calls[0][2]).toBe('sha-src-1');

    // 1 initial creation + 2 coalesced updates (verified + done) = 3 total
    expect(upsertSpy).toHaveBeenCalledTimes(3);
    expect(persistedStatuses).toEqual(['pending', 'verified', 'done']);
    expect(db.batchCalls).toHaveLength(1);
  });

  it('POST /:path/move: falls back to fileExists when putFile omits content.sha and still coalesces upsertTask writes', async () => {
    const db = createMockMigrationDB();
    const waitUntilPromises: Promise<any>[] = [];

    const sourceRepo = makeRepo('src');
    const targetRepo = makeRepo('dst');

    const resolveReadSpy = vi.spyOn(repoRouter, 'resolveForRead').mockResolvedValue(sourceRepo);
    vi.spyOn(repoRouter, 'resolveForWrite').mockResolvedValue(targetRepo);
    const getFileSpy = vi.spyOn(githubService, 'getFile').mockResolvedValue({
      name: 'photo.jpg',
      path: 'old/photo.jpg',
      sha: 'sha-photo',
      size: 4096,
      url: '',
      html_url: '',
      git_url: '',
      download_url: '',
      type: 'file',
      content: 'dGVzdA==',
      encoding: 'base64',
    });
    // Missing content.sha in putFile response
    vi.spyOn(githubService, 'putFile').mockResolvedValue(
      new Response(JSON.stringify({}), { status: 201 }),
    );
    const fileExistsSpy = vi.spyOn(githubService, 'fileExists').mockResolvedValue(true);
    const deleteFileSpy = vi
      .spyOn(githubService, 'deleteFile')
      .mockResolvedValue(new Response('{}', { status: 200 }));

    const persistedStatuses: string[] = [];
    const upsertSpy = vi.spyOn(dbService, 'upsertTask').mockImplementation(async (_db, task) => {
      persistedStatuses.push(task.status);
      db.tasks.set(task.id, { ...task });
      return {} as any;
    });
    vi.spyOn(dbService, 'getTask').mockImplementation(async (_db, id) => {
      const t = db.tasks.get(id);
      return t ? { ...t } : null;
    });

    const app = new Hono<AppEnvironment>();
    app.use('*', async (c, next) => {
      c.set('user', { email: 'admin@example.com' } as any);
      await next();
    });
    app.route('/admin/api/files', mutateApi);

    const res = await app.fetch(
      new Request('http://localhost/admin/api/files/old/photo.jpg/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetDir: 'archive' }),
      }),
      { DB: db } as any,
      {
        waitUntil: (p: Promise<any>) => {
          waitUntilPromises.push(p);
        },
      } as any,
    );

    expect(res.status).toBe(200);
    await Promise.all(waitUntilPromises);

    expect(getFileSpy).toHaveBeenCalledTimes(1);
    expect(resolveReadSpy).toHaveBeenCalledTimes(1);
    expect(fileExistsSpy).toHaveBeenCalledTimes(1);
    expect(deleteFileSpy).toHaveBeenCalledTimes(1);
    // Still only 2 writes after initial creation (verified + done)
    expect(upsertSpy).toHaveBeenCalledTimes(3);
    expect(persistedStatuses).toEqual(['pending', 'verified', 'done']);
  });

  it('resumes safely from copied state by resolving missing targetRepo and sourceRepo/sourceSha', async () => {
    const db = createMockMigrationDB();
    const task: MigrationTask = {
      id: 'resumed-copied-1',
      sourcePath: 'a/old.png',
      targetPath: 'b/new.png',
      status: 'copied',
      fileSize: 1024,
      sourceRepoId: 'src',
      targetRepoId: 'dst',
      startTime: Date.now() - 1000,
      lastUpdate: Date.now() - 1000,
    };
    db.tasks.set(task.id, task);

    const resolveReadSpy = vi
      .spyOn(repoRouter, 'resolveForRead')
      .mockResolvedValueOnce(makeRepo('dst'))
      .mockResolvedValueOnce(makeRepo('src'));
    const fileExistsSpy = vi.spyOn(githubService, 'fileExists').mockResolvedValue(true);
    const getFileSpy = vi.spyOn(githubService, 'getFile').mockResolvedValue({
      name: 'old.png',
      path: 'a/old.png',
      sha: 'resumed-sha',
      size: 1024,
      url: '',
      html_url: '',
      git_url: '',
      download_url: '',
      type: 'file',
    });
    const deleteFileSpy = vi
      .spyOn(githubService, 'deleteFile')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    const persistedStatuses: string[] = [];
    vi.spyOn(dbService, 'upsertTask').mockImplementation(async (_db, t) => {
      persistedStatuses.push(t.status);
      db.tasks.set(t.id, { ...t });
      return {} as any;
    });
    vi.spyOn(dbService, 'getTask').mockImplementation(async (_db, id) => {
      const t = db.tasks.get(id);
      return t ? { ...t } : null;
    });

    const ctx: any = {
      env: { DB: db },
      req: {
        url: 'https://img.example.com/admin/api/files/mutate',
        header: () => null,
      },
      executionCtx: { waitUntil: () => {} },
      get: () => ({ email: 'admin@example.com' }),
    };

    await runMigration(task.id, ctx);

    expect(resolveReadSpy).toHaveBeenCalledTimes(2);
    expect(fileExistsSpy).toHaveBeenCalledTimes(1);
    expect(getFileSpy).toHaveBeenCalledTimes(1);
    expect(deleteFileSpy).toHaveBeenCalledWith(
      'a/old.png',
      expect.anything(),
      'resumed-sha',
      expect.any(String),
    );
    expect(persistedStatuses).toEqual(['verified', 'done']);
  });

  it('persists sanitized, token-redacted, length-bounded error message on failure without deleting source', async () => {
    const db = createMockMigrationDB();
    const task: MigrationTask = {
      id: 'fail-task-1',
      sourcePath: 'dir/broken.png',
      targetPath: 'dir/dest.png',
      status: 'pending',
      startTime: Date.now(),
      lastUpdate: Date.now(),
    };
    db.tasks.set(task.id, task);

    vi.spyOn(repoRouter, 'resolveForRead').mockResolvedValue(makeRepo('src'));
    vi.spyOn(repoRouter, 'resolveForWrite').mockResolvedValue(makeRepo('dst'));
    vi.spyOn(githubService, 'getFile').mockResolvedValue({
      name: 'broken.png',
      path: 'dir/broken.png',
      sha: 'sha-broken',
      size: 512,
      url: '',
      html_url: '',
      git_url: '',
      download_url: '',
      type: 'file',
      content: 'AQID',
      encoding: 'base64',
    });
    vi.spyOn(githubService, 'putFile').mockRejectedValue(
      new Error(
        'GitHub rejected Bearer secret_jwt_tok with ghp_secret1234567890\n' + 'x'.repeat(400),
      ),
    );
    const deleteFileSpy = vi.spyOn(githubService, 'deleteFile');

    vi.spyOn(dbService, 'upsertTask').mockImplementation(async (_db, t) => {
      db.tasks.set(t.id, { ...t });
      return {} as any;
    });
    vi.spyOn(dbService, 'getTask').mockImplementation(async (_db, id) => {
      const t = db.tasks.get(id);
      return t ? { ...t } : null;
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ctx: any = {
      env: { DB: db },
      req: { url: 'https://img.example.com/admin/api/files/mutate' },
      executionCtx: { waitUntil: () => {} },
      get: () => ({ email: 'admin@example.com' }),
    };

    await runMigration(task.id, ctx);
    errSpy.mockRestore();

    expect(deleteFileSpy).not.toHaveBeenCalled();
    const persisted = db.tasks.get(task.id)!;
    expect(persisted.status).toBe('failed');
    expect(persisted.error).not.toBe('Migration failed');
    expect(persisted.error).toContain('GitHub rejected');
    expect(persisted.error).not.toContain('ghp_secret1234567890');
    expect(persisted.error).not.toContain('secret_jwt_tok');
    expect(persisted.error!.length).toBeLessThanOrEqual(300);

    // sanitizeMigrationError fallback on empty error
    expect(sanitizeMigrationError(new Error('   '))).toBe('Migration failed');
  });

  it('benchmark: cuts getFile payload bytes by 66% on a multi-megabyte mocked move', async () => {
    const db = createMockMigrationDB();
    const payloadSize = 2 * 1024 * 1024; // 2 MB base64-like string
    const bigBase64 = 'A'.repeat(payloadSize);
    let bytesTransferred = 0;

    vi.spyOn(repoRouter, 'resolveForRead').mockResolvedValue(makeRepo('src'));
    vi.spyOn(repoRouter, 'resolveForWrite').mockResolvedValue(makeRepo('dst'));
    vi.spyOn(githubService, 'getFile').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 15));
      bytesTransferred += bigBase64.length;
      return {
        name: 'large.png',
        path: 'media/large.png',
        sha: 'sha-large',
        size: Math.floor(payloadSize * 0.75),
        url: '',
        html_url: '',
        git_url: '',
        download_url: '',
        type: 'file',
        content: bigBase64,
        encoding: 'base64',
      };
    });
    vi.spyOn(githubService, 'putFile').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return new Response(JSON.stringify({ content: { sha: 'sha-large-dst' } }), { status: 201 });
    });
    vi.spyOn(githubService, 'deleteFile').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return new Response('{}', { status: 200 });
    });
    vi.spyOn(dbService, 'upsertTask').mockImplementation(async (_db, t) => {
      db.tasks.set(t.id, { ...t });
      return {} as any;
    });
    vi.spyOn(dbService, 'getTask').mockImplementation(async (_db, id) => {
      const t = db.tasks.get(id);
      return t ? { ...t } : null;
    });

    const task: MigrationTask = {
      id: 'bench-task-1',
      sourcePath: 'media/large.png',
      targetPath: 'archive/large.png',
      status: 'pending',
      startTime: Date.now(),
      lastUpdate: Date.now(),
    };
    db.tasks.set(task.id, task);

    const start = performance.now();
    await runMigration(task.id, {
      env: { DB: db },
      req: {
        url: 'https://img.example.com/admin/api/files/mutate',
        header: () => null,
      },
      executionCtx: { waitUntil: () => {} },
      get: () => ({ email: 'admin@example.com' }),
    });
    const elapsed = performance.now() - start;

    // Baseline 3x getFile would transfer 3 * payloadSize (~6 MB); optimized transfers 1 * payloadSize (66.7% drop)
    expect(bytesTransferred).toBe(payloadSize);
    expect(bytesTransferred / (3 * payloadSize)).toBeLessThanOrEqual(0.34);
    expect(db.tasks.get(task.id)?.status).toBe('done');
    expect(elapsed).toBeLessThan(150);
  });
});
