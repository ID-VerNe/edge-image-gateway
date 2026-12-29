/**
 * image-resize-worker Hono app factory.
 *
 * Separating the HTTP pipeline from the WASM decoder/encoder bindings lets
 * unit tests exercise auth, validation, and header preflight directly with
 * injected spies without loading WASM modules.
 */
import { Hono } from 'hono';
import type { Env, ResizeRequest, InputFormat, FitMode, ResizeFilter, DecodedImage } from './types';
import {
  detectFormat,
  toBytes,
  computeTarget,
  cropRgba,
  assertInputWithinBounds,
  readJpegDimensions,
  readPngDimensions,
  readWebpDimensions,
  timingSafeEqual,
  ResizeValidationError,
} from './utils';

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
  }) => Uint8Array;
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

    // 1. Format detection. Must not throw outside the try/catch: an uncaught
    // ResizeValidationError escapes Hono and surfaces as a bare 500 instead of
    // the intended 415, which hides "unsupported input" from callers.
    const detected = req.format || detectFormat(bytes);
    if (!detected) {
      return jsonError(c, 'unsupported input format', 415);
    }
    const fmt: InputFormat = detected;

    // 2. Decode (async — WASM decoders)
    let decoded: DecodedImage;
    try {
      if (fmt === 'jpeg') {
        const dims = readJpegDimensions(bytes);
        if (dims) assertInputWithinBounds(dims.width, dims.height);
        decoded = await deps.decodeJpegImage(bytes);
      } else if (fmt === 'png') {
        const dims = readPngDimensions(bytes);
        if (dims) assertInputWithinBounds(dims.width, dims.height);
        decoded = await deps.decodePngImage(bytes);
      } else if (fmt === 'webp') {
        // Pre-flight: libwebp allocates the full RGBA frame while decoding, and
        // its output is copied out of the wasm heap, so peak ≈ 2× RGBA. Reject
        // oversized input from the header before decoding, otherwise a 24MP+
        // WebP OOMs the isolate mid-decode instead of returning a clean 413.
        const dims = readWebpDimensions(bytes);
        if (!dims) throw new ResizeValidationError('invalid webp header', 415);
        assertInputWithinBounds(dims.width, dims.height, MAX_WEBP_INPUT_PIXELS);
        decoded = await deps.decodeWebpImage(bytes);
      } else {
        throw new ResizeValidationError('unsupported input format', 415);
      }

      // Post-decode safety net: verify actual decoded dimensions in case the
      // header was malformed/missing or disagreed with the pixel stream.
      assertInputWithinBounds(decoded.width, decoded.height);
    } catch (e: any) {
      const status = e instanceof ResizeValidationError ? e.status : 422;
      return jsonError(c, e?.message || 'decode failed', status);
    }

    // 3. Compute target dims & crop
    const fit: FitMode = (req.fit as FitMode) || 'cover';
    let target: ReturnType<typeof computeTarget>;
    try {
      target = computeTarget(decoded.width, decoded.height, req.width, req.height, fit, {
        enlarge: req.enlarge === true,
        allowQualityOnly: req.quality !== undefined || req.lossless === true,
      });
    } catch (e: any) {
      const status = e instanceof ResizeValidationError ? e.status : 422;
      return jsonError(c, e?.message || 'invalid target', status);
    }

    // Crop RGBA region before resize so peak memory stays within the 128MB limit.
    const cropped = cropRgba(decoded.data, decoded.width, decoded.height, target.crop);

    // No-op if cropped frame is already at target size — still re-encode to WebP.
    const filter: ResizeFilter = (req.filter as ResizeFilter) || 'lanczos3';
    const targetPx = target.w * target.h;

    // Unsharp policy: ≤8MP target allows, >8MP silently ignored.
    const unsharpAmount = targetPx <= UNSHARP_MAX_PX ? req.unsharpAmount : undefined;

    const resized =
      target.w === cropped.width && target.h === cropped.height
        ? cropped
        : {
            data: deps.resize({
              src: cropped.data,
              width: cropped.width,
              height: cropped.height,
              toWidth: target.w,
              toHeight: target.h,
              filter,
              unsharpAmount,
              unsharpRadius: req.unsharpRadius,
              unsharpThreshold: req.unsharpThreshold,
              opaque: fmt === 'jpeg',
            }),
            width: target.w,
            height: target.h,
          };

    // 4. Encode (async — WASM WebP encoder)
    let webpBytes: Uint8Array;
    try {
      webpBytes = await deps.encodeWebpImage(resized, {
        quality: req.quality,
        lossless: req.lossless,
      });
    } catch (e: any) {
      return c.json({ error: `webp encode failed: ${e?.message || String(e)}` }, 500 as any);
    }

    return new Response(webpBytes, {
      status: 200,
      headers: {
        'Content-Type': 'image/webp',
        'Cache-Control': 'no-store',
        'X-Resize-Filter': filter,
        'X-Resize-Source': `${decoded.width}x${decoded.height}`,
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
    return {
      image: imageBytes,
      format: body.format,
      width: num(body.width),
      height: num(body.height),
      quality: num(body.quality),
      fit: body.fit,
      enlarge: bool(body.enlarge),
      filter: body.filter,
      lossless: bool(body.lossless),
      unsharpAmount: num(body.unsharpAmount),
      unsharpRadius: num(body.unsharpRadius),
      unsharpThreshold: num(body.unsharpThreshold),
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
    enlarge: bool(q('enlarge')),
    filter: q('filter'),
    lossless: bool(q('lossless')),
    unsharpAmount: num(q('unsharpAmount') || q('usm')),
    unsharpRadius: num(q('unsharpRadius')),
    unsharpThreshold: num(q('unsharpThreshold')),
  };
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
