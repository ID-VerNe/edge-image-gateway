/**
 * image-resize-worker Hono app factory.
 *
 * Separating the HTTP pipeline from the WASM decoder/encoder bindings lets
 * unit tests exercise auth, validation, header preflight, EXIF auto-orient,
 * static WebP passthrough, and zero-copy crop dispatch directly with injected
 * spies without loading WASM modules.
 */
import { Hono } from 'hono';
import type { Env, ResizeRequest, InputFormat, FitMode, ResizeFilter, DecodedImage } from './types';
import {
  detectFormat,
  toBytes,
  computeTarget,
  validateTargetParams,
  cropRgba,
  assertInputWithinBounds,
  readJpegHeader,
  applyExifOrientation,
  mapUprightCropToRaw,
  readPngHeader,
  readWebpHeader,
  timingSafeEqual,
  ResizeValidationError,
} from './utils';
import { extractIccProfile, muxWebpIccProfile } from './icc';
import { unsharp } from './resize/unsharp';

export interface ResizeAppDeps {
  decodeJpegImage: (bytes: Uint8Array) => Promise<DecodedImage>;
  decodePngImage: (bytes: Uint8Array) => Promise<DecodedImage>;
  decodeWebpImage: (bytes: Uint8Array) => Promise<DecodedImage>;
  resize: (opts: {
    src: Uint8Array;
    width: number;
    height: number;
    toWidth: number;
    toHeight: number;
    filter?: ResizeFilter;
    unsharpAmount?: number;
    unsharpRadius?: number;
    unsharpThreshold?: number;
    opaque?: boolean;
    srcStrideBytes?: number;
    srcByteOffset?: number;
  }) => Uint8Array | Promise<Uint8Array>;
  encodeWebpImage: (
    image: DecodedImage,
    opts?: { quality?: number; lossless?: boolean },
  ) => Promise<Uint8Array>;
}

/** 8 megapixels — threshold above which unsharp mask is skipped. */
const UNSHARP_MAX_PX = 8_000_000;

/**
 * WebP input ceiling. libwebp decodes into its own heap and then copies the
 * RGBA frame out, so peak ≈ 2×width×height×4, and the heap never shrinks back.
 * Measured on the same wasm module: 8MP → dec 351ms / heap 46MB / RGBA 30MB
 * (peak ≈77MB); 12MP → dec 534ms / heap 60MB / RGBA 46MB (peak ≈106MB);
 * 24MP → heap 113MB + RGBA 92MB (OOM). 8MP keeps resize + encode inside 128MB.
 */
const MAX_WEBP_INPUT_PIXELS = 8_000_000;

/** Hono's c.json needs a ContentfulStatusCode; coerce our numeric status. */
function jsonError(c: any, message: string, status: number) {
  return c.json({ error: message }, status as any);
}

