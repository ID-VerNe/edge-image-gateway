import { Context } from 'hono';
import { AppEnvironment } from '../types/env';
import { fetchFromGitHub } from '../services/github';
import { resolveForRead, ResolvedRepo } from '../services/repoRouter';
import { getMimeType } from '../utils/mime';
import { logger } from '../utils/logger';
import { recordCacheVariant } from '../utils/cache';
import { r2Cache } from '../utils/r2Cache';
import { normalizePath } from '../utils/path';
import { escapeHtml } from '../utils/escape';
import { alertThrottled } from '../utils/notifications';
import { isStrictSignedPath } from '../utils/accessControl';
import { applyImageCorsHeaders } from '../utils/cors';
import { matchesIfNoneMatch, buildNotModifiedResponse } from '../utils/conditionalCache';
import { sha256 } from '../utils/hash';
import {
  normalizeTransformParamsWithMeta,
  formatTransformAdjustments,
  toSearchParams,
  hasTransformParams,
  buildVariantUrl,
} from '../utils/transformParams';

const DEFAULT_RESIZE_TIMEOUT_MS = 20000;
const MAX_ERROR_BODY_BYTES = 512;

type ResizeSkipReason = 'unsupported-input' | 'animated-webp' | 'unconfigured' | null;

/**
 * Lightweight RIFF/WEBP VP8X animation flag check (bit 1 `0x02` at byte 20)
 * matching `readWebpHeader` in `workers/image-resize-worker/src/utils.ts`.
 * Runs directly on `originBytes` with zero WASM allocations.
 */
const isAnimatedWebp = (bytes: Uint8Array): boolean =>
  bytes.length >= 21 &&
  bytes[0] === 0x52 &&
  bytes[1] === 0x49 &&
  bytes[2] === 0x46 &&
  bytes[3] === 0x46 &&
  bytes[8] === 0x57 &&
  bytes[9] === 0x45 &&
  bytes[10] === 0x42 &&
  bytes[11] === 0x50 &&
  bytes[12] === 0x56 &&
  bytes[13] === 0x50 &&
  bytes[14] === 0x38 &&
  bytes[15] === 0x58 &&
  (bytes[20] & 0x02) !== 0;

type CoalescedResizeResult =
  | {
      kind: 'variant';
      bytes: ArrayBuffer;
      etag: string;
      headers: Array<[string, string]>;
    }
  | {
      kind: 'passthrough';
    };

// Per-isolate single-flight map for cold resize misses keyed by canonical r2Key
const inflightResizes = new Map<string, Promise<CoalescedResizeResult>>();

/** Clear in-flight resize coalescing state (for Vitest unit tests). */
export const resetInflightResizesForTests = (): void => {
  inflightResizes.clear();
};

const parseResizeTimeoutMs = (raw: string | undefined): number => {
  if (!raw) return DEFAULT_RESIZE_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_RESIZE_TIMEOUT_MS;
};

const buildImageCacheControl = (isRestricted: boolean, publicCacheControl: string): string =>
  isRestricted ? 'private, no-store' : publicCacheControl;

interface ResizeErrorInfo {
  resizeError: string | null;
  errorMessage: string | null;
  errorDetail: string | null;
}

/**
 * Read at most `maxBytes` from a non-OK resize backend response body to extract
 * structured `{ error, detail }` JSON or a bounded plain-text snippet.
 */
