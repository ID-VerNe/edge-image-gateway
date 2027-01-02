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

function buildJpegApp1ExifWithPrivacyData(
  orientation: number,
  endian: 'II' | 'MM' = 'MM',
): Uint8Array {
  const le = endian === 'II';
  // Build an EXIF APP1 containing Make ("SecretCam\0"), Orientation, and GPSInfo pointer
  const makeStr = new TextEncoder().encode('SecretCam\0');
  // TIFF header (8) + IFD0 count (2) + 3 entries (36) + nextIFD (4) + Make string (10) = 60 bytes
  const tiffLen = 60;
  const payloadLen = 6 + tiffLen; // "Exif\0\0" + TIFF
  const segLen = payloadLen + 2;
  const seg = new Uint8Array(2 + segLen);
  const dv = new DataView(seg.buffer);

  seg[0] = 0xff;
  seg[1] = 0xe1; // APP1
  dv.setUint16(2, segLen, false);
  seg.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4);

  const tiff = 10;
  seg[tiff] = le ? 0x49 : 0x4d;
  seg[tiff + 1] = le ? 0x49 : 0x4d;
  dv.setUint16(tiff + 2, 0x002a, le);
  dv.setUint32(tiff + 4, 8, le); // IFD0 offset
  dv.setUint16(tiff + 8, 3, le); // 3 entries

  // Entry 0: Make (0x010F), ASCII (2), count 10, offset 50
  dv.setUint16(tiff + 10, 0x010f, le);
  dv.setUint16(tiff + 12, 2, le);
  dv.setUint32(tiff + 14, makeStr.length, le);
  dv.setUint32(tiff + 18, 50, le);

  // Entry 1: Orientation (0x0112), SHORT (3), count 1, value = orientation
  dv.setUint16(tiff + 22, 0x0112, le);
  dv.setUint16(tiff + 24, 3, le);
  dv.setUint32(tiff + 26, 1, le);
  dv.setUint16(tiff + 30, orientation, le);

  // Entry 2: GPSInfoIFDPointer (0x8825), LONG (4), count 1, value = 50
  dv.setUint16(tiff + 34, 0x8825, le);
  dv.setUint16(tiff + 36, 4, le);
  dv.setUint32(tiff + 38, 1, le);
  dv.setUint32(tiff + 42, 50, le);

  dv.setUint32(tiff + 46, 0, le); // next IFD = 0
  seg.set(makeStr, tiff + 50);
  return seg;
}

function buildJpegWithSegments(
  segments: Uint8Array[],
  scanData = new Uint8Array([0x11, 0x22, 0x33]),
): Uint8Array {
  const soi = new Uint8Array([0xff, 0xd8]);
  const sos = new Uint8Array([0xff, 0xda, 0x00, 0x04, 0x00, 0x00]);
  const eoi = new Uint8Array([0xff, 0xd9]);
  return concatBytes(soi, ...segments, sos, scanData, eoi);
}

