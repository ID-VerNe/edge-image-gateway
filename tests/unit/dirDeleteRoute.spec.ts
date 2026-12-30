// @ts-ignore
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnvironment } from '../../src/types/env';

// vi.mock 会被提前到 import 之前，工厂里只能引用 hoisted 的替身
const m = vi.hoisted(() => ({
  purgeDirectoryCache: vi.fn(async () => ({
    r2Deleted: 0,
    edgeDeleted: 0,
    edgeSkipped: 0,
  })),
  purgeFileCache: vi.fn(async () => undefined),
  getTree: vi.fn(),
  deleteFile: vi.fn(),
  deleteFilesBatch: vi.fn(),
  getFile: vi.fn(),
  resolveForRead: vi.fn(),
}));

vi.mock('../../src/utils/cache', () => ({
  purgeDirectoryCache: (...args: any[]) => m.purgeDirectoryCache(...(args as [])),
  purgeFileCache: (...args: any[]) => m.purgeFileCache(...(args as [])),
}));

vi.mock('../../src/services/repoRouter', () => ({
  resolveForRead: (...args: any[]) => m.resolveForRead(...(args as [])),
  resolveForWrite: vi.fn(),
}));

vi.mock('../../src/services/github', () => ({
  githubService: {
    getTree: (...args: any[]) => m.getTree(...(args as [])),
    deleteFile: (...args: any[]) => m.deleteFile(...(args as [])),
    deleteFilesBatch: (...args: any[]) => m.deleteFilesBatch(...(args as [])),
    getFile: (...args: any[]) => m.getFile(...(args as [])),
    putFile: vi.fn(),
  },
}));

import mutateApi from '../../src/routes/admin/api/files/mutate';

const REPO = { meta: { id: 'repo-1', owner: 'o', name: 'n', branch: 'main' }, token: 'ghp_test' };

const makeMockDb = () => {
  const batchSpy = vi.fn(async () => []);
  const db = {
    prepare: vi.fn((sql: string) => ({
      bind: (...args: any[]) => ({ sql, args, run: vi.fn(async () => ({ success: true })) }),
    })),
    batch: batchSpy,
  };
  return { db, batchSpy };
};

const deleteRequest = async (url: string, env: any = {}, tokenInfo?: any) => {
  const app = new Hono<AppEnvironment>();
  if (tokenInfo) {
    app.use('*', async (c, next) => {
      c.set('tokenInfo' as any, tokenInfo);
      await next();
    });
  }
  app.route('/admin/api/files', mutateApi);
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(url, { method: 'DELETE' }), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
};

