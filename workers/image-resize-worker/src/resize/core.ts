/**
 * Resize core orchestrator — pure-JS strip-tiled pipeline (zero external/WASM deps).
 *
 * Separating the pure-JS resize pipeline from the `glur`-backed unsharp mask
 * and the WASM SIMD accelerator lets root unit tests exercise filter generation,
 * alpha detection, stride-aware cropped windows, and strip-tiled convolution
 * without sub-worker WASM loaders.
 *
 * Strip-tiled scheduling processes bounded horizontal bands of output rows so
 * the intermediate `Uint16Array` stays small (<= ~2MB per strip instead of up
 * to 64MB for a full 24MP frame) while producing bit-exact output.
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
  /** Byte stride between consecutive source rows. Defaults to `width * 4` (tightly packed). */
  srcStrideBytes?: number;
  /** Starting byte offset into `src` (e.g., crop origin). Defaults to `0`. */
  srcByteOffset?: number;
}

export type UnsharpFn = (
  img: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  amount: number,
  radius: number,
  threshold: number,
) => void;

/** Target byte budget for the intermediate Uint16Array strip buffer (2MB). */
const DEFAULT_STRIP_TMP_BUDGET = 2 * 1024 * 1024;

export interface VerticalStrip {
  /** First destination row (inclusive). */
  destYStart: number;
  /** Number of destination rows in this strip. */
  destH: number;
  /** First source row needed by this strip (inclusive). */
  srcYStart: number;
  /** Number of source rows needed by this strip. */
  srcH: number;
  /** Packed Int16Array vertical filters for `destH` rows with shifts rebased to `srcYStart`. */
  filtersY: Int16Array;
}

/**
 * Scan the active source window `[srcByteOffset, ...)` row-by-row using `srcStrideBytes`
 * to check if any pixel has alpha < 255.
 */
export function hasAlpha(
  src: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  srcStrideBytes: number = width * 4,
  srcByteOffset = 0,
): boolean {
  const rowBytes = (width * 4) | 0;
  for (let y = 0; y < height; y++) {
    let ptr = (srcByteOffset + y * srcStrideBytes + 3) | 0;
    const rowEnd = (srcByteOffset + y * srcStrideBytes + rowBytes) | 0;
    while (ptr < rowEnd) {
      if (src[ptr] !== 255) return true;
      ptr = (ptr + 4) | 0;
    }
  }
  return false;
}

/**
 * Partition `destH` output rows into bounded vertical strips so that each strip's
 * intermediate horizontal-pass buffer stays within `maxStripTmpBytes` (always
 * advancing by at least 1 output row even for extreme vertical downscales).
 */
