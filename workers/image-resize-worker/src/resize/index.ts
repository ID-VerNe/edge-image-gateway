/**
 * Resize orchestrator — strip-tiled WASM SIMD128 with pure-JS fallback.
 *
 * Adapted from pica (nodeca/pica) `src/mm_resize/resize.ts`.
 * Drives convolution in bounded horizontal-vertical strips using the
 * statically bundled `convolve_simd.wasm` SIMD128 kernel (fixed 4 MiB
 * initial WASM linear memory), falling back cleanly to strip-tiled pure JS
 * (`resizeCore`) if SIMD instantiation fails.
 *
 * Unsharp mask: applied only when `unsharpAmount` is set. The caller
 * (app.ts) suppresses unsharp for targets >8MP to avoid the extra
 * 16-bit buffer OOM. This function still honours the flag if passed.
 *
 * License: MIT.
 */
import type { ResizeOptions } from './core';
import { resizeWasmSimd } from './wasm';
import { unsharp } from './unsharp';

export type { ResizeOptions };

export async function resize(options: ResizeOptions): Promise<Uint8Array> {
  return resizeWasmSimd(options, unsharp);
}
