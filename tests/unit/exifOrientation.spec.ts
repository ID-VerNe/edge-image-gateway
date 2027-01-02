import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  readJpegHeader,
  readJpegOrientation,
  applyExifOrientation,
  mapUprightCropToRaw,
  computeTarget,
} from '../../workers/image-resize-worker/src/utils';
import { ALLOWED_GRAVITIES } from '../../workers/image-resize-worker/src/types';
import { resizeCore } from '../../workers/image-resize-worker/src/resize/core';
import { createResizeApp } from '../../workers/image-resize-worker/src/app';

/** Build a synthetic JPEG APP1 EXIF segment with the given orientation and endianness. */
function makeExifApp1(orientation: number, endian: 'II' | 'MM' = 'MM'): Uint8Array {
  const le = endian === 'II';
  const buf = new Uint8Array(36);
  const dv = new DataView(buf.buffer);
  buf[0] = 0xff;
  buf[1] = 0xe1; // APP1
  dv.setUint16(2, 34, false); // segment length (big-endian in JPEG)
  buf.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4); // "Exif\0\0"
  const tiff = 10;
  buf[tiff] = le ? 0x49 : 0x4d;
  buf[tiff + 1] = le ? 0x49 : 0x4d;
  dv.setUint16(tiff + 2, 0x002a, le);
  dv.setUint32(tiff + 4, 8, le); // IFD0 offset
  dv.setUint16(tiff + 8, 1, le); // 1 entry
  dv.setUint16(tiff + 10, 0x0112, le); // Orientation tag
  dv.setUint16(tiff + 12, 3, le); // SHORT
  dv.setUint32(tiff + 14, 1, le); // count = 1
  dv.setUint16(tiff + 18, orientation, le); // value (bytes 18..19)
  dv.setUint32(tiff + 22, 0, le); // next IFD
  return buf;
}

/** Build a minimal JPEG with SOF0 dimensions and optional APP1 EXIF segment. */
function makeJpegWithExif(
  width: number,
  height: number,
  orientation?: number,
  endian: 'II' | 'MM' = 'MM',
): Uint8Array {
  const app1 = orientation !== undefined ? makeExifApp1(orientation, endian) : new Uint8Array(0);
  const sof = new Uint8Array([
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
  ]);
  const out = new Uint8Array(2 + app1.length + sof.length + 2);
  out[0] = 0xff;
  out[1] = 0xd8;
  out.set(app1, 2);
  out.set(sof, 2 + app1.length);
  out[out.length - 2] = 0xff;
  out[out.length - 1] = 0xd9;
  return out;
}

/** Create a WxH RGBA image where pixel (x, y) is uniquely tagged as [x, y, x*10+y, 255]. */
function makeTaggedImage(w: number, h: number): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      data[i] = x;
      data[i + 1] = y;
      data[i + 2] = x * 10 + y;
      data[i + 3] = 255;
    }
  }
  return data;
}

/** Out-of-place reference implementation of EXIF orientations 1–8 for verification. */
function referenceOrient(
  src: Uint8Array,
  w: number,
  h: number,
  orientation: number,
): { data: Uint8Array; width: number; height: number } {
  const swapped = orientation >= 5 && orientation <= 8;
  const outW = swapped ? h : w;
  const outH = swapped ? w : h;
  const out = new Uint8Array(outW * outH * 4);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let dx = x;
      let dy = y;
      switch (orientation) {
        case 2:
          dx = w - 1 - x;
          dy = y;
          break;
        case 3:
          dx = w - 1 - x;
          dy = h - 1 - y;
          break;
        case 4:
          dx = x;
          dy = h - 1 - y;
          break;
        case 5:
          dx = y;
          dy = x;
          break;
        case 6:
          dx = h - 1 - y;
          dy = x;
          break;
        case 7:
          dx = h - 1 - y;
          dy = w - 1 - x;
          break;
        case 8:
          dx = y;
          dy = w - 1 - x;
          break;
      }
      const si = (y * w + x) * 4;
      const di = (dy * outW + dx) * 4;
      out[di] = src[si];
      out[di + 1] = src[si + 1];
      out[di + 2] = src[si + 2];
      out[di + 3] = src[si + 3];
    }
  }
  return { data: out, width: outW, height: outH };
}

