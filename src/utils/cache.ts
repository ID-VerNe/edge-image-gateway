import { Bindings } from '../types/env';
import { normalizeR2Path, r2VariantBaseKeys } from './r2Cache';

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

/**
 * 目录级清理时，边缘缓存最多逐条 delete 多少条。
 *
 * 预算依据（Workers Paid 1000 subrequest/请求，目录删除本身最多 50 个文件）：
 * 400（R2 轮次上限 4×50×2）+ 200 + 50（GitHub delete）+ ~10（D1/审计）≈ 660 < 1000。
 * 200 同时覆盖典型场景（50 文件 × 4 个变换变体 = 200），正常目录一次就能清干净。
 */
export const DIR_PURGE_MAX_EDGE_DELETES = 200;

/** 边缘缓存的最小接口。保留注入点，便于测试断言删除条数而不依赖真实 Cache API。 */
export interface EdgeCacheLike {
  delete(request: Request): Promise<boolean>;
}

export interface DirectoryPurgeResult {
  /** 从 R2 删除的变体对象数 */
  r2Deleted: number;
  /** 从边缘缓存逐条删除的条目数 */
  edgeDeleted: number;
  /** 因条数上限/删除失败而留给 TTL 过期兜底的条目数 */
  edgeSkipped: number;
}

/**
 * 前缀区间上界：末字符 +1，`a/b/` → `a/b0`（'/' 0x2F → '0' 0x30）。
 *
 * 不用 `path LIKE 'a/b/%'`：SQLite 的 LIKE 默认大小写不敏感、无法用上 `idx_cache_variants_path`
 * 的 BINARY 索引做前缀优化；且 `_` 是 LIKE 的单字符通配符，而 path 允许下划线
 * （`a_b/%` 会误伤 `axb/x.jpg`）。半开区间是精确匹配且能走索引。
 */
const prefixUpperBound = (prefix: string): string => {
  const lastCode = prefix.charCodeAt(prefix.length - 1);
  if (!Number.isFinite(lastCode) || lastCode >= 0xffff) return `${prefix}\uffff`;
  return prefix.slice(0, -1) + String.fromCharCode(lastCode + 1);
};

/** 目录下的缓存条目都归这个 key 前缀管（与 r2VariantBaseKeys 同一套归一化规则）。 */
const directoryR2Prefixes = (dirPath: string): string[] =>
  r2VariantBaseKeys(dirPath).map(baseKey => `${baseKey}/`);

/**
 * Purge every cached variant of a whole directory (issue #17).
 *
 * 目录删除后如果什么都不清，子文件的 `v2/<path>` R2 变体与边缘缓存条目会继续按
 * `immutable` + 7 天存活，删掉的文件仍可被访问。
 *
 * 不能对每个子文件循环调用 `purgeFileCache`：单文件要 4 个前缀 × 最多 50 轮，
 * 50 个文件就能耗尽 1000 subrequest 配额。这里改成：
 * 1. R2 按目录前缀一次清（v1/v2 × 单/双斜杠四种形态，末尾带 `/`）
 * 2. 边缘缓存只能逐条 delete：先清已删文件的 base URL，再清 D1 里登记的变体 URL
 * 3. 边缘条数受 `DIR_PURGE_MAX_EDGE_DELETES` 保护，超出部分只清 R2 并告警，靠 7 天 TTL 兜底
 *
 * 每层独立 try/catch：任一层失败都不影响其他层，也不影响已经成功的删除。
 */
// @lat: [[cache#Granular Purge]]
export const purgeDirectoryCache = async (
  dirPath: string,
  deletedPaths: readonly string[],
  env: Bindings,
  origin: string,
  cache: EdgeCacheLike = caches.default,
): Promise<DirectoryPurgeResult> => {
  const result: DirectoryPurgeResult = { r2Deleted: 0, edgeDeleted: 0, edgeSkipped: 0 };

  const normalized = normalizeR2Path(dirPath);
  if (!normalized) {
    // 空目录名会退化成 `v2/` 前缀，等于清空整个桶，必须拦住
    console.warn('Directory purge skipped: refusing to purge cache with an empty directory path');
    return result;
  }

  // 1. R2：按目录前缀一次清
  const r2Prefixes = directoryR2Prefixes(normalized);
  if (env.CACHE_BUCKET) {
    for (const prefix of r2Prefixes) {
      try {
        result.r2Deleted += await deleteByPrefix(env.CACHE_BUCKET, prefix);
      } catch (err) {
        console.error(`Failed to purge R2 variants under directory prefix "${prefix}":`, err);
      }
    }
  }

  // 2. 边缘缓存：Cache API 没有前缀删除，只能逐条来
  let budgetLeft = DIR_PURGE_MAX_EDGE_DELETES;
  let failed = 0;
  const deleteEdgeUrl = async (url: string): Promise<boolean> => {
    if (budgetLeft <= 0) return false;
    budgetLeft--;
    try {
      await cache.delete(new Request(url));
      result.edgeDeleted++;
      return true;
    } catch {
      failed++;
      return false;
    }
  };

  // 2a. 已删除文件的 base URL（无变换参数的原图条目）
  for (const deletedPath of deletedPaths) {
    await deleteEdgeUrl(`${origin}/${normalizeR2Path(deletedPath)}`);
  }

  // 2b. D1 里登记的变体 URL
  let variantRows = 0;
  let variantsDeleted = 0;
  if (env.DB) {
    const dirPrefix = `${normalized}/`;
    const upperBound = prefixUpperBound(dirPrefix);
    try {
      const { results } = await env.DB.prepare(
        `SELECT variant_url FROM cache_variants WHERE path = ? OR (path >= ? AND path < ?) ORDER BY path LIMIT ?`
      ).bind(normalized, dirPrefix, upperBound, DIR_PURGE_MAX_EDGE_DELETES + 1).all();

      for (const row of (results as any[]) || []) {
        if (row?.variant_url && await deleteEdgeUrl(row.variant_url)) variantsDeleted++;
      }

      // 先删边缘再删记录：顺序反了会丢失待删 URL
      const del = await env.DB.prepare(
        `DELETE FROM cache_variants WHERE path = ? OR (path >= ? AND path < ?)`
      ).bind(normalized, dirPrefix, upperBound).run();
      variantRows = Number((del as any)?.meta?.changes ?? 0);
    } catch (err) {
      console.error(`Failed to purge cache_variants under directory "${normalized}":`, err);
    }
  }

  result.edgeSkipped = Math.max(0, variantRows - variantsDeleted) + failed;
  if (result.edgeSkipped > 0) {
    // 清理不彻底必须留痕，否则下一个「图片删了还能访问」的反馈又只能靠猜
    console.warn(
      `Directory purge: ${result.edgeSkipped} edge cache entr(ies) under "${normalized}/" not purged ` +
      `(cap ${DIR_PURGE_MAX_EDGE_DELETES} deletes/request); rely on 7-day immutable TTL`
    );
  }

  return result;
};