const readBoundedResizeError = async (
  resp: Response,
  maxBytes: number = MAX_ERROR_BODY_BYTES,
): Promise<ResizeErrorInfo> => {
  const resizeError = resp.headers.get('X-Resize-Error');
  let rawText = '';

  try {
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (total < maxBytes) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          const remaining = maxBytes - total;
          const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
          chunks.push(slice);
          total += slice.byteLength;
          if (value.byteLength >= remaining) break;
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      rawText = new TextDecoder().decode(merged).trim();
    } else if (typeof resp.text === 'function') {
      rawText = (await resp.text()).slice(0, maxBytes).trim();
    }
  } catch {
    rawText = '';
  }

  if (!rawText) {
    return { resizeError, errorMessage: null, errorDetail: null };
  }

  try {
    const parsed = JSON.parse(rawText) as { error?: unknown; detail?: unknown };
    if (parsed && typeof parsed === 'object') {
      const errorMessage =
        typeof parsed.error === 'string' && parsed.error.trim()
          ? parsed.error.trim().slice(0, 200)
          : null;
      const errorDetail =
        typeof parsed.detail === 'string' && parsed.detail.trim()
          ? parsed.detail.trim().slice(0, 300)
          : null;
      if (errorMessage || errorDetail) {
        return { resizeError, errorMessage, errorDetail };
      }
    }
  } catch {
    // Plain text or truncated JSON — fall back to bounded text snippet
  }

  return {
    resizeError,
    errorMessage: rawText.slice(0, 300),
    errorDetail: null,
  };
};

interface OriginFetchOutcome {
  finalResponse: Response;
  resizeFallback: 'auth' | 'backend' | 'network' | null;
  resizeUnsupported: boolean;
  resizeSkipReason: ResizeSkipReason;
}

const sanitizeAndPrepareHeaders = (
  finalResponse: Response,
  ghPath: string,
  ttl: number,
  isRestricted: boolean,
  resizeFallback: 'auth' | 'backend' | 'network' | null,
  resizeUnsupported: boolean,
  resizeSkipReason: ResizeSkipReason,
): { responseHeaders: Headers; detectedMime: string } => {
  const responseHeaders = new Headers(finalResponse.headers);

  // 降级响应：短缓存 + 标记原因，不写 R2/edge 缓存——
  // 否则 immutable + 7 天 TTL 会把回退原图固化，修复 key 后仍持续返回原图
  if (resizeFallback) {
    responseHeaders.set(
      'Cache-Control',
      buildImageCacheControl(isRestricted, 'public, max-age=60'),
    );
    responseHeaders.set('X-Resize-Fallback', resizeFallback);
  } else if (resizeUnsupported) {
    // 格式/尺寸超出后端能力：结果确定，给 1 天缓存（可进边缘）避免反复回源重算。
    // 注意不能写 R2：R2 变体是 immutable + 7 天，且命中时不校验任何时间戳直接续期，
    // 会把原图长期固化在缩略图 key 上，后续能力升级也无法自愈。
    responseHeaders.set(
      'Cache-Control',
      buildImageCacheControl(isRestricted, 'public, max-age=86400'),
    );
    responseHeaders.set('X-Resize-Fallback', 'unsupported');
  } else if (resizeSkipReason) {
    // gif/svg/avif 等不可缩放格式给 1 天；未配置缩放后端给 60s 短缓存，
    // 避免后续启用缩放后端后仍被长缓存钉住原图
    responseHeaders.set(
      'Cache-Control',
      buildImageCacheControl(
        isRestricted,
        resizeSkipReason === 'unconfigured' ? 'public, max-age=60' : 'public, max-age=86400',
      ),
    );
    responseHeaders.set('X-Resize-Skipped', resizeSkipReason);
  } else {
    responseHeaders.set(
      'Cache-Control',
      buildImageCacheControl(isRestricted, `public, max-age=${ttl}, s-maxage=${ttl}, immutable`),
    );
  }

  responseHeaders.delete('Server');
  responseHeaders.delete('Set-Cookie');
  responseHeaders.delete('Content-Disposition');
  responseHeaders.delete('Link');
  responseHeaders.delete('X-Powered-By');

  const headersToDelete: string[] = [];
  responseHeaders.forEach((_, key) => {
    if (
      key.toLowerCase().startsWith('x-github-') ||
      key.toLowerCase().startsWith('access-control-')
    ) {
      headersToDelete.push(key);
    }
  });
  for (const key of headersToDelete) {
    responseHeaders.delete(key);
  }

  let detectedMime = getMimeType(ghPath);
  const currentType = responseHeaders.get('Content-Type');
  if (
    !currentType ||
    currentType.includes('application/json') ||
    currentType.includes('application/vnd.github') ||
    currentType === 'application/octet-stream'
  ) {
    responseHeaders.set('Content-Type', detectedMime);
  } else {
    detectedMime = currentType;
  }
  responseHeaders.set('X-Content-Type-Options', 'nosniff');
  responseHeaders.set(
    'X-Cache',
    resizeFallback
      ? 'FALLBACK'
      : resizeUnsupported
        ? 'UNSUPPORTED'
        : resizeSkipReason
          ? 'SKIP'
          : 'MISS',
  );

  return { responseHeaders, detectedMime };
};

