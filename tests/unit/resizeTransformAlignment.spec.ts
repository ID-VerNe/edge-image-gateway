import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  computeTarget,
  cropRgba,
  ResizeValidationError,
} from '../../workers/image-resize-worker/src/utils';
import { createResizeApp } from '../../workers/image-resize-worker/src/app';

const mockDecodeJpeg = vi.fn();
const mockDecodePng = vi.fn();
const mockDecodeWebp = vi.fn();
const mockResize = vi.fn();
const mockEncodeWebp = vi.fn();

const resizeWorkerApp = createResizeApp({
  decodeJpegImage: (...args) => mockDecodeJpeg(...args),
  decodePngImage: (...args) => mockDecodePng(...args),
  decodeWebpImage: (...args) => mockDecodeWebp(...args),
  resize: (...args) => mockResize(...args),
  encodeWebpImage: (...args) => mockEncodeWebp(...args),
});

/** Minimal valid baseline JPEG header (SOI + SOF0 + EOI) for app pipeline tests. */
function makeJpegHeader(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff,
    0xd8,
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
    0xd9,
  ]);
}

describe('computeTarget: fit=cover center crop, default no-upscaling, enlarge, quality-only', () => {
  it('center-crops landscape 1200x800 to exact 300x300 under fit=cover', () => {
    expect(computeTarget(1200, 800, 300, 300, 'cover')).toEqual({
      w: 300,
      h: 300,
      crop: { x: 200, y: 0, w: 800, h: 800 },
    });
  });

  it('center-crops portrait 800x1200 to exact 300x300 under fit=cover', () => {
    expect(computeTarget(800, 1200, 300, 300, 'cover')).toEqual({
      w: 300,
      h: 300,
      crop: { x: 0, y: 200, w: 800, h: 800 },
    });
  });

  it('scales target box down proportionally for fit=cover when source is smaller and enlarge=false', () => {
    // 400x200 requested as 600x600 (1:1) -> capped to 200x200, centered crop (100,0,200,200)
    expect(computeTarget(400, 200, 600, 600, 'cover')).toEqual({
      w: 200,
      h: 200,
      crop: { x: 100, y: 0, w: 200, h: 200 },
    });

    // 800x600 requested as 1000x500 (2:1) -> capped to 800x400, centered vertical crop (0,100,800,400)
    expect(computeTarget(800, 600, 1000, 500, 'cover')).toEqual({
      w: 800,
      h: 400,
      crop: { x: 0, y: 100, w: 800, h: 400 },
    });
  });

  it('allows upscaling under fit=cover when enlarge=true', () => {
    expect(computeTarget(400, 200, 600, 600, 'cover', { enlarge: true })).toEqual({
      w: 600,
      h: 600,
      crop: { x: 100, y: 0, w: 200, h: 200 },
    });
  });

  it('keeps single-dimension requests aspect-preserving without cropping or upscaling by default', () => {
    expect(computeTarget(1200, 800, 300, undefined, 'cover')).toEqual({
      w: 300,
      h: 200,
      crop: { x: 0, y: 0, w: 1200, h: 800 },
    });
    expect(computeTarget(1200, 800, undefined, 400, 'cover')).toEqual({
      w: 600,
      h: 400,
      crop: { x: 0, y: 0, w: 1200, h: 800 },
    });
    // No upscaling by default
    expect(computeTarget(400, 200, 800, undefined, 'cover')).toEqual({
      w: 400,
      h: 200,
      crop: { x: 0, y: 0, w: 400, h: 200 },
    });
    // Upscaling enabled when enlarge=true
    expect(computeTarget(400, 200, 800, undefined, 'cover', { enlarge: true })).toEqual({
      w: 800,
      h: 400,
      crop: { x: 0, y: 0, w: 400, h: 200 },
    });
  });

  it('prevents upscaling by default for contain, inside, and fill, and allows with enlarge=true', () => {
    expect(computeTarget(400, 200, 800, 800, 'contain')).toEqual({
      w: 400,
      h: 200,
      crop: { x: 0, y: 0, w: 400, h: 200 },
    });
    expect(computeTarget(400, 200, 800, 800, 'inside')).toEqual({
      w: 400,
      h: 200,
      crop: { x: 0, y: 0, w: 400, h: 200 },
    });
    expect(computeTarget(400, 200, 800, 150, 'fill')).toEqual({
      w: 400,
      h: 150,
      crop: { x: 0, y: 0, w: 400, h: 200 },
    });

    expect(computeTarget(400, 200, 800, 800, 'contain', { enlarge: true })).toEqual({
      w: 800,
      h: 400,
      crop: { x: 0, y: 0, w: 400, h: 200 },
    });
    expect(computeTarget(400, 200, 800, 150, 'fill', { enlarge: true })).toEqual({
      w: 800,
      h: 150,
      crop: { x: 0, y: 0, w: 400, h: 200 },
    });
  });

  it('supports quality-only pass-through dims when allowQualityOnly=true and rejects otherwise', () => {
    expect(
      computeTarget(1200, 800, undefined, undefined, 'cover', {
        allowQualityOnly: true,
      }),
    ).toEqual({
      w: 1200,
      h: 800,
      crop: { x: 0, y: 0, w: 1200, h: 800 },
    });

    expect(() => computeTarget(1200, 800, undefined, undefined, 'cover')).toThrow(
      ResizeValidationError,
    );
    expect(() =>
      computeTarget(1200, 800, 0, undefined, 'cover', {
        allowQualityOnly: true,
      }),
    ).toThrow(ResizeValidationError);
  });
});