function listJpegAppMarkers(buf: ArrayBuffer): Array<{ marker: number; payload: Uint8Array }> {
  const data = new Uint8Array(buf);
  const found: Array<{ marker: number; payload: Uint8Array }> = [];
  let i = 2;
  while (i < data.length) {
    if (data[i] !== 0xff) break;
    while (i < data.length && data[i] === 0xff) i++;
    if (i >= data.length) break;
    const marker = data[i++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (i + 2 > data.length) break;
    const segLen = (data[i] << 8) | data[i + 1];
    if (segLen < 2 || i + segLen > data.length) break;
    if (marker >= 0xe0 && marker <= 0xef) {
      found.push({ marker, payload: data.subarray(i + 2, i + segLen) });
    }
    i += segLen;
  }
  return found;
}

describe('stripMetadata JPEG EXIF orientation preservation', () => {
  it('strips GPS, camera make, XMP, and IPTC while preserving ONLY minimal APP1 Orientation for 2–8 (II & MM)', async () => {
    const xmpPayload = new TextEncoder().encode(
      'http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>SecretXMP</x:xmpmeta>',
    );
    const xmpSeg = new Uint8Array(4 + xmpPayload.length);
    xmpSeg[0] = 0xff;
    xmpSeg[1] = 0xe1;
    new DataView(xmpSeg.buffer).setUint16(2, xmpPayload.length + 2, false);
    xmpSeg.set(xmpPayload, 4);

    const iptcPayload = new TextEncoder().encode('Photoshop 3.0\0SecretIPTC');
    const iptcSeg = new Uint8Array(4 + iptcPayload.length);
    iptcSeg[0] = 0xff;
    iptcSeg[1] = 0xed; // APP13 IPTC
    new DataView(iptcSeg.buffer).setUint16(2, iptcPayload.length + 2, false);
    iptcSeg.set(iptcPayload, 4);

    const scanData = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

    for (const endian of ['II', 'MM'] as const) {
      for (let orientation = 2; orientation <= 8; orientation++) {
        const exifSeg = buildJpegApp1ExifWithPrivacyData(orientation, endian);
        const jpeg = buildJpegWithSegments([exifSeg, xmpSeg, iptcSeg], scanData);
        const stripped = await stripMetadata(toArrayBuffer(jpeg), 'image/jpeg');
        const strippedText = new TextDecoder('latin1').decode(new Uint8Array(stripped));

        // Privacy metadata completely removed
        expect(strippedText).not.toContain('SecretCam');
        expect(strippedText).not.toContain('SecretXMP');
        expect(strippedText).not.toContain('SecretIPTC');

        // Exactly one minimal 34-byte APP1 segment (32-byte payload) containing ONLY Orientation
        const apps = listJpegAppMarkers(stripped);
        expect(apps).toHaveLength(1);
        expect(apps[0].marker).toBe(0xe1);
        expect(apps[0].payload.length).toBe(32);
        // Orientation byte at offset 26 in payload (6 Exif\0\0 + 8 TIFF + 2 count + 8 tag/type/count + 2 value)
        expect(apps[0].payload[25]).toBe(orientation);

        // Scan data preserved verbatim without re-encoding
        const outBytes = new Uint8Array(stripped);
        expect(Array.from(outBytes.subarray(outBytes.length - 6, outBytes.length - 2))).toEqual(
          Array.from(scanData),
        );
      }
    }
  });

  it('omits all APP1 segments for orientation 1, missing EXIF, and malformed APP1 without throwing', async () => {
    const orient1 = buildJpegWithSegments([buildJpegApp1ExifWithPrivacyData(1, 'II')]);
    const stripped1 = await stripMetadata(toArrayBuffer(orient1), 'image/jpeg');
    expect(listJpegAppMarkers(stripped1)).toEqual([]);

    const noExif = buildJpegWithSegments([]);
    const strippedNone = await stripMetadata(toArrayBuffer(noExif), 'image/jpeg');
    expect(listJpegAppMarkers(strippedNone)).toEqual([]);

    const malformedApp1 = new Uint8Array([
      0xff, 0xe1, 0x00, 0x10, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x58, 0x58, 0x99, 0x99, 0xff,
      0xff, 0xff, 0xff,
    ]);
    const malformedJpeg = buildJpegWithSegments([malformedApp1]);
    const strippedMalformed = await stripMetadata(toArrayBuffer(malformedJpeg), 'image/jpeg');
    expect(listJpegAppMarkers(strippedMalformed)).toEqual([]);
  });
});

function buildJpegSegment(marker: number, payload: Uint8Array): Uint8Array {
  const seg = new Uint8Array(4 + payload.length);
  seg[0] = 0xff;
  seg[1] = marker;
  new DataView(seg.buffer).setUint16(2, payload.length + 2, false);
  seg.set(payload, 4);
  return seg;
}

function buildIccApp2Segment(seq: number, total: number, data: Uint8Array): Uint8Array {
  const prefix = new TextEncoder().encode('ICC_PROFILE\0');
  const payload = new Uint8Array(prefix.length + 2 + data.length);
  payload.set(prefix, 0);
  payload[12] = seq;
  payload[13] = total;
  payload.set(data, 14);
  return buildJpegSegment(0xe2, payload);
}

describe('stripMetadata ICC color profile preservation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preserves single/multi-chunk JPEG APP2 ICC_PROFILE and APP14 Adobe by default while stripping EXIF and non-ICC APP2', async () => {
    const iccChunk1 = buildIccApp2Segment(1, 2, new Uint8Array([0x01, 0x02, 0x03]));
    const iccChunk2 = buildIccApp2Segment(2, 2, new Uint8Array([0x04, 0x05, 0x06]));
    const nonIccApp2 = buildJpegSegment(0xe2, new TextEncoder().encode('FPXR\0non-icc-data'));
    const adobeApp14 = buildJpegSegment(
      0xee,
      concatBytes(
        new TextEncoder().encode('Adobe'),
        new Uint8Array([0x00, 0x64, 0x00, 0x00, 0x00, 0x00, 0x01]),
      ),
    );
    const exifSeg = buildJpegApp1ExifWithPrivacyData(1, 'MM');

    const jpeg = buildJpegWithSegments([exifSeg, iccChunk1, nonIccApp2, iccChunk2, adobeApp14]);
    const stripped = await stripMetadata(toArrayBuffer(jpeg), 'image/jpeg');
    const apps = listJpegAppMarkers(stripped);

    expect(apps.map((a) => a.marker)).toEqual([0xe2, 0xe2, 0xee]);
    expect(new TextDecoder('latin1').decode(apps[0].payload.subarray(0, 12))).toBe('ICC_PROFILE\0');
    expect(apps[0].payload[12]).toBe(1);
    expect(apps[1].payload[12]).toBe(2);
    expect(new TextDecoder('latin1').decode(apps[2].payload.subarray(0, 5))).toBe('Adobe');
    expect(new TextDecoder('latin1').decode(new Uint8Array(stripped))).not.toContain('SecretCam');
    expect(new TextDecoder('latin1').decode(new Uint8Array(stripped))).not.toContain('FPXR');

    // Explicit opt-out strips APP2 ICC_PROFILE and APP14 Adobe
    const strippedNoIcc = await stripMetadata(toArrayBuffer(jpeg), 'image/jpeg', {
      preserveColorProfile: false,
    });
    expect(listJpegAppMarkers(strippedNoIcc)).toEqual([]);
  });

  it('preserves PNG iCCP, sRGB, cHRM, gAMA by default and strips iCCP when preserveColorProfile=false', async () => {
    const ihdr = buildPngChunk('IHDR', new Uint8Array(13));
    const iccp = buildPngChunk(
      'iCCP',
      new TextEncoder().encode('Display P3\0\0\x78\x9c\x03\x00\x00\x00'),
    );
    const srgb = buildPngChunk('sRGB', new Uint8Array([0x00]));
    const chrm = buildPngChunk('cHRM', new Uint8Array(32));
    const gama = buildPngChunk('gAMA', new Uint8Array([0x00, 0x00, 0xb1, 0x8f]));
    const text = buildPngChunk('tEXt', new TextEncoder().encode('Author\0secret'));
    const exif = buildPngChunk('eXIf', new Uint8Array([0x4d, 0x4d, 0x00, 0x2a]));
    const idat = buildPngChunk('IDAT', new Uint8Array([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00]));
    const iend = buildPngChunk('IEND', new Uint8Array(0));

    const png = concatBytes(
      new Uint8Array(PNG_SIGNATURE),
      ihdr,
      iccp,
      srgb,
      chrm,
      gama,
      text,
      exif,
      idat,
      iend,
    );

    const preserved = await stripMetadata(toArrayBuffer(png), 'image/png');
    expect(extractChunkTypes(preserved)).toEqual([
      'IHDR',
      'iCCP',
      'sRGB',
      'cHRM',
      'gAMA',
      'IDAT',
      'IEND',
    ]);

    const strippedIcc = await stripMetadata(toArrayBuffer(png), 'image/png', {
      preserveColorProfile: false,
    });
    expect(extractChunkTypes(strippedIcc)).toEqual([
      'IHDR',
      'sRGB',
      'cHRM',
      'gAMA',
      'IDAT',
      'IEND',
    ]);
  });

  it('POST /admin/api/upload honors STRIP_COLOR_PROFILE=true and stripColorProfile=true form opt-out', async () => {
    const uploadedPayloads: Uint8Array[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { content?: string };
      if (body.content) {
        const bin = atob(body.content);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        uploadedPayloads.push(bytes);
      }
      return new Response(JSON.stringify({ content: { path: 'uploads/p3.png' } }), {
        status: 201,
      });
    });

    const ihdr = buildPngChunk('IHDR', new Uint8Array(13));
    const iccp = buildPngChunk('iCCP', new TextEncoder().encode('P3\0\0\x78\x9c\x03\x00\x00\x00'));
    const idat = buildPngChunk('IDAT', new Uint8Array([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00]));
    const iend = buildPngChunk('IEND', new Uint8Array(0));
    const pngWithIcc = concatBytes(new Uint8Array(PNG_SIGNATURE), ihdr, iccp, idat, iend);

    const app = new Hono<AppEnvironment>();
    app.route('/admin/api/upload', uploadApi);
    const baseEnv = {
      GITHUB_USER: 'owner',
      GITHUB_REPO: 'repo',
      GITHUB_BRANCH: 'main',
      GITHUB_TOKEN: 'ghp_test',
      APP_URL: 'https://img.example.com',
    } as any;

    // 1. Default preserves iCCP
    const formDefault = new FormData();
    formDefault.append('file', new File([pngWithIcc], 'p3.png', { type: 'image/png' }));
    formDefault.append('targetDir', 'uploads');
    const res1 = await app.fetch(
      new Request('http://localhost/admin/api/upload', { method: 'POST', body: formDefault }),
      baseEnv,
      { waitUntil: () => {} } as any,
    );
    expect(res1.status).toBe(200);
    expect(extractChunkTypes(toArrayBuffer(uploadedPayloads[0]))).toContain('iCCP');

    // 2. Form field stripColorProfile=true strips iCCP
    const formOptOut = new FormData();
    formOptOut.append('file', new File([pngWithIcc], 'p3.png', { type: 'image/png' }));
    formOptOut.append('targetDir', 'uploads');
    formOptOut.append('stripColorProfile', 'true');
    const res2 = await app.fetch(
      new Request('http://localhost/admin/api/upload', { method: 'POST', body: formOptOut }),
      baseEnv,
      { waitUntil: () => {} } as any,
    );
    expect(res2.status).toBe(200);
    expect(extractChunkTypes(toArrayBuffer(uploadedPayloads[1]))).not.toContain('iCCP');

    // 3. Env var STRIP_COLOR_PROFILE='true' strips iCCP
    const formEnvOptOut = new FormData();
    formEnvOptOut.append('file', new File([pngWithIcc], 'p3.png', { type: 'image/png' }));
    formEnvOptOut.append('targetDir', 'uploads');
    const res3 = await app.fetch(
      new Request('http://localhost/admin/api/upload', { method: 'POST', body: formEnvOptOut }),
      { ...baseEnv, STRIP_COLOR_PROFILE: 'true' },
      { waitUntil: () => {} } as any,
    );
    expect(res3.status).toBe(200);
    expect(extractChunkTypes(toArrayBuffer(uploadedPayloads[2]))).not.toContain('iCCP');
  });
});
