import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  migrateRepo,
  MIGRATION_CHUNK_SIZE,
  RepoMigrationJob,
  saveJob,
} from '../../src/services/repoMigration';
import { syncCapacity } from '../../src/services/cron';
import { githubService } from '../../src/services/github';
import * as repoRouter from '../../src/services/repoRouter';

const makeRepo = (id: string): repoRouter.ResolvedRepo => ({
  meta: {
    id,
    owner: 'owner',
    name: `repo-${id}`,
    branch: 'main',
    status: 'active',
    createdAt: '2026-01-01T00:00:00Z',
    sizeBytes: 10000,
    fileCount: 50,
    capacityLimitBytes: 1024 * 1024 * 1024,
    tokenSecretName: 'GITHUB_TOKEN',
  },
  token: 'ghp_test',
});

const makeJob = (overrides: Partial<RepoMigrationJob> = {}): RepoMigrationJob => ({
  jobId: 'job-1',
  sourceRepo: 'src',
  targetRepo: 'dst',
  status: 'running',
  cursor: null,
  total: 0,
  migrated: 0,
  failed: 0,
  errors: [],
  startedAt: Date.now(),
  updatedAt: Date.now(),
  ...overrides,
});

const createMockDB = (resumableTasks: any[] = []) => {
  const batchCalls: any[][] = [];
  const runCalls: { sql: string; args: any[] }[] = [];

  const db: any = {
    batchCalls,
    runCalls,
    prepare: (sql: string) => ({
      bind: (...args: any[]) => ({
        sql,
        args,
        all: async () => ({
          results: sql.includes("status = 'paused'") ? resumableTasks : [],
        }),
        first: async () => null,
        run: async () => {
          runCalls.push({ sql, args });
          return { success: true, meta: { changes: 1 } };
        },
      }),
      all: async () => ({
        results: sql.includes("status = 'paused'") ? resumableTasks : [],
      }),
    }),
    batch: async (stmts: any[]) => {
      batchCalls.push(stmts);
      return [];
    },
  };

  return db;
};

