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

/** Initial WASM linear memory size (64 pages = 4 MiB). */
const INITIAL_WASM_MEMORY_BYTES = 4 * 1024 * 1024;
/** Scratch budget for decoupled horizontal input batch + batchTmp buffers (512 KiB). */
const WASM_BATCH_SCRATCH_BUDGET = 512 * 1024;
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

    // Decouple raw full-width input rows from narrowed intermediate strip rows:
    // keep a small bounded scratch batch (<= 512 KiB) for horizontal convolution,
    // and dynamically size the vertical strip `tmp` budget to fill the remaining
    // space inside the 4 MiB initial WASM linear memory.
    const rowBytes = srcW * 4;
    const tmpBytesPerSrcRow = destW * channels * 2;
    const batchRowCost = rowBytes + tmpBytesPerSrcRow;
    const batchRows = Math.max(
      1,
      Math.min(srcH, Math.floor(WASM_BATCH_SCRATCH_BUDGET / batchRowCost)),
    );

    const estSrcBatchBytes = rowBytes * batchRows + 8;
    const estBatchTmpBytes = tmpBytesPerSrcRow * batchRows + 8;
    const estFixedOverhead =
      align16(filtersX.byteLength) +
      align16(filtersY.byteLength) +
      align16(estSrcBatchBytes) +
      align16(estBatchTmpBytes) +
      64;
    const availForTmpAndDest = Math.max(
      tmpBytesPerSrcRow,
      INITIAL_WASM_MEMORY_BYTES - estFixedOverhead,
    );
    const destBytesPerSrcRow = (destW * 4 * destH) / Math.max(1, srcH);
    const estMaxSrcRows = Math.max(
      1,
      Math.floor(
        (availForTmpAndDest - destW * 4 * 2 - 32) / (tmpBytesPerSrcRow + destBytesPerSrcRow),
      ),
    );
    let maxStripTmpBytes = estMaxSrcRows * tmpBytesPerSrcRow;
    let strips = planVerticalStrips(filtersY, destW, destH, channels, maxStripTmpBytes);

    const filtersXBytes = filtersX.byteLength;
    const filtersYPtr = align16(filtersXBytes);

    const computeLayout = (planned: typeof strips) => {
      let maxFiltersYBytes = 0;
      let maxStripSrcH = 0;
      let maxTmpBytes = 0;
      let maxDestStripBytes = 0;

      for (let i = 0; i < planned.length; i++) {
        const s = planned[i];
        if (s.filtersY.byteLength > maxFiltersYBytes) maxFiltersYBytes = s.filtersY.byteLength;
        if (s.srcH > maxStripSrcH) maxStripSrcH = s.srcH;
        const tmpBytes = tmpBytesPerSrcRow * s.srcH + 8;
        if (tmpBytes > maxTmpBytes) maxTmpBytes = tmpBytes;
        const dstBytes = destW * s.destH * 4;
        if (dstBytes > maxDestStripBytes) maxDestStripBytes = dstBytes;
      }

      const effectiveBatchRows = Math.min(batchRows, maxStripSrcH);
      const needsScatter = maxStripSrcH > effectiveBatchRows;
      const maxSrcBatchBytes = rowBytes * effectiveBatchRows + 8;
      const maxBatchTmpBytes = needsScatter ? tmpBytesPerSrcRow * effectiveBatchRows + 8 : 0;

      const srcBatchPtr = align16(filtersYPtr + maxFiltersYBytes);
      const batchTmpPtr = align16(srcBatchPtr + maxSrcBatchBytes);
      const tmpPtr = needsScatter ? align16(batchTmpPtr + maxBatchTmpBytes) : batchTmpPtr;
      const destStripPtr = align16(tmpPtr + maxTmpBytes);
      const totalNeeded = destStripPtr + maxDestStripBytes;

      return {
        effectiveBatchRows,
        srcBatchPtr,
        batchTmpPtr,
        tmpPtr,
        destStripPtr,
        maxTmpBytes,
        totalNeeded,
      };
    };

    let layout = computeLayout(strips);
    // If conservative destStrip estimate still slightly exceeded 4 MiB, shrink
    // the tmp budget by the exact excess and re-plan once so memory stays at 4 MiB.
    if (layout.totalNeeded > INITIAL_WASM_MEMORY_BYTES && maxStripTmpBytes > tmpBytesPerSrcRow) {
      const excess = layout.totalNeeded - INITIAL_WASM_MEMORY_BYTES;
      maxStripTmpBytes = Math.max(tmpBytesPerSrcRow, layout.maxTmpBytes - excess - 64);
      strips = planVerticalStrips(filtersY, destW, destH, channels, maxStripTmpBytes);
      layout = computeLayout(strips);
    }

    if (!ensureWasmMemory(exports.memory, layout.totalNeeded)) {
      return resizeCore(options, applyUnsharp);
    }

    const wasmU8 = new Uint8Array(exports.memory.buffer);
    const wasmI16 = new Int16Array(exports.memory.buffer);

    // Copy filtersX once per request at offset 0.
    wasmI16.set(filtersX, 0);

    const tightlyPacked = srcStrideBytes === rowBytes;
    const { effectiveBatchRows, srcBatchPtr, batchTmpPtr, tmpPtr, destStripPtr } = layout;
    const pixelTmpBytes = channels * 2;

    for (let i = 0; i < strips.length; i++) {
      const strip = strips[i];

      // Copy strip vertical filters
      wasmI16.set(strip.filtersY, filtersYPtr >> 1);

      const stripSrcOffset = srcByteOffset + strip.srcYStart * srcStrideBytes;
      const stripColStride = strip.srcH * pixelTmpBytes;

      // Process horizontal pass in bounded input batches, scattering transposed
      // column slices into tmpPtr when a strip spans multiple batches.
      for (let y = 0; y < strip.srcH; y += effectiveBatchRows) {
        const rows = Math.min(effectiveBatchRows, strip.srcH - y);
        const batchSrcOffset = stripSrcOffset + y * srcStrideBytes;

        if (tightlyPacked) {
          const batchBytes = rows * rowBytes;
          wasmU8.set(src.subarray(batchSrcOffset, batchSrcOffset + batchBytes), srcBatchPtr);
        } else {
          for (let r = 0; r < rows; r++) {
            const rowStart = batchSrcOffset + r * srcStrideBytes;
            wasmU8.set(src.subarray(rowStart, rowStart + rowBytes), srcBatchPtr + r * rowBytes);
          }
        }

        const directIntoTmp = rows === strip.srcH;
        const horOutPtr = directIntoTmp ? tmpPtr : batchTmpPtr;

        if (isOpaque) {
          exports.convolve_hor_rgb(srcBatchPtr, horOutPtr, srcW, rows, destW, 0);
        } else {
          exports.convolve_hor_pre(srcBatchPtr, horOutPtr, srcW, rows, destW, 0);
        }

        if (!directIntoTmp) {
          const batchColBytes = rows * pixelTmpBytes;
          const dstBase = tmpPtr + y * pixelTmpBytes;
          for (let dx = 0; dx < destW; dx++) {
            const srcColStart = batchTmpPtr + dx * batchColBytes;
            wasmU8.copyWithin(
              dstBase + dx * stripColStride,
              srcColStart,
              srcColStart + batchColBytes,
            );
          }
        }
      }

      if (isOpaque) {
        exports.convolve_vert_rgb(
          tmpPtr,
          destStripPtr,
          strip.srcH,
          destW,
          strip.destH,
          filtersYPtr,
        );
      } else {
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
