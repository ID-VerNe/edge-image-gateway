import { describe, it, expect, vi } from 'vitest';
import { extractIccProfile, muxWebpIccProfile } from '../../workers/image-resize-worker/src/icc';
import { createResizeApp, type ResizeAppDeps } from '../../workers/image-resize-worker/src/app';

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function buildMinimalVp8Webp(width: number, height: number): Uint8Array {
  // 10-byte VP8 keyframe payload: 3-byte frame tag + 3-byte start code (9D 01 2A) + 2-byte w + 2-byte h
  const vp8Payload = new Uint8Array([
    0x10,
    0x00,
    0x00,
    0x9d,
    0x01,
    0x2a,
    width & 0xff,
    (width >> 8) & 0x3f,
    height & 0xff,
    (height >> 8) & 0x3f,
  ]);
  const riffSize = 4 + 8 + vp8Payload.length;
  const out = new Uint8Array(8 + riffSize);
  const dv = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  dv.setUint32(4, riffSize, true);
  out.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  out.set([0x56, 0x50, 0x38, 0x20], 12); // "VP8 "
  dv.setUint32(16, vp8Payload.length, true);
  out.set(vp8Payload, 20);
  return out;
}

function buildJpegWithIccChunks(
  chunks: Array<{ seq: number; total: number; data: Uint8Array }>,
): Uint8Array {
  const soi = new Uint8Array([0xff, 0xd8]);
  // Minimal SOF0 for 16x16
  const sof0 = new Uint8Array([
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00,
  ]);
  const app2Segments = chunks.map(({ seq, total, data }) => {
    const prefix = new TextEncoder().encode('ICC_PROFILE\0');
    const payload = new Uint8Array(prefix.length + 2 + data.length);
    payload.set(prefix, 0);
    payload[12] = seq;
    payload[13] = total;
    payload.set(data, 14);
    const seg = new Uint8Array(4 + payload.length);
    seg[0] = 0xff;
    seg[1] = 0xe2;
    new DataView(seg.buffer).setUint16(2, payload.length + 2, false);
    seg.set(payload, 4);
    return seg;
  });
  const sos = new Uint8Array([0xff, 0xda, 0x00, 0x04, 0x00, 0x00]);
  const eoi = new Uint8Array([0xff, 0xd9]);
  return concatBytes(soi, ...app2Segments, sof0, sos, new Uint8Array([0xaa]), eoi);
}

async function compressZlib(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  await writer.write(data);
  await writer.close();
  const buf = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(buf);
}

function buildPngChunk(type: string, payload: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + payload.length);
  const dv = new DataView(chunk.buffer);
  dv.setUint32(0, payload.length, false);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(payload, 8);
  return chunk;
}

function parseWebpChunks(webp: Uint8Array): Array<{ fourcc: string; payload: Uint8Array }> {
  const dv = new DataView(webp.buffer, webp.byteOffset, webp.byteLength);
  const chunks: Array<{ fourcc: string; payload: Uint8Array }> = [];
  let offset = 12;
  while (offset + 8 <= webp.length) {
    const fourcc = String.fromCharCode(
      webp[offset],
      webp[offset + 1],
      webp[offset + 2],
      webp[offset + 3],
    );
    const size = dv.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + size;
    if (end > webp.length) break;
    chunks.push({ fourcc, payload: webp.subarray(start, end) });
    offset = end + (size % 2);
  }
  return chunks;
}

