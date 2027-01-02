import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resizeCore } from '../../workers/image-resize-worker/src/resize/core';
import { createFilters } from '../../workers/image-resize-worker/src/resize/filter_gen';
import {
  convolveHorWithPre,
  convolveVertWithPre,
} from '../../workers/image-resize-worker/src/resize/convolve';
import type { FilterName } from '../../workers/image-resize-worker/src/resize/filter_info';
import { createResizeApp } from '../../workers/image-resize-worker/src/app';
import { cropRgba } from '../../workers/image-resize-worker/src/utils';

function makeRgbaFrame(width: number, height: number, withAlpha: boolean): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      buf[i] = (x * 17 + y * 31) & 0xff;
      buf[i + 1] = (x * 23 + y * 13 + 70) & 0xff;
      buf[i + 2] = (x * 7 + y * 41 + 140) & 0xff;
      buf[i + 3] = withAlpha ? (x * 11 + y * 19) % 256 : 0xff;
    }
  }
  return buf;
}

function clampTo8Ref(i: number): number {
  return i < 0 ? 0 : i > 255 ? 255 : i;
}

function clampNegativeRef(i: number): number {
  return i >= 0 ? i : 0;
}

/** Test-local 4-channel reference horizontal convolver (non-premultiplied). */
function refConvolveHor4(
  src: Uint8Array,
  dest: Uint16Array,
  srcW: number,
  srcH: number,
  destW: number,
  filters: Int16Array,
): void {
  const srcStrideBytes = srcW * 4;
  let srcOffset = 0;
  let destOffset = 0;
  for (let srcY = 0; srcY < srcH; srcY++) {
    let filterPtr = 0;
    for (let destX = 0; destX < destW; destX++) {
      const filterShift = filters[filterPtr++];
      let filterSize = filters[filterPtr++];
      let srcPtr = (srcOffset + filterShift * 4) | 0;
      let r = 0,
        g = 0,
        b = 0,
        a = 0;
      for (; filterSize > 0; filterSize--) {
        const filterVal = filters[filterPtr++];
        a = (a + filterVal * src[srcPtr + 3]) | 0;
        b = (b + filterVal * src[srcPtr + 2]) | 0;
        g = (g + filterVal * src[srcPtr + 1]) | 0;
        r = (r + filterVal * src[srcPtr]) | 0;
        srcPtr = (srcPtr + 4) | 0;
      }
      dest[destOffset + 3] = clampNegativeRef(a >> 7);
      dest[destOffset + 2] = clampNegativeRef(b >> 7);
      dest[destOffset + 1] = clampNegativeRef(g >> 7);
      dest[destOffset] = clampNegativeRef(r >> 7);
      destOffset = (destOffset + srcH * 4) | 0;
    }
    destOffset = ((srcY + 1) * 4) | 0;
    srcOffset = (srcOffset + srcStrideBytes) | 0;
  }
}

/** Test-local 4-channel reference vertical convolver (non-premultiplied). */
function refConvolveVert4(
  src: Uint16Array,
  dest: Uint8Array,
  srcW: number,
  srcH: number,
  destW: number,
  filters: Int16Array,
): void {
  let srcOffset = 0;
  let destOffset = 0;
  for (let srcY = 0; srcY < srcH; srcY++) {
    let filterPtr = 0;
    for (let destX = 0; destX < destW; destX++) {
      const filterShift = filters[filterPtr++];
      let filterSize = filters[filterPtr++];
      let srcPtr = (srcOffset + filterShift * 4) | 0;
      let r = 0,
        g = 0,
        b = 0,
        a = 0;
      for (; filterSize > 0; filterSize--) {
        const filterVal = filters[filterPtr++];
        a = (a + filterVal * src[srcPtr + 3]) | 0;
        b = (b + filterVal * src[srcPtr + 2]) | 0;
        g = (g + filterVal * src[srcPtr + 1]) | 0;
        r = (r + filterVal * src[srcPtr]) | 0;
        srcPtr = (srcPtr + 4) | 0;
      }
      dest[destOffset + 3] = clampTo8Ref(((a >> 7) + (1 << 13)) >> 14);
      dest[destOffset + 2] = clampTo8Ref(((b >> 7) + (1 << 13)) >> 14);
      dest[destOffset + 1] = clampTo8Ref(((g >> 7) + (1 << 13)) >> 14);
      dest[destOffset] = clampTo8Ref(((r >> 7) + (1 << 13)) >> 14);
      destOffset = (destOffset + srcH * 4) | 0;
    }
    destOffset = ((srcY + 1) * 4) | 0;
    srcOffset = ((srcY + 1) * srcW * 4) | 0;
  }
}

