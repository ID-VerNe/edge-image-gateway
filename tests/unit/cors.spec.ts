import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import worker from '../../src/index';
import { resolveImageCorsPolicy } from '../../src/utils/cors';
import { resetInflightResizesForTests } from '../../src/routes/image';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const makeEnv = (overrides: Record<string, any> = {}) =>
  ({
    GITHUB_USER: 'owner',
    GITHUB_REPO: 'repo',
    GITHUB_BRANCH: 'main',
    GITHUB_TOKEN: 'ghp_test',
    SIGN_SECRET: 'test-signing-secret-1234567890',
    CACHE_TTL_SECONDS: '604800',
    RATE_LIMIT_PER_MIN: '600',
    ENABLE_SIGNATURE: 'false',
    EMERGENCY_LOCKDOWN: 'false',
    ALLOWED_REFERERS: '',
    ENVIRONMENT: 'production',
    ...overrides,
  }) as any;

describe('Configurable CORS headers & OPTIONS preflight', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetInflightResizesForTests();
  });

  it('resolveImageCorsPolicy handles wildcard, allowlist, ALLOWED_REFERERS fallback, none, and malformed origins', () => {
    // Both unset -> wildcard without Vary: Origin
    expect(resolveImageCorsPolicy('https://a.example', { ALLOWED_REFERERS: '' })).toEqual({
      allowOrigin: '*',
      varyOrigin: false,
    });

    // Explicit wildcard
    expect(
      resolveImageCorsPolicy('https://a.example', {
        ALLOWED_REFERERS: 'a.example',
        CORS_ALLOW_ORIGIN: '*',
      }),
    ).toEqual({ allowOrigin: '*', varyOrigin: false });

    // Explicit none
    expect(
      resolveImageCorsPolicy('https://a.example', {
        ALLOWED_REFERERS: '',
        CORS_ALLOW_ORIGIN: 'none',
      }),
    ).toEqual({ allowOrigin: null, varyOrigin: false });

    // Explicit allowlist
    expect(
      resolveImageCorsPolicy('https://app.example.com', {
        ALLOWED_REFERERS: '',
        CORS_ALLOW_ORIGIN: 'https://app.example.com, partner.org',
      }),
    ).toEqual({ allowOrigin: 'https://app.example.com', varyOrigin: true });

    expect(
      resolveImageCorsPolicy('https://sub.partner.org', {
        ALLOWED_REFERERS: '',
        CORS_ALLOW_ORIGIN: 'https://app.example.com, partner.org',
      }),
    ).toEqual({ allowOrigin: 'https://sub.partner.org', varyOrigin: true });

    // Disallowed, null, or malformed origin
    expect(
      resolveImageCorsPolicy('https://evil.example', {
        ALLOWED_REFERERS: '',
        CORS_ALLOW_ORIGIN: 'https://app.example.com',
      }),
    ).toEqual({ allowOrigin: null, varyOrigin: false });

    expect(
      resolveImageCorsPolicy('null', {
        ALLOWED_REFERERS: 'example.com',
      }),
    ).toEqual({ allowOrigin: null, varyOrigin: false });

    // Fallback to ALLOWED_REFERERS
    expect(
      resolveImageCorsPolicy('https://blog.example.com', {
        ALLOWED_REFERERS: 'example.com',
      }),
    ).toEqual({ allowOrigin: 'https://blog.example.com', varyOrigin: true });
  });

  it('handles OPTIONS preflight even when ENABLE_SIGNATURE=true and omits CORS on /admin/*', async () => {
    const env = makeEnv({
      ENABLE_SIGNATURE: 'true',
      ALLOWED_REFERERS: 'site-a.example',
      CORS_ALLOW_ORIGIN: 'https://site-a.example',
    });

    const ctx1 = createExecutionContext();
    const preflight = await worker.fetch(
      new Request('https://gateway.example/images/photo.png', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://site-a.example',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'If-None-Match',
        },
      }),
      env,
      ctx1,
    );
    await waitOnExecutionContext(ctx1);

    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('https://site-a.example');
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('GET, HEAD, OPTIONS');
    expect(preflight.headers.get('Access-Control-Max-Age')).toBe('86400');
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toBe('If-None-Match');
    expect(preflight.headers.get('Access-Control-Allow-Credentials')).toBeNull();
    expect(preflight.headers.get('Vary')).toContain('Origin');

    // /admin/* does not receive image CORS headers
    const ctx2 = createExecutionContext();
    const adminOptions = await worker.fetch(
      new Request('https://gateway.example/admin/api/files', {
        method: 'OPTIONS',
        headers: { Origin: 'https://site-a.example' },
      }),
      env,
      ctx2,
    );
    await waitOnExecutionContext(ctx2);

    expect(adminOptions.status).toBe(401);
    expect(adminOptions.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('keeps Edge Cache origin-neutral across two different allowed origins', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(PNG_BYTES, {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Access-Control-Allow-Origin': 'https://upstream-poison.example',
        },
      }),
    );

    const env = makeEnv({
      ALLOWED_REFERERS: 'site-a.example,site-b.example',
      CORS_ALLOW_ORIGIN: 'https://site-a.example,https://site-b.example',
    });

    const ctxA = createExecutionContext();
    const resA = await worker.fetch(
      new Request('https://gateway.example/images/cors-cache-shared.png', {
        headers: { Origin: 'https://site-a.example' },
      }),
      env,
      ctxA,
    );
    await waitOnExecutionContext(ctxA);

    expect(resA.status).toBe(200);
    expect(resA.headers.get('Access-Control-Allow-Origin')).toBe('https://site-a.example');
    expect(resA.headers.get('Vary')).toContain('Origin');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const ctxB = createExecutionContext();
    const resB = await worker.fetch(
      new Request('https://gateway.example/images/cors-cache-shared.png', {
        headers: { Origin: 'https://site-b.example' },
      }),
      env,
      ctxB,
    );
    await waitOnExecutionContext(ctxB);

    expect(resB.status).toBe(200);
    expect(resB.headers.get('X-Cache')).toBe('HIT');
    expect(resB.headers.get('Access-Control-Allow-Origin')).toBe('https://site-b.example');
    expect(resB.headers.get('Vary')).toContain('Origin');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
