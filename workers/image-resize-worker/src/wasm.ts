/**
 * WASM codec module — direct emscripten / wasm-bindgen wrappers.
 *
 * Cloudflare Workers do not support dynamic `import()`, so the WASM binaries
 * are statically imported at the top of the file (wrangler's ESM `.wasm` rule
 * exposes each as a ready `WebAssembly.Module`). Each codec's init function
 * accepts that module and instantiates synchronously — no runtime fetch.
 *
 * The @jsquash wrapper layers (@jsquash/jpeg/decode.js, @jsquash/png/decode.js)
 * use `wasm-feature-detect` and dynamic import patterns that are incompatible
 * with workerd. We bypass them by calling the underlying module factories
 * directly.
 *
 * - mozjpeg (JPEG decode): emscripten module factory, uses `initEmscriptenModule`
 * - libwebp (WebP decode): emscripten module factory, uses `initEmscriptenModule`
 * - squoosh_png (PNG decode): wasm-bindgen module, uses `initSync()` + exports
 *
 * Replaces jpeg-js (peak ~400MB at 24MP → OOM 503/1102) with mozjpeg WASM,
 * which emits a single RGBA buffer (96MB @ 24MP) and stays under the 128MB
 * workerd wall. See .plan/resize-worker-wasm-decode.md.
 *
 * WebP encode is handled separately in encode/webp.ts (same pattern).
 *
 * Licenses: mozjpeg BSD-3, libwebp BSD-3, rust-png MIT/Apache-2.0.
 */
import type { DecodedImage } from './types';
import { ResizeValidationError } from './utils';
import {
  createLazyLoader,
  initEmscriptenModule,
  runWasmDecode,
  type WasmImageData,
} from './wasm-helpers';

export { createLazyLoader, initEmscriptenModule };

// --- JPEG decoder (mozjpeg — emscripten module factory) ---

import mozjpegDecFactory from '@jsquash/jpeg/codec/dec/mozjpeg_dec.js';
import JPEG_DEC_WASM from '@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm';

interface JpegDecModule {
  decode: (bytes: Uint8Array, preserveOrientation: boolean) => WasmImageData | null | undefined;
}

const ensureJpegDecInit = createLazyLoader(() =>
  initEmscriptenModule<JpegDecModule>(
    mozjpegDecFactory as unknown as (opts: Record<string, unknown>) => Promise<JpegDecModule>,
    JPEG_DEC_WASM as unknown as WebAssembly.Module,
  ),
);

export async function decodeJpeg(bytes: Uint8Array): Promise<DecodedImage> {
  const mod = await ensureJpegDecInit();
  if (!mod) throw new ResizeValidationError('jpeg decoder not initialised', 500);
  return runWasmDecode('jpeg', () => mod.decode(bytes, false));
}

// --- WebP decoder (libwebp — emscripten module factory) ---
//
// Same wiring as the JPEG decoder. libwebp copies the decoded RGBA frame out
// of the wasm heap (verified: returned buffer !== HEAPU8.buffer), so peak
// memory is heap + copy ≈ 2× the RGBA frame. That is why the caller caps WebP
// input well below the JPEG/PNG 24MP ceiling (see MAX_WEBP_INPUT_PIXELS in
// app.ts).

import webpDecFactory from '@jsquash/webp/codec/dec/webp_dec.js';
import WEBP_DEC_WASM from '@jsquash/webp/codec/dec/webp_dec.wasm';

interface WebpDecModule {
  decode: (bytes: Uint8Array) => WasmImageData | null | undefined;
}

const ensureWebpDecInit = createLazyLoader(() =>
  initEmscriptenModule<WebpDecModule>(
    webpDecFactory as unknown as (opts: Record<string, unknown>) => Promise<WebpDecModule>,
    WEBP_DEC_WASM as unknown as WebAssembly.Module,
  ),
);

export async function decodeWebp(bytes: Uint8Array): Promise<DecodedImage> {
  const mod = await ensureWebpDecInit();
  if (!mod) throw new ResizeValidationError('webp decoder not initialised', 500);
  return runWasmDecode('webp', () => mod.decode(bytes));
}

// --- PNG decoder (squoosh_png — wasm-bindgen module) ---

import {
  decode as pngDecode,
  initSync as pngInitSync,
} from '@jsquash/png/codec/pkg/squoosh_png.js';
// @ts-expect-error — wasm-bindgen sidecar .d.ts has named exports only,
// but wrangler emits a default WebAssembly.Module at runtime.
import PNG_DEC_WASM from '@jsquash/png/codec/pkg/squoosh_png_bg.wasm';

let pngInited = false;

function ensurePngDecInit(): void {
  if (!pngInited) {
    pngInitSync(PNG_DEC_WASM as unknown as WebAssembly.Module);
    pngInited = true;
  }
}

export async function decodePng(bytes: Uint8Array): Promise<DecodedImage> {
  ensurePngDecInit();
  return runWasmDecode('png', () => pngDecode(bytes) as WasmImageData);
}
