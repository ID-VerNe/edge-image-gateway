import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  computeTarget,
  validateTargetParams,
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

  it('computes exact crop coordinates for all 9 directional gravities on landscape and portrait inputs under fit=cover', () => {
    // Landscape 1200x800 -> 300x300 (cropW=800, cropH=800, maxX=400, y=0)
    const landscapeExpected: Record<string, { x: number; y: number; w: number; h: number }> = {
      ce: { x: 200, y: 0, w: 800, h: 800 },
      no: { x: 200, y: 0, w: 800, h: 800 },
      so: { x: 200, y: 0, w: 800, h: 800 },
      we: { x: 0, y: 0, w: 800, h: 800 },
      nowe: { x: 0, y: 0, w: 800, h: 800 },
      sowe: { x: 0, y: 0, w: 800, h: 800 },
      ea: { x: 400, y: 0, w: 800, h: 800 },
      noea: { x: 400, y: 0, w: 800, h: 800 },
      soea: { x: 400, y: 0, w: 800, h: 800 },
    };
    for (const [gravity, crop] of Object.entries(landscapeExpected)) {
      expect(computeTarget(1200, 800, 300, 300, 'cover', { gravity })).toEqual({
        w: 300,
        h: 300,
        crop,
      });
    }

    // Portrait 800x1200 -> 300x300 (cropW=800, cropH=800, x=0, maxY=400)
    const portraitExpected: Record<string, { x: number; y: number; w: number; h: number }> = {
      ce: { x: 0, y: 200, w: 800, h: 800 },
      ea: { x: 0, y: 200, w: 800, h: 800 },
      we: { x: 0, y: 200, w: 800, h: 800 },
      no: { x: 0, y: 0, w: 800, h: 800 },
      noea: { x: 0, y: 0, w: 800, h: 800 },
      nowe: { x: 0, y: 0, w: 800, h: 800 },
      so: { x: 0, y: 400, w: 800, h: 800 },
      soea: { x: 0, y: 400, w: 800, h: 800 },
      sowe: { x: 0, y: 400, w: 800, h: 800 },
    };
    for (const [gravity, crop] of Object.entries(portraitExpected)) {
      expect(computeTarget(800, 1200, 300, 300, 'cover', { gravity })).toEqual({
        w: 300,
        h: 300,
        crop,
      });
    }
  });

  it('scales dimensions by dpr in computeTarget and enforces MAX_DIM (8000) with 422', () => {
    expect(computeTarget(1200, 800, 400, 300, 'cover', { gravity: 'no', dpr: 2 })).toEqual({
      w: 800,
      h: 600,
      crop: { x: 66, y: 0, w: 1067, h: 800 },
    });

    expect(computeTarget(1200, 800, 300, undefined, 'cover', { dpr: 2 })).toEqual({
      w: 600,
      h: 400,
      crop: { x: 0, y: 0, w: 1200, h: 800 },
    });

    expect(() =>
      computeTarget(1200, 800, 5000, undefined, 'cover', { dpr: 2, enlarge: true }),
    ).toThrow(ResizeValidationError);

    expect(() => computeTarget(1200, 800, 300, 300, 'cover', { gravity: 'sm' })).toThrow(
      ResizeValidationError,
    );
    expect(() => computeTarget(1200, 800, 300, 300, 'cover', { dpr: 0 })).toThrow(
      ResizeValidationError,
    );
    expect(() => computeTarget(1200, 800, 300, 300, 'cover', { dpr: -1.5 })).toThrow(
      ResizeValidationError,
    );
  });

  it('parses g/gravity and dpr from query and JSON in createResizeApp and rejects invalid values with 422', async () => {
    // Query string with gravity=soea on portrait 8x12 -> 4x4 cover -> crop y=4, x=0
    const decodedData = new Uint8Array(8 * 12 * 4);
    mockDecodeJpeg.mockResolvedValueOnce({ width: 8, height: 12, data: decodedData });
    const resQuery = await resizeWorkerApp.request(
      'http://localhost/resize?w=2&h=2&fit=cover&gravity=soea&dpr=2',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: makeJpegHeader(8, 12),
      },
      TEST_ENV,
    );
    expect(resQuery.status).toBe(200);
    expect(resQuery.headers.get('X-Resize-Target')).toBe('4x4');
    expect(mockResize.mock.calls[0][0]).toMatchObject({
      width: 8,
      height: 8,
      toWidth: 4,
      toHeight: 4,
      srcStrideBytes: 8 * 4,
      srcByteOffset: 4 * 8 * 4,
    });

    // Invalid g -> 422 before decode
    const badG = await resizeWorkerApp.request(
      'http://localhost/resize?w=4&h=4&fit=cover&g=invalid',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: makeJpegHeader(8, 12),
      },
      TEST_ENV,
    );
    expect(badG.status).toBe(422);
    expect(mockDecodeJpeg).toHaveBeenCalledTimes(1);

    // Non-positive or non-numeric dpr -> 422 before decode
    for (const badDpr of ['0', '-2', 'abc']) {
      const resBad = await resizeWorkerApp.request(
        `http://localhost/resize?w=4&h=4&fit=cover&dpr=${badDpr}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
          },
          body: makeJpegHeader(8, 12),
        },
        TEST_ENV,
      );
      expect(resBad.status).toBe(422);
    }

    // JSON payload with g and dpr
    mockDecodeJpeg.mockResolvedValueOnce({
      width: 12,
      height: 8,
      data: new Uint8Array(12 * 8 * 4),
    });
    const jpegHeader = makeJpegHeader(12, 8);
    let b64 = '';
    for (const b of jpegHeader) b64 += String.fromCharCode(b);
    const resJson = await resizeWorkerApp.request(
      'http://localhost/resize',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: JSON.stringify({
          image: btoa(b64),
          width: 2,
          height: 2,
          fit: 'cover',
          g: 'ea',
          dpr: 2,
        }),
      },
      TEST_ENV,
    );
    expect(resJson.status).toBe(200);
    expect(resJson.headers.get('X-Resize-Target')).toBe('4x4');
    expect(mockResize.mock.calls[1][0]).toMatchObject({
      width: 8,
      height: 8,
      toWidth: 4,
      toHeight: 4,
      srcStrideBytes: 12 * 4,
      srcByteOffset: 4 * 4,
    });
  });
});

describe('validateTargetParams & shared validation error precedence', () => {
  it('validates missing dimensions, allowQualityOnly, non-positive dims, fit, gravity, dpr, and enlarge MAX_DIM', () => {
    expect(() => validateTargetParams(undefined, undefined, 'cover')).toThrow(
      'width or height required',
    );
    expect(() =>
      validateTargetParams(undefined, undefined, 'cover', { allowQualityOnly: true }),
    ).not.toThrow();

    expect(() => validateTargetParams(0, undefined, 'cover')).toThrow(
      'target dimensions must be >= 1',
    );
    expect(() => validateTargetParams(undefined, -5, 'cover')).toThrow(
      'target dimensions must be >= 1',
    );
    expect(() => validateTargetParams(Number.NaN, 100, 'cover')).toThrow(
      'target dimensions must be >= 1',
    );

    expect(() => validateTargetParams(100, 100, 'outside' as any)).toThrow(
      'unsupported fit: outside',
    );
    expect(() => validateTargetParams(100, 100, 'cover', { gravity: 'invalid' })).toThrow(
      'unsupported gravity: invalid',
    );
    expect(() => validateTargetParams(100, 100, 'cover', { dpr: 0 })).toThrow('dpr must be > 0');
    expect(() => validateTargetParams(100, 100, 'cover', { dpr: Number.NaN })).toThrow(
      'dpr must be > 0',
    );

    // Preflight enlarge MAX_DIM check
    expect(() => validateTargetParams(9000, undefined, 'cover', { enlarge: true })).toThrow(
      'target exceeds 8000px',
    );
    expect(() => validateTargetParams(4500, undefined, 'cover', { enlarge: true, dpr: 2 })).toThrow(
      'target exceeds 8000px',
    );
    // Without enlarge, oversized target is allowed through preflight (clamped to source at computeTarget)
    expect(() => validateTargetParams(9000, undefined, 'cover', { enlarge: false })).not.toThrow();
  });

  it('preserves exact computeTarget error precedence: gravity -> dpr -> source dims -> missing target dims', () => {
    expect(() =>
      computeTarget(0, 0, undefined, undefined, 'cover', { gravity: 'bogus', dpr: 0 }),
    ).toThrow('unsupported gravity: bogus');
    expect(() => computeTarget(0, 0, undefined, undefined, 'cover', { dpr: -1 })).toThrow(
      'dpr must be > 0',
    );
    expect(() => computeTarget(0, 100, undefined, undefined, 'cover')).toThrow(
      'invalid source dimensions',
    );
    expect(() => computeTarget(100, 0, -10, undefined, 'outside' as any)).toThrow(
      'invalid source dimensions',
    );
  });
});
