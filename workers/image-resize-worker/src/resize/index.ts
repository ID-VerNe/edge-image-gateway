/**
 * Resize orchestrator — single-pass (no tiling) variant.
 *
 * Adapted from pica (nodeca/pica) `src/mm_resize/resize.ts`. Pica's
 * production path tiles the image for parallelism + WASM; here we keep
 * the pure-JS convolve path only and operate on the full frame at once.
 *
 * Memory note: a single-pass resize allocates one intermediate Uint16Array
 * of `destW * srcH * 4`. For a 4000x3000 → 400x300 resize that's
 * ~19MB, well within the 128MB Worker limit. The tiling machinery from
 * pica is dropped to keep the extracted code self-contained.
 *
 * Unsharp mask: applied only when `unsharpAmount` is set. The caller
 * (index.ts) suppresses unsharp for targets >8MP to avoid the extra
 * 16-bit buffer OOM. This function still honours the flag if passed.
 *
 * License: MIT.
 */
import { resizeCore } from './core';
import type { ResizeOptions } from './core';
import { unsharp } from './unsharp';

export type { ResizeOptions };

export function resize(options: ResizeOptions): Uint8Array {
  return resizeCore(options, unsharp);
}
