import { Bindings } from '../types/env';
import { r2VariantBaseKeys } from './r2Cache';

/** R2 list/delete 单次上限为 1000 个 key，分页删除避免变体过多时漏删。 */
const R2_PAGE_LIMIT = 1000;
/** 轮次保护：极端情况下避免死循环（50 轮 × 1000 = 5 万对象/前缀）。 */
export const R2_PURGE_MAX_ROUNDS = 50;

/**
 * 删除某个 prefix 下的全部 R2 对象。
 * 每轮都从空 cursor 重新列举（边删边翻页会让游标失效），直到列不出对象为止。
 * 命中轮次上限时说明该前缀对象数量异常庞大，必须留日志，否则清理不彻底是静默的（issue #12）。
 */
async function deleteByPrefix(bucket: R2Bucket, prefix: string): Promise<number> {
  let deleted = 0;
  for (let round = 0; round < R2_PURGE_MAX_ROUNDS; round++) {
    const page = await bucket.list({ prefix, limit: R2_PAGE_LIMIT });
    if (page.objects.length === 0) {
      if (deleted > 0) {
        console.log(`R2 purge: removed ${deleted} object(s) under prefix "${prefix}"`);
      }
      return deleted;
    }
    await bucket.delete(page.objects.map(o => o.key));
    deleted += page.objects.length;
  }
  console.warn(
    `R2 purge: hit round cap (${R2_PURGE_MAX_ROUNDS} × ${R2_PAGE_LIMIT}) after ${deleted} object(s), ` +
    `可能仍有残留 under prefix "${prefix}"`,
  );
  return deleted;
}

/**
 * Records a cached image variant URL for future granular purge.
 * Stores the mapping in the dedicated cache_variants table.
 */
// @lat: [[cache]]
export const recordCacheVariant = async (path: string, url: string, env: Bindings) => {
  if (!env.DB) return;
  try {
    await env.DB.prepare(
      `INSERT INTO cache_variants (path, variant_url) VALUES (?, ?) ON CONFLICT(path, variant_url) DO NOTHING`
    ).bind(path, url).run();
  } catch (e) {
    // Best-effort
  }
};

/**
 * Purge all cached variants of a file:
 * 1. Base URL from Edge Cache
 * 2. All known variant URLs from Edge Cache (queried from D1)
 * 3. All R2 objects with the path prefix
 */
// @lat: [[cache#Granular Purge]]
export const purgeFileCache = async (path: string, env: Bindings, origin: string) => {
  const cache = caches.default;

  // 1. Purge base URL from edge cache
  try {
    const baseUrl = `${origin}/${path}`;
    await cache.delete(new Request(baseUrl));
  } catch (err) {
    console.error('Failed to purge base edge cache:', err);
  }

  // 2. Query all known variant URLs from D1 and purge each one
  if (env.DB) {
    try {
      const { results } = await env.DB.prepare(
        `SELECT variant_url FROM cache_variants WHERE path = ?`
      ).bind(path).all();
      for (const row of results as any[]) {
        try {
          await cache.delete(new Request(row.variant_url));
        } catch { /* best-effort */ }
      }
      // Clean up D1 records
      await env.DB.prepare(`DELETE FROM cache_variants WHERE path = ?`).bind(path).run();
    } catch (err) {
      console.error('Failed to purge variants from D1:', err);
    }
  }

  // 3. Delete from R2 by prefix (all stored variants)
  if (env.CACHE_BUCKET) {
    // 写入/清理两侧共用同一套 key 归一化（issue #9），并覆盖历史 `v2//...` 双斜杠存量对象
    try {
      for (const baseKey of r2VariantBaseKeys(path)) {
        await deleteByPrefix(env.CACHE_BUCKET, `${baseKey}?`);
        // 兜底删除无 query 的裸 key
        await env.CACHE_BUCKET.delete(baseKey);
      }
    } catch (err) {
      console.error('Failed to purge R2 variants:', err);
    }
  }
};
