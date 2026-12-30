import { describe, it, expect, vi } from 'vitest';
import {
  createLazyLoader,
  initEmscriptenModule,
  runWasmDecode,
} from '../../workers/image-resize-worker/src/wasm-helpers';
import { ResizeValidationError } from '../../workers/image-resize-worker/src/utils';

describe('createLazyLoader', () => {
  it('shares a single in-flight promise across concurrent callers and caches resolved value', async () => {
    let calls = 0;
    let resolveInit!: (value: string) => void;
    const loader = createLazyLoader(
      () =>
        new Promise<string>((resolve) => {
          calls++;
          resolveInit = resolve;
        }),
    );

    const p1 = loader();
    const p2 = loader();
    expect(calls).toBe(1);

    resolveInit('ready-module');
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe('ready-module');
    expect(r2).toBe('ready-module');

    const r3 = await loader();
    expect(r3).toBe('ready-module');
    expect(calls).toBe(1);
  });

  it('clears cached promise on async rejection so subsequent calls recover cleanly', async () => {
    let attempts = 0;
    const loader = createLazyLoader(async () => {
      attempts++;
      if (attempts === 1) {
        throw new Error('transient wasm init failure');
      }
      return { ok: true, attempts };
    });

    await expect(loader()).rejects.toThrow('transient wasm init failure');
    const recovered = await loader();
    expect(recovered).toEqual({ ok: true, attempts: 2 });
    // Cached after recovery
    const cached = await loader();
    expect(cached).toBe(recovered);
    expect(attempts).toBe(2);
  });

  it('clears cached promise on synchronous throw inside initializer', async () => {
    let attempts = 0;
    const loader = createLazyLoader(() => {
      attempts++;
      if (attempts === 1) {
        throw new Error('sync init failure');
      }
      return 'recovered';
    });

    await expect(loader()).rejects.toThrow('sync init failure');
    await expect(loader()).resolves.toBe('recovered');
    expect(attempts).toBe(2);
  });
});

describe('initEmscriptenModule', () => {
  it('passes noInitialRun and instantiateWasm to the factory', async () => {
    const fakeModule = {} as WebAssembly.Module;
    const factory = vi.fn(async (opts: Record<string, unknown>) => {
      expect(opts.noInitialRun).toBe(true);
      expect(typeof opts.instantiateWasm).toBe('function');
      return { ready: true };
    });

    const result = await initEmscriptenModule(factory, fakeModule);
    expect(result).toEqual({ ready: true });
    expect(factory).toHaveBeenCalledTimes(1);
  });
});

describe('runWasmDecode', () => {
  it('returns a zero-copy Uint8Array view over decoded Uint8ClampedArray data', () => {
    const raw = new ArrayBuffer(16);
    const clamped = new Uint8ClampedArray(raw, 4, 8);
    clamped.set([10, 20, 30, 255, 40, 50, 60, 128]);

    const decoded = runWasmDecode('jpeg', () => ({
      width: 2,
      height: 1,
      data: clamped,
    }));

    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(1);
    expect(decoded.data).toBeInstanceOf(Uint8Array);
    expect(decoded.data.buffer).toBe(raw);
    expect(decoded.data.byteOffset).toBe(4);
    expect(decoded.data.byteLength).toBe(8);
    expect(Array.from(decoded.data)).toEqual([10, 20, 30, 255, 40, 50, 60, 128]);
  });

  it('maps thrown errors to ResizeValidationError(422) with codec-specific prefix', () => {
    expect(() =>
      runWasmDecode('jpeg', () => {
        throw new Error('corrupt huffman table');
      }),
    ).toThrowError(ResizeValidationError);

    try {
      runWasmDecode('webp', () => {
        throw new Error('bad bitstream');
      });
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(ResizeValidationError);
      expect((e as ResizeValidationError).status).toBe(422);
      expect((e as ResizeValidationError).message).toBe('webp decode failed: bad bitstream');
    }
  });

  it('rethrows existing ResizeValidationError unchanged', () => {
    const original = new ResizeValidationError('custom error', 413);
    expect(() =>
      runWasmDecode('png', () => {
        throw original;
      }),
    ).toThrow(original);
  });

  it('maps null or zero-dimension output to ResizeValidationError(422) empty-image error', () => {
    for (const bad of [
      null,
      undefined,
      { width: 0, height: 10, data: new Uint8Array(4) },
      { width: 10, height: 0, data: new Uint8Array(4) },
    ]) {
      try {
        runWasmDecode('png', () => bad as any);
        expect.unreachable('should have thrown');
      } catch (e: unknown) {
        expect(e).toBeInstanceOf(ResizeValidationError);
        expect((e as ResizeValidationError).status).toBe(422);
        expect((e as ResizeValidationError).message).toBe('png decode returned empty image');
      }
    }
  });
});
