import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createResizeApp } from '../../workers/image-resize-worker/src/app';
import resizeProxyApp from '../../workers/resize-proxy/src/index';

const mockDecodePng = vi.fn();
const mockEncodeWebp = vi.fn();

const resizeWorkerApp = createResizeApp({
  decodeJpegImage: vi.fn(),
  decodePngImage: (...args) => mockDecodePng(...args),
  decodeWebpImage: vi.fn(),
  resize: vi.fn(),
  encodeWebpImage: (...args) => mockEncodeWebp(...args),
});

function makeTinyPngHeader(): Uint8Array {
  const buf = new Uint8Array(33);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.set([0x00, 0x00, 0x00, 0x0d], 8);
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(buf.buffer);
  view.setUint32(16, 2, false);
  view.setUint32(20, 2, false);
  return buf;
}

describe('image-resize-worker API key hardening', () => {
  const SECRET = 'super-secret-resize-key-2026';

  beforeEach(() => {
    vi.clearAllMocks();
    mockDecodePng.mockResolvedValue({
      width: 2,
      height: 2,
      data: new Uint8Array(16),
    });
    mockEncodeWebp.mockResolvedValue(
      new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
    );
  });

  it('keeps /health accessible without credentials', async () => {
    const res = await resizeWorkerApp.request('http://localhost/health', {}, {});
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('fails closed with HTTP 500 when RESIZE_API_KEY is unset and dev bypass is disabled', async () => {
    const res = await resizeWorkerApp.request(
      'http://localhost/resize?w=2',
      { method: 'POST', body: makeTinyPngHeader() },
      {},
    );
    expect(res.status).toBe(500);
    expect(mockDecodePng).not.toHaveBeenCalled();
  });

  it('allows unauthenticated local dev only when ALLOW_UNAUTHENTICATED_DEV is explicitly enabled', async () => {
    const res = await resizeWorkerApp.request(
      'http://localhost/resize?w=2',
      { method: 'POST', body: makeTinyPngHeader() },
      { ALLOW_UNAUTHENTICATED_DEV: 'true' },
    );
    expect(res.status).toBe(200);
  });

  it('rejects missing X-Api-Key, wrong X-Api-Key, and ?key= query param with HTTP 401', async () => {
    const env = { RESIZE_API_KEY: SECRET };

    const missingRes = await resizeWorkerApp.request(
      'http://localhost/resize?w=2',
      { method: 'POST', body: makeTinyPngHeader() },
      env,
    );
    expect(missingRes.status).toBe(401);

    const wrongRes = await resizeWorkerApp.request(
      'http://localhost/resize?w=2',
      {
        method: 'POST',
        headers: { 'X-Api-Key': 'wrong-key' },
        body: makeTinyPngHeader(),
      },
      env,
    );
    expect(wrongRes.status).toBe(401);

    const queryKeyRes = await resizeWorkerApp.request(
      `http://localhost/resize?w=2&key=${encodeURIComponent(SECRET)}`,
      { method: 'POST', body: makeTinyPngHeader() },
      env,
    );
    expect(queryKeyRes.status).toBe(401);
    expect(mockDecodePng).not.toHaveBeenCalled();
  });

  it('accepts valid X-Api-Key header', async () => {
    const res = await resizeWorkerApp.request(
      'http://localhost/resize?w=2',
      {
        method: 'POST',
        headers: { 'X-Api-Key': SECRET },
        body: makeTinyPngHeader(),
      },
      { RESIZE_API_KEY: SECRET },
    );
    expect(res.status).toBe(200);
  });
});

describe('resize-proxy API key hardening', () => {
  const SECRET = 'proxy-secret-resize-key-2026';

  it('keeps /health accessible without credentials and reports 200 when configured, 503 when misconfigured', async () => {
    const misconfigured = await resizeProxyApp.request('http://localhost/health', {}, {});
    expect(misconfigured.status).toBe(503);
    const misJson = (await misconfigured.json()) as { ok: boolean; missing: string[] };
    expect(misJson.ok).toBe(false);
    expect(misJson.missing).toEqual(['RESIZE_PHP_BACKEND', 'RESIZE_API_KEY']);

    const ready = await resizeProxyApp.request(
      'http://localhost/health',
      {},
      { RESIZE_PHP_BACKEND: 'https://php.example.com', RESIZE_API_KEY: SECRET },
    );
    expect(ready.status).toBe(200);
    const readyJson = (await ready.json()) as { ok: boolean; status: string };
    expect(readyJson).toEqual({ ok: true, status: 'ok' });

    const devReady = await resizeProxyApp.request(
      'http://localhost/health',
      {},
      { RESIZE_PHP_BACKEND: 'https://php.example.com', ALLOW_UNAUTHENTICATED_DEV: 'true' },
    );
    expect(devReady.status).toBe(200);
  });

  it('fails closed with HTTP 500 when RESIZE_API_KEY is unset and dev bypass is disabled', async () => {
    const res = await resizeProxyApp.request(
      'http://localhost/resize?w=2',
      { method: 'POST', body: new Uint8Array([1, 2, 3]) },
      { RESIZE_PHP_BACKEND: 'https://php.example.com' },
    );
    expect(res.status).toBe(500);
    const json = (await res.json()) as { error: string };
    expect(json.error).toContain('RESIZE_API_KEY');
  });

  it('allows local dev bypass only when ALLOW_UNAUTHENTICATED_DEV is enabled', async () => {
    const res = await resizeProxyApp.request(
      'http://localhost/resize?w=2',
      { method: 'POST', body: new Uint8Array(0) },
      {
        ALLOW_UNAUTHENTICATED_DEV: '1',
        RESIZE_PHP_BACKEND: 'https://php.example.com',
      },
    );
    // Auth passed, route handler rejected empty body with 400
    expect(res.status).toBe(400);
  });

  it('rejects missing X-Api-Key, wrong X-Api-Key, and ?key= query param with HTTP 401', async () => {
    const env = {
      RESIZE_API_KEY: SECRET,
      RESIZE_PHP_BACKEND: 'https://php.example.com',
    };

    const missingRes = await resizeProxyApp.request(
      'http://localhost/resize?w=2',
      { method: 'POST', body: new Uint8Array([1, 2, 3]) },
      env,
    );
    expect(missingRes.status).toBe(401);

    const wrongRes = await resizeProxyApp.request(
      'http://localhost/resize?w=2',
      {
        method: 'POST',
        headers: { 'X-Api-Key': 'wrong-key' },
        body: new Uint8Array([1, 2, 3]),
      },
      env,
    );
    expect(wrongRes.status).toBe(401);

    const queryKeyRes = await resizeProxyApp.request(
      `http://localhost/resize?w=2&key=${encodeURIComponent(SECRET)}`,
      { method: 'POST', body: new Uint8Array([1, 2, 3]) },
      env,
    );
    expect(queryKeyRes.status).toBe(401);
  });

  it('accepts valid X-Api-Key header and proceeds to route handler', async () => {
    const env = {
      RESIZE_API_KEY: SECRET,
      RESIZE_PHP_BACKEND: 'https://php.example.com',
    };
    const res = await resizeProxyApp.request(
      'http://localhost/resize?w=2',
      {
        method: 'POST',
        headers: { 'X-Api-Key': SECRET },
        body: new Uint8Array(0),
      },
      env,
    );
    // Passes auth gate and reaches empty-body validation (400)
    expect(res.status).toBe(400);
  });
});
