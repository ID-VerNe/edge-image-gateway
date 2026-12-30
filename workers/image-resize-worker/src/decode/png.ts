/**
 * PNG decoder wrapper — direct wasm-bindgen module.
 *
 * The @jsquash/png/decode.js wrapper uses dynamic `import()` patterns
 * incompatible with workerd. We call the rust-png wasm-bindgen module
 * directly from wasm.ts.
 */
import { decodePng } from '../wasm';
import type { DecodedImage } from '../types';

export function decodePngImage(bytes: Uint8Array): Promise<DecodedImage> {
  return decodePng(bytes);
}
