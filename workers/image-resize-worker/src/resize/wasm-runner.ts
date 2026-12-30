/**
 * Strip-tiled WASM SIMD128 resize runner (pure TypeScript, no `.wasm` imports).
 *
 * Drives the exported convolution kernels from `convolve_simd.wasm` in bounded
 * horizontal-vertical strips so WASM linear memory stays small (4 MiB initial)
 * and never copies a full 96 MB 24MP frame into WASM linear memory.
 *
 * Kept separate from the static `.wasm` import in `wasm.ts` so root Vitest
 * unit tests can verify bit-exact parity and simulated SIMD init fallback.
 */
import { createFilters } from './filter_gen';
import type { FilterName } from './filter_info';
import {
  hasAlpha,
  planVerticalStrips,
  resizeCore,
  type ResizeOptions,
  type UnsharpFn,
} from './core';
import { createLazyLoader } from '../wasm-helpers';

export interface ConvolveWasmExports {
  memory: WebAssembly.Memory;
  convolve_hor_rgb: (
    srcPtr: number,
    destPtr: number,
    srcW: number,
    srcH: number,
    destW: number,
    filtersPtr: number,
  ) => void;
  convolve_vert_rgb: (
    srcPtr: number,
    destPtr: number,
    srcW: number,
    srcH: number,
    destW: number,
    filtersPtr: number,
  ) => void;
  convolve_hor_pre: (
    srcPtr: number,
    destPtr: number,
    srcW: number,
    srcH: number,
    destW: number,
    filtersPtr: number,
  ) => void;
  convolve_vert_pre: (
    srcPtr: number,
    destPtr: number,
    srcW: number,
    srcH: number,
    destW: number,
    filtersPtr: number,
  ) => void;
}

/** Target strip memory budget inside the 4 MiB initial WASM linear memory (3 MiB). */
const WASM_STRIP_BUDGET_BYTES = 3 * 1024 * 1024;
const WASM_PAGE_BYTES = 65536;

function align16(n: number): number {
  return (n + 15) & ~15;
}

function ensureWasmMemory(memory: WebAssembly.Memory, neededBytes: number): boolean {
  const current = memory.buffer.byteLength;
  if (neededBytes <= current) return true;
  const deltaPages = Math.ceil((neededBytes - current) / WASM_PAGE_BYTES);
  try {
    memory.grow(deltaPages);
    return true;
  } catch {
    return false;
  }
}

export type WasmResizeFn = (
  options: ResizeOptions,
  applyUnsharp?: UnsharpFn,
) => Promise<Uint8Array>;

/**
 * Build an async strip-tiled WASM resize runner backed by a rejection-safe
 * lazy loader. If WASM instantiation fails (e.g. non-SIMD runtime or transient
 * error), falls back cleanly to pure-JS strip-tiled `resizeCore` without
 * poisoning subsequent requests.
 */
export function createWasmResizeRunner(
  instantiate: () => ConvolveWasmExports | Promise<ConvolveWasmExports>,
): WasmResizeFn {
  const loadExports = createLazyLoader(instantiate);

  return async function resizeWithWasm(
    options: ResizeOptions,
    applyUnsharp?: UnsharpFn,
  ): Promise<Uint8Array> {
    let exports: ConvolveWasmExports;
    try {
      exports = await loadExports();
    } catch {
      return resizeCore(options, applyUnsharp);
    }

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

    // Account for both srcStrip (srcW * 4) and tmp (destW * channels * 2) per source row
    // so strips fit inside the 4 MiB initial WASM linear memory without growing.
    const rowBytes = srcW * 4;
    const tmpBytesPerSrcRow = destW * channels * 2;
    const totalBytesPerSrcRow = rowBytes + tmpBytesPerSrcRow;
    const maxSrcRows = Math.max(1, Math.floor(WASM_STRIP_BUDGET_BYTES / totalBytesPerSrcRow));
    const maxStripTmpBytes = maxSrcRows * tmpBytesPerSrcRow;

    const strips = planVerticalStrips(filtersY, destW, destH, channels, maxStripTmpBytes);

    // Pre-compute required linear memory across all strips so we check once.
    const filtersXBytes = filtersX.byteLength;
    const filtersYPtr = align16(filtersXBytes);
    let maxFiltersYBytes = 0;
    let maxSrcStripBytes = 0;
    let maxTmpBytes = 0;
    let maxDestStripBytes = 0;

    for (let i = 0; i < strips.length; i++) {
      const s = strips[i];
      if (s.filtersY.byteLength > maxFiltersYBytes) maxFiltersYBytes = s.filtersY.byteLength;
      const srcBytes = rowBytes * s.srcH + 8;
      if (srcBytes > maxSrcStripBytes) maxSrcStripBytes = srcBytes;
      const tmpBytes = tmpBytesPerSrcRow * s.srcH + 8;
      if (tmpBytes > maxTmpBytes) maxTmpBytes = tmpBytes;
      const dstBytes = destW * s.destH * 4;
      if (dstBytes > maxDestStripBytes) maxDestStripBytes = dstBytes;
    }

    const srcStripPtr = align16(filtersYPtr + maxFiltersYBytes);
    const tmpPtr = align16(srcStripPtr + maxSrcStripBytes);
    const destStripPtr = align16(tmpPtr + maxTmpBytes);
    const totalNeeded = destStripPtr + maxDestStripBytes;

    if (!ensureWasmMemory(exports.memory, totalNeeded)) {
      return resizeCore(options, applyUnsharp);
    }

    const wasmU8 = new Uint8Array(exports.memory.buffer);
    const wasmI16 = new Int16Array(exports.memory.buffer);

    // Copy filtersX once per request at offset 0.
    wasmI16.set(filtersX, 0);

    const tightlyPacked = srcStrideBytes === rowBytes;

    for (let i = 0; i < strips.length; i++) {
      const strip = strips[i];

      // Copy strip vertical filters
      wasmI16.set(strip.filtersY, filtersYPtr >> 1);

      // Copy only the active cropped input rows for this strip
      const stripSrcOffset = srcByteOffset + strip.srcYStart * srcStrideBytes;
      if (tightlyPacked) {
        const stripBytes = strip.srcH * rowBytes;
        wasmU8.set(src.subarray(stripSrcOffset, stripSrcOffset + stripBytes), srcStripPtr);
      } else {
        for (let y = 0; y < strip.srcH; y++) {
          const rowStart = stripSrcOffset + y * srcStrideBytes;
          wasmU8.set(src.subarray(rowStart, rowStart + rowBytes), srcStripPtr + y * rowBytes);
        }
      }

      if (isOpaque) {
        exports.convolve_hor_rgb(srcStripPtr, tmpPtr, srcW, strip.srcH, destW, 0);
        exports.convolve_vert_rgb(
          tmpPtr,
          destStripPtr,
          strip.srcH,
          destW,
          strip.destH,
          filtersYPtr,
        );
      } else {
        exports.convolve_hor_pre(srcStripPtr, tmpPtr, srcW, strip.srcH, destW, 0);
        exports.convolve_vert_pre(
          tmpPtr,
          destStripPtr,
          strip.srcH,
          destW,
          strip.destH,
          filtersYPtr,
        );
      }

      const outBytes = destW * strip.destH * 4;
      dest.set(
        wasmU8.subarray(destStripPtr, destStripPtr + outBytes),
        strip.destYStart * destW * 4,
      );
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
  };
}
