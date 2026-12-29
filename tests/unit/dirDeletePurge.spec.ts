import { describe, it, expect, vi } from 'vitest';
import { purgeDirectoryCache, DIR_PURGE_MAX_EDGE_DELETES } from '../../src/utils/cache';
import { createMockR2Bucket } from '../helpers/mockR2';

/**
 * 内存版 D1：只实现 purgeDirectoryCache 用到的一条 SELECT 与一条 DELETE，
 * 覆盖 `path = ? OR (path >= ? AND path < ?)` 的语义，并记录绑定参数便于断言。
 */
const makeVariantDB = (rows: { path: string; variant_url: string }[]) => {
  const store = rows.map((r) => ({ ...r }));
  const calls: { sql: string; params: any[] }[] = [];

  const matches = (row: { path: string }, params: any[]) => {
    const [exact, lo, hi] = params;
    return row.path === exact || (row.path >= lo && row.path < hi);
  };

  const db: any = {
    prepare: (sql: string) => {
      let params: any[] = [];
      const stmt: any = {
        bind: (...args: any[]) => {
          params = args;
          return stmt;
        },
        all: async () => {
          calls.push({ sql, params });
          const limit = params[3];
          const matched = store.filter((r) => matches(r, params));
          return {
            results: matched
              .slice(0, limit ?? matched.length)
              .map((r) => ({ variant_url: r.variant_url })),
          };
        },
        run: async () => {
          calls.push({ sql, params });
          const before = store.length;
          for (let i = store.length - 1; i >= 0; i--) {
            if (matches(store[i], params)) store.splice(i, 1);
          }
          return { success: true, meta: { changes: before - store.length } };
        },
      };
      return stmt;
    },
  };

  return { db, store, calls };
};

/** 计数用边缘缓存替身：记录每条被 delete 的 URL。 */
const makeFakeCache = () => {
  const deleted: string[] = [];
  return {
    deleted,
    async delete(request: Request) {
      deleted.push(request.url);
      return true;
    },
  };
};

const ORIGIN = 'https://img.example.com';

