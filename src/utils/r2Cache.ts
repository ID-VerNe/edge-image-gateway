import { Bindings } from '../types/env';

/**
 * R2 Cache Service for Image Variations
 * Purpose: Store processed images to save GitHub API quota and improve performance.
 */
// @lat: [[r2Cache]]
const ALLOWED_TRANSFORM_PARAMS = new Set(['w', 'h', 'q', 'fit']);

/**
 * Normalize the file-path segment of an R2 key.
 *
 * 写入侧 path 来自 normalizePath()（必带前导 `/`），清理侧来自 admin API
 * （已去掉首尾斜杠）。两侧必须产出同一字符串，否则 `v2//a.jpg?w=100` 与
 * `v2/a.jpg?` 这样的 prefix 永远匹配不上，purge 恒为空（issue #9）。
 * 规则：反斜杠转正斜杠、去首尾斜杠、折叠重复斜杠。
 */
export function normalizeR2Path(path: string): string {
  return path
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\/{2,}/g, '/');
}

/** key 的版本前缀；v1 是历史版本，仍需参与清理。 */
const R2_KEY_VERSIONS = ['v2', 'v1'] as const;

/**
 * Base keys (no query string) under which all variants of a file may live.
 *
 * 历史 bug 期间写入的 key 形如 `v2//a.jpg?w=100`（path 带前导 `/`），线上桶里
 * 可能仍有存量对象，所以清理时新旧两种形态都要覆盖（向后兼容）。
 */
export function r2VariantBaseKeys(path: string): string[] {
  const normalized = normalizeR2Path(path);
  const keys: string[] = [];
  for (const version of R2_KEY_VERSIONS) {
    keys.push(`${version}/${normalized}`);
    // 存量 key：多一个斜杠
    keys.push(`${version}//${normalized}`);
  }
  return keys;
}

export const r2Cache = {
  generateKey(path: string, params: URLSearchParams): string {
    const parts: string[] = [];
    for (const k of ALLOWED_TRANSFORM_PARAMS) {
      const v = params.get(k);
      if (v !== null) {
        parts.push(`${k}=${v}`);
      }
    }
    parts.sort();
    const queryStr = parts.length > 0 ? `?${parts.join('&')}` : '';
    return `v2/${normalizeR2Path(path)}${queryStr}`;
  },

  /**
   * Tries to retrieve a variation from R2.
   */
  async get(env: Bindings, key: string): Promise<R2ObjectBody | null> {
    if (!env.CACHE_BUCKET) return null;
    try {
      return await env.CACHE_BUCKET.get(key);
    } catch (e) {
      console.error('R2 Cache Get Error:', e);
      return null;
    }
  },

  /**
   * Saves a processed variation to R2.
   */
  async put(env: Bindings, key: string, body: ReadableStream | ArrayBuffer | string, contentType: string) {
    if (!env.CACHE_BUCKET) return;
    try {
      await env.CACHE_BUCKET.put(key, body, {
        httpMetadata: {
          contentType: contentType,
          cacheControl: 'public, max-age=604800, immutable',
        },
        // Optional: custom metadata
        customMetadata: {
          cachedAt: new Date().toISOString()
        }
      });
    } catch (e) {
      console.error('R2 Cache Put Error:', e);
    }
  }
};
