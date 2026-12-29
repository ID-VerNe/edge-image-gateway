import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  readPngDimensions,
  readJpegDimensions,
  timingSafeEqual,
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

/** Build a synthetic 24-byte PNG signature + IHDR header with given dimensions. */
function makePngHeader(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(33);
  // PNG signature
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR length = 13
  buf.set([0x00, 0x00, 0x00, 0x0d], 8);
  // Chunk type 'IHDR'
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(buf.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  // bit depth, color type, compression, filter, interlace
  buf.set([8, 2, 0, 0, 0], 24);
  return buf;
}

/** Build a synthetic JPEG with optional prefix segments and specified SOF marker. */
function makeJpegHeader(
  width: number,
  height: number,
  options?: {
    sofMarker?: number;
    prefixSegments?: Uint8Array[];
    fillBytes?: number;
  },
): Uint8Array {
  const sofMarker = options?.sofMarker ?? 0xc0; // SOF0 baseline
  const prefix = options?.prefixSegments ?? [];
  const fillBytes = options?.fillBytes ?? 0;

  // SOF segment: FF <marker> <len=11> <precision=8> <height:2> <width:2> <nf=1> <c=1,hv=11,qt=0>
  const sof = new Uint8Array(2 + fillBytes + 11);
  let o = 0;
  for (let i = 0; i < fillBytes; i++) sof[o++] = 0xff;
  sof[o++] = 0xff;
  sof[o++] = sofMarker;
  sof[o++] = 0x00;
  sof[o++] = 0x0b; // length = 11
  sof[o++] = 0x08; // precision
  sof[o++] = (height >> 8) & 0xff;
  sof[o++] = height & 0xff;
  sof[o++] = (width >> 8) & 0xff;
  sof[o++] = width & 0xff;
  sof[o++] = 0x01; // 1 component
  sof[o++] = 0x01;
  sof[o++] = 0x11;
  sof[o++] = 0x00;

  // EOI
  const eoi = new Uint8Array([0xff, 0xd9]);

  const totalLen = 2 + prefix.reduce((s, p) => s + p.length, 0) + sof.length + eoi.length;
  const out = new Uint8Array(totalLen);
  out[0] = 0xff;
  out[1] = 0xd8; // SOI
  let pos = 2;
  for (const seg of prefix) {
    out.set(seg, pos);
    pos += seg.length;
  }
  out.set(sof, pos);
  pos += sof.length;
  out.set(eoi, pos);
  return out;
}

function makeSegment(marker: number, payloadLen: number): Uint8Array {
  const segLen = payloadLen + 2;
  const seg = new Uint8Array(2 + segLen);
  seg[0] = 0xff;
  seg[1] = marker;
  seg[2] = (segLen >> 8) & 0xff;
  seg[3] = segLen & 0xff;
  return seg;
}

describe('timingSafeEqual', () => {
  it('returns true for identical strings and false for mismatched or different-length strings', () => {
    expect(timingSafeEqual('secret-key-123', 'secret-key-123')).toBe(true);
    expect(timingSafeEqual('', '')).toBe(true);
    expect(timingSafeEqual('secret-key-123', 'secret-key-124')).toBe(false);
    expect(timingSafeEqual('short', 'longer-key')).toBe(false);
    expect(timingSafeEqual('密钥-abc', '密钥-abc')).toBe(true);
    expect(timingSafeEqual('密钥-abc', '密钥-abd')).toBe(false);
  });
});

describe('readPngDimensions', () => {
  it('parses valid PNG IHDR dimensions', () => {
    expect(readPngDimensions(makePngHeader(1920, 1080))).toEqual({
      width: 1920,
      height: 1080,
    });
    expect(readPngDimensions(makePngHeader(9000, 5000))).toEqual({
      width: 9000,
      height: 5000,
    });
  });

  it('returns null for truncated, invalid signature, wrong chunk, or zero dimensions', () => {
    expect(readPngDimensions(makePngHeader(100, 100).subarray(0, 23))).toBeNull();
    expect(readPngDimensions(new Uint8Array(24))).toBeNull();

    const wrongChunk = makePngHeader(100, 100);
    wrongChunk[12] = 0x58; // 'XHDR'
    expect(readPngDimensions(wrongChunk)).toBeNull();

    const wrongLen = makePngHeader(100, 100);
    wrongLen[11] = 12;
    expect(readPngDimensions(wrongLen)).toBeNull();

    expect(readPngDimensions(makePngHeader(0, 100))).toBeNull();
    expect(readPngDimensions(makePngHeader(100, 0))).toBeNull();
  });
});

describe('readJpegDimensions', () => {
  it('parses baseline (SOF0) JPEG dimensions', () => {
    expect(readJpegDimensions(makeJpegHeader(4000, 3000))).toEqual({
      width: 4000,
      height: 3000,
    });
  });

  it('parses progressive (SOF2) JPEG dimensions', () => {
    expect(readJpegDimensions(makeJpegHeader(9000, 5000, { sofMarker: 0xc2 }))).toEqual({
      width: 9000,
      height: 5000,
    });
  });

  it('parses EXIF-prefixed JPEG and skips APP1, DQT, DHT, DAC, JPG markers and 0xFF fill bytes', () => {
    const app1Exif = makeSegment(0xe1, 32); // APP1 EXIF
    const dqt = makeSegment(0xdb, 16); // DQT
    const dht = makeSegment(0xc4, 20); // DHT (must not be treated as SOF)
    const dac = makeSegment(0xcc, 8); // DAC (must not be treated as SOF)
    const jpg = makeSegment(0xc8, 8); // JPG (must not be treated as SOF)
    const jpeg = makeJpegHeader(6000, 4000, {
      prefixSegments: [app1Exif, dqt, dht, dac, jpg],
      fillBytes: 3,
    });
    expect(readJpegDimensions(jpeg)).toEqual({ width: 6000, height: 4000 });
  });

  it('returns null on SOS before SOF, truncated segments, or invalid data', () => {
    // SOS before SOF
    const sosBeforeSof = new Uint8Array([
      0xff,
      0xd8, // SOI
      0xff,
      0xda, // SOS
      0x00,
      0x08,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0xff,
      0xc0,
      0x00,
      0x0b,
      0x08,
      0x01,
      0x00,
      0x01,
      0x00,
      0x01,
      0x01,
      0x11,
      0x00,
    ]);
    expect(readJpegDimensions(sosBeforeSof)).toBeNull();

    // Truncated header
    expect(readJpegDimensions(new Uint8Array([0xff, 0xd8, 0xff]))).toBeNull();
    expect(
      readJpegDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08])),
    ).toBeNull();

    // Non-JPEG
    expect(readJpegDimensions(new Uint8Array([0x00, 0x01, 0x02, 0x03]))).toBeNull();

    // Zero dimensions
    expect(readJpegDimensions(makeJpegHeader(0, 100))).toBeNull();
  });
});

