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
import {
  normalizeTransformParamsWithMeta,
  formatTransformAdjustments,
  toSearchParams,
  hasTransformParams,
  buildVariantUrl,
} from '../utils/transformParams';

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

export interface ServeImageAssetOptions {
  /** Optional pre-resolved repository (used when admin preview specifies repoId). */
  repoOverride?: ResolvedRepo;
  /** When true, bypasses Cloudflare public edge cache and returns private Cache-Control. */
  privateAdmin?: boolean;
  /** When true, returns the original asset with a safe Content-Disposition: attachment header. */
  download?: boolean;
}

const buildSafeAttachmentHeader = (filePath: string): string => {
  const rawName = filePath.split('/').pop() || 'download';
  const asciiFallback =
    rawName.replace(/["\\\r\n]/g, '_').replace(/[^\x20-\x7E]/g, '_') || 'download';
  const encoded = encodeURIComponent(rawName).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
};

const scheduleWaitUntilSafe = (c: Context<AppEnvironment>, promise: Promise<unknown>) => {
  try {
    c.executionCtx.waitUntil(promise);
  } catch {
    void promise;
  }
};

export const serveImageAsset = async (
  c: Context<AppEnvironment>,
  path: string,
  reqUrl: URL,
  options: ServeImageAssetOptions = {},
): Promise<Response> => {
  const isPrivateAdmin = Boolean(options.privateAdmin);
  const isDownload = Boolean(options.download);

  const isImage = /\.(jpg|jpeg|png|webp|avif|gif|svg)$/i.test(path);
  // Only these formats can actually be decoded by the resize backends.
  // avif/gif/svg used to be sent to the backend too, which answered 415 and
  // pushed the request into the 60s fallback path — pure waste on every hit.
  const isResizable = /\.(jpe?g|png|webp)$/i.test(path);
  const isWebp = /\.webp$/i.test(path);
  // 归一化 + clamp（issue #11）：非法值丢弃、越界值收敛到 [16,4096] / [1,100]，
  // fit 只放行后端真实支持的枚举，无尺寸时丢弃孤立 fit/enlarge。见 src/utils/transformParams.ts
  const effectiveSearchParams = isDownload ? new URLSearchParams() : reqUrl.searchParams;
  const { params: transform, adjustments } =
    normalizeTransformParamsWithMeta(effectiveSearchParams);
  const transformAdjustedHeader = formatTransformAdjustments(adjustments);
  const transformParams = toSearchParams(transform);
  const isResizing = hasTransformParams(transform);
  const canUseR2Cache = isImage && isResizing && isResizable;
  // 带变换参数但格式本身不可缩放（gif/svg/avif）：原图直出，给 1 天中等缓存
  const resizeSkipped = isImage && isResizing && !isResizable;

  // 边缘缓存 URL / D1 变体 URL 由归一化参数构建，与 R2 key 同源
  //（否则 ?w=1 和 ?w=16 会分裂成两个缓存条目却指向同一个对象）
  const cacheUrlStr = isPrivateAdmin ? '' : buildVariantUrl(reqUrl, transform);
  const cacheKey = isPrivateAdmin ? null : new Request(cacheUrlStr, { method: 'GET' });
  const cache = isPrivateAdmin ? null : caches.default;

  const startTime = Date.now();

  try {
    if (cache && cacheKey) {
      const cachedResponse = await cache.match(cacheKey);
      if (cachedResponse) {
        const duration = Date.now() - startTime;
        logger.info('cache_hit_edge', { path, ms: duration });

        const newResponse = new Response(cachedResponse.body, cachedResponse);
        newResponse.headers.set('X-Cache', 'HIT');
        if (transformAdjustedHeader) {
          newResponse.headers.set('X-Transform-Adjusted', transformAdjustedHeader);
        }
        return newResponse;
      }
    }

    const r2Key = canUseR2Cache ? r2Cache.generateKey(path, transformParams) : '';
    if (canUseR2Cache && !options.repoOverride) {
      const r2Object = await r2Cache.get(c.env, r2Key);

      if (r2Object) {
        const duration = Date.now() - startTime;
        logger.info('cache_hit_r2', { path, key: r2Key, ms: duration });

        const ttl = parseInt(c.env.CACHE_TTL_SECONDS || '604800', 10);
        const responseHeaders = new Headers();
        r2Object.writeHttpMetadata(responseHeaders);
        responseHeaders.set(
          'Cache-Control',
          isPrivateAdmin
            ? 'private, max-age=60'
            : `public, max-age=${ttl}, s-maxage=${ttl}, immutable`,
        );
        responseHeaders.set('X-Cache', 'R2-HIT');
        responseHeaders.set('X-Content-Type-Options', 'nosniff');

        const r2Response = new Response(r2Object.body, {
          headers: responseHeaders,
        });
        if (cache && cacheKey) {
          scheduleWaitUntilSafe(c, cache.put(cacheKey, r2Response.clone()));
        }
        if (transformAdjustedHeader) {
          r2Response.headers.set('X-Transform-Adjusted', transformAdjustedHeader);
        }
        return r2Response;
      }
    }

    let finalResponse: Response;
    let repo: ResolvedRepo | null = options.repoOverride || null;
    // resize 降级原因（auth=鉴权失败 / backend=后端故障 / network=网络异常）；
    // 降级响应只回源不进缓存，避免 immutable 长缓存把原图固化
    let resizeFallback: 'auth' | 'backend' | 'network' | null = null;
    // 输入格式不被后端支持（415）或超出解码上限（413）：同样回原图，但与故障
    // 不同——重试结果永远一样，所以给 1 天缓存（不写 R2）避免每次回源重算。
    let resizeUnsupported = false;
    // 跳过缩放原因：unsupported-input（gif/svg/avif）、animated-webp（动图默认透传）或 unconfigured（未配置可用缩放后端）
    let resizeSkipReason: 'unsupported-input' | 'animated-webp' | 'unconfigured' | null =
      resizeSkipped ? 'unsupported-input' : null;
    // service binding 分支已经把源图读进内存，回原图时可直接复用，省一次 GitHub egress
    let originBytesCache: Uint8Array | null = null;
    const ghPath = path.replace(/^\/+/, '');
    const execCtx = (() => {
      try {
        return c.executionCtx;
      } catch {
        return undefined;
      }
    })();

    if (canUseR2Cache) {
      repo = repo || (await resolveForRead(ghPath, c.env));
      const originResp = await fetchFromGitHub(ghPath, repo, undefined, c.env, execCtx);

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
            const retry = await fetchFromGitHub(ghPath, repo!, undefined, c.env, execCtx);
            if (retry.status !== 200) {
              return new Response('Resize backend failed', { status: 502 });
            }
            return retry;
          };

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
              const isPhpInputTooLarge =
                usePhpBackend &&
                finalResponse.status === 413 &&
                finalResponse.headers.get('X-Resize-Error') === 'input-too-large';
              const isUnsupported =
                (!usePhpBackend &&
                  (finalResponse.status === 413 || finalResponse.status === 415)) ||
                isPhpInputTooLarge;
              logger.warn('resize_worker_failed', {
                path,
                status: finalResponse.status,
                backend,
              });

              if (isUnsupported) {
                resizeUnsupported = true;
                finalResponse = originBytesCache
                  ? new Response(originBytesCache, {
                      status: 200,
                      headers: originResp.headers,
                    })
                  : await refetchOrigin();
              } else {
                const esc = (s: string) =>
                  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                scheduleWaitUntilSafe(
                  c,
                  alertThrottled(
                    isAuthErr ? 'resize_auth_error' : 'resize_backend_error',
                    `⚠️ <b>Resize ${isAuthErr ? 'Auth Failed' : 'Backend Error'}</b>\n` +
                      `Backend: <code>${esc(backend)}</code>\n` +
                      `Status: <b>${finalResponse.status}</b>\n` +
                      `Path: <code>${esc(path)}</code>\n` +
                      (isAuthErr
                        ? 'Action: check RESIZE_API_KEY secret vs resize-proxy key'
                        : 'Action: check resize-proxy availability'),
                    c.env,
                    4,
                  ),
                );

                resizeFallback = isAuthErr ? 'auth' : 'backend';
                finalResponse = await refetchOrigin();
              }
            }
          } catch (e: any) {
            const backend = usePhpBackend ? 'php' : 'worker';
            logger.error('resize_worker_error', {
              path,
              error: e.message,
              backend,
            });
            scheduleWaitUntilSafe(
              c,
              alertThrottled(
                'resize_backend_error',
                `⚠️ <b>Resize Network Error</b>\nBackend: <code>${backend}</code>\nPath: <code>${path.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code>\nError: <code>${String(e.message).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code>`,
                c.env,
                4,
              ),
            );
            resizeFallback = 'network';
            finalResponse = await refetchOrigin();
          }
        }
      }
    } else {
      repo = repo || (await resolveForRead(ghPath, c.env));
      finalResponse = await fetchFromGitHub(ghPath, repo, undefined, c.env, execCtx);
    }

    const status = finalResponse.status;

    if (status !== 200) {
      if (status === 404) return c.text('Not Found', 404);
      if (status === 401 || status === 403) return c.text('Forbidden: Origin Access Denied', 403);
      if (status >= 500) return c.text('Bad Gateway: Origin Server Error', 502);
      return c.text('Origin Error', 502);
    }

    const ttl = parseInt(c.env.CACHE_TTL_SECONDS || '604800', 10);
    const responseHeaders = new Headers(finalResponse.headers);

    if (isPrivateAdmin) {
      responseHeaders.set('Cache-Control', 'private, max-age=60');
      if (resizeFallback) {
        responseHeaders.set('X-Resize-Fallback', resizeFallback);
      } else if (resizeUnsupported) {
        responseHeaders.set('X-Resize-Fallback', 'unsupported');
      } else if (resizeSkipReason) {
        responseHeaders.set('X-Resize-Skipped', resizeSkipReason);
      }
    } else if (resizeFallback) {
      responseHeaders.set('Cache-Control', 'public, max-age=60');
      responseHeaders.set('X-Resize-Fallback', resizeFallback);
    } else if (resizeUnsupported) {
      responseHeaders.set('Cache-Control', 'public, max-age=86400');
      responseHeaders.set('X-Resize-Fallback', 'unsupported');
    } else if (resizeSkipReason) {
      responseHeaders.set(
        'Cache-Control',
        resizeSkipReason === 'unconfigured' ? 'public, max-age=60' : 'public, max-age=86400',
      );
      responseHeaders.set('X-Resize-Skipped', resizeSkipReason);
    } else {
      responseHeaders.set('Cache-Control', `public, max-age=${ttl}, s-maxage=${ttl}, immutable`);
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
    if (isDownload) {
      responseHeaders.set('Content-Disposition', buildSafeAttachmentHeader(ghPath));
    }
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

    const isResizeVariant =
      canUseR2Cache &&
      !options.repoOverride &&
      !resizeFallback &&
      !resizeUnsupported &&
      !resizeSkipReason;

    let responseBody: BodyInit | null = finalResponse.body;
    if (isResizeVariant) {
      const buffer = await finalResponse.arrayBuffer();
      responseBody = buffer;

      scheduleWaitUntilSafe(
        c,
        (async () => {
          try {
            await r2Cache.put(c.env, r2Key, buffer, detectedMime, execCtx);
            logger.info('cache_save_r2', { path, key: r2Key });
          } catch (e: any) {
            logger.error('cache_save_r2_failed', { path, error: e.message });
          }
        })(),
      );
    }

    const outputResponse = new Response(responseBody, {
      status: 200,
      headers: responseHeaders,
    });

    if (cache && cacheKey && !resizeFallback && resizeSkipReason !== 'unconfigured') {
      scheduleWaitUntilSafe(c, cache.put(cacheKey, outputResponse.clone()));
      if (isResizing) {
        scheduleWaitUntilSafe(c, recordCacheVariant(ghPath, cacheUrlStr, c.env));
      }
    }

    if (transformAdjustedHeader) {
      outputResponse.headers.set('X-Transform-Adjusted', transformAdjustedHeader);
    }

    const duration = Date.now() - startTime;
    logger.info('request_done', { path, status, ms: duration });

    return outputResponse;
  } catch (error: any) {
    logger.error('internal_error', { path, error: error.message });
    return c.text('Internal Server Error', 500);
  }
};

// @lat: [[image]]
export const handleImageRequest = async (c: Context<AppEnvironment>) => {
  const reqUrl = new URL(c.req.url);
  const normalizedPath = normalizePath(reqUrl.pathname);
  if (!normalizedPath) {
    return c.text('Bad Request', 400);
  }
  const path = normalizedPath;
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

  return serveImageAsset(c, path, reqUrl);
};