// @lat: [[image]]
export const handleImageRequest = async (c: Context<AppEnvironment>) => {
  const reqUrl = new URL(c.req.url);
  const normalizedPath = normalizePath(reqUrl.pathname);
  if (!normalizedPath) {
    return c.text('Bad Request', 400);
  }
  let path = normalizedPath;
  if (path === '/') {
    const title = escapeHtml(c.env.APP_TITLE || 'Edge Image Gateway');
    const desc = escapeHtml(c.env.APP_DESCRIPTION || 'Ready to serve images.');
    return c.html(`
      <!DOCTYPE html>
      <html lang="en">
        <head>
          <meta charset="utf-8">
          <title>${title}</title>
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <link rel="icon" type="image/png" href="/favicon.png">
          <link rel="shortcut icon" href="/favicon.ico">
          <link rel="preconnect" href="https://fonts.googleapis.com">
          <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
          <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;800&display=swap" rel="stylesheet">
          <style>
            :root {
              color-scheme: light dark;
              --bg: #F8FAFC;
              --text-1: #0F172A;
              --text-2: #475569;
              --primary: #4F46E5;
              --primary-text: #4338CA;
              --primary-on-fill: #FFFFFF;
              --radius: 12px;
            }
            @media (prefers-color-scheme: dark) {
              :root {
                --bg: #0B0E14;
                --text-1: #F8FAFC;
                --text-2: #94A3B8;
                --primary: #4F46E5;
                --primary-text: #A5B4FC;
              }
            }
            body { 
              font-family: 'Inter', -apple-system, sans-serif; 
              display: flex; 
              justify-content: center; 
              align-items: center; 
              min-height: 100vh; 
              margin: 0; 
              background-color: var(--bg);
              color: var(--text-1);
              -webkit-font-smoothing: antialiased;
            }
            .container { 
              text-align: center; 
              padding: 2rem;
              max-width: 480px;
            }
            h1 { 
              font-size: 3rem; 
              font-weight: 800;
              margin-bottom: 1rem; 
              letter-spacing: -0.04em;
              color: var(--primary-text);
              background: linear-gradient(135deg, var(--text-1) 0%, var(--primary-text) 100%);
              -webkit-background-clip: text;
              -webkit-text-fill-color: transparent;
            }
            p { 
              font-size: 1.25rem; 
              color: var(--text-2);
              line-height: 1.6;
              font-weight: 400;
            }
            .badge {
              display: inline-block;
              padding: 0.5rem 1rem;
              background: var(--primary);
              color: var(--primary-on-fill);
              border-radius: 999px;
              font-size: 0.875rem;
              font-weight: 600;
              margin-bottom: 2rem;
              box-shadow: 0 4px 12px rgba(79, 70, 229, 0.2);
            }
          </style>
        </head>
        <body>
          <main class="container">
            <div class="badge">Edge Image Gateway</div>
            <h1>${title}</h1>
            <p>${desc}</p>
          </main>
        </body>
      </html>
    `);
  }

  const isImage = /\.(jpg|jpeg|png|webp|avif|gif|svg)$/i.test(path);
  // Only these formats can actually be decoded by the resize backends.
  // avif/gif/svg used to be sent to the backend too, which answered 415 and
  // pushed the request into the 60s fallback path — pure waste on every hit.
  const isResizable = /\.(jpe?g|png|webp)$/i.test(path);
  const isWebp = /\.webp$/i.test(path);
  // 归一化 + clamp（issue #11）：非法值丢弃、越界值收敛到 [16,4096] / [1,100]，
  // fit 只放行后端真实支持的枚举，无尺寸时丢弃孤立 fit/enlarge。见 src/utils/transformParams.ts
  const { params: transform, adjustments } = normalizeTransformParamsWithMeta(reqUrl.searchParams);
  const transformAdjustedHeader = formatTransformAdjustments(adjustments);
  const transformParams = toSearchParams(transform);
  const isResizing = hasTransformParams(transform);
  const canUseR2Cache = isImage && isResizing && isResizable;
  // 带变换参数但格式本身不可缩放（gif/svg/avif）：原图直出，给 1 天中等缓存
  const resizeSkipped = isImage && isResizing && !isResizable;

  // 边缘缓存 URL / D1 变体 URL 由归一化参数构建，与 R2 key 同源
  //（否则 ?w=1 和 ?w=16 会分裂成两个缓存条目却指向同一个对象）
  const cacheUrlStr = buildVariantUrl(reqUrl, transform);
  const cacheKey = new Request(cacheUrlStr, { method: 'GET' });
  const cache = caches.default;

  const isRestricted =
    isStrictSignedPath(path) ||
    c.env.ENABLE_SIGNATURE === 'true' ||
    c.env.EMERGENCY_LOCKDOWN === 'true' ||
    reqUrl.searchParams.has('sig');
  const ifNoneMatch = c.req.header('If-None-Match');
  const requestOrigin = c.req.header('Origin');
  const ttl = parseInt(c.env.CACHE_TTL_SECONDS || '604800', 10);
  const resizeTimeoutMs = parseResizeTimeoutMs(c.env.RESIZE_TIMEOUT_MS);

  const startTime = Date.now();

  try {
    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) {
      const duration = Date.now() - startTime;
      logger.info('cache_hit_edge', { path, ms: duration });

      const hitHeaders = new Headers(cachedResponse.headers);
      hitHeaders.set('X-Cache', 'HIT');
      if (isRestricted) {
        hitHeaders.set('Cache-Control', 'private, no-store');
      }
      if (transformAdjustedHeader) {
        hitHeaders.set('X-Transform-Adjusted', transformAdjustedHeader);
      }
      applyImageCorsHeaders(hitHeaders, requestOrigin, c.env);

      if (matchesIfNoneMatch(ifNoneMatch, hitHeaders.get('ETag'))) {
        await cachedResponse.body?.cancel().catch(() => {});
        return buildNotModifiedResponse(hitHeaders);
      }

      return new Response(cachedResponse.body, {
        status: cachedResponse.status,
        headers: hitHeaders,
      });
    }

    const r2Key = canUseR2Cache ? r2Cache.generateKey(path, transformParams) : '';
    if (canUseR2Cache) {
      const r2Object = await r2Cache.get(c.env, r2Key);

      if (r2Object) {
        const duration = Date.now() - startTime;
        logger.info('cache_hit_r2', { path, key: r2Key, ms: duration });

        const responseHeaders = new Headers();
        r2Object.writeHttpMetadata(responseHeaders);
        const etag = r2Object.customMetadata?.etag || r2Object.httpEtag;
        if (etag) {
          responseHeaders.set('ETag', etag);
        }
        responseHeaders.set(
          'Cache-Control',
          buildImageCacheControl(
            isRestricted,
            `public, max-age=${ttl}, s-maxage=${ttl}, immutable`,
          ),
        );
        responseHeaders.set('X-Cache', 'R2-HIT');
        responseHeaders.set('X-Content-Type-Options', 'nosniff');

        const r2Response = new Response(r2Object.body, {
          headers: responseHeaders,
        });
        if (!isRestricted) {
          c.executionCtx.waitUntil(cache.put(cacheKey, r2Response.clone()));
        }
        if (transformAdjustedHeader) {
          r2Response.headers.set('X-Transform-Adjusted', transformAdjustedHeader);
        }
        applyImageCorsHeaders(r2Response.headers, requestOrigin, c.env);

        if (matchesIfNoneMatch(ifNoneMatch, etag)) {
          await r2Response.body?.cancel().catch(() => {});
          return buildNotModifiedResponse(r2Response.headers);
        }
        return r2Response;
      }
    }

    const ghPath = path.replace(/^\/+/, '');

    const buildVariantResponseFromCoalesced = (
      variant: Extract<CoalescedResizeResult, { kind: 'variant' }>,
    ): Response => {
      const headers = new Headers(variant.headers);
      headers.set(
        'Cache-Control',
        buildImageCacheControl(isRestricted, `public, max-age=${ttl}, s-maxage=${ttl}, immutable`),
      );
      if (transformAdjustedHeader) {
        headers.set('X-Transform-Adjusted', transformAdjustedHeader);
      }
      applyImageCorsHeaders(headers, requestOrigin, c.env);

      const duration = Date.now() - startTime;
      if (matchesIfNoneMatch(ifNoneMatch, variant.etag)) {
        logger.info('request_done', { path, status: 304, ms: duration });
        return buildNotModifiedResponse(headers);
      }

      logger.info('request_done', { path, status: 200, ms: duration });
      return new Response(variant.bytes, { status: 200, headers });
    };

    const fetchOriginAndResize = async (): Promise<OriginFetchOutcome> => {
      let finalResponse: Response;
      let resizeFallback: 'auth' | 'backend' | 'network' | null = null;
      let resizeUnsupported = false;
      // 跳过缩放原因：unsupported-input（gif/svg/avif）、animated-webp（动图默认透传）或 unconfigured（未配置可用缩放后端）
      let resizeSkipReason: ResizeSkipReason = resizeSkipped ? 'unsupported-input' : null;
      // service binding 分支已经把源图读进内存，回原图时可直接复用，省一次 GitHub egress
      let originBytesCache: Uint8Array | null = null;

      const repo: ResolvedRepo = await resolveForRead(ghPath, c.env);
      const originResp = await fetchFromGitHub(ghPath, repo, undefined, c.env, c.executionCtx);

      if (originResp.status !== 200) {
        finalResponse = originResp;
      } else {
        // PHP/GD 后端不支持 WebP 解码（415），WebP 一律走 Workers WASM 管线。
        // 顺序：WebP → service binding；其余格式 → PHP（若配置）。
        const usePhpBackend = !!c.env.RESIZE_PHP_URL && !isWebp;
        const hasWorkerBackend = typeof c.env.IMAGE_RESIZE_WORKER?.fetch === 'function';

        if (!usePhpBackend && !hasWorkerBackend) {
          // 未配置可用的缩放后端：直接流式返回已拉取的原图，不记错、不告警、不二次回源、不写 R2
          resizeSkipReason = 'unconfigured';
          finalResponse = originResp;
        } else {
          // 缩放失败时重新从源拉取原始图（流式返回，不驻留内存）
          const refetchOrigin = async () => {
            const retry = await fetchFromGitHub(ghPath, repo, undefined, c.env, c.executionCtx);
            if (retry.status !== 200) {
              return new Response('Resize backend failed', { status: 502 });
            }
            return retry;
          };

          // 若源图字节已缓存在内存中（worker 分支），直接复用避免二次 GitHub 回源
          const getFallbackOrigin = async () =>
            originBytesCache
              ? new Response(originBytesCache, {
                  status: 200,
                  headers: originResp.headers,
                })
              : await refetchOrigin();

          const resizeUrl = new URL('http://internal/resize');
          for (const [k, v] of transformParams) resizeUrl.searchParams.set(k, v);

          try {
            if (usePhpBackend) {
              // PHP 分支：直接把源响应流式转发给缩放服务，避免大图整体读入内存
              //（24MP 原图可达 20-50MB，双份 buffer 会逼近 Workers 128MB 限制）
              const phpUrl = new URL(c.env.RESIZE_PHP_URL as string);
              for (const [k, v] of transformParams) phpUrl.searchParams.set(k, v);
              phpUrl.searchParams.set('lossless', '0');

              finalResponse = await fetch(phpUrl.toString(), {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/octet-stream',
                  ...(c.env.RESIZE_API_KEY ? { 'X-Api-Key': c.env.RESIZE_API_KEY } : {}),
                },
                body: originResp.body,
                // @ts-expect-error Workers 运行时支持半双工流式请求体
                duplex: 'half',
                signal: AbortSignal.timeout(resizeTimeoutMs),
              });
            } else {
              // Service Binding 分支：需要完整 body（服务绑定 fetch 的流式 body 支持不稳定）
              const originBytes = new Uint8Array(await originResp.arrayBuffer());
              originBytesCache = originBytes;
              // 动图 WebP 默认透传原图，避免单帧解码器把动图压扁成静态帧并固化到 R2；
              // 调用方显式传 page=0（或 frame=1）时才放行首帧静图提取。
              if (isWebp && transform.page !== 0 && isAnimatedWebp(originBytes)) {
                resizeSkipReason = 'animated-webp';
                finalResponse = new Response(originBytes, {
                  status: 200,
                  headers: originResp.headers,
                });
              } else {
                finalResponse = await c.env.IMAGE_RESIZE_WORKER!.fetch(resizeUrl.toString(), {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/octet-stream',
                    ...(c.env.RESIZE_API_KEY ? { 'X-Api-Key': c.env.RESIZE_API_KEY } : {}),
                  },
                  body: originBytes,
                  signal: AbortSignal.timeout(resizeTimeoutMs),
                });
                if (
                  finalResponse.ok &&
                  finalResponse.headers.get('X-Resize-Skipped') === 'animated-webp'
                ) {
                  resizeSkipReason = 'animated-webp';
                }
              }
            }

            if (!finalResponse.ok) {
              const backend = usePhpBackend ? 'php' : 'worker';
              const isAuthErr = finalResponse.status === 401 || finalResponse.status === 403;
              // 413/415 在 worker 后端表示"输入本身解不了"（格式不支持 / 超解码上限）。
              // PHP 后端只有在显式携带 X-Resize-Error: input-too-large 的 413 时才是输入超像素/尺寸上限；
              // 无该头的 413（如 nginx client_max_body_size 或请求体截断）以及 415（GD/代理异常）
              // 均属于基础设施故障，必须保留 60s + 告警。
              const isPhpInputTooLarge =
                usePhpBackend &&
                finalResponse.status === 413 &&
                finalResponse.headers.get('X-Resize-Error') === 'input-too-large';
              const isUnsupported =
                (!usePhpBackend &&
                  (finalResponse.status === 413 || finalResponse.status === 415)) ||
                isPhpInputTooLarge;
              const errorInfo = await readBoundedResizeError(finalResponse);

              logger.warn('resize_worker_failed', {
                path,
                status: finalResponse.status,
                backend,
                ...(errorInfo.resizeError ? { resizeError: errorInfo.resizeError } : {}),
                ...(errorInfo.errorMessage ? { error: errorInfo.errorMessage } : {}),
                ...(errorInfo.errorDetail ? { detail: errorInfo.errorDetail } : {}),
              });

              if (isUnsupported) {
                resizeUnsupported = true;
                finalResponse = await getFallbackOrigin();
              } else {
                // 401/403 = RESIZE_API_KEY 未配/错配（配置错误），其余视为后端故障。
                // 降级回原图是静默的（图能看但体积/格式退化），不发告警几乎无法察觉，
                // 用 KV+内存节流保证同类错误只告警一次（4h 窗口）
                const esc = (s: string) =>
                  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                const actionText =
                  backend === 'php'
                    ? isAuthErr
                      ? 'Action: check RESIZE_API_KEY secret vs resize-proxy key'
                      : 'Action: check resize-proxy availability'
                    : isAuthErr
                      ? 'Action: check RESIZE_API_KEY secret vs IMAGE_RESIZE_WORKER key'
                      : 'Action: check IMAGE_RESIZE_WORKER service binding and logs';
                const detailLines = [
                  errorInfo.resizeError ? `Code: <code>${esc(errorInfo.resizeError)}</code>` : '',
                  errorInfo.errorMessage
                    ? `Error: <code>${esc(errorInfo.errorMessage)}</code>`
                    : '',
                  errorInfo.errorDetail ? `Detail: <code>${esc(errorInfo.errorDetail)}</code>` : '',
                ]
                  .filter(Boolean)
                  .join('\n');

                c.executionCtx.waitUntil(
                  alertThrottled(
                    isAuthErr ? 'resize_auth_error' : 'resize_backend_error',
                    `⚠️ <b>Resize ${isAuthErr ? 'Auth Failed' : 'Backend Error'}</b>\n` +
                      `Backend: <code>${esc(backend)}</code>\n` +
                      `Status: <b>${finalResponse.status}</b>\n` +
                      `Path: <code>${esc(path)}</code>\n` +
                      (detailLines ? `${detailLines}\n` : '') +
                      actionText,
                    c.env,
                    4,
                  ),
                );

                resizeFallback = isAuthErr ? 'auth' : 'backend';
                finalResponse = await getFallbackOrigin();
              }
            }
          } catch (e: any) {
            const backend = usePhpBackend ? 'php' : 'worker';
            const errMsg = e?.message ? String(e.message) : String(e);
            logger.error('resize_worker_error', {
              path,
              error: errMsg,
              backend,
            });
            c.executionCtx.waitUntil(
              alertThrottled(
                'resize_backend_error',
                `⚠️ <b>Resize Network Error</b>\nBackend: <code>${backend}</code>\nPath: <code>${path.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code>\nError: <code>${errMsg.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code>`,
                c.env,
                4,
              ),
            );
            resizeFallback = 'network';
            finalResponse = await getFallbackOrigin();
          }
        }
      }

      return { finalResponse, resizeFallback, resizeUnsupported, resizeSkipReason };
    };

    let outcome: OriginFetchOutcome;

    if (canUseR2Cache) {
      const existingInflight = inflightResizes.get(r2Key);
      if (existingInflight) {
        const coalesced = await existingInflight;
        if (coalesced.kind === 'variant') {
          return buildVariantResponseFromCoalesced(coalesced);
        }
        // Leader fell back to streaming passthrough; run independently without buffering
        outcome = await fetchOriginAndResize();
      } else {
        let leaderOutcome: OriginFetchOutcome | null = null;
        let leaderPromise!: Promise<CoalescedResizeResult>;
        leaderPromise = (async (): Promise<CoalescedResizeResult> => {
          const res = await fetchOriginAndResize();
          const isResizeVariant =
            res.finalResponse.status === 200 &&
            !res.resizeFallback &&
            !res.resizeUnsupported &&
            !res.resizeSkipReason;

          if (!isResizeVariant) {
            leaderOutcome = res;
            return { kind: 'passthrough' };
          }

          const { responseHeaders, detectedMime } = sanitizeAndPrepareHeaders(
            res.finalResponse,
            ghPath,
            ttl,
            isRestricted,
            res.resizeFallback,
            res.resizeUnsupported,
            res.resizeSkipReason,
          );
          const buffer = await res.finalResponse.arrayBuffer();
          const etag = `"${(await sha256(buffer)).slice(0, 32)}"`;
          responseHeaders.set('ETag', etag);

          // R2 变体是 immutable + 7 天且不自动过期，写入失败也不影响本次响应（best-effort）
          c.executionCtx.waitUntil(
            (async () => {
              try {
                await r2Cache.put(c.env, r2Key, buffer, detectedMime, c.executionCtx, { etag });
                logger.info('cache_save_r2', { path, key: r2Key });
              } catch (e: any) {
                logger.error('cache_save_r2_failed', { path, error: e.message });
              }
            })(),
          );

          if (!isRestricted) {
            const cacheableHeaders = new Headers(responseHeaders);
            cacheableHeaders.set(
              'Cache-Control',
              `public, max-age=${ttl}, s-maxage=${ttl}, immutable`,
            );
            c.executionCtx.waitUntil(
              cache.put(cacheKey, new Response(buffer, { status: 200, headers: cacheableHeaders })),
            );
          }

          if (isResizing) {
            c.executionCtx.waitUntil(recordCacheVariant(ghPath, cacheUrlStr, c.env));
          }

          return {
            kind: 'variant',
            bytes: buffer,
            etag,
            headers: Array.from(responseHeaders.entries()),
          };
        })().finally(() => {
          if (inflightResizes.get(r2Key) === leaderPromise) {
            inflightResizes.delete(r2Key);
          }
        });

        inflightResizes.set(r2Key, leaderPromise);
        // Keep leader work alive even if the leader client disconnects early
        c.executionCtx.waitUntil(leaderPromise.catch(() => {}));

        const coalesced = await leaderPromise;
        if (coalesced.kind === 'variant') {
          return buildVariantResponseFromCoalesced(coalesced);
        }
        outcome = leaderOutcome!;
      }
    } else {
      const repo = await resolveForRead(ghPath, c.env);
      const originResp = await fetchFromGitHub(
        ghPath,
        repo,
        undefined,
        c.env,
        c.executionCtx,
        ifNoneMatch,
      );
      outcome = {
        finalResponse: originResp,
        resizeFallback: null,
        resizeUnsupported: false,
        resizeSkipReason: resizeSkipped ? 'unsupported-input' : null,
      };
    }

    const { finalResponse, resizeFallback, resizeUnsupported, resizeSkipReason } = outcome;
    const status = finalResponse.status;

    if (status === 304) {
      const notModHeaders = new Headers();
      const upstreamEtag = finalResponse.headers.get('ETag');
      if (upstreamEtag) notModHeaders.set('ETag', upstreamEtag);
      const lastModified = finalResponse.headers.get('Last-Modified');
      if (lastModified) notModHeaders.set('Last-Modified', lastModified);
      notModHeaders.set(
        'Cache-Control',
        buildImageCacheControl(isRestricted, `public, max-age=${ttl}, s-maxage=${ttl}, immutable`),
      );
      notModHeaders.set('X-Content-Type-Options', 'nosniff');
      notModHeaders.set('X-Cache', 'MISS');
      if (transformAdjustedHeader) {
        notModHeaders.set('X-Transform-Adjusted', transformAdjustedHeader);
      }
      applyImageCorsHeaders(notModHeaders, requestOrigin, c.env);
      const duration = Date.now() - startTime;
      logger.info('request_done', { path, status: 304, ms: duration });
      return buildNotModifiedResponse(notModHeaders);
    }

    if (status !== 200) {
      if (status === 404) return c.text('Not Found', 404);
      if (status === 401 || status === 403) return c.text('Forbidden: Origin Access Denied', 403);
      if (status >= 500) return c.text('Bad Gateway: Origin Server Error', 502);
      return c.text('Origin Error', 502);
    }

    const { responseHeaders } = sanitizeAndPrepareHeaders(
      finalResponse,
      ghPath,
      ttl,
      isRestricted,
      resizeFallback,
      resizeUnsupported,
      resizeSkipReason,
    );

    const outputResponse = new Response(finalResponse.body, {
      status: 200,
      headers: responseHeaders,
    });

    if (!isRestricted && !resizeFallback && resizeSkipReason !== 'unconfigured') {
      c.executionCtx.waitUntil(cache.put(cacheKey, outputResponse.clone()));
      // 用归一化后的结果判断：只带非法参数（?w=abc）的请求已退化为无变换请求，
      // 不再登记一条实际不存在的变体
      // 变体 URL 必须登记：边缘条目只能靠 D1 的 variant_url 精确删除，
      // 不登记会让 unsupported/原图直出的条目在重传后陈旧最长 24h
      if (isResizing) {
        c.executionCtx.waitUntil(recordCacheVariant(ghPath, cacheUrlStr, c.env));
      }
    }

    if (transformAdjustedHeader) {
      outputResponse.headers.set('X-Transform-Adjusted', transformAdjustedHeader);
    }
    applyImageCorsHeaders(outputResponse.headers, requestOrigin, c.env);

    if (matchesIfNoneMatch(ifNoneMatch, outputResponse.headers.get('ETag'))) {
      await outputResponse.body?.cancel().catch(() => {});
      const duration = Date.now() - startTime;
      logger.info('request_done', { path, status: 304, ms: duration });
      return buildNotModifiedResponse(outputResponse.headers);
    }

    const duration = Date.now() - startTime;
    logger.info('request_done', { path, status, ms: duration });

    return outputResponse;
  } catch (error: any) {
    logger.error('internal_error', { path, error: error.message });
    return c.text('Internal Server Error', 500);
  }
};
