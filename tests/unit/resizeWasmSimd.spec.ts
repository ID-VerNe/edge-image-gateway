import { describe, it, expect, vi } from 'vitest';
// @ts-expect-error — static .wasm import resolves to WebAssembly.Module in workerd/vitest-pool-workers
import CONVOLVE_SIMD_WASM from '../../workers/image-resize-worker/src/resize/convolve_simd.wasm';
import {
  createWasmResizeRunner,
  type ConvolveWasmExports,
} from '../../workers/image-resize-worker/src/resize/wasm-runner';
import { resizeCore } from '../../workers/image-resize-worker/src/resize/core';
import type { FilterName } from '../../workers/image-resize-worker/src/resize/filter_info';

function makeRgbaFrame(width: number, height: number, withAlpha: boolean): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      buf[i] = (x * 19 + y * 37 + 13) & 0xff;
      buf[i + 1] = (x * 29 + y * 11 + 83) & 0xff;
      buf[i + 2] = (x * 7 + y * 43 + 157) & 0xff;
      buf[i + 3] = withAlpha ? (x * 13 + y * 23) % 256 : 0xff;
    }
  }
  return buf;
}

describe('WASM SIMD128 strip-tiled convolver parity and fallback', () => {
  const filters: FilterName[] = ['lanczos3', 'lanczos2', 'box', 'hamming', 'mks2013'];
  const cases: Array<[number, number, number, number]> = [
    [64, 48, 23, 17], // non-integer downscale
    [120, 90, 40, 30], // 3:1 downscale
    [16, 12, 35, 27], // upscale
    [37, 29, 13, 11], // odd / prime dimensions
    [400, 300, 200, 150], // multi-strip / larger frame
  ];

  it('matches pure-JS resizeCore bit-for-bit across all 5 filters, opaque & alpha, and odd dimensions', async () => {
    let wasmMemory: WebAssembly.Memory | null = null;
    const runWasm = createWasmResizeRunner(() => {
      const inst = new WebAssembly.Instance(CONVOLVE_SIMD_WASM as WebAssembly.Module);
      const exports = inst.exports as unknown as ConvolveWasmExports;
      wasmMemory = exports.memory;
      return exports;
    });

    for (const withAlpha of [false, true]) {
      for (const [srcW, srcH, destW, destH] of cases) {
        const src = makeRgbaFrame(srcW, srcH, withAlpha);
        for (const filter of filters) {
          const opts = {
            src,
            width: srcW,
            height: srcH,
            toWidth: destW,
            toHeight: destH,
            filter,
            opaque: !withAlpha,
          };
          const expected = resizeCore(opts);
          const actual = await runWasm(opts);

          // Verify bit-exact parity (0 LSB diff)
          expect(actual).toEqual(expected);
        }
      }
    }

    // WASM linear memory stays bounded at initial 4 MiB (64 pages) without growing
    expect(wasmMemory).not.toBeNull();
    expect(wasmMemory!.buffer.byteLength).toBe(64 * 65536);
  });

  it('matches pure-JS resizeCore on stride-aware cropped sub-windows (horizontal, vertical, and 2D crops)', async () => {
    const runWasm = createWasmResizeRunner(() => {
      const inst = new WebAssembly.Instance(CONVOLVE_SIMD_WASM as WebAssembly.Module);
      return inst.exports as unknown as ConvolveWasmExports;
    });

    const fullW = 96;
    const fullH = 72;
    const crops = [
      { x: 16, y: 0, w: 64, h: 72 }, // horizontal crop
      { x: 0, y: 12, w: 96, h: 48 }, // vertical crop
      { x: 11, y: 9, w: 53, h: 41 }, // odd 2D sub-window
    ];

    for (const withAlpha of [false, true]) {
      const src = makeRgbaFrame(fullW, fullH, withAlpha);
      for (const crop of crops) {
        for (const filter of filters) {
          const opts = {
            src,
            width: crop.w,
            height: crop.h,
            toWidth: 27,
            toHeight: 19,
            filter,
            opaque: !withAlpha,
            srcStrideBytes: fullW * 4,
            srcByteOffset: (crop.y * fullW + crop.x) * 4,
          };
          const expected = resizeCore(opts);
          const actual = await runWasm(opts);
          expect(actual).toEqual(expected);
        }
      }
    }
  });

  it('falls back cleanly to pure-JS resizeCore on SIMD instantiation failure without poisoning subsequent requests', async () => {
    let attempts = 0;
    const instantiate = vi.fn(() => {
      attempts++;
      if (attempts === 1) {
        throw new WebAssembly.CompileError('simulated SIMD unsupported');
      }
      const inst = new WebAssembly.Instance(CONVOLVE_SIMD_WASM as WebAssembly.Module);
      return inst.exports as unknown as ConvolveWasmExports;
    });

    const runWasm = createWasmResizeRunner(instantiate);
    const src = makeRgbaFrame(32, 24, false);
    const opts = {
      src,
      width: 32,
      height: 24,
      toWidth: 12,
      toHeight: 9,
      filter: 'lanczos3' as const,
      opaque: true,
    };
    const expected = resizeCore(opts);

    // First call hits simulated SIMD failure -> falls back to pure-JS and returns exact pixels
    const first = await runWasm(opts);
    expect(first).toEqual(expected);
    expect(instantiate).toHaveBeenCalledTimes(1);

    // Second call retries instantiation (not poisoned by first failure) and succeeds via WASM
    const second = await runWasm(opts);
    expect(second).toEqual(expected);
    expect(instantiate).toHaveBeenCalledTimes(2);

    // Third call reuses cached WASM instance
    const third = await runWasm(opts);
    expect(third).toEqual(expected);
    expect(instantiate).toHaveBeenCalledTimes(2);
  });
});
