import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resizeCore } from '../../workers/image-resize-worker/src/resize/core';
import { createFilters } from '../../workers/image-resize-worker/src/resize/filter_gen';
import {
  convolveHor,
  convolveVert,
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
  convolveHor(src, tmp, srcW, srcH, destW, filtersX);
  convolveVert(tmp, dest, srcH, destW, destH, filtersY);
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

function makePngHeader(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(33);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.set([0x00, 0x00, 0x00, 0x0d], 8);
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(buf.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  buf.set([8, 6, 0, 0, 0], 24);
  return buf;
}

function makeVp8xWebpHeader(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30);
  buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  buf.set([0x16, 0x00, 0x00, 0x00], 4);
  buf.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  buf.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  buf.set([0x0a, 0x00, 0x00, 0x00], 16); // chunk size = 10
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

  it('passes opaque: true for JPEG and opaque: false for PNG and WebP', async () => {
    const jpegRes = await app.request(
      'http://localhost/resize?w=10',
      {
        method: 'POST',
        headers: {
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
          'Content-Type': 'application/octet-stream',
        },
        body: makeJpegHeader(20, 20),
      },
      TEST_ENV,
    );
    expect(jpegRes.status).toBe(200);
    expect(mockResize).toHaveBeenLastCalledWith(expect.objectContaining({ opaque: true }));

    const pngRes = await app.request(
      'http://localhost/resize?w=10',
      {
        method: 'POST',
        headers: {
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
          'Content-Type': 'application/octet-stream',
        },
        body: makePngHeader(20, 20),
      },
      TEST_ENV,
    );
    expect(pngRes.status).toBe(200);
    expect(mockResize).toHaveBeenLastCalledWith(expect.objectContaining({ opaque: false }));

    const webpRes = await app.request(
      'http://localhost/resize?w=10',
      {
        method: 'POST',
        headers: {
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
          'Content-Type': 'application/octet-stream',
        },
        body: makeVp8xWebpHeader(20, 20),
      },
      TEST_ENV,
    );
    expect(webpRes.status).toBe(200);
    expect(mockResize).toHaveBeenLastCalledWith(expect.objectContaining({ opaque: false }));
  });
});
