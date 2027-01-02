import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  readPngHeader,
  readPngDimensions,
  readJpegDimensions,
  readWebpHeader,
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

describe('readPngHeader & readWebpHeader opacity detection', () => {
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

  it('detects opaque PNGs for colorType 0/2 without tRNS and conservatively marks alpha/tRNS/truncated PNGs non-opaque', () => {
    expect(readPngHeader(makePngWithChunks(100, 80, 0, [{ type: 'IDAT', len: 4 }]))).toEqual({
      width: 100,
      height: 80,
      colorType: 0,
      opaque: true,
    });
    expect(
      readPngHeader(
        makePngWithChunks(100, 80, 2, [
          { type: 'gAMA', len: 4 },
          { type: 'IDAT', len: 8 },
        ]),
      ),
    ).toEqual({
      width: 100,
      height: 80,
      colorType: 2,
      opaque: true,
    });
    // colorType 2 with tRNS -> opaque: false
    expect(
      readPngHeader(
        makePngWithChunks(100, 80, 2, [
          { type: 'tRNS', len: 6 },
          { type: 'IDAT', len: 4 },
        ]),
      )?.opaque,
    ).toBe(false);
    // colorTypes 3 (palette), 4 (gray+alpha), 6 (RGBA) -> opaque: false
    for (const ct of [3, 4, 6]) {
      expect(
        readPngHeader(makePngWithChunks(100, 80, ct, [{ type: 'IDAT', len: 4 }]))?.opaque,
      ).toBe(false);
    }
    // Truncated before IDAT -> opaque: false
    expect(readPngHeader(makePngHeader(100, 80))?.opaque).toBe(false);
    // Truncated IDAT payload -> opaque: false
    const truncIdat = makePngWithChunks(100, 80, 2, [{ type: 'IDAT', len: 20 }]).subarray(0, 45);
    expect(readPngHeader(truncIdat)?.opaque).toBe(false);
  });

  it('detects WebP opacity across VP8, VP8X (alpha & animation flags), and VP8L (alpha_is_used bit 28)', () => {
    // VP8 lossy -> opaque: true
    const vp8 = new Uint8Array(30);
    vp8.set([0x52, 0x49, 0x46, 0x46, 0x16, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], 0);
    vp8.set([0x56, 0x50, 0x38, 0x20], 12);
    vp8.set([0x30, 0x6b, 0x0e, 0x9d, 0x01, 0x2a, 100, 0, 80, 0], 20);
    expect(readWebpHeader(vp8)).toEqual({ width: 100, height: 80, animated: false, opaque: true });

    // VP8X flags=0x00 -> opaque: true; 0x10 (alpha) -> false; 0x02 (animated) -> false
    const mkVp8x = (flags: number) => {
      const b = new Uint8Array(30);
      b.set([0x52, 0x49, 0x46, 0x46, 0x16, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], 0);
      b.set([0x56, 0x50, 0x38, 0x58, 0x0a, 0, 0, 0], 12);
      b[20] = flags;
      b[24] = 99;
      b[27] = 79;
      return b;
    };
    expect(readWebpHeader(mkVp8x(0x00))).toEqual({
      width: 100,
      height: 80,
      animated: false,
      opaque: true,
    });
    expect(readWebpHeader(mkVp8x(0x10))).toEqual({
      width: 100,
      height: 80,
      animated: false,
      opaque: false,
    });
    expect(readWebpHeader(mkVp8x(0x02))).toEqual({
      width: 100,
      height: 80,
      animated: true,
      opaque: false,
    });

    // VP8L alpha_is_used bit 28
    const mkVp8l = (alphaUsed: boolean) => {
      const b = new Uint8Array(30);
      b.set([0x52, 0x49, 0x46, 0x46, 0x16, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], 0);
      b.set([0x56, 0x50, 0x38, 0x4c], 12);
      b[20] = 0x2f;
      const bits = (99 | (79 << 14) | (alphaUsed ? 1 << 28 : 0)) >>> 0;
      b[21] = bits & 0xff;
      b[22] = (bits >>> 8) & 0xff;
      b[23] = (bits >>> 16) & 0xff;
      b[24] = (bits >>> 24) & 0xff;
      return b;
    };
    expect(readWebpHeader(mkVp8l(false))).toEqual({
      width: 100,
      height: 80,
      animated: false,
      opaque: true,
    });
    expect(readWebpHeader(mkVp8l(true))).toEqual({
      width: 100,
      height: 80,
      animated: false,
      opaque: false,
    });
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

  function makeVp8xWebp(width: number, height: number, flags = 0): Uint8Array {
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

  function makeVp8Webp(width: number, height: number): Uint8Array {
    const buf = new Uint8Array(30);
    buf.set([0x52, 0x49, 0x46, 0x46], 0);
    buf.set([0x16, 0x00, 0x00, 0x00], 4);
    buf.set([0x57, 0x45, 0x42, 0x50], 8);
    buf.set([0x56, 0x50, 0x38, 0x20], 12); // "VP8 "
    buf.set([0x0a, 0x00, 0x00, 0x00], 16);
    buf.set([0x9d, 0x01, 0x2a], 23);
    buf[26] = width & 0xff;
    buf[27] = (width >> 8) & 0x3f;
    buf[28] = height & 0xff;
    buf[29] = (height >> 8) & 0x3f;
    return buf;
  }

  function makeVp8lWebp(width: number, height: number): Uint8Array {
    const buf = new Uint8Array(30);
    buf.set([0x52, 0x49, 0x46, 0x46], 0);
    buf.set([0x16, 0x00, 0x00, 0x00], 4);
    buf.set([0x57, 0x45, 0x42, 0x50], 8);
    buf.set([0x56, 0x50, 0x38, 0x4c], 12); // "VP8L"
    buf.set([0x0a, 0x00, 0x00, 0x00], 16);
    buf[20] = 0x2f;
    const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
    buf[21] = bits & 0xff;
    buf[22] = (bits >>> 8) & 0xff;
    buf[23] = (bits >>> 16) & 0xff;
    buf[24] = (bits >>> 24) & 0xff;
    return buf;
  }

  it('readWebpHeader detects width, height, and animated flag across VP8, VP8L, static VP8X, and animated VP8X', () => {
    expect(readWebpHeader(makeVp8Webp(800, 600))).toEqual({
      width: 800,
      height: 600,
      animated: false,
      opaque: true,
    });
    expect(readWebpHeader(makeVp8lWebp(640, 480))).toEqual({
      width: 640,
      height: 480,
      animated: false,
      opaque: true,
    });
    expect(readWebpHeader(makeVp8xWebp(800, 600, 0x10))).toEqual({
      width: 800,
      height: 600,
      animated: false,
      opaque: false,
    });
    expect(readWebpHeader(makeVp8xWebp(800, 600, 0x02))).toEqual({
      width: 800,
      height: 600,
      animated: true,
      opaque: false,
    });
  });

  it('rejects invalid 422 parameters before WASM decode across JPEG, PNG, and WebP (0 decoder calls)', async () => {
    const payloads = [makeJpegHeader(800, 600), makePngHeader(800, 600), makeVp8Webp(800, 600)];
    const invalidQueries = ['?lossless=0', '?w=0', '?w=100&fit=bogus', '?w=9000&enlarge=1'];

    for (const payload of payloads) {
      for (const query of invalidQueries) {
        const res = await resizeWorkerApp.request(
          `http://localhost/resize${query}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
            },
            body: payload,
          },
          TEST_ENV,
        );
        expect(res.status).toBe(422);
      }
    }
    expect(mockDecodeJpeg).not.toHaveBeenCalled();
    expect(mockDecodePng).not.toHaveBeenCalled();
    expect(mockDecodeWebp).not.toHaveBeenCalled();
  });

  it('preserves 413 precedence over 422 when oversized header also has invalid params', async () => {
    const res = await resizeWorkerApp.request(
      'http://localhost/resize?w=0',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: makeJpegHeader(9000, 5000),
      },
      TEST_ENV,
    );
    expect(res.status).toBe(413);
    expect(mockDecodeJpeg).not.toHaveBeenCalled();
  });

  it('passes through no-op static WebP bytes with HTTP 200 and zero decode/resize/encode calls', async () => {
    const staticWebp = makeVp8Webp(800, 600);
    for (const query of ['?w=1200', '?w=800&h=600&fit=contain', '?w=800&h=600']) {
      const res = await resizeWorkerApp.request(
        `http://localhost/resize${query}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
          },
          body: staticWebp,
        },
        TEST_ENV,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('image/webp');
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('X-Resize-Filter')).toBe('passthrough');
      expect(res.headers.get('X-Resize-Source')).toBe('800x600');
      expect(res.headers.get('X-Resize-Target')).toBe('800x600');
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(staticWebp);
    }

    expect(mockDecodeWebp).not.toHaveBeenCalled();
    expect(mockResize).not.toHaveBeenCalled();
    expect(mockEncodeWebp).not.toHaveBeenCalled();
  });

  it('passes through animated WebP by default with X-Resize-Skipped: animated-webp, and decodes frame 1 when page=0 or frame=1', async () => {
    mockDecodeWebp.mockResolvedValue({
      width: 800,
      height: 600,
      data: new Uint8Array(800 * 600 * 4),
    });
    mockResize.mockImplementation(
      (opts: { toWidth: number; toHeight: number }) =>
        new Uint8Array(opts.toWidth * opts.toHeight * 4),
    );

    // Animated VP8X WebP without opt-in passes through original bytes with 0 decode calls
    const animWebp = makeVp8xWebp(800, 600, 0x02);
    const animPassRes = await resizeWorkerApp.request(
      'http://localhost/resize?w=300',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
        },
        body: animWebp,
      },
      TEST_ENV,
    );
    expect(animPassRes.status).toBe(200);
    expect(animPassRes.headers.get('X-Resize-Skipped')).toBe('animated-webp');
    expect(new Uint8Array(await animPassRes.arrayBuffer())).toEqual(animWebp);
    expect(mockDecodeWebp).not.toHaveBeenCalled();
    expect(mockEncodeWebp).not.toHaveBeenCalled();

    // Animated VP8X WebP with page=0 or frame=1 decodes frame 1 and encodes static WebP
    for (const query of ['?w=300&page=0', '?w=300&frame=1']) {
      vi.clearAllMocks();
      mockDecodeWebp.mockResolvedValueOnce({
        width: 800,
        height: 600,
        data: new Uint8Array(800 * 600 * 4),
      });
      mockResize.mockImplementationOnce(
        (opts: { toWidth: number; toHeight: number }) =>
          new Uint8Array(opts.toWidth * opts.toHeight * 4),
      );
      mockEncodeWebp.mockResolvedValueOnce(
        new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
      );

      const animStaticRes = await resizeWorkerApp.request(
        `http://localhost/resize${query}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
          },
          body: animWebp,
        },
        TEST_ENV,
      );
      expect(animStaticRes.status).toBe(200);
      expect(animStaticRes.headers.get('X-Resize-Skipped')).toBeNull();
      expect(mockDecodeWebp).toHaveBeenCalledTimes(1);
      expect(mockEncodeWebp).toHaveBeenCalledTimes(1);
    }

    // Static WebP with explicit ?q=80 or ?lossless=1 or downscale must decode & encode
    const staticWebp = makeVp8Webp(800, 600);
    for (const query of ['?w=1200&q=80', '?w=1200&lossless=1', '?w=400']) {
      vi.clearAllMocks();
      mockDecodeWebp.mockResolvedValueOnce({
        width: 800,
        height: 600,
        data: new Uint8Array(800 * 600 * 4),
      });
      mockEncodeWebp.mockResolvedValueOnce(
        new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
      );
      mockResize.mockImplementationOnce(
        (opts: { toWidth: number; toHeight: number }) =>
          new Uint8Array(opts.toWidth * opts.toHeight * 4),
      );

      const res = await resizeWorkerApp.request(
        `http://localhost/resize${query}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Api-Key': TEST_ENV.RESIZE_API_KEY,
          },
          body: staticWebp,
        },
        TEST_ENV,
      );
      expect(res.status).toBe(200);
      expect(mockDecodeWebp).toHaveBeenCalledTimes(1);
      expect(mockEncodeWebp).toHaveBeenCalledTimes(1);
    }
  });
});