describe('readJpegOrientation', () => {
  it('parses orientations 1–8 for both little-endian (II) and big-endian (MM) TIFF headers', () => {
    for (const endian of ['II', 'MM'] as const) {
      for (let o = 1; o <= 8; o++) {
        expect(readJpegOrientation(makeJpegWithExif(100, 80, o, endian))).toBe(o);
      }
    }
  });

  it('defaults safely to 1 when EXIF is missing, non-EXIF APP1 (XMP), or malformed', () => {
    expect(readJpegOrientation(makeJpegWithExif(100, 80))).toBe(1);
    expect(readJpegOrientation(new Uint8Array([0x00, 0x01, 0x02, 0x03]))).toBe(1);
    // Out-of-range orientation value (9)
    expect(readJpegOrientation(makeJpegWithExif(100, 80, 9, 'MM'))).toBe(1);
    // Truncated APP1
    expect(readJpegOrientation(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x08, 0x45]))).toBe(1);
  });
});

describe('readJpegHeader', () => {
  it('parses both SOF dimensions and EXIF orientation in a single pass regardless of segment order', () => {
    // APP1 before SOF
    expect(readJpegHeader(makeJpegWithExif(1200, 800, 6, 'II'))).toEqual({
      dimensions: { width: 1200, height: 800 },
      orientation: 6,
    });

    // APP1 after SOF
    const app1 = makeExifApp1(8, 'MM');
    const sof = new Uint8Array([
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x90, 0x02, 0x58, 0x01, 0x01, 0x11, 0x00,
    ]); // 600x400
    const sofFirst = new Uint8Array(2 + sof.length + app1.length + 2);
    sofFirst[0] = 0xff;
    sofFirst[1] = 0xd8;
    sofFirst.set(sof, 2);
    sofFirst.set(app1, 2 + sof.length);
    sofFirst[sofFirst.length - 2] = 0xff;
    sofFirst[sofFirst.length - 1] = 0xd9;
    expect(readJpegHeader(sofFirst)).toEqual({
      dimensions: { width: 600, height: 400 },
      orientation: 8,
    });

    // Invalid SOF (0x0 dims) followed by valid APP1 keeps dimensions: null and still parses orientation
    const badSof = new Uint8Array([
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x11, 0x00,
    ]);
    const badSofThenApp1 = new Uint8Array(2 + badSof.length + app1.length + 2);
    badSofThenApp1[0] = 0xff;
    badSofThenApp1[1] = 0xd8;
    badSofThenApp1.set(badSof, 2);
    badSofThenApp1.set(app1, 2 + badSof.length);
    badSofThenApp1[badSofThenApp1.length - 2] = 0xff;
    badSofThenApp1[badSofThenApp1.length - 1] = 0xd9;
    expect(readJpegHeader(badSofThenApp1)).toEqual({
      dimensions: null,
      orientation: 8,
    });

    // Truncated stream
    expect(readJpegHeader(new Uint8Array([0xff, 0xd8, 0xff]))).toEqual({
      dimensions: null,
      orientation: 1,
    });
  });
});

describe('applyExifOrientation', () => {
  it('matches reference pixel mapping for all orientations 1–8 on rectangular and square frames', () => {
    for (const [w, h] of [
      [3, 2],
      [5, 3],
      [4, 4],
      [1, 5],
    ]) {
      for (let o = 1; o <= 8; o++) {
        const src = makeTaggedImage(w, h);
        const expected = referenceOrient(src, w, h, o);
        const actual = applyExifOrientation({ data: new Uint8Array(src), width: w, height: h }, o);

        expect(actual.width).toBe(expected.width);
        expect(actual.height).toBe(expected.height);
        expect(Array.from(actual.data)).toEqual(Array.from(expected.data));
      }
    }
  });

  it('handles unaligned Uint8Array byteOffset safely', () => {
    const raw = new Uint8Array(3 * 2 * 4 + 3);
    const view = raw.subarray(1, 1 + 3 * 2 * 4);
    view.set(makeTaggedImage(3, 2));
    const expected = referenceOrient(makeTaggedImage(3, 2), 3, 2, 6);

    const actual = applyExifOrientation({ data: view, width: 3, height: 2 }, 6);
    expect(actual.width).toBe(2);
    expect(actual.height).toBe(3);
    expect(Array.from(actual.data)).toEqual(Array.from(expected.data));
  });
});

