import { describe, it, expect, vi } from 'vitest';
import { r2Cache, normalizeR2Path, r2VariantBaseKeys } from '../../src/utils/r2Cache';
import { purgeFileCache } from '../../src/utils/cache';
import { normalizePath } from '../../src/utils/path';
import { createMockR2Bucket, type MockR2Bucket } from '../helpers/mockR2';

/** 最小 Bindings：purge 只需要 CACHE_BUCKET 与可选的 DB（这里返回空结果集）。 */
const makeEnv = (bucket: MockR2Bucket) =>
  ({
    CACHE_BUCKET: bucket,
    DB: {
      prepare: () => ({
        bind: () => ({
          all: async () => ({ results: [] }),
          run: async () => ({}),
        }),
      }),
    },
  }) as any;

describe('R2 key 归一化 (issue #9)', () => {
  it('normalizeR2Path 去掉前导/尾随/重复斜杠', () => {
    expect(normalizeR2Path('/a/b.jpg')).toBe('a/b.jpg');
    expect(normalizeR2Path('a/b.jpg')).toBe('a/b.jpg');
    // 历史双斜杠形态折叠成单斜杠
    expect(normalizeR2Path('//a/b.jpg')).toBe('a/b.jpg');
    expect(normalizeR2Path('a//b.jpg')).toBe('a/b.jpg');
    expect(normalizeR2Path('a\\b.jpg')).toBe('a/b.jpg');
    expect(normalizeR2Path('/a/b.jpg/')).toBe('a/b.jpg');
    expect(normalizeR2Path('')).toBe('');
  });

  it('写入侧 generateKey 不再产出双斜杠 key', () => {
    // 写入侧 path 来自 normalizePath()，必带前导 '/'
    const path = normalizePath('/images/a.jpg');
    expect(path).toBe('/images/a.jpg');

    const key = r2Cache.generateKey(path!, new URLSearchParams('w=100'));
    expect(key).toBe('v2/images/a.jpg?w=100');
    expect(key.startsWith('v2//')).toBe(false);

    // 参数排序保持稳定，且清理侧无前导 '/' 时产出同一个 key
    expect(r2Cache.generateKey('images/a.jpg', new URLSearchParams('h=50&w=100'))).toBe(
      'v2/images/a.jpg?h=50&w=100',
    );
  });

  it('r2VariantBaseKeys 同时给出新旧两种形态与 v1 历史前缀', () => {
    expect(r2VariantBaseKeys('/a/b.jpg')).toEqual([
      'v2/a/b.jpg',
      'v2//a/b.jpg',
      'v1/a/b.jpg',
      'v1//a/b.jpg',
    ]);
  });
});