describe('Repository migration optimization (migrateRepo & cron.ts)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('migrates N new files with batched Git Data commits, 0 fileExists, and chunked D1 batches', async () => {
    const N = MIGRATION_CHUNK_SIZE + 5; // 30 files => 2 chunks
    const sourceTree = {
      truncated: false,
      tree: Array.from({ length: N }, (_, i) => ({
        type: 'blob',
        path: `img-${String(i).padStart(3, '0')}.png`,
        sha: `sha-${i}`,
        size: 100,
      })),
    };
    const db = createMockDB();

    vi.spyOn(repoRouter, 'getRepoById').mockImplementation(async (id) => makeRepo(id));
    const getTreeSpy = vi
      .spyOn(githubService, 'getTree')
      .mockResolvedValueOnce(sourceTree)
      .mockResolvedValueOnce({ truncated: false, tree: [] });
    const fileExistsSpy = vi.spyOn(githubService, 'fileExists');
    const getBlobSpy = vi.spyOn(githubService, 'getBlobBase64').mockResolvedValue('aGVsbG8=');
    const putFileSpy = vi.spyOn(githubService, 'putFile');
    const putBatchSpy = vi
      .spyOn(githubService, 'putFilesBatch')
      .mockImplementation(async (batch) => ({
        ok: true,
        status: 200,
        commitSha: 'commit-put',
        uploadedPaths: batch.map((f) => f.path),
        failedFiles: [],
      }));
    const deleteFileSpy = vi.spyOn(githubService, 'deleteFile');
    const deleteBatchSpy = vi
      .spyOn(githubService, 'deleteFilesBatch')
      .mockResolvedValue({ ok: true, status: 200, commitSha: 'commit-del' });

    const job = makeJob();
    await migrateRepo(job, { DB: db } as any);

    expect(job.status).toBe('done');
    expect(job.migrated).toBe(N);
    expect(job.failed).toBe(0);
    expect(fileExistsSpy).not.toHaveBeenCalled();
    expect(putFileSpy).not.toHaveBeenCalled();
    expect(deleteFileSpy).not.toHaveBeenCalled();

    expect(getTreeSpy).toHaveBeenCalledTimes(2);
    expect(getBlobSpy).toHaveBeenCalledTimes(N);
    expect(putBatchSpy).toHaveBeenCalledTimes(2);
    expect(deleteBatchSpy).toHaveBeenCalledTimes(2);

    // 30 files / chunk size 25 => 2 D1 batches
    expect(db.batchCalls.length).toBe(2);
    expect(db.batchCalls[0].some((s: any) => s.sql.includes('INSERT INTO migration_tasks'))).toBe(
      true,
    );
  });

  it('migrates N files already present in target tree with 0 blob reads, 0 puts, and 1 batched delete', async () => {
    const N = 12;
    const treeItems = Array.from({ length: N }, (_, i) => ({
      type: 'blob',
      path: `existing-${String(i).padStart(2, '0')}.jpg`,
      sha: `sha-${i}`,
      size: 200,
    }));
    const db = createMockDB();

    vi.spyOn(repoRouter, 'getRepoById').mockImplementation(async (id) => makeRepo(id));
    const getTreeSpy = vi
      .spyOn(githubService, 'getTree')
      .mockResolvedValueOnce({ truncated: false, tree: treeItems })
      .mockResolvedValueOnce({ truncated: false, tree: treeItems });
    const fileExistsSpy = vi.spyOn(githubService, 'fileExists');
    const getBlobSpy = vi.spyOn(githubService, 'getBlobBase64');
    const putFileSpy = vi.spyOn(githubService, 'putFile');
    const putBatchSpy = vi.spyOn(githubService, 'putFilesBatch');
    const deleteBatchSpy = vi
      .spyOn(githubService, 'deleteFilesBatch')
      .mockResolvedValue({ ok: true, status: 200, commitSha: 'del-commit' });

    const job = makeJob();
    await migrateRepo(job, { DB: db } as any);

    expect(job.status).toBe('done');
    expect(job.migrated).toBe(N);
    expect(fileExistsSpy).not.toHaveBeenCalled();
    expect(getBlobSpy).not.toHaveBeenCalled();
    expect(putFileSpy).not.toHaveBeenCalled();
    expect(putBatchSpy).not.toHaveBeenCalled();
    expect(deleteBatchSpy).toHaveBeenCalledTimes(1);
    expect(deleteBatchSpy.mock.calls[0][0]).toHaveLength(N);
    expect(getTreeSpy).toHaveBeenCalledTimes(2);
  });

  it('bootstraps empty target repo (getTree returns null) with one putFile before batching, and falls back to fileExists only when target tree is truncated', async () => {
    const db = createMockDB();
    vi.spyOn(repoRouter, 'getRepoById').mockImplementation(async (id) => makeRepo(id));

    // Case 1: Empty/uninitialized target repo (getTree returns null)
    vi.spyOn(githubService, 'getTree')
      .mockResolvedValueOnce({
        truncated: false,
        tree: [
          { type: 'blob', path: 'a.png', sha: 's1', size: 10 },
          { type: 'blob', path: 'b.png', sha: 's2', size: 10 },
        ],
      })
      .mockResolvedValueOnce(null);
    const fileExistsSpy = vi.spyOn(githubService, 'fileExists').mockResolvedValue(false);
    vi.spyOn(githubService, 'getBlobBase64').mockResolvedValue('AQID');
    const putFileSpy = vi
      .spyOn(githubService, 'putFile')
      .mockResolvedValue(new Response('{}', { status: 201 }));
    const putBatchSpy = vi
      .spyOn(githubService, 'putFilesBatch')
      .mockImplementation(async (batch) => ({
        ok: true,
        status: 200,
        commitSha: 'batch-1',
        uploadedPaths: batch.map((f) => f.path),
        failedFiles: [],
      }));
    vi.spyOn(githubService, 'deleteFilesBatch').mockResolvedValue({
      ok: true,
      status: 200,
      commitSha: 'del-1',
    });

    const job1 = makeJob({ jobId: 'empty-target' });
    await migrateRepo(job1, { DB: db } as any);
    expect(job1.status).toBe('done');
    expect(job1.migrated).toBe(2);
    expect(fileExistsSpy).not.toHaveBeenCalled();
    expect(putFileSpy).toHaveBeenCalledTimes(1);
    expect(putFileSpy.mock.calls[0][0]).toBe('a.png');
    expect(putBatchSpy).toHaveBeenCalledTimes(1);
    expect(putBatchSpy.mock.calls[0][0].map((f) => f.path)).toEqual(['b.png']);

    // Case 2: Truncated target tree falls back to fileExists
    vi.spyOn(githubService, 'getTree')
      .mockResolvedValueOnce({
        truncated: false,
        tree: [{ type: 'blob', path: 'c.png', sha: 's3', size: 10 }],
      })
      .mockResolvedValueOnce({ truncated: true, tree: [] });
    fileExistsSpy.mockResolvedValueOnce(true);

    const job2 = makeJob({ jobId: 'truncated-target' });
    await migrateRepo(job2, { DB: db } as any);
    expect(job2.status).toBe('done');
    expect(fileExistsSpy).toHaveBeenCalledTimes(1);
  });

  it('commits D1 strictly before deleting source and pauses with latest cursor on HTTP 403 rate limit', async () => {
    const db = createMockDB();
    const files = ['f01.png', 'f02.png', 'f03.png', 'f04.png'].map((p, i) => ({
      type: 'blob',
      path: p,
      sha: `sha-${i}`,
      size: 50,
    }));

    vi.spyOn(repoRouter, 'getRepoById').mockImplementation(async (id) => makeRepo(id));
    vi.spyOn(githubService, 'getTree')
      .mockResolvedValueOnce({ truncated: false, tree: files })
      .mockResolvedValueOnce({ truncated: false, tree: [] });
    vi.spyOn(githubService, 'getBlobBase64').mockResolvedValue('AQID');

    const events: string[] = [];
    let chunkIndex = 0;
    vi.spyOn(githubService, 'putFilesBatch').mockImplementation(async (batch) => {
      chunkIndex++;
      events.push(`putBatch:${batch.map((f) => f.path).join(',')}`);
      if (chunkIndex === 2) {
        return {
          ok: false,
          status: 403,
          rateLimited: true,
          fallbackEligible: false,
          failedFiles: [],
        };
      }
      return {
        ok: true,
        status: 200,
        commitSha: `c-${chunkIndex}`,
        uploadedPaths: batch.map((f) => f.path),
        failedFiles: [],
      };
    });
    const origBatch = db.batch;
    db.batch = async (stmts: any[]) => {
      events.push('db.batch');
      return origBatch(stmts);
    };
    vi.spyOn(githubService, 'deleteFilesBatch').mockImplementation(async (paths) => {
      events.push(`delBatch:${paths.join(',')}`);
      return { ok: true, status: 200, commitSha: 'd-1' };
    });

    const job = makeJob();
    await migrateRepo(job, { DB: db } as any, { chunkSize: 2 });

    expect(job.status).toBe('paused');
    expect(job.migrated).toBe(2);
    expect(job.cursor).toBe('f02.png');
    expect(job.failed).toBe(0);
    // Deletion of f01 and f02 happened strictly AFTER db.batch
    expect(events).toEqual([
      'putBatch:f01.png,f02.png',
      'db.batch',
      'delBatch:f01.png,f02.png',
      'putBatch:f03.png,f04.png',
    ]);
  });

  it('pauses cleanly between chunks when soft time budget is exceeded', async () => {
    const db = createMockDB();
    const files = ['f01.png', 'f02.png', 'f03.png', 'f04.png'].map((p, i) => ({
      type: 'blob',
      path: p,
      sha: `sha-${i}`,
      size: 50,
    }));

    vi.spyOn(repoRouter, 'getRepoById').mockImplementation(async (id) => makeRepo(id));
    vi.spyOn(githubService, 'getTree')
      .mockResolvedValueOnce({ truncated: false, tree: files })
      .mockResolvedValueOnce({ truncated: false, tree: [] });
    vi.spyOn(githubService, 'getBlobBase64').mockResolvedValue('AQID');
    const putBatchSpy = vi
      .spyOn(githubService, 'putFilesBatch')
      .mockImplementation(async (batch) => ({
        ok: true,
        status: 200,
        commitSha: 'c-1',
        uploadedPaths: batch.map((f) => f.path),
        failedFiles: [],
      }));
    vi.spyOn(githubService, 'deleteFilesBatch').mockResolvedValue({
      ok: true,
      status: 200,
      commitSha: 'd-1',
    });

    const job = makeJob();
    await migrateRepo(job, { DB: db } as any, { chunkSize: 2, timeBudgetMs: 0 });

    expect(job.status).toBe('paused');
    expect(job.migrated).toBe(2);
    expect(job.cursor).toBe('f02.png');
    expect(putBatchSpy).toHaveBeenCalledTimes(1);
  });

  it('isolates per-file read errors in job.errors without aborting remaining files', async () => {
    const db = createMockDB();
    const files = ['a.png', 'b.png', 'c.png'].map((p, i) => ({
      type: 'blob',
      path: p,
      sha: `sha-${i}`,
      size: 50,
    }));

    vi.spyOn(repoRouter, 'getRepoById').mockImplementation(async (id) => makeRepo(id));
    vi.spyOn(githubService, 'getTree')
      .mockResolvedValueOnce({ truncated: false, tree: files })
      .mockResolvedValueOnce({ truncated: false, tree: [] });
    vi.spyOn(githubService, 'getBlobBase64').mockImplementation(async (sha) => {
      if (sha === 'sha-1') throw new Error('Failed to fetch blob');
      return 'AQID';
    });
    vi.spyOn(githubService, 'putFilesBatch').mockImplementation(async (batch) => ({
      ok: true,
      status: 200,
      commitSha: 'c-1',
      uploadedPaths: batch.map((f) => f.path),
      failedFiles: [],
    }));
    vi.spyOn(githubService, 'deleteFilesBatch').mockResolvedValue({
      ok: true,
      status: 200,
      commitSha: 'd-1',
    });

    const job = makeJob();
    await migrateRepo(job, { DB: db } as any);

    expect(job.status).toBe('done');
    expect(job.migrated).toBe(2);
    expect(job.failed).toBe(1);
    expect(job.errors).toHaveLength(1);
    expect(job.errors[0].path).toBe('b.png');
  });

  it('cron.ts syncCapacity restores job.cursor from task.source_path when resuming paused migrations', async () => {
    const pausedTask = {
      id: 'paused-job-1',
      source_path: 'folder/img-015.png',
      target_path: '',
      status: 'paused',
      source_repo_id: 'src',
      target_repo_id: 'dst',
      start_time: '2026-01-01T00:00:00.000Z',
    };
    const db = createMockDB([pausedTask]);

    vi.spyOn(repoRouter, 'listAllRepos').mockResolvedValue([]);
    vi.spyOn(repoRouter, 'getRepoById').mockImplementation(async (id) => makeRepo(id));
    vi.spyOn(githubService, 'getTree')
      .mockResolvedValueOnce({
        truncated: false,
        tree: [
          { type: 'blob', path: 'folder/img-014.png', sha: 's14', size: 10 },
          { type: 'blob', path: 'folder/img-015.png', sha: 's15', size: 10 },
          { type: 'blob', path: 'folder/img-016.png', sha: 's16', size: 10 },
        ],
      })
      .mockResolvedValueOnce({ truncated: false, tree: [] });
    const getBlobSpy = vi.spyOn(githubService, 'getBlobBase64').mockResolvedValue('AQID');
    const putBatchSpy = vi
      .spyOn(githubService, 'putFilesBatch')
      .mockImplementation(async (batch) => ({
        ok: true,
        status: 200,
        commitSha: 'c-1',
        uploadedPaths: batch.map((f) => f.path),
        failedFiles: [],
      }));
    vi.spyOn(githubService, 'deleteFilesBatch').mockResolvedValue({
      ok: true,
      status: 200,
      commitSha: 'd-1',
    });

    const waitUntilPromises: Promise<any>[] = [];
    await syncCapacity({ DB: db } as any, {
      waitUntil: (p: Promise<any>) => waitUntilPromises.push(p),
    });
    await Promise.all(waitUntilPromises);

    // Only img-016.png (> cursor 'folder/img-015.png') should be fetched and copied!
    expect(getBlobSpy).toHaveBeenCalledTimes(1);
    expect(getBlobSpy.mock.calls[0][0]).toBe('s16');
    expect(putBatchSpy).toHaveBeenCalledTimes(1);
    expect(putBatchSpy.mock.calls[0][0].map((f) => f.path)).toEqual(['folder/img-016.png']);
  });

  it('cron.ts syncCapacity recovers stale running migration jobs and preserves prior progress', async () => {
    const staleRunningTask = {
      id: 'stale-running-job',
      source_path: 'folder/img-001.png',
      target_path: '',
      status: 'running',
      source_repo_id: 'src',
      target_repo_id: 'dst',
      total_files: 2,
      migrated_files: 1,
      failed_files: 0,
      error: null,
      start_time: '2026-01-01T00:00:00.000Z',
      last_update: '2026-01-01T00:01:00.000Z',
    };
    const db = createMockDB([staleRunningTask]);

    vi.spyOn(repoRouter, 'listAllRepos').mockResolvedValue([]);
    vi.spyOn(repoRouter, 'getRepoById').mockImplementation(async (id) => makeRepo(id));
    vi.spyOn(githubService, 'getTree')
      .mockResolvedValueOnce({
        truncated: false,
        tree: [
          { type: 'blob', path: 'folder/img-001.png', sha: 's1', size: 10 },
          { type: 'blob', path: 'folder/img-002.png', sha: 's2', size: 10 },
        ],
      })
      .mockResolvedValueOnce({ truncated: false, tree: [] });
    const getBlobSpy = vi.spyOn(githubService, 'getBlobBase64').mockResolvedValue('AQID');
    vi.spyOn(githubService, 'putFilesBatch').mockImplementation(async (batch) => ({
      ok: true,
      status: 200,
      commitSha: 'c-1',
      uploadedPaths: batch.map((f) => f.path),
      failedFiles: [],
    }));
    vi.spyOn(githubService, 'deleteFilesBatch').mockResolvedValue({
      ok: true,
      status: 200,
      commitSha: 'd-1',
    });

    const waitUntilPromises: Promise<any>[] = [];
    await syncCapacity({ DB: db } as any, {
      waitUntil: (p: Promise<any>) => waitUntilPromises.push(p),
    });
    await Promise.all(waitUntilPromises);

    expect(getBlobSpy).toHaveBeenCalledTimes(1);
    expect(getBlobSpy.mock.calls[0][0]).toBe('s2');
    const archiveCalls = db.runCalls.filter((c: any) =>
      c.sql.includes("UPDATE repos SET status = 'archived'"),
    );
    expect(archiveCalls).toHaveLength(1);
  });

  it('benchmark: 50 files with 20ms mocked GitHub latency cuts GitHub calls >=75% and D1 batches >=95%', async () => {
    const N = 50;
    const LATENCY_MS = 20;
    const db = createMockDB();
    const tree = Array.from({ length: N }, (_, i) => ({
      type: 'blob',
      path: `bench/file-${String(i).padStart(3, '0')}.png`,
      sha: `sha-${i}`,
      size: 100,
    }));

    let maxConcurrentReads = 0;
    let activeReads = 0;

    vi.spyOn(repoRouter, 'getRepoById').mockImplementation(async (id) => makeRepo(id));
    const getTreeSpy = vi.spyOn(githubService, 'getTree').mockImplementation(async (repo) => {
      await new Promise((r) => setTimeout(r, LATENCY_MS));
      return repo.meta.id === 'src' ? { truncated: false, tree } : { truncated: false, tree: [] };
    });
    const getBlobSpy = vi.spyOn(githubService, 'getBlobBase64').mockImplementation(async () => {
      activeReads++;
      maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
      await new Promise((r) => setTimeout(r, LATENCY_MS));
      activeReads--;
      return 'AQID';
    });
    const putBatchSpy = vi
      .spyOn(githubService, 'putFilesBatch')
      .mockImplementation(async (batch) => {
        await new Promise((r) => setTimeout(r, LATENCY_MS));
        return {
          ok: true,
          status: 200,
          commitSha: 'c-batch',
          uploadedPaths: batch.map((f) => f.path),
          failedFiles: [],
        };
      });
    const deleteBatchSpy = vi
      .spyOn(githubService, 'deleteFilesBatch')
      .mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, LATENCY_MS));
        return { ok: true, status: 200, commitSha: 'd-batch' };
      });

    const job = makeJob();
    const start = performance.now();
    await migrateRepo(job, { DB: db } as any);
    const elapsed = performance.now() - start;

    const baselineGitHubCalls = 5 * N + 1; // 251
    const actualGitHubCalls =
      getTreeSpy.mock.calls.length +
      getBlobSpy.mock.calls.length +
      putBatchSpy.mock.calls.length +
      deleteBatchSpy.mock.calls.length; // 56

    const baselineD1Batches = N; // 50
    const actualD1Batches = db.batchCalls.length; // 2

    expect(job.status).toBe('done');
    expect(job.migrated).toBe(N);
    expect(maxConcurrentReads).toBeGreaterThan(1);
    expect(maxConcurrentReads).toBeLessThanOrEqual(6);
    expect(1 - actualGitHubCalls / baselineGitHubCalls).toBeGreaterThanOrEqual(0.75);
    expect(1 - actualD1Batches / baselineD1Batches).toBeGreaterThanOrEqual(0.95);
    expect(elapsed).toBeLessThan(2000);
  });

  it('fails immediately with 0 delete calls when sourceRepo === targetRepo or physical repos match', async () => {
    const db = createMockDB();
    const deleteBatchSpy = vi.spyOn(githubService, 'deleteFilesBatch');
    const deleteFileSpy = vi.spyOn(githubService, 'deleteFile');
    const getTreeSpy = vi.spyOn(githubService, 'getTree');

    // Case 1: identical repo IDs
    const selfJob = makeJob({ jobId: 'self-job', sourceRepo: 'repo-a', targetRepo: 'repo-a' });
    await migrateRepo(selfJob, { DB: db } as any);
    expect(selfJob.status).toBe('failed');
    expect(selfJob.errors[0].path).toBe('INIT');
    expect(deleteBatchSpy).not.toHaveBeenCalled();
    expect(deleteFileSpy).not.toHaveBeenCalled();
    expect(getTreeSpy).not.toHaveBeenCalled();

    // Case 2: distinct IDs pointing to the same physical owner/name/branch
    vi.spyOn(repoRouter, 'getRepoById').mockImplementation(async (id) => ({
      meta: {
        id,
        owner: id === 'src' ? 'MyOrg' : 'myorg',
        name: id === 'src' ? 'Shared-Repo' : 'shared-repo',
        branch: 'main',
        status: 'active',
        createdAt: '2026-01-01T00:00:00Z',
        sizeBytes: 1000,
        fileCount: 5,
        capacityLimitBytes: 1024 * 1024,
        tokenSecretName: 'GITHUB_TOKEN',
      },
      token: 'ghp_test',
    }));

    const aliasJob = makeJob({ jobId: 'alias-job', sourceRepo: 'src', targetRepo: 'dst' });
    await migrateRepo(aliasJob, { DB: db } as any);
    expect(aliasJob.status).toBe('failed');
    expect(aliasJob.errors[0].path).toBe('INIT');
    expect(deleteBatchSpy).not.toHaveBeenCalled();
    expect(deleteFileSpy).not.toHaveBeenCalled();
    expect(getTreeSpy).not.toHaveBeenCalled();
  });

  it('processes mixed-case paths in deterministic UTF-16 order across pause and resume without skipping or duplicating', async () => {
    const db = createMockDB();
    const allBlobs = [
      { type: 'blob', path: 'a.jpg', sha: 's1', size: 10 },
      { type: 'blob', path: 'B.jpg', sha: 's2', size: 10 },
      { type: 'blob', path: 'b.jpg', sha: 's3', size: 10 },
      { type: 'blob', path: 'A.jpg', sha: 's4', size: 10 },
    ];
    // UTF-16 order: 'A.jpg' (65) < 'B.jpg' (66) < 'a.jpg' (97) < 'b.jpg' (98)
    const remainingBlobs = [...allBlobs];
    const copiedOrder: string[] = [];

    vi.spyOn(repoRouter, 'getRepoById').mockImplementation(async (id) => makeRepo(id));
    vi.spyOn(githubService, 'getTree').mockImplementation(async (repo) => ({
      truncated: false,
      tree: repo.meta.id === 'src' ? [...remainingBlobs] : [],
    }));
    vi.spyOn(githubService, 'getBlobBase64').mockResolvedValue('AQID');

    let pausedOnce = false;
    vi.spyOn(githubService, 'putFilesBatch').mockImplementation(async (batch) => {
      if (!pausedOnce && batch.some((f) => f.path === 'a.jpg')) {
        pausedOnce = true;
        return {
          ok: false,
          status: 403,
          rateLimited: true,
          fallbackEligible: false,
          failedFiles: [],
        };
      }
      for (const f of batch) copiedOrder.push(f.path);
      return {
        ok: true,
        status: 200,
        commitSha: 'c-ok',
        uploadedPaths: batch.map((f) => f.path),
        failedFiles: [],
      };
    });
    vi.spyOn(githubService, 'deleteFilesBatch').mockImplementation(async (paths) => {
      for (const path of paths) {
        const idx = remainingBlobs.findIndex((b) => b.path === path);
        if (idx !== -1) remainingBlobs.splice(idx, 1);
      }
      return { ok: true, status: 200, commitSha: 'd-ok' };
    });

    const job = makeJob({ jobId: 'utf16-job' });
    await migrateRepo(job, { DB: db } as any, { chunkSize: 2 });
    expect(job.status).toBe('paused');
    expect(job.cursor).toBe('B.jpg');
    expect(job.total).toBe(4);
    expect(job.migrated).toBe(2);

    // Resume from persisted state
    job.status = 'running';
    await migrateRepo(job, { DB: db } as any, { chunkSize: 2 });
    expect(job.status).toBe('done');
    expect(job.total).toBe(4);
    expect(job.migrated).toBe(4);
    expect(copiedOrder).toEqual(['A.jpg', 'B.jpg', 'a.jpg', 'b.jpg']);
  });

  it('cron auto-resume preserves prior errors & failed counts and skips archiving source repo when failed > 0', async () => {
    const priorErrors = [{ path: 'folder/img-014.png', reason: 'Read failed' }];
    const pausedTask = {
      id: 'paused-with-err',
      source_path: 'folder/img-015.png',
      target_path: '',
      status: 'paused',
      source_repo_id: 'src',
      target_repo_id: 'dst',
      total_files: 3,
      migrated_files: 1,
      failed_files: 1,
      error: JSON.stringify(priorErrors),
      start_time: '2026-01-01T00:00:00.000Z',
    };
    const db = createMockDB([pausedTask]);

    vi.spyOn(repoRouter, 'listAllRepos').mockResolvedValue([]);
    vi.spyOn(repoRouter, 'getRepoById').mockImplementation(async (id) => makeRepo(id));
    vi.spyOn(githubService, 'getTree')
      .mockResolvedValueOnce({
        truncated: false,
        tree: [{ type: 'blob', path: 'folder/img-016.png', sha: 's16', size: 10 }],
      })
      .mockResolvedValueOnce({ truncated: false, tree: [] });
    vi.spyOn(githubService, 'getBlobBase64').mockResolvedValue('AQID');
    vi.spyOn(githubService, 'putFilesBatch').mockImplementation(async (batch) => ({
      ok: true,
      status: 200,
      commitSha: 'c-1',
      uploadedPaths: batch.map((f) => f.path),
      failedFiles: [],
    }));
    vi.spyOn(githubService, 'deleteFilesBatch').mockResolvedValue({
      ok: true,
      status: 200,
      commitSha: 'd-1',
    });

    const waitUntilPromises: Promise<any>[] = [];
    await syncCapacity({ DB: db } as any, {
      waitUntil: (p: Promise<any>) => waitUntilPromises.push(p),
    });
    await Promise.all(waitUntilPromises);

    // Must NOT archive source repo because prior failed count was 1
    const archiveCalls = db.runCalls.filter((c: any) =>
      c.sql.includes("UPDATE repos SET status = 'archived'"),
    );
    expect(archiveCalls).toHaveLength(0);

    // Final upsertTask call preserves prior errors and cumulative counts (total=3, migrated=2, failed=1)
    const upsertCalls = db.runCalls.filter((c: any) =>
      c.sql.includes('INSERT INTO migration_tasks'),
    );
    const lastUpsert = upsertCalls[upsertCalls.length - 1];
    expect(lastUpsert.args[7]).toBe(3); // total_files
    expect(lastUpsert.args[8]).toBe(2); // migrated_files
    expect(lastUpsert.args[9]).toBe(1); // failed_files
    expect(lastUpsert.args[10]).toBe(JSON.stringify(priorErrors)); // error preserved
  });

  it('saveJob throws explicitly when env.DB is missing', async () => {
    const job = makeJob({ jobId: 'no-db-job' });
    await expect(saveJob(job, {} as any)).rejects.toThrow(/Database \(D1\) is not configured/);
  });
});
