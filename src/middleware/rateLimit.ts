import { Context, Next } from 'hono';
import { AppEnvironment } from '../types/env';
import { logger } from '../utils/logger';
import { DEFAULT_RATE_LIMIT_PER_MIN } from '../utils/configCheck';
import { normalizePath } from '../utils/path';
import { isAdminApiRoutePath, isAdminRoutePath } from '../utils/accessControl';

// 本地内存缓存（per-isolate）：作为 KV 的前置快速路径
const localCache = new Map<string, { count: number; expires: number }>();
const localBans = new Map<string, number>();
const localBanMisses = new Map<string, number>();
const inflightBanLookups = new Map<string, Promise<string | null>>();

const NEGATIVE_BAN_TTL_MS = 60 * 1000;
const NEGATIVE_BAN_MAX_ENTRIES = 1000;
const LOCAL_BAN_MAX_ENTRIES = 1000;
const LOCAL_CACHE_MAX_ENTRIES = 1000;

let currentMinuteBucket = -1;

const setNegativeBanMiss = (ip: string, expiresAt: number) => {
  if (localBanMisses.has(ip)) {
    localBanMisses.delete(ip);
  } else {
    while (localBanMisses.size >= NEGATIVE_BAN_MAX_ENTRIES) {
      const oldestKey = localBanMisses.keys().next().value;
      if (oldestKey === undefined) break;
      localBanMisses.delete(oldestKey);
    }
  }
  localBanMisses.set(ip, expiresAt);
};

const setLocalBan = (ip: string, expiresAt: number) => {
  if (localBans.has(ip)) {
    localBans.delete(ip);
  } else {
    while (localBans.size >= LOCAL_BAN_MAX_ENTRIES) {
      const oldestKey = localBans.keys().next().value;
      if (oldestKey === undefined) break;
      localBans.delete(oldestKey);
    }
  }
  localBans.set(ip, expiresAt);
};

const setLocalCacheEntry = (key: string, value: { count: number; expires: number }) => {
  if (localCache.has(key)) {
    localCache.delete(key);
  } else {
    while (localCache.size >= LOCAL_CACHE_MAX_ENTRIES) {
      const oldestKey = localCache.keys().next().value;
      if (oldestKey === undefined) break;
      localCache.delete(oldestKey);
    }
  }
  localCache.set(key, value);
};

export const getNegativeBanCacheSize = () => localBanMisses.size;
export const getLocalCacheSize = () => localCache.size;
export const getLocalBanCacheSize = () => localBans.size;

/**
 * 增强版限流器（内存 + KV 混合）
 * 1. 分类计数：管理 API 与公共图片流量使用独立桶，互不挤占配额
 * 2. KV 封禁：404 超阈值时跨 isolate 全局封禁（仅阈值触发时写入，写频极低；
 *    未绑定 KV 时自动降级为 per-isolate 内存封禁）
 * 3. 404 惩罚不覆盖 /admin 路径，避免管理员误触发自封
 */