describe('cropRgba', () => {
  it('returns source buffer zero-copy when crop equals full frame', () => {
    const src = new Uint8Array(4 * 4 * 4);
    const result = cropRgba(src, 4, 4, { x: 0, y: 0, w: 4, h: 4 });
    expect(result.data).toBe(src);
    expect(result.width).toBe(4);
    expect(result.height).toBe(4);
  });

  it('extracts exact centered RGBA pixels for sub-region crop', () => {
    // 4x2 image where each pixel is [x, y, 100, 255]
    const src = new Uint8Array(4 * 2 * 4);
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 4; x++) {
        const i = (y * 4 + x) * 4;
        src[i] = x;
        src[i + 1] = y;
        src[i + 2] = 100;
        src[i + 3] = 255;
      }
    }
    const cropped = cropRgba(src, 4, 2, { x: 1, y: 0, w: 2, h: 2 });
    expect(cropped.width).toBe(2);
    expect(cropped.height).toBe(2);
    expect(Array.from(cropped.data)).toEqual([
      1, 0, 100, 255, 2, 0, 100, 255, 1, 1, 100, 255, 2, 1, 100, 255,
    ]);
  });

  it('returns a zero-copy subarray view for contiguous vertical-only crops', () => {
    const src = new Uint8Array(3 * 4 * 4);
    for (let i = 0; i < src.length; i++) src[i] = i & 0xff;

    const cropped = cropRgba(src, 3, 4, { x: 0, y: 1, w: 3, h: 2 });
    expect(cropped.width).toBe(3);
    expect(cropped.height).toBe(2);
    expect(cropped.data.buffer).toBe(src.buffer);
    expect(cropped.data.byteOffset).toBe(3 * 4);
    expect(cropped.data.byteLength).toBe(3 * 2 * 4);
  });
});

