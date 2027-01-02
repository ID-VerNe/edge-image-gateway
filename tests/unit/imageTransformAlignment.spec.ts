import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnvironment } from '../../src/types/env';

const m = vi.hoisted(() => ({
  r2Put: vi.fn(async () => undefined),
  r2Get: vi.fn(async () => null),
  resolveForRead: vi.fn(),
  fetchFromGitHub: vi.fn(),
  alertThrottled: vi.fn(async (..._args: any[]) => undefined),
}));

vi.mock('../../src/utils/r2Cache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/r2Cache')>();
  return {
    r2Cache: {
      generateKey: actual.r2Cache.generateKey,
      get: (...args: any[]) => m.r2Get(...(args as [])),
      put: (...args: any[]) => m.r2Put(...(args as [])),
    },
  };
});

vi.mock('../../src/services/repoRouter', () => ({
  resolveForRead: (...args: any[]) => m.resolveForRead(...args),
}));

vi.mock('../../src/services/github', () => ({
  fetchFromGitHub: (...args: any[]) => m.fetchFromGitHub(...args),
}));

vi.mock('../../src/utils/notifications', () => ({
  alertThrottled: (...args: any[]) => m.alertThrottled(...args),
}));

import { handleImageRequest } from '../../src/routes/image';

const ORIGIN_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

const makeOriginResponse = () =>
  new Response(ORIGIN_BYTES, {
    status: 200,
    headers: { 'Content-Type': 'image/jpeg' },
  });

const createApp = () => {
  const app = new Hono<AppEnvironment>();
  app.get('/*', handleImageRequest);
  return app;
};

const baseEnv = (overrides: Record<string, any> = {}) =>
  ({
    GITHUB_USER: 'u',
    GITHUB_REPO: 'r',
    GITHUB_BRANCH: 'main',
    GITHUB_TOKEN: 't',
    CACHE_TTL_SECONDS: '604800',
    IMAGE_RESIZE_WORKER: { fetch: vi.fn() },
    ...overrides,
  }) as any;

const sendReq = async (url: string, env: any) => {
  const app = createApp();
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(url), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
};