/** Reference 4-channel opaque pipeline matching pre-optimization behavior. */
function baselineOpaqueResize(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  destW: number,
  destH: number,
  filter: FilterName,
): Uint8Array {
  const dest = new Uint8Array(destW * destH * 4);
  const filtersX = createFilters(filter, srcW, destW, destW / srcW, 0);
  const filtersY = createFilters(filter, srcH, destH, destH / srcH, 0);
  const tmp = new Uint16Array(destW * srcH * 4);
  refConvolveHor4(src, tmp, srcW, srcH, destW, filtersX);
  refConvolveVert4(tmp, dest, srcH, destW, destH, filtersY);
  for (let i = 3; i < dest.length; i += 4) {
    dest[i] = 0xff;
  }
  return dest;
}

/** Reference 4-channel premultiplied alpha pipeline. */
function baselineAlphaResize(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  destW: number,
  destH: number,
  filter: FilterName,
): Uint8Array {
  const dest = new Uint8Array(destW * destH * 4);
  const filtersX = createFilters(filter, srcW, destW, destW / srcW, 0);
  const filtersY = createFilters(filter, srcH, destH, destH / srcH, 0);
  const tmp = new Uint16Array(destW * srcH * 4);
  convolveHorWithPre(src, tmp, srcW, srcH, destW, filtersX);
  convolveVertWithPre(tmp, dest, srcH, destW, destH, filtersY);
  return dest;
}

function makeJpegHeader(width: number, height: number): Uint8Array {
  const out = new Uint8Array([
    0xff,
    0xd8, // SOI
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xd9, // EOI
  ]);
  return out;
}

