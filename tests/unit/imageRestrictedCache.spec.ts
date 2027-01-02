import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import worker from '../../src/index';
import { generateHMAC } from '../../src/utils/hmac';
import { createMockR2Bucket } from '../helpers/mockR2';
import { resetInflightResizesForTests } from '../../src/routes/image';

const TEST_SECRET = 'test-signing-secret-1234567890';
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x0c, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

const makeEnv = (overrides: Record<string, any> = {}) =>
  ({
    GITHUB_USER: 'owner',
    GITHUB_REPO: 'repo',
    GITHUB_BRANCH: 'main',
    GITHUB_TOKEN: 'ghp_test',
    SIGN_SECRET: TEST_SECRET,
    CACHE_TTL_SECONDS: '604800',
    RATE_LIMIT_PER_MIN: '600',
    ENABLE_SIGNATURE: 'false',
    EMERGENCY_LOCKDOWN: 'false',
    ALLOWED_REFERERS: '',
    ENVIRONMENT: 'production',
    ...overrides,
  }) as any;

describe('Restricted & signed image Cache-Control headers', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetInflightResizesForTests();
  });

  it('emits private, no-store on signed /private/, /draft/, and /raw/ responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(PNG_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/png', ETag: '"gh-etag-1"' },
        }),
    );

    const exp = Math.floor(Date.now() / 1000) + 60;
    for (const path of ['/private/example.png', '/draft/example.png', '/raw/example.png']) {
      const sig = await generateHMAC(`${path}|${exp}`, TEST_SECRET);
      const ctx = createExecutionContext();
      const res = await worker.fetch(
        new Request(`https://gateway.example${path}?sig=${sig}&exp=${exp}`),
        makeEnv(),
        ctx,
      );
      await waitOnExecutionContext(ctx);

      const cc = (res.headers.get('Cache-Control') || '').toLowerCase();
      expect(res.status).toBe(200);
      expect(cc).not.toContain('public');
      expect(cc).not.toContain('s-maxage');
      expect(cc).not.toContain('immutable');
      expect(cc).toBe('private, no-store');
    }
  });

  it('emits private, no-store on /private/ R2-HIT and when ENABLE_SIGNATURE or EMERGENCY_LOCKDOWN is true', async () => {
    const r2 = createMockR2Bucket();
    await r2.put('v2/private/r2hit.png?w=200', WEBP_BYTES, {
      httpMetadata: { contentType: 'image/webp' },
      customMetadata: { etag: '"r2-priv-1"' },
    });

    const exp = Math.floor(Date.now() / 1000) + 60;
    const sig = await generateHMAC(`/private/r2hit.png|${exp}`, TEST_SECRET);
    const ctx1 = createExecutionContext();
    const resR2 = await worker.fetch(
      new Request(`https://gateway.example/private/r2hit.png?w=200&sig=${sig}&exp=${exp}`),
      makeEnv({ CACHE_BUCKET: r2 }),
      ctx1,
    );
    await waitOnExecutionContext(ctx1);

    expect(resR2.status).toBe(200);
    expect(resR2.headers.get('X-Cache')).toBe('R2-HIT');
    expect(resR2.headers.get('Cache-Control')).toBe('private, no-store');

    // Lockdown mode
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(PNG_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } }),
    );
    const sigPub = await generateHMAC(`/public/lockdown.png|${exp}`, TEST_SECRET);
    const ctx2 = createExecutionContext();
    const resLockdown = await worker.fetch(
      new Request(`https://gateway.example/public/lockdown.png?sig=${sigPub}&exp=${exp}`),
      makeEnv({ EMERGENCY_LOCKDOWN: 'true' }),
      ctx2,
    );
    await waitOnExecutionContext(ctx2);

    expect(resLockdown.status).toBe(200);
    expect(resLockdown.headers.get('Cache-Control')).toBe('private, no-store');

    // ENABLE_SIGNATURE=true with trusted referer bypass still emits private, no-store
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(PNG_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } }),
    );
    const ctx3 = createExecutionContext();
    const resSigEnabled = await worker.fetch(
      new Request('https://gateway.example/public/trusted.png', {
        headers: { Referer: 'https://trusted.example/page', 'Sec-Fetch-Dest': 'image' },
      }),
      makeEnv({ ENABLE_SIGNATURE: 'true', ALLOWED_REFERERS: 'trusted.example' }),
      ctx3,
    );
    await waitOnExecutionContext(ctx3);

    expect(resSigEnabled.status).toBe(200);
    expect(resSigEnabled.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('keeps public, max-age, s-maxage, immutable for public unsigned images', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(PNG_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } }),
    );
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request('https://gateway.example/public/open-image.png'),
      makeEnv(),
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe(
      'public, max-age=604800, s-maxage=604800, immutable',
    );
  });
});
