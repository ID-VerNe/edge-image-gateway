/**
 * WebP decoder wrapper — direct emscripten module factory.
 *
 * @jsquash/webp/decode.js relies on `wasm-feature-detect` + dynamic
 * `import()` (incompatible with workerd), so we call the libwebp emscripten
 * factory directly from wasm.ts — same pattern as the JPEG/PNG decoders.
 *
 * Animated WebP: libwebp's single-image API decodes the first frame only,
 * which is the desired behaviour for thumbnails.
 */
import { decodeWebp } from '../wasm';
import type { DecodedImage } from '../types';

export function decodeWebpImage(bytes: Uint8Array): Promise<DecodedImage> {
  return decodeWebp(bytes);
}
