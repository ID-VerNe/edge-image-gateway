import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnvironment } from '../../src/types/env';

const m = vi.hoisted(() => ({
  purgeBatchFilesCache: vi.fn(async () => ({ r2Deleted: 0, edgeDeleted: 0, edgeSkipped: 0 })),
  purgeDirectoryCache: vi.fn(async () => ({ r2Deleted: 0, edgeDeleted: 0, edgeSkipped: 0 })),
  purgeFileCache: vi.fn(async () => undefined),
  deleteFile: vi.fn(),
  deleteFilesBatch: vi.fn(),
  getFile: vi.fn(),
  getTree: vi.fn(),
  resolveForRead: vi.fn(),
  getRepoById: vi.fn(),
  listAllRepos: vi.fn(),
  getPathMetadataBatch: vi.fn(),
  getToken: vi.fn(),
}));

vi.mock('../../src/utils/cache', () => ({
  purgeBatchFilesCache: (...args: any[]) => m.purgeBatchFilesCache(...(args as [])),
  purgeDirectoryCache: (...args: any[]) => m.purgeDirectoryCache(...(args as [])),
  purgeFileCache: (...args: any[]) => m.purgeFileCache(...(args as [])),
}));

vi.mock('../../src/services/repoRouter', () => ({
  resolveForRead: (...args: any[]) => m.resolveForRead(...(args as [])),
  getRepoById: (...args: any[]) => m.getRepoById(...(args as [])),
  listAllRepos: (...args: any[]) => m.listAllRepos(...(args as [])),
  resolveForWrite: vi.fn(),
}));

vi.mock('../../src/services/github', () => ({
  githubService: {
    deleteFile: (...args: any[]) => m.deleteFile(...(args as [])),
    deleteFilesBatch: (...args: any[]) => m.deleteFilesBatch(...(args as [])),
    getFile: (...args: any[]) => m.getFile(...(args as [])),
    getTree: (...args: any[]) => m.getTree(...(args as [])),
    putFile: vi.fn(),
  },
}));

vi.mock('../../src/services/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/database')>();
  return {
    ...actual,
    dbService: {
      ...actual.dbService,
      getPathMetadataBatch: (...args: any[]) => m.getPathMetadataBatch(...(args as [])),
      getToken: (...args: any[]) => m.getToken(...(args as [])),
      recordFileDeletion: vi.fn(async () => undefined),
      touchTokenLastUsed: vi.fn(async () => undefined),
    },
  };
});

import mutateApi from '../../src/routes/admin/api/files/mutate';
import { adminAuthGuard } from '../../src/middleware/adminAuth';

const REPO_1 = {
  meta: { id: 'v1', owner: 'org', name: 'bucket-v1', branch: 'main', status: 'full' },
  token: 'ghp_1',
};
const REPO_2 = {
  meta: { id: 'v2', owner: 'org', name: 'bucket-v2', branch: 'main', status: 'active' },
  token: 'ghp_2',
};

const makeMockDb = () => {
  const batchSpy = vi.fn(async () => []);
  const db = {
    prepare: vi.fn((sql: string) => ({
      bind: (...args: any[]) => ({
        sql,
        args,
        run: vi.fn(async () => ({ success: true })),
        first: vi.fn(async () => null),
      }),
    })),
    batch: batchSpy,
  };
  return { db, batchSpy };
};