export function createResizeApp(deps: ResizeAppDeps) {
  const app = new Hono<{ Bindings: Env }>();

  app.get('/health', (c) => c.text('ok'));

  /**
   * Auth gate. Every request (public route AND service-binding call) must carry
   * a matching X-Api-Key header verified in constant time.
   * Fails closed when RESIZE_API_KEY is unset unless ALLOW_UNAUTHENTICATED_DEV
   * is explicitly set to 'true' or '1'.
   */
  app.use('*', async (c, next) => {
    const expected = c.env?.RESIZE_API_KEY;
    if (!expected) {
      const allowDev = c.env?.ALLOW_UNAUTHENTICATED_DEV;
      if (allowDev === 'true' || allowDev === '1') {
        return next();
      }
      return c.json({ error: 'RESIZE_API_KEY is not configured' }, 500 as any);
    }
    const provided = c.req.header('x-api-key');
    if (!provided || !timingSafeEqual(provided, expected)) {
      return c.json({ error: 'unauthorized' }, 401 as any);
    }
    await next();
  });

  app.post('/resize', async (c) => {
    let req: ResizeRequest;
    try {
      req = await parseRequest(c);
    } catch (e: any) {
      return c.json({ error: e?.message || 'bad request' }, (e?.status || 400) as any);
    }

    const bytes = toBytes(req.image as any);

    // 1. Format detection (HTTP 415).
    const magicFormat = detectFormat(bytes);
    const detected = req.format || magicFormat;
    if (!detected) {
      return jsonError(c, 'unsupported input format', 415);
    }
    const fmt: InputFormat = detected;

    const fit: FitMode = (req.fit as FitMode) || 'cover';
    const filter: ResizeFilter = (req.filter as ResizeFilter) || 'lanczos3';
    const targetOpts = {
      enlarge: req.enlarge === true,
      allowQualityOnly: req.quality !== undefined || req.lossless === true,
      gravity: req.gravity,
      dpr: req.dpr,
    };

    // 2. Pre-decode header bounds (HTTP 413) & parameter/target validation (HTTP 422),
    //    preserving strict precedence: 415 (format) -> 413 (bounds) -> 422 (params/target).
    let jpegOrientation = 1;
    let preSrcW: number | null = null;
    let preSrcH: number | null = null;
    let webpAnimated = false;
    let inputOpaque = fmt === 'jpeg';
    let preTarget: ReturnType<typeof computeTarget> | null = null;

    try {
      if (fmt === 'jpeg') {
        const header = readJpegHeader(bytes);
        jpegOrientation = header.orientation;
        if (header.dimensions) {
          assertInputWithinBounds(header.dimensions.width, header.dimensions.height);
          if (jpegOrientation >= 5 && jpegOrientation <= 8) {
            preSrcW = header.dimensions.height;
            preSrcH = header.dimensions.width;
          } else {
            preSrcW = header.dimensions.width;
            preSrcH = header.dimensions.height;
          }
        }
      } else if (fmt === 'png') {
        const header = readPngHeader(bytes);
        if (header) {
          assertInputWithinBounds(header.width, header.height);
          preSrcW = header.width;
          preSrcH = header.height;
          if (magicFormat === 'png') {
            inputOpaque = header.opaque;
          }
        }
      } else if (fmt === 'webp') {
        // Pre-flight: libwebp allocates the full RGBA frame while decoding, and
        // its output is copied out of the wasm heap, so peak ≈ 2× RGBA. Reject
        // oversized input from the header before decoding, otherwise a 24MP+
        // WebP OOMs the isolate mid-decode instead of returning a clean 413.
        const header = readWebpHeader(bytes);
        if (!header) throw new ResizeValidationError('invalid webp header', 415);
        assertInputWithinBounds(header.width, header.height, MAX_WEBP_INPUT_PIXELS);
        preSrcW = header.width;
        preSrcH = header.height;
        webpAnimated = header.animated;
        if (magicFormat === 'webp') {
          inputOpaque = header.opaque;
        }
      } else {
        throw new ResizeValidationError('unsupported input format', 415);
      }

      if (preSrcW !== null && preSrcH !== null) {
        preTarget = computeTarget(preSrcW, preSrcH, req.width, req.height, fit, targetOpts);
      } else {
        validateTargetParams(req.width, req.height, fit, targetOpts);
      }
    } catch (e: any) {
      const status = e instanceof ResizeValidationError ? e.status : 422;
      return jsonError(c, e?.message || 'invalid request', status);
    }

    // 3a. Animated WebP pass-through by default unless static-frame opt-in (`page=0`) is set.
    //     Prevents silently flattening animated WebP to frame 1 via single-frame libwebp decode.
    const allowAnimatedStaticFrame = req.page === 0;
    if (fmt === 'webp' && magicFormat === 'webp' && webpAnimated && !allowAnimatedStaticFrame) {
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': 'image/webp',
          'Cache-Control': 'no-store',
          'X-Resize-Skipped': 'animated-webp',
          ...(preSrcW !== null && preSrcH !== null
            ? {
                'X-Resize-Source': `${preSrcW}x${preSrcH}`,
                'X-Resize-Target': `${preSrcW}x${preSrcH}`,
              }
            : {}),
        },
      });
    }

    // 3b. Static no-op WebP passthrough before WASM decode.
    //     Only triggers on verified RIFF/WEBP bytes that are non-animated, unchanged in
    //     dimensions and full-frame crop, and without explicit quality/lossless override.
    if (
      fmt === 'webp' &&
      magicFormat === 'webp' &&
      !webpAnimated &&
      preTarget !== null &&
      preSrcW !== null &&
      preSrcH !== null &&
      preTarget.w === preSrcW &&
      preTarget.h === preSrcH &&
      preTarget.crop.x === 0 &&
      preTarget.crop.y === 0 &&
      preTarget.crop.w === preSrcW &&
      preTarget.crop.h === preSrcH &&
      req.quality === undefined &&
      req.lossless !== true
    ) {
      const targetPx = preTarget.w * preTarget.h;
      const unsharpAmount = targetPx <= UNSHARP_MAX_PX ? req.unsharpAmount : undefined;
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': 'image/webp',
          'Cache-Control': 'no-store',
          'X-Resize-Filter': 'passthrough',
          'X-Resize-Source': `${preSrcW}x${preSrcH}`,
          'X-Resize-Target': `${preTarget.w}x${preTarget.h}`,
          ...(unsharpAmount === undefined && req.unsharpAmount != null
            ? { 'X-Unsharp-Skipped': '1' }
            : {}),
        },
      });
    }

    // 4. Decode (async — WASM decoders)
    let decoded: DecodedImage | null;
    try {
      if (fmt === 'jpeg') {
        decoded = await deps.decodeJpegImage(bytes);
      } else if (fmt === 'png') {
        decoded = await deps.decodePngImage(bytes);
      } else {
        decoded = await deps.decodeWebpImage(bytes);
      }

      // Post-decode safety net: verify actual decoded dimensions in case the
      // header was malformed/missing or disagreed with the pixel stream.
      assertInputWithinBounds(
        decoded.width,
        decoded.height,
        fmt === 'webp' ? MAX_WEBP_INPUT_PIXELS : undefined,
      );
    } catch (e: any) {
      const status = e instanceof ResizeValidationError ? e.status : 422;
      return jsonError(c, e?.message || 'decode failed', status);
    }

    const rawW = decoded.width;
    const rawH = decoded.height;
    const needsExifOrient = fmt === 'jpeg' && jpegOrientation > 1;
    const swappedOrientation = needsExifOrient && jpegOrientation >= 5 && jpegOrientation <= 8;
    const sourceW = swappedOrientation ? rawH : rawW;
    const sourceH = swappedOrientation ? rawW : rawH;

    // 5. Compute target & gravity crop in upright coordinates.
    let target: ReturnType<typeof computeTarget>;
    if (preTarget !== null && sourceW === preSrcW && sourceH === preSrcH) {
      target = preTarget;
    } else {
      try {
        target = computeTarget(sourceW, sourceH, req.width, req.height, fit, targetOpts);
      } catch (e: any) {
        const status = e instanceof ResizeValidationError ? e.status : 422;
        return jsonError(c, e?.message || 'invalid target', status);
      }
    }

    const targetPx = target.w * target.h;
    const rawPx = rawW * rawH;
    // Unsharp policy: ≤8MP target allows, >8MP silently ignored.
    const unsharpAmount = targetPx <= UNSHARP_MAX_PX ? req.unsharpAmount : undefined;

    // Defer EXIF orientation until after crop/downscale when targetPx <= rawPx
    // so orientation runs on the smaller output buffer; for enlarge=true upscales
    // (targetPx > rawPx), orient the smaller source buffer before scaling.
    const deferExifOrient = needsExifOrient && targetPx <= rawPx;
    if (needsExifOrient && !deferExifOrient) {
      decoded = applyExifOrientation(decoded, jpegOrientation);
    }

    const needsResize = target.w !== target.crop.w || target.h !== target.crop.h;
    let resized: DecodedImage;
    if (deferExifOrient) {
      const rawCrop = mapUprightCropToRaw(target.crop, rawW, rawH, jpegOrientation);
      const rawTargetW = swappedOrientation ? target.h : target.w;
      const rawTargetH = swappedOrientation ? target.w : target.h;

      if (needsResize) {
        const srcStrideBytes = rawW * 4;
        const srcByteOffset = (rawCrop.y * rawW + rawCrop.x) * 4;
        const resizedData = await deps.resize({
          src: decoded.data,
          width: rawCrop.w,
          height: rawCrop.h,
          toWidth: rawTargetW,
          toHeight: rawTargetH,
          filter,
          opaque: inputOpaque,
          srcStrideBytes,
          srcByteOffset,
        });
        // Release decoded source frame before EXIF orient and unsharp masking.
        decoded = null;
        resized = applyExifOrientation(
          { data: resizedData, width: rawTargetW, height: rawTargetH },
          jpegOrientation,
        );
      } else {
        // Crop-only or quality-only path: crop raw sensor window first, release
        // full source if copied, and orient only the cropped region.
        const cropped = cropRgba(decoded.data, rawW, rawH, rawCrop);
        decoded = null;
        resized = applyExifOrientation(cropped, jpegOrientation);
      }
    } else if (needsResize) {
      // Stride-aware zero-copy cropped resize: pass decoded.data with crop offset/stride
      // directly to deps.resize without allocating an intermediate cropped RGBA copy.
      const srcStrideBytes = sourceW * 4;
      const srcByteOffset = (target.crop.y * sourceW + target.crop.x) * 4;
      const resizedData = await deps.resize({
        src: decoded.data,
        width: target.crop.w,
        height: target.crop.h,
        toWidth: target.w,
        toHeight: target.h,
        filter,
        opaque: inputOpaque,
        srcStrideBytes,
        srcByteOffset,
      });
      // Release decoded source frame before unsharp masking and WebP encoding.
      decoded = null;
      resized = {
        data: resizedData,
        width: target.w,
        height: target.h,
      };
    } else {
      // No-resize path (quality-only or crop-only): pack horizontal crops for WebP encoder,
      // zero-copy subarray for full-frame and vertical-only crops.
      resized = cropRgba(decoded.data, sourceW, sourceH, target.crop);
      decoded = null;
    }

    // Apply unsharp mask AFTER releasing the decoded source frame so the 96MB
    // source buffer and the 16-bit unsharp buffer never coexist in memory.
    if (needsResize && unsharpAmount) {
      unsharp(
        resized.data,
        resized.width,
        resized.height,
        unsharpAmount,
        req.unsharpRadius ?? 0.6,
        req.unsharpThreshold ?? 0,
      );
    }

    // 6. Encode (async — WASM WebP encoder)
    let webpBytes: Uint8Array;
    try {
      webpBytes = await deps.encodeWebpImage(resized, {
        quality: req.quality,
        lossless: req.lossless,
      });
    } catch (e: any) {
      return c.json({ error: `webp encode failed: ${e?.message || String(e)}` }, 500 as any);
    }

    // 7. Preserve source ICC color profile in extended WebP (VP8X + ICCP) with safe fallback
    try {
      const iccProfile = await extractIccProfile(bytes, fmt);
      if (iccProfile && iccProfile.byteLength > 0) {
        webpBytes = muxWebpIccProfile(webpBytes, iccProfile, target.w, target.h);
      }
    } catch (e: any) {
      console.warn('ICC profile preservation failed, returning standard WebP:', e?.message || e);
    }

    return new Response(webpBytes, {
      status: 200,
      headers: {
        'Content-Type': 'image/webp',
        'Cache-Control': 'no-store',
        'X-Resize-Filter': filter,
        'X-Resize-Source': `${sourceW}x${sourceH}`,
        'X-Resize-Target': `${target.w}x${target.h}`,
        ...(unsharpAmount === undefined && req.unsharpAmount != null
          ? { 'X-Unsharp-Skipped': '1' }
          : {}),
      },
    });
  });

  return app;
}

