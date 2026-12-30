/**
 * Static WASM SIMD128 convolution loader for Cloudflare Workers.
 *
 * Statically imports `convolve_simd.wasm` via Wrangler's ESM `.wasm` rule
 * (no dynamic `import()`, no runtime `WebAssembly.compile`) and lazily
 * instantiates via `new WebAssembly.Instance`.
 */
import CONVOLVE_SIMD_WASM from './convolve_simd.wasm';
import { createWasmResizeRunner, type ConvolveWasmExports } from './wasm-runner';

export const resizeWasmSimd = createWasmResizeRunner(() => {
  const instance = new WebAssembly.Instance(CONVOLVE_SIMD_WASM as unknown as WebAssembly.Module);
  return instance.exports as unknown as ConvolveWasmExports;
});
