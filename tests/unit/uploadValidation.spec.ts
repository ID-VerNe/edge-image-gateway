import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { AppEnvironment } from '../../src/types/env';
import uploadApi, { detectMimeFromBytes } from '../../src/routes/admin/api/upload';

const encoder = new TextEncoder();

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

const VALID_SAMPLES: Record<string, { bytes: Uint8Array; mime: string }> = {
  png: {
    bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]),
    mime: 'image/png',
  },
  jpg: {
    bytes: new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9,
    ]),
    mime: 'image/jpeg',
  },
  jpeg: {
    bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0xff, 0xd9]),
    mime: 'image/jpeg',
  },
  gif: {
    bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00]),
    mime: 'image/gif',
  },
  webp: {
    bytes: new Uint8Array([
      0x52,
      0x49,
      0x46,
      0x46, // RIFF
      0x24,
      0x00,
      0x00,
      0x00, // size
      0x57,
      0x45,
      0x42,
      0x50, // WEBP
      0x56,
      0x50,
      0x38,
      0x20,
    ]),
    mime: 'image/webp',
  },
  avif: {
    bytes: new Uint8Array([
      0x00,
      0x00,
      0x00,
      0x1c,
      0x66,
      0x74,
      0x79,
      0x70, // ftyp
      0x61,
      0x76,
      0x69,
      0x66, // avif
      0x00,
      0x00,
      0x00,
      0x00,
    ]),
    mime: 'image/avif',
  },
  svg: {
    bytes: encoder.encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>'),
    mime: 'image/svg+xml',
  },
  bmp: {
    bytes: new Uint8Array([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00, 0x00, 0x00]),
    mime: 'image/bmp',
  },
  ico: {
    bytes: new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10]),
    mime: 'image/x-icon',
  },
  tiff: {
    bytes: new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]),
    mime: 'image/tiff',
  },
};

describe('detectMimeFromBytes', () => {
  it('recognizes all 10 allowed image extensions accurately', () => {
    for (const [ext, sample] of Object.entries(VALID_SAMPLES)) {
      expect(detectMimeFromBytes(toArrayBuffer(sample.bytes)), `ext=${ext}`).toBe(sample.mime);
    }
  });

  it('recognizes GIF87a, big-endian TIFF, and avis/mif1 AVIF brands', () => {
    const gif87a = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]);
    expect(detectMimeFromBytes(toArrayBuffer(gif87a))).toBe('image/gif');

    const tiffBe = new Uint8Array([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]);
    expect(detectMimeFromBytes(toArrayBuffer(tiffBe))).toBe('image/tiff');

    const avis = new Uint8Array([
      0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x73,
    ]);
    expect(detectMimeFromBytes(toArrayBuffer(avis))).toBe('image/avif');

    const mif1 = new Uint8Array([
      0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x69, 0x66, 0x31,
    ]);
    expect(detectMimeFromBytes(toArrayBuffer(mif1))).toBe('image/avif');
  });

  it('supports SVG with UTF-8 BOM, leading whitespace, XML declaration, comments, and DOCTYPE', () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    const body = encoder.encode(
      '  \n<?xml version="1.0" encoding="UTF-8"?>\n<!-- header comment -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    );
    const combined = new Uint8Array(bom.length + body.length);
    combined.set(bom, 0);
    combined.set(body, bom.length);

    expect(detectMimeFromBytes(toArrayBuffer(combined))).toBe('image/svg+xml');
  });

  it('rejects non-WebP RIFF (WAV), non-AVIF ftyp (MP4), non-SVG XML, and short buffers', () => {
    // WAV file: RIFF....WAVE
    const wav = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
    ]);
    expect(detectMimeFromBytes(toArrayBuffer(wav))).toBeNull();

    // MP4 file: ....ftypisom
    const mp4 = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
    ]);
    expect(detectMimeFromBytes(toArrayBuffer(mp4))).toBeNull();

    // Broad 3-byte 0x00 0x00 0x00 prefix
    const zeros = new Uint8Array([
      0x00, 0x00, 0x00, 0x20, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
    ]);
    expect(detectMimeFromBytes(toArrayBuffer(zeros))).toBeNull();

    // Non-SVG XML
    const xmlHtml = encoder.encode('<?xml version="1.0"?><html><body>not svg</body></html>');
    expect(detectMimeFromBytes(toArrayBuffer(xmlHtml))).toBeNull();

    // Binary payload with NUL byte + <svg>
    const nulSvg = new Uint8Array([0x20, 0x00, ...encoder.encode('<svg></svg>')]);
    expect(detectMimeFromBytes(toArrayBuffer(nulSvg))).toBeNull();

    // Short buffers (must not throw or misidentify)
    expect(detectMimeFromBytes(new ArrayBuffer(0))).toBeNull();
    expect(detectMimeFromBytes(new ArrayBuffer(1))).toBeNull();
    expect(
      detectMimeFromBytes(toArrayBuffer(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00]))),
    ).toBeNull();
    expect(
      detectMimeFromBytes(
        toArrayBuffer(new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])),
      ),
    ).toBeNull();
  });
});

