import { describe, it, expect } from 'vitest';
import { detectFormat, readWebpHeader } from '../../workers/image-resize-worker/src/utils';

/** Build a minimal RIFF/WEBP container around a given image chunk. */
function riff(chunkType: string, payload: number[]): Uint8Array {
  const head = [
    0x52,
    0x49,
    0x46,
    0x46, // "RIFF"
    0,
    0,
    0,
    0, // riff size (unused by the parser)
    0x57,
    0x45,
    0x42,
    0x50, // "WEBP"
  ];
  const fourcc = [...chunkType].map((c) => c.charCodeAt(0));
  const chunkSize = [0, 0, 0, 0];
  return new Uint8Array([...head, ...fourcc, ...chunkSize, ...payload]);
}

/** VP8X: 10-byte header carries (width-1, height-1) as 24-bit LE. */
function vp8x(width: number, height: number): Uint8Array {
  const w = width - 1;
  const h = height - 1;
  return riff('VP8X', [
    0x20,
    0x00,
    0x00,
    0x00, // flags + reserved
    w & 0xff,
    (w >> 8) & 0xff,
    (w >> 16) & 0xff,
    h & 0xff,
    (h >> 8) & 0xff,
    (h >> 16) & 0xff,
  ]);
}

/** VP8 (lossy): frame tag + 9D 01 2A start code, then 14-bit w/h. */
function vp8(width: number, height: number): Uint8Array {
  return riff('VP8 ', [
    0x30,
    0x6b,
    0x0e, // frame tag
    0x9d,
    0x01,
    0x2a, // start code
    width & 0xff,
    (width >> 8) & 0x3f,
    height & 0xff,
    (height >> 8) & 0x3f,
  ]);
}

/** VP8L (lossless): 0x2F signature then (w-1) | (h-1)<<14 | alpha | version. */
function vp8l(width: number, height: number): Uint8Array {
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  return riff('VP8L', [
    0x2f,
    bits & 0xff,
    (bits >>> 8) & 0xff,
    (bits >>> 16) & 0xff,
    (bits >>> 24) & 0xff,
    // real VP8L chunks carry entropy-coded data after the 5-byte header;
    // pad so the buffer clears the parser's 30-byte minimum
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
  ]);
}

describe('detectFormat', () => {
  it('detects webp from the RIFF....WEBP magic', () => {
    expect(detectFormat(vp8(1200, 800))).toBe('webp');
  });

  it('keeps jpeg and png detection intact', () => {
    expect(detectFormat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(detectFormat(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      'png',
    );
  });

  it('returns null for unknown bytes', () => {
    expect(detectFormat(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]))).toBeNull();
  });

  it('does not mistake a truncated RIFF file for webp', () => {
    const truncated = riff('VP8 ', []).slice(0, 10);
    expect(detectFormat(truncated)).toBeNull();
  });
});

describe('readWebpHeader', () => {
  it('reads VP8X canvas size, animated flag, and opacity', () => {
    expect(readWebpHeader(vp8x(508, 1023))).toEqual({
      width: 508,
      height: 1023,
      animated: false,
      opaque: true,
    });
  });

  it('reads lossy VP8 size as non-animated and opaque', () => {
    expect(readWebpHeader(vp8(1200, 1800))).toEqual({
      width: 1200,
      height: 1800,
      animated: false,
      opaque: true,
    });
  });

  it('reads lossless VP8L size as non-animated and opaque when alpha bit is clear', () => {
    expect(readWebpHeader(vp8l(800, 1200))).toEqual({
      width: 800,
      height: 1200,
      animated: false,
      opaque: true,
    });
  });

  it('handles the 16383px ceiling of the 14-bit fields', () => {
    expect(readWebpHeader(vp8(16383, 16383))).toEqual({
      width: 16383,
      height: 16383,
      animated: false,
      opaque: true,
    });
  });

  it('returns null when the VP8 start code is missing', () => {
    const broken = vp8(100, 100);
    broken[23] = 0x00;
    expect(readWebpHeader(broken)).toBeNull();
  });

  it('returns null for unknown chunk types and short buffers', () => {
    expect(readWebpHeader(riff('ALPH', new Array(20).fill(0)))).toBeNull();
    expect(readWebpHeader(new Uint8Array(12))).toBeNull();
  });
});
