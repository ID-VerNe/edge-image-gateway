import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnvironment } from '../../src/types/env';

const m = vi.hoisted(() => ({
  fetchFromGitHub: vi.fn(),
  resolveForRead: vi.fn(),
  getRepoById: vi.fn(),
}));

vi.mock('../../src/services/github', () => ({
  fetchFromGitHub: (...args: any[]) => m.fetchFromGitHub(...(args as [])),
  githubService: {
    fetchRaw: vi.fn(),
  },
}));

vi.mock('../../src/services/repoRouter', () => ({
  resolveForRead: (...args: any[]) => m.resolveForRead(...(args as [])),
  getRepoById: (...args: any[]) => m.getRepoById(...(args as [])),
  resolveForWrite: vi.fn(),
}));

import previewApi from '../../src/routes/admin/api/files/preview';

const REPO_V1 = {
  meta: { id: 'v1', owner: 'org', name: 'bucket-v1', branch: 'main', status: 'full' },
  token: 'ghp_v1',
};

const requestPreview = async (url: string, env: any = {}, tokenInfo?: any) => {
  const app = new Hono<AppEnvironment>();
  if (tokenInfo) {
    app.use('*', async (c, next) => {
      c.set('tokenInfo' as any, tokenInfo);
      await next();
    });
  }
  app.route('/admin/api/files/preview', previewApi);
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(url), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
};

describe('GET /admin/api/files/preview authenticated admin preview & download proxy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.resolveForRead.mockResolvedValue(REPO_V1);
    m.getRepoById.mockResolvedValue(REPO_V1);
  });

  it('streams private/protected assets with private Cache-Control and bypasses caches.default', async () => {
    const cachePutSpy = vi.spyOn(caches.default, 'put');
    const cacheMatchSpy = vi.spyOn(caches.default, 'match');
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    m.fetchFromGitHub.mockResolvedValue(
      new Response(pngBytes, {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      }),
    );

    const res = await requestPreview(
      'http://localhost/admin/api/files/preview?path=private/secret.png',
      {
        ENABLE_SIGNATURE: 'true',
      },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=60');
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Content-Disposition')).toBeNull();
    expect(cacheMatchSpy).not.toHaveBeenCalled();
    expect(cachePutSpy).not.toHaveBeenCalled();
    const buf = new Uint8Array(await res.arrayBuffer());
    expect(buf).toEqual(pngBytes);
  });

  it('supports download=1 with RFC 5987 Content-Disposition attachment and skips resizing', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    m.fetchFromGitHub.mockResolvedValue(
      new Response(bytes, { status: 200, headers: { 'Content-Type': 'image/jpeg' } }),
    );

    const res = await requestPreview(
      'http://localhost/admin/api/files/preview?path=folder/my%20photo.jpg&w=300&download=1',
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=60');
    const cd = res.headers.get('Content-Disposition') || '';
    expect(cd).toContain('attachment;');
    expect(cd).toContain('my photo.jpg');
    expect(cd).toContain("filename*=UTF-8''my%20photo.jpg");
  });

  it('reuses R2 cached resized variants when resize params are requested', async () => {
    const cachedVariant = new Uint8Array([9, 8, 7, 6]);
    const r2Get = vi.fn(async () => ({
      body: cachedVariant,
      httpMetadata: { contentType: 'image/webp' },
      httpEtag: '"etag-r2"',
      writeHttpMetadata: (headers: Headers) => {
        headers.set('Content-Type', 'image/webp');
      },
    }));

    const res = await requestPreview(
      'http://localhost/admin/api/files/preview?path=private/thumb.png&w=300&q=70',
      {
        CACHE_BUCKET: { get: r2Get, put: vi.fn() },
      },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=60');
    expect(res.headers.get('X-Cache')).toBe('R2-HIT');
    expect(r2Get).toHaveBeenCalledTimes(1);
    expect(m.fetchFromGitHub).not.toHaveBeenCalled();
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(cachedVariant);
  });

  it('enforces token pathPrefix (403), validates path traversal (400), and supports repoId override (404 if unknown)', async () => {
    const badPath = await requestPreview(
      'http://localhost/admin/api/files/preview?path=../etc/passwd',
    );
    expect(badPath.status).toBe(400);

    const denied = await requestPreview(
      'http://localhost/admin/api/files/preview?path=other/secret.png',
      {},
      { pathPrefix: 'allowed/' },
    );
    expect(denied.status).toBe(403);

    m.getRepoById.mockResolvedValueOnce(null);
    const missingRepo = await requestPreview(
      'http://localhost/admin/api/files/preview?path=a.png&repoId=ghost',
    );
    expect(missingRepo.status).toBe(404);
  });
});
