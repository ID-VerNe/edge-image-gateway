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

  const startTime = Date.now();

  try {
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

    const r2Key = canUseR2Cache ? r2Cache.generateKey(path, transformParams) : '';
    if (canUseR2Cache) {
      const r2Object = await r2Cache.get(c.env, r2Key);

      if (r2Object) {
        const duration = Date.now() - startTime;
        logger.info('cache_hit_r2', { path, key: r2Key, ms: duration });

        const ttl = parseInt(c.env.CACHE_TTL_SECONDS || '604800', 10);
        const responseHeaders = new Headers();
        r2Object.writeHttpMetadata(responseHeaders);
        responseHeaders.set('Cache-Control', `public, max-age=${ttl}, s-maxage=${ttl}, immutable`);
        responseHeaders.set('X-Cache', 'R2-HIT');
        responseHeaders.set('X-Content-Type-Options', 'nosniff');

        const r2Response = new Response(r2Object.body, {
          headers: responseHeaders,
        });
        c.executionCtx.waitUntil(cache.put(cacheKey, r2Response.clone()));
        if (transformAdjustedHeader) {
          r2Response.headers.set('X-Transform-Adjusted', transformAdjustedHeader);
        }
        return r2Response;
      }
    }

    let finalResponse: Response;
    let repo: ResolvedRepo | null = null;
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

    if (canUseR2Cache) {
      repo = await resolveForRead(ghPath, c.env);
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
            const retry = await fetchFromGitHub(ghPath, repo!, undefined, c.env, c.executionCtx);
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
              logger.warn('resize_worker_failed', {
                path,
                status: finalResponse.status,
                backend,
              });

              if (isUnsupported) {
                resizeUnsupported = true;
                // 源图已在内存时直接复用，避免为大图再回源拉一遍
                finalResponse = originBytesCache
                  ? new Response(originBytesCache, {
                      status: 200,
                      headers: originResp.headers,
                    })
                  : await refetchOrigin();
              } else {
                // 401/403 = RESIZE_API_KEY 未配/错配（配置错误），其余视为后端故障。
                // 降级回原图是静默的（图能看但体积/格式退化），不发告警几乎无法察觉，
                // 用 KV+内存节流保证同类错误只告警一次（4h 窗口）
                const esc = (s: string) =>
                  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                c.executionCtx.waitUntil(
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
            c.executionCtx.waitUntil(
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
      repo = await resolveForRead(ghPath, c.env);
      finalResponse = await fetchFromGitHub(ghPath, repo, undefined, c.env, c.executionCtx);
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

    // 降级响应：短缓存 + 标记原因，不写 R2/edge 缓存——
    // 否则 immutable + 7 天 TTL 会把回退原图固化，修复 key 后仍持续返回原图
    if (resizeFallback) {
      responseHeaders.set('Cache-Control', 'public, max-age=60');
      responseHeaders.set('X-Resize-Fallback', resizeFallback);
    } else if (resizeUnsupported) {
      // 格式/尺寸超出后端能力：结果确定，给 1 天缓存（可进边缘）避免反复回源重算。
      // 注意不能写 R2：R2 变体是 immutable + 7 天，且命中时不校验任何时间戳直接续期，
      // 会把原图长期固化在缩略图 key 上，后续能力升级也无法自愈。
      responseHeaders.set('Cache-Control', 'public, max-age=86400');
      responseHeaders.set('X-Resize-Fallback', 'unsupported');
    } else if (resizeSkipReason) {
      // gif/svg/avif 等不可缩放格式给 1 天；未配置缩放后端给 60s 短缓存，
      // 避免后续启用缩放后端后仍被长缓存钉住原图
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

    // SVG 不再强制 attachment 下载（脚本执行已由全局中间件的 SVG 专用 CSP 阻断，
    // Content-Disposition 会破坏浏览器直接打开 SVG 与 iframe/object 嵌入场景）

    // 只有真正生成了缩放变体的响应才需要把整图读进内存（写 R2 变体必须拿到完整字节）。
    // 原图直出 / 降级回源 / 后端不支持 / 格式跳过 全都保留 finalResponse.body 流式转发：
    // 一是原图写 R2 纯属重复占用（原图在 GitHub，L1 也会缓存），二是 20–50MB 大图
    // 整块 arrayBuffer() 会逼近 Workers 128MB 内存上限，与 PHP 分支 duplex: 'half'
    // 的流式设计矛盾。
    // 前置约束：这一段对字节不做任何改写——content-encoding 等头部由源透传，长度不变；
    // 下面的 L1 cache.put(outputResponse.clone()) 依赖「clone 早于任何读取」。将来不要在
    // 这里插入解码/转码步骤，否则会同时破坏 Content-Length 与边缘缓存语义。
    // `!resizeSkipped` 是冗余项：resizeSkipped = isImage && isResizing && !isResizable，
    // 与 isResizable 互斥，此处置恒为真；保留只为让条件与「不允许写 R2」的白名单字面一致。
    const isResizeVariant =
      canUseR2Cache && !resizeFallback && !resizeUnsupported && !resizeSkipReason;

    let responseBody: BodyInit | null = finalResponse.body;
    if (isResizeVariant) {
      const buffer = await finalResponse.arrayBuffer();
      responseBody = buffer;

      // R2 变体是 immutable + 7 天且不自动过期，写入失败也不影响本次响应（best-effort）
      c.executionCtx.waitUntil(
        (async () => {
          try {
            await r2Cache.put(c.env, r2Key, buffer, detectedMime, c.executionCtx);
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

    if (!resizeFallback && resizeSkipReason !== 'unconfigured') {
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

    const duration = Date.now() - startTime;
    logger.info('request_done', { path, status, ms: duration });

    return outputResponse;
  } catch (error: any) {
    logger.error('internal_error', { path, error: error.message });
    return c.text('Internal Server Error', 500);
  }
};