/**
 * Parse the resize request. Supports two body shapes:
 *  1. Raw binary body (image bytes) + params via query string.
 *  2. JSON body { image: <base64>, width, ... } — fallback for clients
 *     that can't easily send binary over a service-binding fetch.
 */
async function parseRequest(c: any): Promise<ResizeRequest> {
  const ct = (c.req.header('content-type') || '').toLowerCase();

  if (ct.includes('application/json')) {
    const body = await c.req.json();
    const imageBytes = decodeBase64ToBytes(body.image);
    const rawGravity =
      body.g !== undefined && body.g !== null && body.g !== '' ? body.g : body.gravity;
    return {
      image: imageBytes,
      format: body.format,
      width: num(body.width),
      height: num(body.height),
      quality: num(body.quality),
      fit: body.fit,
      gravity: parseGravity(rawGravity),
      dpr: strictNum(body.dpr),
      enlarge: bool(body.enlarge),
      filter: body.filter,
      lossless: bool(body.lossless),
      unsharpAmount: num(body.unsharpAmount),
      unsharpRadius: num(body.unsharpRadius),
      unsharpThreshold: num(body.unsharpThreshold),
      page: parsePageParam(body.page, body.frame),
    };
  }

  // Treat as binary body. Params come from query string.
  const q = c.req.query.bind(c.req);
  const image = await c.req.arrayBuffer();
  return {
    image,
    width: num(q('w') || q('width')),
    height: num(q('h') || q('height')),
    quality: num(q('q') || q('quality')),
    fit: q('fit'),
    gravity: parseGravity(q('g') || q('gravity')),
    dpr: strictNum(q('dpr')),
    enlarge: bool(q('enlarge')),
    filter: q('filter'),
    lossless: bool(q('lossless')),
    unsharpAmount: num(q('unsharpAmount') || q('usm')),
    unsharpRadius: num(q('unsharpRadius')),
    unsharpThreshold: num(q('unsharpThreshold')),
    page: parsePageParam(q('page'), q('frame')),
  };
}

function parsePageParam(pageRaw: unknown, frameRaw: unknown): number | undefined {
  const page = num(pageRaw);
  if (page !== undefined) return page;
  const frame = num(frameRaw);
  if (frame === 1) return 0;
  return undefined;
}

function parseGravity(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  return typeof v === 'string' ? v.trim().toLowerCase() : String(v);
}

function strictNum(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'boolean') return Number.NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : Number.NaN;
}

function bool(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v === 1;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    return s === '1' || s === 'true';
  }
  return false;
}

function num(v: any): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function decodeBase64ToBytes(b64: unknown): Uint8Array {
  if (typeof b64 !== 'string')
    throw new ResizeValidationError('image must be base64 string or binary', 400);
  // atob is available in workerd. Convert without leaking high bits.
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
  return out;
}