describe('目录删除清理子文件缓存 (issue #17)', () => {
  it('按目录前缀清 R2 变体：v1/v2 × 单/双斜杠都覆盖', async () => {
    const bucket = createMockR2Bucket([
      'v2/a/b/x.jpg?w=100',
      'v2/a/b/sub/y.jpg?w=50',
      'v2//a/b/x.jpg?w=100', // issue #9 修复前的存量双斜杠对象
      'v1/a/b/x.jpg?w=100', // 历史版本前缀
      'v2/a/bc/z.jpg?w=100', // 兄弟目录，前缀不匹配，必须保留
      'v2/a/b.jpg?w=100', // 同名前缀的文件，必须保留
      'v2/other.png?w=1', // 无关对象
    ]);
    const env: any = { CACHE_BUCKET: bucket };
    const cache = makeFakeCache();

    const result = await purgeDirectoryCache('a/b', [], env, ORIGIN, cache as any);

    expect(bucket.keys()).toEqual(['v2/a/b.jpg?w=100', 'v2/a/bc/z.jpg?w=100', 'v2/other.png?w=1']);
    expect(result.r2Deleted).toBe(4);
    // 前缀字面量必须带尾部 '/'，否则 a/b 会吃掉 a/bc/ 与 a/b.jpg
    const prefixes = bucket.listCalls().map((c) => c.prefix);
    expect(prefixes).toContain('v2/a/b/');
    expect(prefixes).toContain('v2//a/b/');
    expect(prefixes).toContain('v1/a/b/');
    expect(prefixes).toContain('v1//a/b/');
    expect(prefixes.every((p) => p.endsWith('/'))).toBe(true);
  });

  it('清掉 cache_variants 里该目录的记录，越界与目录自身之外的记录保留', async () => {
    const { db, store, calls } = makeVariantDB([
      { path: 'a/b/x.jpg', variant_url: `${ORIGIN}/a/b/x.jpg?w=100` },
      { path: 'a/b/sub/y.jpg', variant_url: `${ORIGIN}/a/b/sub/y.jpg?w=50` },
      { path: 'a/b', variant_url: `${ORIGIN}/a/b?w=10` }, // 目录路径本身恰好是 blob
      { path: 'a/bc/z.jpg', variant_url: `${ORIGIN}/a/bc/z.jpg?w=100` },
      { path: 'other/1.jpg', variant_url: `${ORIGIN}/other/1.jpg?w=100` },
    ]);
    const env: any = { DB: db };
    const cache = makeFakeCache();

    const result = await purgeDirectoryCache('a/b', ['a/b/x.jpg'], env, ORIGIN, cache as any);

    expect(store.map((r) => r.path).sort()).toEqual(['a/bc/z.jpg', 'other/1.jpg']);
    expect(cache.deleted).toEqual(
      expect.arrayContaining([
        `${ORIGIN}/a/b/x.jpg`, // 已删文件的 base URL
        `${ORIGIN}/a/b/x.jpg?w=100`, // D1 登记的变体 URL
        `${ORIGIN}/a/b/sub/y.jpg?w=50`,
      ]),
    );
    expect(result.edgeDeleted).toBe(4);
    expect(result.edgeSkipped).toBe(0);

    // 半开区间：上界是前缀末字符 +1，保证索引可用且不受 LIKE 通配符影响
    const [select, del] = calls;
    expect(select.params).toEqual(['a/b', 'a/b/', 'a/b0', DIR_PURGE_MAX_EDGE_DELETES + 1]);
    expect(select.sql).not.toContain('LIKE');
    expect(del.params).toEqual(['a/b', 'a/b/', 'a/b0']);
  });

  it('边缘条目超过上限时只删前 N 条并告警，不抛错、R2 与 D1 仍被清', async () => {
    expect(DIR_PURGE_MAX_EDGE_DELETES).toBe(200);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rows = Array.from({ length: 300 }, (_, i) => ({
      path: `a/b/img${i}.jpg`,
      variant_url: `${ORIGIN}/a/b/img${i}.jpg?w=100`,
    }));
    const { db, store } = makeVariantDB(rows);
    const bucket = createMockR2Bucket(['v2/a/b/img0.jpg?w=100']);
    const cache = makeFakeCache();

    const result = await purgeDirectoryCache(
      'a/b',
      [],
      { DB: db, CACHE_BUCKET: bucket } as any,
      ORIGIN,
      cache as any,
    );

    expect(cache.deleted).toHaveLength(DIR_PURGE_MAX_EDGE_DELETES);
    expect(result.edgeDeleted).toBe(DIR_PURGE_MAX_EDGE_DELETES);
    expect(result.edgeSkipped).toBe(300 - DIR_PURGE_MAX_EDGE_DELETES);
    // 超限只影响边缘：R2 与 D1 记录必须清干净，否则残留条目永远无人管理
    expect(bucket.keys()).toEqual([]);
    expect(store).toHaveLength(0);
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('not purged'))).toBe(true);
    warnSpy.mockRestore();
  });

  it('空目录名拒绝清理：否则前缀退化成 v2/ 会清空整个桶', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bucket = createMockR2Bucket(['v2/x.jpg?w=1', 'v2//x.jpg?w=1']);
    const cache = makeFakeCache();

    const result = await purgeDirectoryCache(
      '/',
      [],
      { CACHE_BUCKET: bucket } as any,
      ORIGIN,
      cache as any,
    );

    expect(bucket.keys()).toEqual(['v2//x.jpg?w=1', 'v2/x.jpg?w=1']);
    expect(bucket.listCalls()).toEqual([]);
    expect(cache.deleted).toEqual([]);
    expect(result).toEqual({ r2Deleted: 0, edgeDeleted: 0, edgeSkipped: 0 });
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('empty directory path'))).toBe(
      true,
    );
    warnSpy.mockRestore();
  });

  it('R2 异常不影响边缘与 D1 清理，也不向调用方抛错', async () => {
    const bucket = {
      list: async () => {
        throw new Error('R2 unavailable');
      },
      delete: async () => {},
    };
    const { db, store } = makeVariantDB([
      { path: 'a/b/x.jpg', variant_url: `${ORIGIN}/a/b/x.jpg?w=100` },
    ]);
    const cache = makeFakeCache();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await purgeDirectoryCache(
      'a/b',
      [],
      { DB: db, CACHE_BUCKET: bucket } as any,
      ORIGIN,
      cache as any,
    );

    expect(result.r2Deleted).toBe(0);
    expect(store).toHaveLength(0);
    expect(cache.deleted).toContain(`${ORIGIN}/a/b/x.jpg?w=100`);
    expect(errSpy.mock.calls.some((c) => String(c[0]).includes('Failed to purge R2'))).toBe(true);
    errSpy.mockRestore();
  });

  it('入参带前导/尾随斜杠时与归一化后的目录等价', async () => {
    for (const dirPath of ['a/b', '/a/b', 'a/b/', '/a//b/']) {
      const bucket = createMockR2Bucket(['v2/a/b/x.jpg?w=100']);
      await purgeDirectoryCache(
        dirPath,
        [],
        { CACHE_BUCKET: bucket } as any,
        ORIGIN,
        makeFakeCache() as any,
      );
      expect(bucket.keys(), `dirPath = ${dirPath}`).toEqual([]);
    }
  });

  it('先完成所有边缘缓存删除再执行 DELETE FROM cache_variants，且正确统计失败条数', async () => {
    const events: string[] = [];
    const { db, store } = makeVariantDB([
      { path: 'a/b/1.jpg', variant_url: `${ORIGIN}/a/b/1.jpg?w=100` },
      { path: 'a/b/2.jpg', variant_url: `${ORIGIN}/a/b/2.jpg?w=100` },
    ]);
    const origPrepare = db.prepare;
    db.prepare = (sql: string) => {
      const stmt = origPrepare(sql);
      const origBind = stmt.bind;
      stmt.bind = (...args: any[]) => {
        const bound = origBind(...args);
        const origRun = bound.run;
        bound.run = async () => {
          events.push('d1:delete');
          return origRun();
        };
        return bound;
      };
      return stmt;
    };

    const cache = {
      async delete(request: Request) {
        await new Promise((r) => setTimeout(r, 10));
        events.push(`edge:${request.url}`);
        if (request.url.includes('2.jpg')) throw new Error('edge timeout');
        return true;
      },
    };

    const result = await purgeDirectoryCache(
      'a/b',
      ['a/b/1.jpg'],
      { DB: db } as any,
      ORIGIN,
      cache as any,
    );

    expect(events[events.length - 1]).toBe('d1:delete');
    expect(store).toHaveLength(0);
    expect(result.edgeDeleted).toBe(2); // base 1.jpg + variant 1.jpg
    expect(result.edgeSkipped).toBe(2); // variantRows(2) - variantsDeleted(1) + failed(1) = 2
  });

  it('并发基准：50 文件 + 150 变体 + 4 个 R2 前缀在 20ms 模拟延迟下耗时远低于 600ms', async () => {
    const LATENCY_MS = 20;
    const deletedPaths = Array.from({ length: 50 }, (_, i) => `bench/f${i}.jpg`);
    const variantRows = Array.from({ length: 150 }, (_, i) => ({
      path: `bench/f${i % 50}.jpg`,
      variant_url: `${ORIGIN}/bench/f${i % 50}.jpg?w=${100 + i}`,
    }));
    const { db, store } = makeVariantDB(variantRows);
    const baseBucket = createMockR2Bucket([
      'v2/bench/f0.jpg?w=100',
      'v2//bench/f0.jpg?w=100',
      'v1/bench/f0.jpg?w=100',
      'v1//bench/f0.jpg?w=100',
    ]);
    let maxR2Concurrent = 0;
    let activeR2 = 0;
    const slowBucket: any = {
      ...baseBucket,
      list: async (opts: any) => {
        activeR2++;
        maxR2Concurrent = Math.max(maxR2Concurrent, activeR2);
        await new Promise((r) => setTimeout(r, LATENCY_MS));
        activeR2--;
        return baseBucket.list(opts);
      },
      delete: async (keys: any) => {
        await new Promise((r) => setTimeout(r, LATENCY_MS));
        return baseBucket.delete(keys);
      },
    };

    let maxEdgeConcurrent = 0;
    let activeEdge = 0;
    const slowCache = {
      async delete() {
        activeEdge++;
        maxEdgeConcurrent = Math.max(maxEdgeConcurrent, activeEdge);
        await new Promise((r) => setTimeout(r, LATENCY_MS));
        activeEdge--;
        return true;
      },
    };

    const start = performance.now();
    const result = await purgeDirectoryCache(
      'bench',
      deletedPaths,
      { DB: db, CACHE_BUCKET: slowBucket } as any,
      ORIGIN,
      slowCache as any,
    );
    const elapsed = performance.now() - start;

    expect(result).toEqual({ r2Deleted: 4, edgeDeleted: 200, edgeSkipped: 0 });
    expect(store).toHaveLength(0);
    expect(maxR2Concurrent).toBeGreaterThan(1);
    expect(maxEdgeConcurrent).toBeGreaterThan(1);
    expect(maxEdgeConcurrent).toBeLessThanOrEqual(8);
    // Serial 200 * 20ms + 4 * 40ms > 4160ms; parallel concurrency 8 should finish well under 900ms (typically ~520ms)
    expect(elapsed).toBeLessThan(900);
  });
});
