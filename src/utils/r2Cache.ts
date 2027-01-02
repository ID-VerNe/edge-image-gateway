import { Bindings } from '../types/env';
import { alertThrottled } from './notifications';
import { escapeHtml } from './escape';

/**
 * R2 Cache Service for Image Variations
 * Purpose: Store processed images to save GitHub API quota and improve performance.
 */
// @lat: [[r2Cache]]
const ALLOWED_TRANSFORM_PARAMS = new Set(['w', 'h', 'q', 'fit', 'g', 'enlarge', 'page']);

// put 失败告警：4h 窗口内同类错误只发一条（KV 跨 isolate 去重）
const PUT_ALERT_KEY = 'r2_put_failed';
const PUT_ALERT_WINDOW_HOURS = 4;
const MAX_ALERT_FIELD = 200;

/** 告警上下文：只需要 waitUntil，避免在请求路径上同步等待 Telegram */
type WaitUntilCtx = { waitUntil: (promise: Promise<any>) => void };

/** 告警里只保留 path 部分（丢弃 query），避免把完整 URL 参数带进通知 */
const sanitizeForAlert = (value: string) => value.split('?')[0].slice(0, MAX_ALERT_FIELD);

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
   * ctx 可选：传入后 Telegram 告警走 waitUntil 不阻塞响应；不传则由 alertThrottled 自行同步发送（向后兼容）。
   */
  async put(
    env: Bindings,
    key: string,
    body: ReadableStream | ArrayBuffer | string,
    contentType: string,
    ctx?: WaitUntilCtx,
    customMetadata?: Record<string, string>,
  ) {
    if (!env.CACHE_BUCKET) return;
    try {
      await env.CACHE_BUCKET.put(key, body, {
        httpMetadata: {
          contentType: contentType,
          cacheControl: 'public, max-age=604800, immutable',
        },
        ...(customMetadata ? { customMetadata } : {}),
      });
    } catch (e) {
      console.error('R2 Cache Put Error:', e);
      // 桶满 / 配额超限时 put 会持续静默失败，只表现为命中率下滑，运维侧完全不可见。
      // 接入 alertThrottled（KV + 内存节流）让这类退化显式暴露（issue #12）。
      const reason = (e instanceof Error ? e.message : String(e)).slice(0, MAX_ALERT_FIELD);
      // key 的 path 段用户可控，而 notifyTelegram 用 parse_mode: 'HTML'，
      // 含 < & 等字符会让 Telegram 返回 400 导致告警静默丢失，必须转义
      const message =
        `R2 变体写入失败（可能桶满 / 配额超限，缓存命中率将持续下滑）\n` +
        `key: ${escapeHtml(sanitizeForAlert(key))}\n` +
        `error: ${escapeHtml(reason)}`;
      void Promise.resolve(
        alertThrottled(PUT_ALERT_KEY, message, env, PUT_ALERT_WINDOW_HOURS, ctx),
      ).catch(() => {});
    }
  },
};