function makePngWithChunks(
  width: number,
  height: number,
  colorType: number,
  chunks: Array<{ type: string; len: number }>,
): Uint8Array {
  const totalLen = 33 + chunks.reduce((sum, c) => sum + 12 + c.len, 0);
  const buf = new Uint8Array(totalLen);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.set([0x00, 0x00, 0x00, 0x0d], 8);
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(buf.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  buf.set([8, colorType, 0, 0, 0], 24);
  let off = 33;
  for (const chunk of chunks) {
    view.setUint32(off, chunk.len, false);
    for (let i = 0; i < 4; i++) buf[off + 4 + i] = chunk.type.charCodeAt(i);
    off += 12 + chunk.len;
  }
  return buf;
}

function makeVp8xWebpHeader(width: number, height: number, flags = 0x00): Uint8Array {
  const buf = new Uint8Array(30);
  buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  buf.set([0x16, 0x00, 0x00, 0x00], 4);
  buf.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  buf.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  buf.set([0x0a, 0x00, 0x00, 0x00], 16); // chunk size = 10
  buf[20] = flags;
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

function makeVp8lWebpHeader(width: number, height: number, alphaUsed: boolean): Uint8Array {
  const buf = new Uint8Array(30);
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  buf.set([0x16, 0x00, 0x00, 0x00], 4);
  buf.set([0x57, 0x45, 0x42, 0x50], 8);
  buf.set([0x56, 0x50, 0x38, 0x4c], 12); // VP8L
  buf[20] = 0x2f;
  const bits =
    (((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14) | (alphaUsed ? 1 << 28 : 0)) >>> 0;
  buf[21] = bits & 0xff;
  buf[22] = (bits >>> 8) & 0xff;
  buf[23] = (bits >>> 16) & 0xff;
  buf[24] = (bits >>> 24) & 0xff;
  return buf;
}

describe('image-resize-worker 3-channel opaque kernel and filter buffer reuse', () => {
  const filters: FilterName[] = ['lanczos3', 'lanczos2', 'box', 'hamming', 'mks2013'];
  const cases: Array<[number, number, number, number]> = [
    [64, 48, 23, 17], // non-integer downscale
    [120, 90, 40, 30], // 3:1 downscale
    [16, 12, 35, 27], // upscale
    [37, 29, 13, 11], // prime dimensions
  ];

  it('produces pixel-exact output on opaque RGBA images across filters and dimensions', () => {
    for (const [srcW, srcH, destW, destH] of cases) {
      const src = makeRgbaFrame(srcW, srcH, false);
      for (const filter of filters) {
        const expected = baselineOpaqueResize(src, srcW, srcH, destW, destH, filter);

        const actualHinted = resizeCore({
          src,
          width: srcW,
          height: srcH,
          toWidth: destW,
          toHeight: destH,
          filter,
          opaque: true,
        });
        const actualAuto = resizeCore({
          src,
          width: srcW,
          height: srcH,
          toWidth: destW,
          toHeight: destH,
          filter,
        });

        expect(actualHinted).toEqual(expected);
        expect(actualAuto).toEqual(expected);
        for (let i = 3; i < actualHinted.length; i += 4) {
          expect(actualHinted[i]).toBe(0xff);
        }
      }
    }
  });

  it('preserves pixel-exact premultiplied alpha output on transparent RGBA images', () => {
    for (const [srcW, srcH, destW, destH] of cases) {
      const src = makeRgbaFrame(srcW, srcH, true);
      const expected = baselineAlphaResize(src, srcW, srcH, destW, destH, 'lanczos3');
      const actual = resizeCore({
        src,
        width: srcW,
        height: srcH,
        toWidth: destW,
        toHeight: destH,
        filter: 'lanczos3',
      });

      expect(actual).toEqual(expected);
      // Confirm non-opaque alpha values are preserved
      const hasSemiTransparent = Array.from(
        { length: destW * destH },
        (_, idx) => actual[idx * 4 + 3],
      ).some((a) => a !== 0xff);
      expect(hasSemiTransparent).toBe(true);
    }
  });

  it('skips alpha scanning and alpha premultiplication when opaque: true is set', () => {
    const srcW = 32;
    const srcH = 24;
    const destW = 12;
    const destH = 9;

    const opaqueSrc = makeRgbaFrame(srcW, srcH, false);
    // Clone and zero every alpha byte to prove opaque: true ignores alpha completely
    const zeroAlphaSrc = new Uint8Array(opaqueSrc);
    for (let i = 3; i < zeroAlphaSrc.length; i += 4) {
      zeroAlphaSrc[i] = 0;
    }

    const withOpaqueHint = resizeCore({
      src: zeroAlphaSrc,
      width: srcW,
      height: srcH,
      toWidth: destW,
      toHeight: destH,
      filter: 'lanczos3',
      opaque: true,
    });
    const baseline = resizeCore({
      src: opaqueSrc,
      width: srcW,
      height: srcH,
      toWidth: destW,
      toHeight: destH,
      filter: 'lanczos3',
      opaque: true,
    });

    // RGB and forced 0xff alpha match the fully opaque reference
    expect(withOpaqueHint).toEqual(baseline);

    // Without opaque: true, hasAlpha detects zero alpha and premultiplies everything to 0
    const withoutOpaqueHint = resizeCore({
      src: zeroAlphaSrc,
      width: srcW,
      height: srcH,
      toWidth: destW,
      toHeight: destH,
      filter: 'lanczos3',
    });
    expect(withoutOpaqueHint.every((b) => b === 0)).toBe(true);
  });

  it('invokes unsharp hook on resized output with defaults while preserving 0xff alpha', () => {
    const src = makeRgbaFrame(40, 30, false);
    const mockUnsharp = vi.fn((img: Uint8Array | Uint8ClampedArray) => {
      // Simulate in-place RGB sharpening without touching alpha
      for (let i = 0; i < img.length; i += 4) {
        img[i] = Math.min(255, img[i] + 1);
      }
    });

    const plain = resizeCore(
      { src, width: 40, height: 30, toWidth: 20, toHeight: 15, opaque: true },
      mockUnsharp,
    );
    expect(mockUnsharp).not.toHaveBeenCalled();

    const sharpened = resizeCore(
      {
        src,
        width: 40,
        height: 30,
        toWidth: 20,
        toHeight: 15,
        opaque: true,
        unsharpAmount: 80,
      },
      mockUnsharp,
    );

    expect(mockUnsharp).toHaveBeenCalledTimes(1);
    expect(mockUnsharp).toHaveBeenCalledWith(sharpened, 20, 15, 80, 0.6, 0);
    expect(sharpened.length).toBe(plain.length);
    for (let i = 3; i < sharpened.length; i += 4) {
      expect(sharpened[i]).toBe(0xff);
    }
  });

  it('produces byte-exact parity between stride-aware resizeCore and packed cropRgba + resizeCore across all 5 filters', () => {
    const fullW = 80;
    const fullH = 60;
    const crops = [
      { x: 10, y: 0, w: 60, h: 60 }, // horizontal crop
      { x: 0, y: 12, w: 80, h: 36 }, // vertical crop
      { x: 13, y: 7, w: 47, h: 39 }, // 2D crop
    ];

    for (const withAlpha of [false, true]) {
      const fullSrc = makeRgbaFrame(fullW, fullH, withAlpha);
      for (const crop of crops) {
        const packed = cropRgba(fullSrc, fullW, fullH, crop);
        for (const filter of filters) {
          const expected = resizeCore({
            src: packed.data,
            width: packed.width,
            height: packed.height,
            toWidth: 25,
            toHeight: 19,
            filter,
            opaque: !withAlpha,
          });
          const actual = resizeCore({
            src: fullSrc,
            width: crop.w,
            height: crop.h,
            toWidth: 25,
            toHeight: 19,
            filter,
            opaque: !withAlpha,
            srcStrideBytes: fullW * 4,
            srcByteOffset: (crop.y * fullW + crop.x) * 4,
          });
          expect(actual).toEqual(expected);
        }
      }
    }
  });
});

describe('createResizeApp opaque hint forwarding', () => {
  const mockDecodeJpeg = vi.fn();
  const mockDecodePng = vi.fn();
  const mockDecodeWebp = vi.fn();
  const mockResize = vi.fn();
  const mockEncodeWebp = vi.fn();

  const app = createResizeApp({
    decodeJpegImage: (...args) => mockDecodeJpeg(...args),
    decodePngImage: (...args) => mockDecodePng(...args),
    decodeWebpImage: (...args) => mockDecodeWebp(...args),
    resize: (...args) => mockResize(...args),
    encodeWebpImage: (...args) => mockEncodeWebp(...args),
  });

  const TEST_ENV = { RESIZE_API_KEY: 'kernel-test-key' };

  beforeEach(() => {
    vi.clearAllMocks();
    const decoded = {
      width: 20,
      height: 20,
      data: makeRgbaFrame(20, 20, false),
    };
    mockDecodeJpeg.mockResolvedValue(decoded);
    mockDecodePng.mockResolvedValue(decoded);
    mockDecodeWebp.mockResolvedValue(decoded);
    mockResize.mockReturnValue(new Uint8Array(10 * 10 * 4));
    mockEncodeWebp.mockResolvedValue(
      new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
    );
  });

  it('passes opaque: true for JPEG, opaque PNG, and opaque WebP, and opaque: false for alpha/tRNS/animated inputs', async () => {
    const post = (query: string, body: Uint8Array) =>
      app.request(
        `http://localhost/resize${query}`,
        {
          method: 'POST',
          headers: {
            'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
            'Content-Type': 'application/octet-stream',
          },
          body,
        },
        TEST_ENV,
      );

    // JPEG -> opaque: true
    expect((await post('?w=10', makeJpegHeader(20, 20))).status).toBe(200);
    expect(mockResize).toHaveBeenLastCalledWith(expect.objectContaining({ opaque: true }));

    // Opaque RGB PNG (colorType 2 + IDAT, no tRNS) -> opaque: true
    expect(
      (await post('?w=10', makePngWithChunks(20, 20, 2, [{ type: 'IDAT', len: 4 }]))).status,
    ).toBe(200);
    expect(mockResize).toHaveBeenLastCalledWith(expect.objectContaining({ opaque: true }));

    // Opaque Grayscale PNG (colorType 0 + IDAT, no tRNS) -> opaque: true
    expect(
      (await post('?w=10', makePngWithChunks(20, 20, 0, [{ type: 'IDAT', len: 4 }]))).status,
    ).toBe(200);
    expect(mockResize).toHaveBeenLastCalledWith(expect.objectContaining({ opaque: true }));

    // RGB PNG with tRNS before IDAT -> opaque: false
    expect(
      (
        await post(
          '?w=10',
          makePngWithChunks(20, 20, 2, [
            { type: 'tRNS', len: 6 },
            { type: 'IDAT', len: 4 },
          ]),
        )
      ).status,
    ).toBe(200);
    expect(mockResize).toHaveBeenLastCalledWith(expect.objectContaining({ opaque: false }));

    // RGBA PNG (colorType 6) -> opaque: false
    expect(
      (await post('?w=10', makePngWithChunks(20, 20, 6, [{ type: 'IDAT', len: 4 }]))).status,
    ).toBe(200);
    expect(mockResize).toHaveBeenLastCalledWith(expect.objectContaining({ opaque: false }));

    // Opaque VP8X WebP (no alpha bit, no animation bit) -> opaque: true
    expect((await post('?w=10', makeVp8xWebpHeader(20, 20, 0x00))).status).toBe(200);
    expect(mockResize).toHaveBeenLastCalledWith(expect.objectContaining({ opaque: true }));

    // Alpha-flagged VP8X WebP (0x10) -> opaque: false
    expect((await post('?w=10', makeVp8xWebpHeader(20, 20, 0x10))).status).toBe(200);
    expect(mockResize).toHaveBeenLastCalledWith(expect.objectContaining({ opaque: false }));

    // Animated VP8X WebP with static-frame opt-in (page=0) -> opaque: false (conservative)
    expect((await post('?w=10&page=0', makeVp8xWebpHeader(20, 20, 0x02))).status).toBe(200);
    expect(mockResize).toHaveBeenLastCalledWith(expect.objectContaining({ opaque: false }));

    // Opaque VP8L WebP (alpha_is_used = 0) -> opaque: true
    expect((await post('?w=10', makeVp8lWebpHeader(20, 20, false))).status).toBe(200);
    expect(mockResize).toHaveBeenLastCalledWith(expect.objectContaining({ opaque: true }));

    // Alpha VP8L WebP (alpha_is_used = 1) -> opaque: false
    expect((await post('?w=10', makeVp8lWebpHeader(20, 20, true))).status).toBe(200);
    expect(mockResize).toHaveBeenLastCalledWith(expect.objectContaining({ opaque: false }));
  });
});
