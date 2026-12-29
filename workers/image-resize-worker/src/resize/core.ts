/**
 * Resize core orchestrator — pure-JS single-pass (no tiling, no external deps).
 *
 * Separating the pure-JS resize pipeline from the `glur`-backed unsharp mask
 * lets root unit tests exercise filter generation, alpha detection, and the
 * 3-channel opaque / 4-channel premultiplied convolution paths without
 * installing sub-worker dependencies.
 *
 * Adapted from pica (nodeca/pica) `src/mm_resize/resize.ts`. License: MIT.
 */
import { createFilters } from './filter_gen';
import type { FilterName } from './filter_info';
import {
  convolveHorRgb,
  convolveVertRgb,
  convolveHorWithPre,
  convolveVertWithPre,
} from './convolve';

export interface ResizeOptions {
  src: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
  toWidth: number;
  toHeight: number;
  filter?: FilterName;
  unsharpAmount?: number;
  unsharpRadius?: number;
  unsharpThreshold?: number;
  dest?: Uint8Array;
  /** Caller-supplied hint that the input has no alpha (e.g., JPEG). Skips hasAlpha scan. */
  opaque?: boolean;
}

export type UnsharpFn = (
  img: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  amount: number,
  radius: number,
  threshold: number,
) => void;

function hasAlpha(src: Uint8Array | Uint8ClampedArray, width: number, height: number): boolean {
  let ptr = 3;
  const len = (width * height * 4) | 0;
  while (ptr < len) {
    if (src[ptr] !== 255) return true;
    ptr = (ptr + 4) | 0;
  }
  return false;
}

export function resizeCore(options: ResizeOptions, applyUnsharp?: UnsharpFn): Uint8Array {
  const src = options.src;
  const srcW = options.width;
  const srcH = options.height;
  const destW = options.toWidth;
  const destH = options.toHeight;
  const dest = options.dest || new Uint8Array(destW * destH * 4);

  const filter: FilterName = options.filter ?? 'lanczos3';
  const scaleX = destW / srcW;
  const scaleY = destH / srcH;

  const filtersX = createFilters(filter, srcW, destW, scaleX, 0);
  const filtersY = createFilters(filter, srcH, destH, scaleY, 0);

  const isOpaque = options.opaque === true || !hasAlpha(src, srcW, srcH);

  if (!isOpaque) {
    const tmp = new Uint16Array(destW * srcH * 4);
    convolveHorWithPre(src, tmp, srcW, srcH, destW, filtersX);
    convolveVertWithPre(tmp, dest, srcH, destW, destH, filtersY);
  } else {
    const tmp = new Uint16Array(destW * srcH * 3);
    convolveHorRgb(src, tmp, srcW, srcH, destW, filtersX);
    convolveVertRgb(tmp, dest, srcH, destW, destH, filtersY);
  }

  if (options.unsharpAmount && applyUnsharp) {
    applyUnsharp(
      dest,
      destW,
      destH,
      options.unsharpAmount,
      options.unsharpRadius ?? 0.6,
      options.unsharpThreshold ?? 0,
    );
  }

  return dest;
}