describe('createResizeApp pipeline: crop-before-resize, no-upscale skip, quality-only', () => {
  const TEST_ENV = { RESIZE_API_KEY: 'test-secret-key' };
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

  it('allows quality-only ?q=80 without calling resize() and encodes at quality 80', async () => {
    const srcData = new Uint8Array(4 * 2 * 4);
    mockDecodeJpeg.mockResolvedValueOnce({
      width: 4,
      height: 2,
      data: srcData,
    });

    const res = await resizeWorkerApp.request(
      'http://localhost/resize?q=80',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: makeJpegHeader(4, 2),
      },
      TEST_ENV,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Resize-Target')).toBe('4x2');
    expect(mockResize).not.toHaveBeenCalled();
    expect(mockEncodeWebp).toHaveBeenCalledWith(
      { data: srcData, width: 4, height: 2 },
      { quality: 80, lossless: false },
    );
  });

  it('rejects requests with none of w, h, q, or lossless with HTTP 422 before decode', async () => {
    const res = await resizeWorkerApp.request(
      'http://localhost/resize?lossless=0',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: makeJpegHeader(4, 2),
      },
      TEST_ENV,
    );

    expect(res.status).toBe(422);
    expect(mockDecodeJpeg).not.toHaveBeenCalled();
    expect(mockResize).not.toHaveBeenCalled();
    expect(mockEncodeWebp).not.toHaveBeenCalled();
  });

  it('passes decoded.data with crop stride and offset directly to resize() for dual-dimension fit=cover without copying', async () => {
    // 12x8 source -> 3x3 cover -> centered 8x8 crop (x=2, y=0) -> resize 8x8 to 3x3
    const decodedData = new Uint8Array(12 * 8 * 4);
    mockDecodeJpeg.mockResolvedValueOnce({
      width: 12,
      height: 8,
      data: decodedData,
    });

    const res = await resizeWorkerApp.request(
      'http://localhost/resize?w=3&h=3&fit=cover',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: makeJpegHeader(12, 8),
      },
      TEST_ENV,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Resize-Target')).toBe('3x3');
    expect(mockResize).toHaveBeenCalledTimes(1);
    const resizeArg = mockResize.mock.calls[0][0];
    expect(resizeArg.src).toBe(decodedData);
    expect(resizeArg.width).toBe(8);
    expect(resizeArg.height).toBe(8);
    expect(resizeArg.srcStrideBytes).toBe(12 * 4);
    expect(resizeArg.srcByteOffset).toBe(2 * 4);
    expect(resizeArg.toWidth).toBe(3);
    expect(resizeArg.toHeight).toBe(3);
  });

  it('skips resize() and packs horizontal crop before encodeWebpImage when crop already matches capped target dims', async () => {
    // 4x2 source requested as 6x6 cover without enlarge -> capped 2x2, crop (1,0,2,2) -> no resize()
    const srcData = new Uint8Array(4 * 2 * 4);
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 4; x++) {
        const i = (y * 4 + x) * 4;
        srcData[i] = x;
        srcData[i + 1] = y;
        srcData[i + 2] = 50;
        srcData[i + 3] = 255;
      }
    }
    mockDecodeJpeg.mockResolvedValueOnce({
      width: 4,
      height: 2,
      data: srcData,
    });

    const res = await resizeWorkerApp.request(
      'http://localhost/resize?w=6&h=6&fit=cover',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: makeJpegHeader(4, 2),
      },
      TEST_ENV,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Resize-Target')).toBe('2x2');
    expect(mockResize).not.toHaveBeenCalled();
    expect(mockEncodeWebp).toHaveBeenCalledTimes(1);
    const encodedImg = mockEncodeWebp.mock.calls[0][0];
    expect(encodedImg.width).toBe(2);
    expect(encodedImg.height).toBe(2);
    expect(encodedImg.data.byteLength).toBe(2 * 2 * 4);
    expect(Array.from(encodedImg.data)).toEqual([
      1, 0, 50, 255, 2, 0, 50, 255, 1, 1, 50, 255, 2, 1, 50, 255,
    ]);
  });

  it('parses enlarge=1 (and JSON enlarge:true) to allow upscaling', async () => {
    mockDecodeJpeg.mockResolvedValueOnce({
      width: 4,
      height: 2,
      data: new Uint8Array(4 * 2 * 4),
    });

    const res = await resizeWorkerApp.request(
      'http://localhost/resize?w=6&h=6&fit=cover&enlarge=1',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: makeJpegHeader(4, 2),
      },
      TEST_ENV,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Resize-Target')).toBe('6x6');
    expect(mockResize).toHaveBeenCalledTimes(1);
    expect(mockResize.mock.calls[0][0]).toMatchObject({
      width: 2,
      height: 2,
      toWidth: 6,
      toHeight: 6,
    });
  });
});