describe('image-resize-worker header preflight', () => {
  const TEST_ENV = { RESIZE_API_KEY: 'test-secret-key' };

  beforeEach(() => {
    vi.clearAllMocks();
    mockEncodeWebp.mockResolvedValue(
      new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
    );
  });

  it('rejects oversized 9000x5000 PNG with HTTP 413 without calling decodePngImage', async () => {
    const oversizedPng = makePngHeader(9000, 5000);
    const res = await resizeWorkerApp.request(
      'http://localhost/resize?w=300',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: oversizedPng,
      },
      TEST_ENV,
    );

    expect(res.status).toBe(413);
    expect(mockDecodePng).not.toHaveBeenCalled();
  });

  it('rejects oversized 6000x5000 (30MP > 24MP) PNG with HTTP 413 without calling decodePngImage', async () => {
    const oversizedPng = makePngHeader(6000, 5000);
    const res = await resizeWorkerApp.request(
      'http://localhost/resize?w=300',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: oversizedPng,
      },
      TEST_ENV,
    );

    expect(res.status).toBe(413);
    expect(mockDecodePng).not.toHaveBeenCalled();
  });

  it('rejects oversized 9000x5000 JPEG with HTTP 413 without calling decodeJpegImage', async () => {
    const oversizedJpeg = makeJpegHeader(9000, 5000);
    const res = await resizeWorkerApp.request(
      'http://localhost/resize?w=300',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: oversizedJpeg,
      },
      TEST_ENV,
    );

    expect(res.status).toBe(413);
    expect(mockDecodeJpeg).not.toHaveBeenCalled();
  });

  it('rejects oversized 5000x5000 (25MP) progressive JPEG with HTTP 413 without calling decodeJpegImage', async () => {
    const oversizedProgJpeg = makeJpegHeader(5000, 5000, { sofMarker: 0xc2 });
    const res = await resizeWorkerApp.request(
      'http://localhost/resize?w=300',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: oversizedProgJpeg,
      },
      TEST_ENV,
    );

    expect(res.status).toBe(413);
    expect(mockDecodeJpeg).not.toHaveBeenCalled();
  });

  it('falls back to decoder error handling (HTTP 422) on malformed JPEG/PNG headers', async () => {
    mockDecodeJpeg.mockRejectedValueOnce(new ResizeValidationError('jpeg decode failed', 422));
    const corruptJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x01, 0x02]);
    const resJpeg = await resizeWorkerApp.request(
      'http://localhost/resize?w=100',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: corruptJpeg,
      },
      TEST_ENV,
    );
    expect(resJpeg.status).toBe(422);
    expect(mockDecodeJpeg).toHaveBeenCalledTimes(1);

    mockDecodePng.mockRejectedValueOnce(new ResizeValidationError('png decode failed', 422));
    const corruptPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const resPng = await resizeWorkerApp.request(
      'http://localhost/resize?w=100',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: corruptPng,
      },
      TEST_ENV,
    );
    expect(resPng.status).toBe(422);
    expect(mockDecodePng).toHaveBeenCalledTimes(1);
  });

  it('returns HTTP 415 for unsupported formats without calling decoders', async () => {
    const res = await resizeWorkerApp.request(
      'http://localhost/resize?w=100',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]), // GIF89a
      },
      TEST_ENV,
    );
    expect(res.status).toBe(415);
    expect(mockDecodeJpeg).not.toHaveBeenCalled();
    expect(mockDecodePng).not.toHaveBeenCalled();
  });

  it('decodes and encodes valid within-bounds JPEG and returns HTTP 200', async () => {
    mockDecodeJpeg.mockResolvedValueOnce({
      width: 2,
      height: 2,
      data: new Uint8Array(2 * 2 * 4),
    });
    const validJpeg = makeJpegHeader(2, 2);
    const res = await resizeWorkerApp.request(
      'http://localhost/resize?w=2',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: validJpeg,
      },
      TEST_ENV,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
    expect(mockDecodeJpeg).toHaveBeenCalledTimes(1);
  });
});
