/**
 * Pure TypeScript WASM codec initialization and decode helpers.
 *
 * Kept free of static `.wasm` and `@jsquash/*` imports so root Vitest tests
 * can exercise lazy loader rejection recovery, Emscripten instantiation, and
 * decode error mapping without sub-worker WASM loaders.
 */
import type { DecodedImage } from './types';
import { ResizeValidationError } from './utils';

export interface WasmImageData {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}

/**
 * Initialise an Emscripten module factory with a pre-compiled `WebAssembly.Module`.
 * Synchronously instantiates via `new WebAssembly.Instance` inside `instantiateWasm`
 * so it works in Cloudflare Workers without runtime fetch or dynamic `import()`.
 */
export function initEmscriptenModule<T = unknown>(
  moduleFactory: (opts: Record<string, unknown>) => T | Promise<T>,
  wasmModule: WebAssembly.Module,
): Promise<T> {
  const instantiateWasm = (
    imports: WebAssembly.Imports,
    callback: (instance: WebAssembly.Instance) => void,
  ): WebAssembly.Exports => {
    const instance = new WebAssembly.Instance(wasmModule, imports);
    callback(instance);
    return instance.exports;
  };
  return Promise.resolve(moduleFactory({ noInitialRun: true, instantiateWasm }));
}

/**
 * Create a rejection-safe lazy singleton loader.
 *
 * Concurrent callers share a single in-flight initialization promise. If the
 * initializer throws or rejects, the cached promise is cleared so transient
 * failures do not poison subsequent requests in the same isolate.
 */
export function createLazyLoader<T>(init: () => T | Promise<T>): () => Promise<T> {
  let promise: Promise<T> | null = null;
  return () => {
    if (!promise) {
      try {
        promise = Promise.resolve(init()).catch((err) => {
          promise = null;
          throw err;
        });
      } catch (err) {
        promise = null;
        return Promise.reject(err);
      }
    }
    return promise;
  };
}

/**
 * Execute a WASM decode callback, validate non-empty RGBA output, and wrap
 * thrown errors or empty outputs in `ResizeValidationError(422, ...)`.
 *
 * Returns a zero-copy `Uint8Array` view over the decoded pixel buffer.
 */
export function runWasmDecode(
  codec: string,
  decodeFn: () => WasmImageData | null | undefined,
): DecodedImage {
  let img: WasmImageData | null | undefined;
  try {
    img = decodeFn();
  } catch (e: unknown) {
    if (e instanceof ResizeValidationError) throw e;
    const message = e instanceof Error ? e.message : String(e);
    throw new ResizeValidationError(`${codec} decode failed: ${message}`, 422);
  }

  if (!img || !img.width || !img.height || !img.data) {
    throw new ResizeValidationError(`${codec} decode returned empty image`, 422);
  }

  // Uint8ClampedArray -> Uint8Array view over the same buffer (zero-copy).
  return {
    data: new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength),
    width: img.width,
    height: img.height,
  };
}
