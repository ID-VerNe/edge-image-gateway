import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { stripMetadata } from '../../src/utils/imageProcessor';
import uploadApi from '../../src/routes/admin/api/upload';
import type { AppEnvironment } from '../../src/types/env';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const buildPngChunk = (type: string, payload: Uint8Array): Uint8Array => {
  const chunk = new Uint8Array(12 + payload.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, payload.length, false);
  for (let i = 0; i < 4; i++) {
    chunk[4 + i] = type.charCodeAt(i);
  }
  chunk.set(payload, 8);
  // 4-byte placeholder CRC
  view.setUint32(8 + payload.length, 0x00000000, false);
  return chunk;
};

const concatBytes = (...parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

const extractChunkTypes = (buf: ArrayBuffer): string[] => {
  const data = new Uint8Array(buf);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const types: string[] = [];
  let i = 8;
  while (i + 12 <= data.length) {
    const length = view.getUint32(i, false);
    if (length > 0x7fffffff || length > data.length - i - 12) break;
    types.push(String.fromCharCode(data[i + 4], data[i + 5], data[i + 6], data[i + 7]));
    i += length + 12;
  }
  return types;
};

describe('stripMetadata PNG unsigned chunk length and bounds checks', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('handles malformed high-bit / negative-as-signed PNG chunk lengths without hanging', async () => {
    const malformedLengths = [
      [0xff, 0xff, 0xff, 0xf4], // -12 as signed int32 (previous infinite loop trigger)
      [0xff, 0xff, 0xff, 0xf0], // -16 as signed int32 (previous backward jump)
      [0x80, 0x00, 0x00, 0x00], // exceeds PNG spec max (0x7fffffff)
      [0xff, 0xff, 0xff, 0xff], // max uint32
      [0x00, 0x00, 0x10, 0x00], // truncated chunk (length exceeds remaining buffer)
    ];

    for (const lenBytes of malformedLengths) {
      const malformedPng = new Uint8Array([
        ...PNG_SIGNATURE,
        ...lenBytes,
        0x49,
        0x48,
        0x44,
        0x52, // IHDR
        0x00,
        0x00,
        0x00,
        0x00,
      ]);

      const stripped = await stripMetadata(toArrayBuffer(malformedPng), 'image/png');
      expect(stripped.byteLength).toBe(8);
    }
  });

  it('strips ancillary PNG metadata chunks (tEXt, eXIf) while preserving IHDR, IDAT, IEND', async () => {
    const ihdr = buildPngChunk('IHDR', new Uint8Array(13));
    const text = buildPngChunk('tEXt', new TextEncoder().encode('Comment\0secret-meta'));
    const exif = buildPngChunk('eXIf', new Uint8Array([0x4d, 0x4d, 0x00, 0x2a]));
    const idat = buildPngChunk('IDAT', new Uint8Array([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00]));
    const iend = buildPngChunk('IEND', new Uint8Array(0));

    const png = concatBytes(new Uint8Array(PNG_SIGNATURE), ihdr, text, exif, idat, iend);
    const stripped = await stripMetadata(toArrayBuffer(png), 'image/png');

    expect(extractChunkTypes(stripped)).toEqual(['IHDR', 'IDAT', 'IEND']);
    expect(stripped.byteLength).toBe(8 + ihdr.length + idat.length + iend.length);
  });

  it('POST /admin/api/upload completes promptly on 0xFFFFFFF4 signed-length PNG trigger', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ content: { path: 'uploads/trigger.png' } }), {
        status: 201,
      }),
    );

    const app = new Hono<AppEnvironment>();
    app.route('/admin/api/upload', uploadApi);

    const SIGNED_LEN_PNG = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xff, 0xff, 0xf4, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x00,
    ]);
    const form = new FormData();
    form.append('file', new File([SIGNED_LEN_PNG], 'trigger.png', { type: 'image/png' }));
    form.append('targetDir', 'uploads');

    const start = Date.now();
    const res = await app.fetch(
      new Request('http://localhost/admin/api/upload', {
        method: 'POST',
        body: form,
      }),
      {
        GITHUB_USER: 'owner',
        GITHUB_REPO: 'repo',
        GITHUB_BRANCH: 'main',
        GITHUB_TOKEN: 'ghp_test',
        APP_URL: 'https://img.example.com',
      } as any,
      { waitUntil: () => {} } as any,
    );
    const elapsedMs = Date.now() - start;

    expect(res.status).toBe(200);
    expect(elapsedMs).toBeLessThan(1000);
  });
});
