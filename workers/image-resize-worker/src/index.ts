/**
 * image-resize-worker
 *
 * Internal Cloudflare Worker invoked by img-proxy via service binding.
 * Pipeline: decode (WASM: mozjpeg / rust-png) → resize (pica Lanczos3,
 * pure JS) → encode (WASM: libwebp). WASM decoders stay within the
 * 128MB workerd wall even for 24MP (6000×4000) images.
 *
 * Unsharp mask policy: applied only when the target image is ≤8MP
 * (e.g., 3264×2448). For larger targets, unsharp is silently ignored
 * to avoid OOM from the additional 16-bit buffer.
 *
 * POST /resize
 *   body: ArrayBuffer (raw image bytes) OR JSON { image: <base64>, ... }
 *   query / json fields: width, height, quality, fit, filter, lossless,
 *   unsharpAmount, unsharpRadius, unsharpThreshold, format?
 *
 * 200: body = WebP binary
 * 413: input too large
 * 415: unsupported input format
 * 422: invalid params / decode failure
 */
import { createResizeApp } from './app';
import { decodeJpegImage } from './decode/jpeg';
import { decodePngImage } from './decode/png';
import { decodeWebpImage } from './decode/webp';
import { resize } from './resize';
import { encodeWebpImage } from './encode/webp';

const app = createResizeApp({
  decodeJpegImage,
  decodePngImage,
  decodeWebpImage,
  resize,
  encodeWebpImage,
});

export default app;