describe('Gateway transform alignment, X-Transform-Adjusted & PHP 413 classification', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    m.r2Get.mockResolvedValue(null);
    m.resolveForRead.mockResolvedValue({
      meta: {
        id: 'repo-1',
        owner: 'u',
        name: 'r',
        branch: 'main',
        status: 'active',
        createdAt: '',
        sizeBytes: 0,
        fileCount: 0,
        capacityLimitBytes: 1e9,
        tokenSecretName: 'GITHUB_TOKEN',
      },
      token: 't',
    });
    m.fetchFromGitHub.mockImplementation(async () => makeOriginResponse());
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('routes quality-only ?q=80 into transform & R2 cache pipeline without alerts', async () => {
    const workerFetch = vi.fn(async (url: string) => {
      expect(new URL(url).searchParams.get('q')).toBe('80');
      return new Response(WEBP_BYTES, {
        status: 200,
        headers: { 'Content-Type': 'image/webp' },
      });
    });

    const res = await sendReq(
      'http://localhost/images/q-only.jpg?q=80',
      baseEnv({ IMAGE_RESIZE_WORKER: { fetch: workerFetch } }),
    );

    expect(res.status).toBe(200);
    expect(workerFetch).toHaveBeenCalledTimes(1);
    expect(m.r2Put).toHaveBeenCalledTimes(1);
    expect((m.r2Put.mock.calls[0] as any[])[1]).toBe('v2/images/q-only.jpg?q=80');
    expect(res.headers.get('X-Transform-Adjusted')).toBeNull();
    expect(m.alertThrottled).not.toHaveBeenCalled();
  });

  it('drops dimension-less ?fit=inside without calling backend and emits X-Transform-Adjusted', async () => {
    const workerFetch = vi.fn();

    const res = await sendReq(
      'http://localhost/images/fit-only.jpg?fit=inside',
      baseEnv({ IMAGE_RESIZE_WORKER: { fetch: workerFetch } }),
    );

    expect(res.status).toBe(200);
    expect(workerFetch).not.toHaveBeenCalled();
    expect(m.r2Get).not.toHaveBeenCalled();
    expect(m.r2Put).not.toHaveBeenCalled();
    expect(res.headers.get('X-Transform-Adjusted')).toBe('fit:dropped(no-dims)');
    expect(m.alertThrottled).not.toHaveBeenCalled();
  });

  it('attaches X-Transform-Adjusted on clamped/dropped requests without polluting shared edge cache', async () => {
    const workerFetch = vi.fn(
      async () =>
        new Response(WEBP_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        }),
    );
    const env = baseEnv({ IMAGE_RESIZE_WORKER: { fetch: workerFetch } });

    // 1. Adjusted request populates canonical edge cache key (?w=4096)
    const res1 = await sendReq('http://localhost/images/diag-cache.jpg?w=99999&fit=crop', env);
    expect(res1.status).toBe(200);
    expect(res1.headers.get('X-Transform-Adjusted')).toBe('w:clamped=4096, fit:dropped');
    expect((m.r2Put.mock.calls[0] as any[])[1]).toBe('v2/images/diag-cache.jpg?w=4096');

    // 2. Clean request hits the same edge cache entry and must NOT receive X-Transform-Adjusted
    const res2 = await sendReq('http://localhost/images/diag-cache.jpg?w=4096', env);
    expect(res2.status).toBe(200);
    expect(res2.headers.get('X-Cache')).toBe('HIT');
    expect(res2.headers.get('X-Transform-Adjusted')).toBeNull();

    // 3. Another adjusted request hits edge cache and still receives X-Transform-Adjusted
    const res3 = await sendReq('http://localhost/images/diag-cache.jpg?w=99999&fit=crop', env);
    expect(res3.status).toBe(200);
    expect(res3.headers.get('X-Cache')).toBe('HIT');
    expect(res3.headers.get('X-Transform-Adjusted')).toBe('w:clamped=4096, fit:dropped');
  });

  it('classifies PHP 413 with X-Resize-Error: input-too-large as unsupported (1d cache, no alert)', async () => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'input image too large: 9000x5000' }), {
          status: 413,
          headers: {
            'Content-Type': 'application/json',
            'X-Resize-Error': 'input-too-large',
          },
        }),
    ) as any;

    const res = await sendReq(
      'http://localhost/images/huge-php.jpg?w=800',
      baseEnv({ RESIZE_PHP_URL: 'https://resize.example.com/resize.php' }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Resize-Fallback')).toBe('unsupported');
    expect(res.headers.get('X-Cache')).toBe('UNSUPPORTED');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=86400');
    expect(m.r2Put).not.toHaveBeenCalled();
    expect(m.alertThrottled).not.toHaveBeenCalled();
  });

  it('keeps PHP 413 without X-Resize-Error: input-too-large in backend outage alert path', async () => {
    globalThis.fetch = vi.fn(
      async () => new Response('413 Request Entity Too Large', { status: 413 }),
    ) as any;

    const res = await sendReq(
      'http://localhost/images/proxy-413.jpg?w=800',
      baseEnv({ RESIZE_PHP_URL: 'https://resize.example.com/resize.php' }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Resize-Fallback')).toBe('backend');
    expect(res.headers.get('X-Cache')).toBe('FALLBACK');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(m.r2Put).not.toHaveBeenCalled();
    expect(m.alertThrottled).toHaveBeenCalledTimes(1);
  });

  it('keeps PHP 415 in backend outage alert path', async () => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'unsupported input format' }), {
          status: 415,
        }),
    ) as any;

    const res = await sendReq(
      'http://localhost/images/php-415.jpg?w=800',
      baseEnv({ RESIZE_PHP_URL: 'https://resize.example.com/resize.php' }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Resize-Fallback')).toBe('backend');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(m.alertThrottled).toHaveBeenCalledTimes(1);
  });

  it('still emits X-Transform-Adjusted when resizing is skipped due to unconfigured backend', async () => {
    const envWithoutResizer = baseEnv({
      IMAGE_RESIZE_WORKER: undefined,
      RESIZE_PHP_URL: undefined,
    });

    const res = await sendReq(
      'http://localhost/images/unconfigured-adj.jpg?w=99999&fit=crop',
      envWithoutResizer,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Resize-Skipped')).toBe('unconfigured');
    expect(res.headers.get('X-Cache')).toBe('SKIP');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(res.headers.get('X-Transform-Adjusted')).toBe('w:clamped=4096, fit:dropped');
    expect(m.r2Put).not.toHaveBeenCalled();
    expect(m.alertThrottled).not.toHaveBeenCalled();
  });

  it('forwards canonical g and DPR-scaled dims to backend and deduplicates ?w=400&dpr=2 with ?w=800 in cache', async () => {
    const workerFetch = vi.fn(async (url: string) => {
      const sp = new URL(url).searchParams;
      expect(sp.get('w')).toBe('800');
      expect(sp.get('h')).toBe('600');
      expect(sp.get('fit')).toBe('cover');
      expect(sp.get('g')).toBe('no');
      expect(sp.has('dpr')).toBe(false);
      return new Response(WEBP_BYTES, {
        status: 200,
        headers: { 'Content-Type': 'image/webp' },
      });
    });
    const env = baseEnv({ IMAGE_RESIZE_WORKER: { fetch: workerFetch } });

    const res1 = await sendReq(
      'http://localhost/images/portrait.jpg?w=400&h=300&fit=cover&gravity=no&dpr=2',
      env,
    );
    expect(res1.status).toBe(200);
    expect(res1.headers.get('X-Cache')).toBe('MISS');
    expect(res1.headers.get('X-Transform-Adjusted')).toBeNull();
    expect((m.r2Put.mock.calls[0] as any[])[1]).toBe(
      'v2/images/portrait.jpg?fit=cover&g=no&h=600&w=800',
    );

    // Equivalent pixel request hits the exact same edge cache entry
    const res2 = await sendReq(
      'http://localhost/images/portrait.jpg?w=800&h=600&fit=cover&g=no',
      env,
    );
    expect(res2.status).toBe(200);
    expect(res2.headers.get('X-Cache')).toBe('HIT');
    expect(workerFetch).toHaveBeenCalledTimes(1);
  });

  it('passes through animated WebP by default without R2 write, and extracts static frame when page=0 or frame=1', async () => {
    const animWebp = new Uint8Array(30);
    animWebp.set([0x52, 0x49, 0x46, 0x46, 0x16, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], 0);
    animWebp.set([0x56, 0x50, 0x38, 0x58, 0x0a, 0, 0, 0], 12);
    animWebp[20] = 0x02; // VP8X animation flag
    animWebp[24] = 99;
    animWebp[27] = 79;

    m.fetchFromGitHub.mockImplementation(
      async () =>
        new Response(animWebp, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        }),
    );

    const workerFetch = vi.fn(async (url: string) => {
      const sp = new URL(url).searchParams;
      expect(sp.get('w')).toBe('300');
      expect(sp.get('page')).toBe('0');
      return new Response(WEBP_BYTES, {
        status: 200,
        headers: { 'Content-Type': 'image/webp' },
      });
    });

    const env = baseEnv({ IMAGE_RESIZE_WORKER: { fetch: workerFetch } });

    // Default request without page=0 passes through animated bytes with 1-day cache and no R2 write
    const passRes = await sendReq('http://localhost/images/anim.webp?w=300', env);
    expect(passRes.status).toBe(200);
    expect(passRes.headers.get('X-Resize-Skipped')).toBe('animated-webp');
    expect(passRes.headers.get('X-Cache')).toBe('SKIP');
    expect(passRes.headers.get('Cache-Control')).toBe('public, max-age=86400');
    expect(new Uint8Array(await passRes.arrayBuffer())).toEqual(animWebp);
    expect(workerFetch).not.toHaveBeenCalled();
    expect(m.r2Put).not.toHaveBeenCalled();

    // Explicit page=0 forwards to worker, caches static variant in R2 with 7-day immutable headers
    const staticRes = await sendReq('http://localhost/images/anim.webp?w=300&page=0', env);
    expect(staticRes.status).toBe(200);
    expect(staticRes.headers.get('X-Resize-Skipped')).toBeNull();
    expect(staticRes.headers.get('X-Cache')).toBe('MISS');
    expect(staticRes.headers.get('Cache-Control')).toBe(
      'public, max-age=604800, s-maxage=604800, immutable',
    );
    expect(workerFetch).toHaveBeenCalledTimes(1);
    expect(m.r2Put).toHaveBeenCalledTimes(1);
    expect((m.r2Put.mock.calls[0] as any[])[1]).toBe('v2/images/anim.webp?page=0&w=300');

    // Alias frame=1 hits the exact same edge cache entry as page=0
    const aliasRes = await sendReq('http://localhost/images/anim.webp?w=300&frame=1', env);
    expect(aliasRes.status).toBe(200);
    expect(aliasRes.headers.get('X-Cache')).toBe('HIT');
    expect(workerFetch).toHaveBeenCalledTimes(1);
  });
});