describe('createResizeApp EXIF auto-orient integration', () => {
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

  const TEST_ENV = { RESIZE_API_KEY: 'exif-test-key' };
  const FAKE_WEBP = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ]);

  beforeEach(() => {
    vi.clearAllMocks();
    mockEncodeWebp.mockResolvedValue(FAKE_WEBP);
    mockResize.mockImplementation(
      (opts: { toWidth: number; toHeight: number }) =>
        new Uint8Array(opts.toWidth * opts.toHeight * 4),
    );
  });

  it('defers orientation=6 JPEG rotation until after raw crop/downscale while reporting upright headers', async () => {
    // Raw sensor JPEG is 12x8 with orientation=6 (90° CW -> upright 8x12 portrait)
    const rawPixels = makeTaggedImage(12, 8);
    mockDecodeJpeg.mockResolvedValueOnce({
      width: 12,
      height: 8,
      data: new Uint8Array(rawPixels),
    });

    const res = await app.request(
      'http://localhost/resize?w=4&h=4&fit=cover',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: makeJpegWithExif(12, 8, 6, 'II'),
      },
      TEST_ENV,
    );

    expect(res.status).toBe(200);
    // Swapped upright source dimensions
    expect(res.headers.get('X-Resize-Source')).toBe('8x12');
    expect(res.headers.get('X-Resize-Target')).toBe('4x4');

    // Upright crop {x:0, y:2, w:8, h:8} maps to raw sensor crop {x:2, y:0, w:8, h:8}
    expect(mockResize).toHaveBeenCalledTimes(1);
    const resizeArg = mockResize.mock.calls[0][0];
    expect(resizeArg.width).toBe(8);
    expect(resizeArg.height).toBe(8);
    expect(resizeArg.toWidth).toBe(4);
    expect(resizeArg.toHeight).toBe(4);
    expect(resizeArg.srcStrideBytes).toBe(12 * 4);
    expect(resizeArg.srcByteOffset).toBe(2 * 4);
    // Raw pixels remain un-transposed when passed to resize
    expect(Array.from(resizeArg.src)).toEqual(Array.from(rawPixels));
    // Encoded frame has final upright target dimensions
    expect(mockEncodeWebp).toHaveBeenCalledWith(
      expect.objectContaining({ width: 4, height: 4 }),
      expect.anything(),
    );
  });

  it('orients smaller source buffer BEFORE resize when enlarge=true upscales beyond raw pixels', async () => {
    // Raw 12x8 (96 px) orientation=6 -> upright 8x12, requested w=16&h=24&enlarge=1 (384 px > 96 px)
    const rawPixels = makeTaggedImage(12, 8);
    mockDecodeJpeg.mockResolvedValueOnce({
      width: 12,
      height: 8,
      data: new Uint8Array(rawPixels),
    });

    const res = await app.request(
      'http://localhost/resize?w=16&h=24&fit=cover&enlarge=1',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: makeJpegWithExif(12, 8, 6, 'II'),
      },
      TEST_ENV,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Resize-Source')).toBe('8x12');
    expect(res.headers.get('X-Resize-Target')).toBe('16x24');
    const resizeArg = mockResize.mock.calls[0][0];
    const expectedUpright = referenceOrient(rawPixels, 12, 8, 6);
    expect(resizeArg.srcStrideBytes).toBe(8 * 4);
    expect(Array.from(resizeArg.src)).toEqual(Array.from(expectedUpright.data));
  });

  it('crops raw sensor window first and orients only the cropped region on crop-only requests', async () => {
    // Raw 12x8 orientation=6 -> upright 8x12; request w=8&h=8&fit=cover&g=so -> upright crop {0,4,8,8}, no scaling
    const rawPixels = makeTaggedImage(12, 8);
    mockDecodeJpeg.mockResolvedValueOnce({
      width: 12,
      height: 8,
      data: new Uint8Array(rawPixels),
    });

    const res = await app.request(
      'http://localhost/resize?w=8&h=8&fit=cover&g=so',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: makeJpegWithExif(12, 8, 6, 'II'),
      },
      TEST_ENV,
    );

    expect(res.status).toBe(200);
    expect(mockResize).not.toHaveBeenCalled();
    const encodedImg = mockEncodeWebp.mock.calls[0][0];
    expect(encodedImg.width).toBe(8);
    expect(encodedImg.height).toBe(8);

    // Compare against orient-first then crop {x:0, y:4, w:8, h:8}
    const upright = referenceOrient(rawPixels, 12, 8, 6);
    const expected = upright.data.subarray(4 * 8 * 4, 12 * 8 * 4);
    expect(Array.from(encodedImg.data)).toEqual(Array.from(expected));
  });

  it('matches orient-before-downscale reference across all 72 combinations of 8 orientations × 9 gravities', async () => {
    const rawW = 36;
    const rawH = 24;
    // Smooth gradient so separable symmetric downscale matches within <= 1 LSB
    const rawPixels = new Uint8Array(rawW * rawH * 4);
    for (let y = 0; y < rawH; y++) {
      for (let x = 0; x < rawW; x++) {
        const i = (y * rawW + x) * 4;
        rawPixels[i] = Math.round((x / (rawW - 1)) * 240);
        rawPixels[i + 1] = Math.round((y / (rawH - 1)) * 240);
        rawPixels[i + 2] = Math.round(((x + y) / (rawW + rawH - 2)) * 240);
        rawPixels[i + 3] = 255;
      }
    }

    let capturedEncoded: { data: Uint8Array; width: number; height: number } | null = null;
    const realResizeApp = createResizeApp({
      decodeJpegImage: async () => ({
        width: rawW,
        height: rawH,
        data: new Uint8Array(rawPixels),
      }),
      decodePngImage: mockDecodePng,
      decodeWebpImage: mockDecodeWebp,
      resize: (opts) => resizeCore(opts),
      encodeWebpImage: async (img) => {
        capturedEncoded = img;
        return FAKE_WEBP;
      },
    });

    for (let orientation = 1; orientation <= 8; orientation++) {
      const uprightRef = referenceOrient(rawPixels, rawW, rawH, orientation);
      for (const gravity of ALLOWED_GRAVITIES) {
        capturedEncoded = null;
        const res = await realResizeApp.request(
          `http://localhost/resize?w=12&h=10&fit=cover&g=${gravity}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
            },
            body: makeJpegWithExif(rawW, rawH, orientation, 'MM'),
          },
          TEST_ENV,
        );
        expect(res.status).toBe(200);
        expect(capturedEncoded).not.toBeNull();

        // Compute orient-before-downscale reference output
        const target = computeTarget(uprightRef.width, uprightRef.height, 12, 10, 'cover', {
          gravity,
        });
        const expectedData = resizeCore({
          src: uprightRef.data,
          width: target.crop.w,
          height: target.crop.h,
          toWidth: target.w,
          toHeight: target.h,
          filter: 'lanczos3',
          opaque: true,
          srcStrideBytes: uprightRef.width * 4,
          srcByteOffset: (target.crop.y * uprightRef.width + target.crop.x) * 4,
        });

        expect(capturedEncoded!.width).toBe(target.w);
        expect(capturedEncoded!.height).toBe(target.h);
        let maxDiff = 0;
        for (let i = 0; i < expectedData.length; i++) {
          const d = Math.abs(capturedEncoded!.data[i] - expectedData[i]);
          if (d > maxDiff) maxDiff = d;
        }
        expect(maxDiff).toBeLessThanOrEqual(1);
      }
    }

    // Direct sanity check on mapUprightCropToRaw identity for orientation 1
    expect(mapUprightCropToRaw({ x: 2, y: 3, w: 10, h: 8 }, 20, 16, 1)).toEqual({
      x: 2,
      y: 3,
      w: 10,
      h: 8,
    });
  });

  it('accounts for EXIF orientation 5–8 dimension swap during pre-decode 422 validation', async () => {
    // Raw sensor 2000x400 with orientation=6 -> upright 400x2000 (aspect 0.2)
    // Requesting w=2000&enlarge=1 -> targetH = round(2000 / 0.2) = 10000 > MAX_DIM (8000) -> 422 before decode!
    const res = await app.request(
      'http://localhost/resize?w=2000&enlarge=1',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: makeJpegWithExif(2000, 400, 6, 'MM'),
      },
      TEST_ENV,
    );

    expect(res.status).toBe(422);
    expect(mockDecodeJpeg).not.toHaveBeenCalled();
  });
});