describe('worker ICC extraction and WebP muxing', () => {
  it('extracts multi-chunk JPEG APP2 ICC_PROFILE in sequence order', async () => {
    const part1 = new Uint8Array([0x10, 0x20, 0x30]);
    const part2 = new Uint8Array([0x40, 0x50, 0x60, 0x70]);
    // Put chunk 2 before chunk 1 to ensure sequence sorting works
    const jpeg = buildJpegWithIccChunks([
      { seq: 2, total: 2, data: part2 },
      { seq: 1, total: 2, data: part1 },
    ]);

    const icc = await extractIccProfile(jpeg, 'jpeg');
    expect(icc).not.toBeNull();
    expect(Array.from(icc!)).toEqual([0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70]);
  });

  it('extracts zlib-compressed PNG iCCP profile', async () => {
    const rawProfile = new TextEncoder().encode('DISPLAY-P3-SYNTHETIC-ICC-PROFILE-DATA');
    const compressed = await compressZlib(rawProfile);
    const nameAndMethod = new TextEncoder().encode('Display P3\0\0');
    const iccpPayload = concatBytes(nameAndMethod, compressed);

    const pngSig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdrData = new Uint8Array(13);
    new DataView(ihdrData.buffer).setUint32(0, 16, false);
    new DataView(ihdrData.buffer).setUint32(4, 16, false);
    const png = concatBytes(
      pngSig,
      buildPngChunk('IHDR', ihdrData),
      buildPngChunk('iCCP', iccpPayload),
      buildPngChunk('IEND', new Uint8Array(0)),
    );

    const icc = await extractIccProfile(png, 'png');
    expect(icc).not.toBeNull();
    expect(new TextDecoder().decode(icc!)).toBe('DISPLAY-P3-SYNTHETIC-ICC-PROFILE-DATA');
  });

  it('muxes ICCP chunk into simple VP8 WebP with VP8X ICC flag (0x20) and extracts it back', async () => {
    const baseWebp = buildMinimalVp8Webp(120, 80);
    const profile = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd, 0xee]); // odd length to test RIFF padding

    const muxed = muxWebpIccProfile(baseWebp, profile, 120, 80);
    const dv = new DataView(muxed.buffer, muxed.byteOffset, muxed.byteLength);
    expect(dv.getUint32(4, true)).toBe(muxed.length - 8);

    const chunks = parseWebpChunks(muxed);
    expect(chunks.map((c) => c.fourcc)).toEqual(['VP8X', 'ICCP', 'VP8 ']);
    expect((chunks[0].payload[0] & 0x20) !== 0).toBe(true);
    expect(Array.from(chunks[1].payload)).toEqual([0xaa, 0xbb, 0xcc, 0xdd, 0xee]);

    // Round-trip extraction from WebP
    const extracted = await extractIccProfile(muxed, 'webp');
    expect(extracted).not.toBeNull();
    expect(Array.from(extracted!)).toEqual([0xaa, 0xbb, 0xcc, 0xdd, 0xee]);
  });

  it('createResizeApp preserves ICC profile end-to-end when resizing a JPEG to WebP', async () => {
    const syntheticIcc = new TextEncoder().encode('SYNTHETIC-DISPLAY-P3-ICC-PAYLOAD');
    const jpegWithIcc = buildJpegWithIccChunks([{ seq: 1, total: 1, data: syntheticIcc }]);

    const mockDeps: ResizeAppDeps = {
      decodeJpegImage: vi.fn(async () => ({
        width: 16,
        height: 16,
        data: new Uint8Array(16 * 16 * 4),
      })),
      decodePngImage: vi.fn(),
      decodeWebpImage: vi.fn(),
      resize: vi.fn(({ toWidth, toHeight }) => new Uint8Array(toWidth * toHeight * 4)),
      encodeWebpImage: vi.fn(async (img) => buildMinimalVp8Webp(img.width, img.height)),
    };

    const app = createResizeApp(mockDeps);
    const res = await app.request(
      new Request('http://resize.internal/resize?w=8', {
        method: 'POST',
        headers: { 'X-Api-Key': 'test-key' },
        body: jpegWithIcc,
      }),
      undefined,
      { RESIZE_API_KEY: 'test-key' },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/webp');
    const outBytes = new Uint8Array(await res.arrayBuffer());
    const chunks = parseWebpChunks(outBytes);
    expect(chunks[0]?.fourcc).toBe('VP8X');
    expect((chunks[0].payload[0] & 0x20) !== 0).toBe(true);
    const iccpChunk = chunks.find((c) => c.fourcc === 'ICCP');
    expect(iccpChunk).toBeDefined();
    expect(new TextDecoder().decode(iccpChunk!.payload)).toBe('SYNTHETIC-DISPLAY-P3-ICC-PAYLOAD');
  });
});