const postBatchDelete = async (body: unknown, env: any = {}, tokenInfo?: any) => {
  const app = new Hono<AppEnvironment>();
  if (tokenInfo) {
    app.use('*', async (c, next) => {
      c.set('tokenInfo' as any, tokenInfo);
      await next();
    });
  }
  app.route('/admin/api/files', mutateApi);
  const ctx = createExecutionContext();
  const res = await app.fetch(
    new Request('http://localhost/admin/api/files/batch-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
};

describe('POST /admin/api/files/batch-delete and repo-scoped DELETE', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.resolveForRead.mockResolvedValue(REPO_2);
    m.getRepoById.mockImplementation(async (id: string) => {
      if (id === 'v1') return REPO_1;
      if (id === 'v2') return REPO_2;
      return null;
    });
    m.listAllRepos.mockResolvedValue([REPO_1.meta, REPO_2.meta]);
    m.deleteFilesBatch.mockResolvedValue({ ok: true, status: 200, commitSha: 'c-new' });
    m.deleteFile.mockResolvedValue({ ok: true });
    m.getPathMetadataBatch.mockResolvedValue(new Map());
  });

  it('deletes 50 files in a single repo with 1 deleteFilesBatch call, 1 db.batch call, and bounded cache purge', async () => {
    const { db, batchSpy } = makeMockDb();
    const paths = Array.from({ length: 50 }, (_, i) => `photos/img-${i}.jpg`);
    const metaMap = new Map(paths.map((p) => [p, { repoId: 'v2', sizeBytes: 100 }]));
    m.getPathMetadataBatch.mockResolvedValue(metaMap);

    const res = await postBatchDelete({ paths, repoId: 'v2' }, { DB: db });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.deletedCount).toBe(50);
    expect(body.deleted).toHaveLength(50);
    expect(body.failed).toEqual([]);

    expect(m.deleteFilesBatch).toHaveBeenCalledTimes(1);
    expect(m.deleteFilesBatch.mock.calls[0][0]).toHaveLength(50);
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect((batchSpy.mock.calls[0] as any[])[0]).toHaveLength(51);
    expect(m.purgeBatchFilesCache).toHaveBeenCalledTimes(1);
  });

  it('groups paths across multiple repos when repoId is omitted', async () => {
    const { db, batchSpy } = makeMockDb();
    m.getPathMetadataBatch.mockResolvedValue(
      new Map([
        ['old/a.jpg', { repoId: 'v1', sizeBytes: 50 }],
        ['old/b.jpg', { repoId: 'v1', sizeBytes: 60 }],
        ['new/c.jpg', { repoId: 'v2', sizeBytes: 70 }],
      ]),
    );

    const res = await postBatchDelete(
      { paths: ['old/a.jpg', 'old/b.jpg', 'new/c.jpg'] },
      { DB: db },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.deletedCount).toBe(3);
    expect(m.deleteFilesBatch).toHaveBeenCalledTimes(2);
    expect(batchSpy).toHaveBeenCalledTimes(2);
  });

  it('rejects batches > 50, traversal paths (400), and pathPrefix violations (403)', async () => {
    const tooMany = await postBatchDelete({
      paths: Array.from({ length: 51 }, (_, i) => `a/${i}.jpg`),
    });
    expect(tooMany.status).toBe(400);

    const traversal = await postBatchDelete({ paths: ['ok.jpg', '../secret.jpg'] });
    expect(traversal.status).toBe(400);

    const prefixDenied = await postBatchDelete(
      { paths: ['allowed/a.jpg', 'forbidden/b.jpg'] },
      {},
      { pathPrefix: 'allowed/' },
    );
    expect(prefixDenied.status).toBe(403);
    expect(m.deleteFilesBatch).not.toHaveBeenCalled();
  });

  it('adminAuthGuard requires delete permission (rejects write-only token with 403, allows delete-only token)', async () => {
    const app = new Hono<AppEnvironment>();
    app.use('/admin/api/*', adminAuthGuard);
    app.post('/admin/api/files/batch-delete', (c) => c.json({ ok: true }));
    const mockDb = makeMockDb().db;

    m.getToken.mockResolvedValueOnce({
      id: 'tok-write',
      name: 'Write Only',
      permissions: ['read', 'write'],
      pathPrefix: '',
      expiresAt: null,
    });
    const writeOnlyRes = await app.fetch(
      new Request('http://localhost/admin/api/files/batch-delete', {
        method: 'POST',
        headers: { Authorization: 'Bearer sk_write_only', 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: ['a.png'] }),
      }),
      { DB: mockDb } as any,
    );
    expect(writeOnlyRes.status).toBe(403);

    m.getToken.mockResolvedValueOnce({
      id: 'tok-del',
      name: 'Delete Only',
      permissions: ['delete'],
      pathPrefix: '',
      expiresAt: null,
    });
    const deleteOnlyRes = await app.fetch(
      new Request('http://localhost/admin/api/files/batch-delete', {
        method: 'POST',
        headers: { Authorization: 'Bearer sk_delete_only', 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: ['a.png'] }),
      }),
      { DB: mockDb } as any,
    );
    expect(deleteOnlyRes.status).toBe(200);
  });

  it('supports repoId scoping on DELETE /* and returns 404 on unknown repoId', async () => {
    const app = new Hono<AppEnvironment>();
    app.route('/admin/api/files', mutateApi);

    m.getFile.mockResolvedValueOnce({ sha: 'sha-1', size: 123 });
    const ctx1 = createExecutionContext();
    const okRes = await app.fetch(
      new Request('http://localhost/admin/api/files/old/pic.jpg?repoId=v1', { method: 'DELETE' }),
      {},
      ctx1,
    );
    await waitOnExecutionContext(ctx1);
    expect(okRes.status).toBe(200);
    expect(m.getRepoById).toHaveBeenCalledWith('v1', expect.anything());
    expect(m.deleteFile).toHaveBeenCalledWith('old/pic.jpg', REPO_1, 'sha-1', expect.any(String));

    const ctx2 = createExecutionContext();
    const missingRes = await app.fetch(
      new Request('http://localhost/admin/api/files/old/pic.jpg?repoId=unknown', {
        method: 'DELETE',
      }),
      {},
      ctx2,
    );
    await waitOnExecutionContext(ctx2);
    expect(missingRes.status).toBe(404);
  });
});