describe('POST /admin/api/upload fail-closed magic byte validation', () => {
  const env = {
    GITHUB_USER: 'owner',
    GITHUB_REPO: 'repo',
    GITHUB_BRANCH: 'main',
    GITHUB_TOKEN: 'ghp_test',
    APP_URL: 'https://img.example.com',
  } as any;

  const createApp = () => {
    const app = new Hono<AppEnvironment>();
    app.route('/admin/api/upload', uploadApi);
    return app;
  };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns 400 for non-image payloads disguised as .png, .jpg, and .svg', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const app = createApp();

    const cases = [
      {
        content: 'NOT_A_PNG_FILE_MARKER',
        name: 'marker.png',
        type: 'image/png',
      },
      {
        content: 'NOT_A_JPG_FILE_MARKER',
        name: 'marker.jpg',
        type: 'image/jpeg',
      },
      {
        content: '<html><script>alert(1)</script></html>',
        name: 'evil.svg',
        type: 'image/svg+xml',
      },
      {
        content: '<?xml version="1.0"?><html/>',
        name: 'not-svg.svg',
        type: 'image/svg+xml',
      },
    ];

    for (const tc of cases) {
      const form = new FormData();
      form.append('file', new File([tc.content], tc.name, { type: tc.type }));
      form.append('targetDir', 'user-uploads');

      const res = await app.fetch(
        new Request('http://localhost/admin/api/upload', {
          method: 'POST',
          body: form,
        }),
        env,
        { waitUntil: () => {} } as any,
      );
      expect(res.status, `case=${tc.name}`).toBe(400);
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns 400 when magic bytes do not match extension (e.g., JPEG as .png, WAV as .webp)', async () => {
    const app = createApp();

    const formJpgAsPng = new FormData();
    formJpgAsPng.append(
      'file',
      new File([VALID_SAMPLES.jpg.bytes], 'fake.png', { type: 'image/png' }),
    );
    const res1 = await app.fetch(
      new Request('http://localhost/admin/api/upload', {
        method: 'POST',
        body: formJpgAsPng,
      }),
      env,
      { waitUntil: () => {} } as any,
    );
    expect(res1.status).toBe(400);

    const wavBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
    ]);
    const formWavAsWebp = new FormData();
    formWavAsWebp.append('file', new File([wavBytes], 'audio.webp', { type: 'image/webp' }));
    const res2 = await app.fetch(
      new Request('http://localhost/admin/api/upload', {
        method: 'POST',
        body: formWavAsWebp,
      }),
      env,
      { waitUntil: () => {} } as any,
    );
    expect(res2.status).toBe(400);
  });

  it('accepts valid headers for all allowed extensions with HTTP 200', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ content: { path: 'ok' } }), {
        status: 201,
      }),
    );
    const app = createApp();

    for (const [ext, sample] of Object.entries(VALID_SAMPLES)) {
      const form = new FormData();
      form.append('file', new File([sample.bytes], `sample.${ext}`, { type: sample.mime }));
      form.append('targetDir', 'uploads');

      const res = await app.fetch(
        new Request('http://localhost/admin/api/upload', {
          method: 'POST',
          body: form,
        }),
        env,
        { waitUntil: () => {} } as any,
      );
      expect(res.status, `valid ext=${ext}`).toBe(200);
    }
  });
});
