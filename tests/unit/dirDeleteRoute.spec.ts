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
    getFile: (...args: any[]) => m.getFile(...(args as [])),
    putFile: vi.fn(),
  },
}));

import mutateApi from '../../src/routes/admin/api/files/mutate';

const REPO = { meta: { id: 'repo-1', owner: 'o', name: 'n', branch: 'main' } };

const deleteRequest = async (url: string, env: any = {}) => {
  const app = new Hono<AppEnvironment>();
  app.route('/admin/api/files', mutateApi);
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(url, { method: 'DELETE' }), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
};

describe('目录删除的缓存清理接线 (issue #17)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.resolveForRead.mockResolvedValue(REPO);
    m.deleteFile.mockResolvedValue({ ok: true });
  });

  it('DELETE ?type=dir 在删除成功后调用 purgeDirectoryCache(目录, 实际删除的路径, ...)', async () => {
    m.getTree.mockResolvedValue({
      tree: [
        { type: 'blob', path: 'a/b/x.jpg', sha: 's1', size: 10 },
        { type: 'blob', path: 'a/b/sub/y.jpg', sha: 's2', size: 20 },
        { type: 'tree', path: 'a/b/sub', sha: 's3' }, // 目录条目不能被当成文件删
      ],
    });

    const res = await deleteRequest('http://localhost/admin/api/files/a/b?type=dir&confirm=true');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, deletedCount: 2 });
    expect(m.purgeDirectoryCache).toHaveBeenCalledTimes(1);
    const [dirPath, deletedPaths, , origin] = m.purgeDirectoryCache.mock.calls[0] as any[];
    expect(dirPath).toBe('a/b');
    expect(deletedPaths).toEqual(['a/b/x.jpg', 'a/b/sub/y.jpg']);
    expect(origin).toBe('http://localhost');
    // 目录分支不应复用单文件清理（N 文件 × 4 前缀会打爆 subrequest 预算）
    expect(m.purgeFileCache).not.toHaveBeenCalled();
  });

  it('部分文件删除失败时，只清理真正删掉的那些路径', async () => {
    m.getTree.mockResolvedValue({
      tree: [
        { type: 'blob', path: 'a/b/x.jpg', sha: 's1', size: 10 },
        { type: 'blob', path: 'a/b/y.jpg', sha: 's2', size: 20 },
      ],
    });
    m.deleteFile.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false });

    const res = await deleteRequest('http://localhost/admin/api/files/a/b?type=dir&confirm=true');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, deletedCount: 1 });
    expect(m.purgeDirectoryCache).toHaveBeenCalledTimes(1);
    const [, deletedPaths] = m.purgeDirectoryCache.mock.calls[0] as any[];
    expect(deletedPaths).toEqual(['a/b/x.jpg']);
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