// @lat: [[rateLimit]]
export const rateLimitGuard = async (c: Context<AppEnvironment>, next: Next) => {
  const ip = c.req.header('CF-Connecting-IP') || 'unknown';
  const normalizedPath = normalizePath(c.req.path);

  // 健康检查不限流
  if (normalizedPath === '/healthz') {
    return await next();
  }

  // 管理 API 与管理页面使用更严格的独立限额（默认 120/min，防止批量上传被误杀）
  const isAdminPath = normalizedPath !== null && isAdminRoutePath(normalizedPath);
  const isAdminApiPath = normalizedPath !== null && isAdminApiRoutePath(normalizedPath);
  const rateLimit = isAdminPath
    ? parseInt(c.env.ADMIN_RATE_LIMIT_PER_MIN || '120', 10)
    : parseInt(c.env.RATE_LIMIT_PER_MIN || String(DEFAULT_RATE_LIMIT_PER_MIN), 10);
  const bucketCategory = isAdminPath ? 'admin' : 'pub';

  const now = Date.now();
  const minuteBucket = Math.floor(now / 60000);
  if (minuteBucket !== currentMinuteBucket) {
    localCache.clear();
    currentMinuteBucket = minuteBucket;
  }

  const respondBlocked = (status: 403 | 429, message: string, retryAfter?: number) => {
    const headers = retryAfter ? { 'Retry-After': String(retryAfter) } : undefined;
    if (isAdminApiPath && typeof c.json === 'function') {
      return c.json(
        retryAfter ? { error: message, retryAfter } : { error: message },
        status,
        headers,
      );
    }
    return c.text(message, status, headers);
  };

  // 1. 封禁检查：先查本地，未命中再查 KV（全局封禁）
  const localBanExpiry = localBans.get(ip);
  if (localBanExpiry && localBanExpiry > now) {
    return respondBlocked(403, 'Forbidden: Temporarily banned.');
  }
  if (localBanExpiry) localBans.delete(ip);

  const kv = c.env.REPO_REGISTRY;
  if (kv) {
    const negativeBanExpiry = localBanMisses.get(ip);
    const hasFreshNegativeBan = negativeBanExpiry !== undefined && negativeBanExpiry > now;
    if (!hasFreshNegativeBan) {
      if (negativeBanExpiry !== undefined) {
        localBanMisses.delete(ip);
      }
      try {
        let lookupPromise = inflightBanLookups.get(ip);
        if (!lookupPromise) {
          const created = (async () => {
            const kvBan = await kv.get(`ban::${ip}`, { cacheTtl: 60 });
            const resolvedAt = Date.now();
            if (kvBan) {
              localBanMisses.delete(ip);
              setLocalBan(ip, resolvedAt + 300000);
              return kvBan;
            }
            // Do not overwrite an active local ban written concurrently during the KV lookup
            const activeLocalBan = localBans.get(ip);
            if (!(activeLocalBan && activeLocalBan > resolvedAt)) {
              setNegativeBanMiss(ip, resolvedAt + NEGATIVE_BAN_TTL_MS);
            }
            return null;
          })();
          lookupPromise = created.finally(() => {
            if (inflightBanLookups.get(ip) === lookupPromise) {
              inflightBanLookups.delete(ip);
            }
          });
          inflightBanLookups.set(ip, lookupPromise);
        }
        const kvBan = await lookupPromise;
        if (kvBan) {
          return respondBlocked(403, 'Forbidden: Temporarily banned.');
        }
      } catch {
        /* KV 不可用时降级为纯内存限流，不缓存错误 */
      }
    }
  }

  // 2. 限流计数（分类桶：admin / pub 独立计数，同一 IP 混合访问互不干扰）
  const rlKey = `${ip}::${bucketCategory}::${minuteBucket}`;

  const record = localCache.get(rlKey);
  if (record && record.expires > now) {
    if (record.count > rateLimit) {
      return respondBlocked(429, 'Too Many Requests', 60);
    }
    record.count++;
  } else {
    setLocalCacheEntry(rlKey, { count: 1, expires: (minuteBucket + 1) * 60000 });
  }

  // 3. 执行请求
  await next();

  // @lat: [[rateLimit#404 Tracking]]
  // 4. 404 追踪（admin 路径除外，避免管理员批量操作误触 404 时自封）
  if (c.res.status === 404 && !isAdminPath) {
    const errorKey = `err404::${ip}::${minuteBucket}`;

    const errorRecord = localCache.get(errorKey);
    const errorCount = errorRecord ? errorRecord.count : 0;
    const newErrorCount = errorCount + 1;

    setLocalCacheEntry(errorKey, {
      count: newErrorCount,
      expires: (minuteBucket + 2) * 60000,
    });

    // 超阈值 → 封禁 5 分钟：本地 + KV（跨 isolate 生效）
    if (newErrorCount > 20) {
      logger.error('404_threshold_exceeded', { ip, count: newErrorCount });
      localBanMisses.delete(ip);
      setLocalBan(ip, now + 300000);
      if (kv) {
        try {
          await kv.put(`ban::${ip}`, String(now), { expirationTtl: 300 });
        } catch {
          /* KV 写失败不影响本地封禁 */
        }
      }
    }
  }
};