describe('purgeFileCache 清理 R2 变体 (issue #9)', () => {
  it('normalizePath 写入 → purge 能列出并删除该对象（全链路）', async () => {
    const bucket = createMockR2Bucket();
    const env = makeEnv(bucket);

    const path = normalizePath('/images/a.jpg')!;
    const key = r2Cache.generateKey(path, new URLSearchParams('w=100&q=80'));
    await r2Cache.put(env, key, 'webp-bytes', 'image/webp');
    expect(bucket.keys()).toEqual(['v2/images/a.jpg?q=80&w=100']);

    await purgeFileCache('images/a.jpg', env, 'https://img.example.com');

    expect(bucket.keys()).toEqual([]);
    // 清理侧实际使用的 prefix 字面量必须与写入 key 对齐
    expect(bucket.listCalls().map((c) => c.prefix)).toContain('v2/images/a.jpg?');
  });

  it('入参带前导 / 与不带前导 / 都能清理', async () => {
    for (const purgePath of ['images/a.jpg', '/images/a.jpg', 'images/a.jpg/']) {
      const bucket = createMockR2Bucket();
      const env = makeEnv(bucket);
      const key = r2Cache.generateKey(
        normalizePath('/images/a.jpg')!,
        new URLSearchParams('w=100'),
      );
      await r2Cache.put(env, key, 'bytes', 'image/jpeg');

      await purgeFileCache(purgePath, env, 'https://img.example.com');
      expect(bucket.keys(), `purge path = ${purgePath}`).toEqual([]);
    }
  });

  it('存量双斜杠对象（历史 bug 造成）也能被清理', async () => {
    const bucket = createMockR2Bucket([
      'v2//images/a.jpg?w=100', // 旧写入侧：双斜杠
      'v2//images/a.jpg', // 旧写入侧：无变换参数
      'v1/images/a.jpg?w=100', // 旧版本前缀
      'v1//images/a.jpg?h=50', // 旧版本 + 双斜杠
      'v2/images/a.jpg?w=200', // 新写入侧
      'v2/images/a.jpg.bak?w=100', // 无关对象，前缀不匹配，不应被删
    ]);
    const env = makeEnv(bucket);

    await purgeFileCache('images/a.jpg', env, 'https://img.example.com');

    expect(bucket.keys()).toEqual(['v2/images/a.jpg.bak?w=100']);
    expect(bucket.listCalls().map((c) => c.prefix)).toEqual(
      expect.arrayContaining(['v2//images/a.jpg?', 'v1/images/a.jpg?', 'v1//images/a.jpg?']),
    );
  });

  it('变体数超过 1000 时分页删除，不漏对象', async () => {
    const variants: string[] = [];
    for (let i = 0; i < 1200; i++) variants.push(`v2/images/a.jpg?w=${i}`);
    variants.push('v2/images/b.jpg?w=100');

    const bucket = createMockR2Bucket(variants);
    const env = makeEnv(bucket);

    await purgeFileCache('images/a.jpg', env, 'https://img.example.com');

    expect(bucket.keys()).toEqual(['v2/images/b.jpg?w=100']);
    // 分页必须发生在多个轮次（每页上限 1000）
    expect(
      bucket.listCalls().filter((c) => c.prefix === 'v2/images/a.jpg?').length,
    ).toBeGreaterThan(1);
    expect(bucket.listCalls().every((c) => c.limit <= 1000)).toBe(true);
  });

  it('并发清理 base Edge Cache、D1 变体与 R2（含单次批量删 4 个裸 key），且 D1 DELETE 在边缘删除后执行', async () => {
    const bucket = createMockR2Bucket([
      'v2/images/a.jpg?w=100',
      'v2/images/a.jpg',
      'v1//images/a.jpg',
    ]);
    const events: string[] = [];
    let maxEdgeConcurrent = 0;
    let activeEdge = 0;

    const cache = {
      async delete(req: Request) {
        activeEdge++;
        maxEdgeConcurrent = Math.max(maxEdgeConcurrent, activeEdge);
        await new Promise((r) => setTimeout(r, 15));
        events.push(`edge:${req.url}`);
        activeEdge--;
        return true;
      },
    };

    const variantUrls = Array.from(
      { length: 10 },
      (_, i) => `https://img.example.com/images/a.jpg?w=${i + 1}`,
    );
    const db: any = {
      prepare: (_sql: string) => ({
        bind: () => ({
          all: async () => ({
            results: variantUrls.map((variant_url) => ({ variant_url })),
          }),
          run: async () => {
            events.push('d1:delete');
            return { success: true };
          },
        }),
      }),
    };

    await purgeFileCache(
      'images/a.jpg',
      { CACHE_BUCKET: bucket, DB: db } as any,
      'https://img.example.com',
      cache,
    );

    expect(bucket.keys()).toEqual([]);
    // Batched bare-key delete passes all 4 base keys in a single delete call
    expect(bucket.deleteCalls().some((keys) => keys.length === 4)).toBe(true);
    expect(maxEdgeConcurrent).toBeGreaterThan(1);
    // D1 DELETE must happen after all variant edge deletes
    const d1Idx = events.indexOf('d1:delete');
    expect(d1Idx).toBeGreaterThan(0);
    const variantEventsAfterD1 = events.slice(d1Idx + 1).filter((e) => e.includes('?w='));
    expect(variantEventsAfterD1).toEqual([]);
  });

  it('单层异常不影响其他层清理（错误隔离）', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bucket = createMockR2Bucket(['v2/images/iso.jpg?w=100']);
    const deletedUrls: string[] = [];
    const cache = {
      async delete(req: Request) {
        if (!req.url.includes('?')) throw new Error('base edge failed');
        deletedUrls.push(req.url);
        return true;
      },
    };
    const db: any = {
      prepare: () => ({
        bind: () => ({
          all: async () => ({
            results: [{ variant_url: 'https://img.example.com/images/iso.jpg?w=100' }],
          }),
          run: async () => ({ success: true }),
        }),
      }),
    };

    await purgeFileCache(
      'images/iso.jpg',
      { CACHE_BUCKET: bucket, DB: db } as any,
      'https://img.example.com',
      cache,
    );

    expect(bucket.keys()).toEqual([]);
    expect(deletedUrls).toEqual(['https://img.example.com/images/iso.jpg?w=100']);
    errSpy.mockRestore();
  });
});