describe('目录删除的批量提交与缓存清理接线 (issue #17)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.resolveForRead.mockResolvedValue(REPO);
    m.deleteFile.mockResolvedValue({ ok: true });
    m.deleteFilesBatch.mockResolvedValue({ ok: true, status: 200, commitSha: 'commit-new' });
  });

  it('DELETE ?type=dir 多文件走 deleteFilesBatch，成功后更新 D1 并调用 purgeDirectoryCache', async () => {
    const { db, batchSpy } = makeMockDb();

    m.getTree.mockResolvedValue({
      tree: [
        { type: 'blob', path: 'a/b/x.jpg', sha: 's1', size: 10 },
        { type: 'blob', path: 'a/b/sub/y.jpg', sha: 's2', size: 20 },
        { type: 'tree', path: 'a/b/sub', sha: 's3' }, // 目录条目不能被当成文件删
      ],
    });

    const res = await deleteRequest('http://localhost/admin/api/files/a/b?type=dir&confirm=true', {
      DB: db,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, deletedCount: 2 });
    expect(m.deleteFilesBatch).toHaveBeenCalledTimes(1);
    expect(m.deleteFilesBatch.mock.calls[0][0]).toEqual(['a/b/x.jpg', 'a/b/sub/y.jpg']);
    expect(m.deleteFile).not.toHaveBeenCalled();

    // D1 batch: 1 UPDATE repos + 2 DELETE FROM paths
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect((batchSpy.mock.calls[0] as any[])[0]).toHaveLength(3);

    expect(m.purgeDirectoryCache).toHaveBeenCalledTimes(1);
    const [dirPath, deletedPaths, , origin] = m.purgeDirectoryCache.mock.calls[0] as any[];
    expect(dirPath).toBe('a/b');
    expect(deletedPaths).toEqual(['a/b/x.jpg', 'a/b/sub/y.jpg']);
    expect(origin).toBe('http://localhost');
    expect(m.purgeFileCache).not.toHaveBeenCalled();
  });

  it('单文件目录保持走 deleteFile（2 次 GitHub 调用），空授权目录跳过 GitHub 写入（1 次 getTree）', async () => {
    // 1 authorized file
    m.getTree.mockResolvedValueOnce({
      tree: [{ type: 'blob', path: 'a/b/only.jpg', sha: 's1', size: 15 }],
    });
    const singleRes = await deleteRequest(
      'http://localhost/admin/api/files/a/b?type=dir&confirm=true',
    );
    expect(singleRes.status).toBe(200);
    expect(await singleRes.json()).toEqual({ success: true, deletedCount: 1 });
    expect(m.getTree).toHaveBeenCalledTimes(1);
    expect(m.deleteFile).toHaveBeenCalledTimes(1);
    expect(m.deleteFilesBatch).not.toHaveBeenCalled();

    vi.clearAllMocks();
    m.resolveForRead.mockResolvedValue(REPO);

    // 0 authorized files (empty dir)
    m.getTree.mockResolvedValueOnce({
      tree: [{ type: 'blob', path: 'other/z.jpg', sha: 's9', size: 5 }],
    });
    const emptyRes = await deleteRequest(
      'http://localhost/admin/api/files/a/b?type=dir&confirm=true',
    );
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ success: true, deletedCount: 0 });
    expect(m.getTree).toHaveBeenCalledTimes(1);
    expect(m.deleteFile).not.toHaveBeenCalled();
    expect(m.deleteFilesBatch).not.toHaveBeenCalled();
    expect(m.purgeDirectoryCache).not.toHaveBeenCalled();
  });

  it('Git Data API 返回非冲突拒绝时回退到逐文件 deleteFile，部分失败时仅同步已删路径到 D1 和缓存', async () => {
    const { db, batchSpy } = makeMockDb();

    m.getTree.mockResolvedValue({
      tree: [
        { type: 'blob', path: 'a/b/x.jpg', sha: 's1', size: 10 },
        { type: 'blob', path: 'a/b/y.jpg', sha: 's2', size: 20 },
      ],
    });
    m.deleteFilesBatch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      fallbackEligible: true,
    });
    m.deleteFile.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false });

    const res = await deleteRequest('http://localhost/admin/api/files/a/b?type=dir&confirm=true', {
      DB: db,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, deletedCount: 1 });
    expect(m.deleteFilesBatch).toHaveBeenCalledTimes(1);
    expect(m.deleteFile).toHaveBeenCalledTimes(2);
    expect(batchSpy).toHaveBeenCalledTimes(1);
    // 1 UPDATE repos + 1 DELETE FROM paths (only x.jpg)
    expect((batchSpy.mock.calls[0] as any[])[0]).toHaveLength(2);
    expect(m.purgeDirectoryCache).toHaveBeenCalledTimes(1);
    const [, deletedPaths] = m.purgeDirectoryCache.mock.calls[0] as any[];
    expect(deletedPaths).toEqual(['a/b/x.jpg']);
  });

  it('deleteFilesBatch 冲突重试耗尽时返回脱敏错误，不回退、不更新 D1、不清理缓存', async () => {
    const { db, batchSpy } = makeMockDb();

    m.getTree.mockResolvedValue({
      tree: [
        { type: 'blob', path: 'a/b/x.jpg', sha: 's1', size: 10 },
        { type: 'blob', path: 'a/b/y.jpg', sha: 's2', size: 20 },
      ],
    });
    m.deleteFilesBatch.mockResolvedValueOnce({
      ok: false,
      status: 422,
      conflict: true,
      fallbackEligible: false,
    });

    const res = await deleteRequest('http://localhost/admin/api/files/a/b?type=dir&confirm=true', {
      DB: db,
    });

    expect(res.status).toBe(422);
    const body = (await res.json()) as any;
    expect(body.error).toContain('Storage backend rejected');
    expect(m.deleteFile).not.toHaveBeenCalled();
    expect(batchSpy).not.toHaveBeenCalled();
    expect(m.purgeDirectoryCache).not.toHaveBeenCalled();
  });

  it('单文件删除路径行为不变：仍调用 purgeFileCache，不触发目录清理', async () => {
    m.getFile.mockResolvedValue({ type: 'file', sha: 'abc', size: 5 });

    const res = await deleteRequest('http://localhost/admin/api/files/a.jpg');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, path: 'a.jpg' });
    expect(m.purgeFileCache).toHaveBeenCalledTimes(1);
    expect((m.purgeFileCache.mock.calls[0] as any[])[0]).toBe('a.jpg');
    expect(m.purgeDirectoryCache).not.toHaveBeenCalled();
  });
});