export function planVerticalStrips(
  filtersY: Int16Array,
  destW: number,
  destH: number,
  channels: 3 | 4,
  maxStripTmpBytes: number = DEFAULT_STRIP_TMP_BUDGET,
): VerticalStrip[] {
  // Pre-index each destination row's shift, size, and offset in filtersY.
  const shifts = new Int32Array(destH);
  const sizes = new Int32Array(destH);
  const offsets = new Int32Array(destH);

  let ptr = 0;
  for (let dy = 0; dy < destH; dy++) {
    offsets[dy] = ptr;
    const shift = filtersY[ptr++];
    const size = filtersY[ptr++];
    shifts[dy] = shift;
    sizes[dy] = size;
    ptr += size;
  }

  const bytesPerSrcRow = Math.max(1, destW * channels * 2);
  const maxSrcRows = Math.max(1, Math.floor(maxStripTmpBytes / bytesPerSrcRow));

  const strips: VerticalStrip[] = [];
  let dyStart = 0;

  while (dyStart < destH) {
    let minSrcY = shifts[dyStart];
    let maxSrcYEnd = shifts[dyStart] + Math.max(1, sizes[dyStart]);
    let dyEnd = dyStart + 1;

    while (dyEnd < destH) {
      const nextMin = Math.min(minSrcY, shifts[dyEnd]);
      const nextMax = Math.max(maxSrcYEnd, shifts[dyEnd] + Math.max(1, sizes[dyEnd]));
      if (nextMax - nextMin > maxSrcRows) {
        break;
      }
      minSrcY = nextMin;
      maxSrcYEnd = nextMax;
      dyEnd++;
    }

    const stripDestH = dyEnd - dyStart;
    const stripSrcH = Math.max(1, maxSrcYEnd - minSrcY);

    // Build rebased vertical filter array for [dyStart, dyEnd)
    let filterLen = 0;
    for (let dy = dyStart; dy < dyEnd; dy++) {
      filterLen += 2 + sizes[dy];
    }
    const stripFiltersY = new Int16Array(filterLen);
    let outPtr = 0;
    for (let dy = dyStart; dy < dyEnd; dy++) {
      const size = sizes[dy];
      const origOffset = offsets[dy];
      stripFiltersY[outPtr++] = size > 0 ? shifts[dy] - minSrcY : 0;
      stripFiltersY[outPtr++] = size;
      if (size > 0) {
        stripFiltersY.set(filtersY.subarray(origOffset + 2, origOffset + 2 + size), outPtr);
        outPtr += size;
      }
    }

    strips.push({
      destYStart: dyStart,
      destH: stripDestH,
      srcYStart: minSrcY,
      srcH: stripSrcH,
      filtersY: stripFiltersY,
    });

    dyStart = dyEnd;
  }

  return strips;
}

export function resizeCore(options: ResizeOptions, applyUnsharp?: UnsharpFn): Uint8Array {
  const src = options.src;
  const srcW = options.width;
  const srcH = options.height;
  const destW = options.toWidth;
  const destH = options.toHeight;
  const srcStrideBytes = options.srcStrideBytes ?? srcW * 4;
  const srcByteOffset = options.srcByteOffset ?? 0;
  const dest = options.dest || new Uint8Array(destW * destH * 4);

  const filter: FilterName = options.filter ?? 'lanczos3';
  const scaleX = destW / srcW;
  const scaleY = destH / srcH;

  const filtersX = createFilters(filter, srcW, destW, scaleX, 0);
  const filtersY = createFilters(filter, srcH, destH, scaleY, 0);

  const isOpaque =
    options.opaque === true || !hasAlpha(src, srcW, srcH, srcStrideBytes, srcByteOffset);
  const channels: 3 | 4 = isOpaque ? 3 : 4;
  const strips = planVerticalStrips(filtersY, destW, destH, channels, DEFAULT_STRIP_TMP_BUDGET);

  // Allocate a single reusable intermediate strip buffer sized to the largest strip.
  let maxStripSrcH = 0;
  for (let i = 0; i < strips.length; i++) {
    if (strips[i].srcH > maxStripSrcH) maxStripSrcH = strips[i].srcH;
  }
  const tmpBuf = new Uint16Array(destW * maxStripSrcH * channels);

  for (let i = 0; i < strips.length; i++) {
    const strip = strips[i];
    const tmpLen = destW * strip.srcH * channels;
    const tmp = tmpLen === tmpBuf.length ? tmpBuf : tmpBuf.subarray(0, tmpLen);
    const stripSrcOffset = srcByteOffset + strip.srcYStart * srcStrideBytes;
    const stripDest = dest.subarray(
      strip.destYStart * destW * 4,
      (strip.destYStart + strip.destH) * destW * 4,
    );

    if (isOpaque) {
      convolveHorRgb(src, tmp, srcW, strip.srcH, destW, filtersX, srcStrideBytes, stripSrcOffset);
      convolveVertRgb(tmp, stripDest, strip.srcH, destW, strip.destH, strip.filtersY);
    } else {
      convolveHorWithPre(
        src,
        tmp,
        srcW,
        strip.srcH,
        destW,
        filtersX,
        srcStrideBytes,
        stripSrcOffset,
      );
      convolveVertWithPre(tmp, stripDest, strip.srcH, destW, strip.destH, strip.filtersY);
    }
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
