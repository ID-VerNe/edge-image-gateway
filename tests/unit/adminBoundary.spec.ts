import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, afterEach } from 'vitest';
import worker from '../../src/index';
import { ADMIN_JS_FILENAME } from '../../src/routes/admin/assets.generated';
import { generateHMAC } from '../../src/utils/hmac';

describe('Exact /admin path boundary across gateway guards', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const baseEnv = {
    EMERGENCY_LOCKDOWN: 'true',
    ENABLE_SIGNATURE: 'true',
    ALLOWED_REFERERS: 'allowed.example',
    SIGN_SECRET: 'dummy-local-sign-secret-16chars',
    ADMIN_EMAILS: 'admin@example.com',
    GITHUB_USER: 'octocat',
    GITHUB_REPO: 'images',
    GITHUB_BRANCH: 'main',
    GITHUB_TOKEN: 'ghp_test_token',
  };

  it('blocks /admin-probe.png with 403 when EMERGENCY_LOCKDOWN=true', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request('https://gateway.local/admin-probe.png', {
        headers: { 'CF-Connecting-IP': '198.51.100.10' },
      }),
      baseEnv as any,
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('blocks /admin_backup/secret.png with 403 when ENABLE_SIGNATURE=true', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request('https://gateway.local/admin_backup/secret.png', {
        headers: { 'CF-Connecting-IP': '198.51.100.11' },
      }),
      {
        ...baseEnv,
        EMERGENCY_LOCKDOWN: 'false',
        ALLOWED_REFERERS: '',
      } as any,
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('blocks /admin-probe.png with 403 when ALLOWED_REFERERS is active and Referer is disallowed or empty', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const refererOnlyEnv = {
      ...baseEnv,
      EMERGENCY_LOCKDOWN: 'false',
      ENABLE_SIGNATURE: 'false',
      ALLOWED_REFERERS: 'allowed.example',
    };

    const ctx1 = createExecutionContext();
    const resEmpty = await worker.fetch(
      new Request('https://gateway.local/admin-probe.png', {
        headers: { 'CF-Connecting-IP': '198.51.100.12' },
      }),
      refererOnlyEnv as any,
      ctx1,
    );
    await waitOnExecutionContext(ctx1);
    expect(resEmpty.status).toBe(403);

    const ctx2 = createExecutionContext();
    const resBadRef = await worker.fetch(
      new Request('https://gateway.local/admin-probe.png', {
        headers: {
          'CF-Connecting-IP': '198.51.100.12',
          Referer: 'https://evil.example/page',
        },
      }),
      refererOnlyEnv as any,
      ctx2,
    );
    await waitOnExecutionContext(ctx2);
    expect(resBadRef.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('counts 404s on /admin-missing-*.png and bans the IP with 403 after 20 misses', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('Not Found', { status: 404 }),
    );

    const openEnv = {
      ...baseEnv,
      EMERGENCY_LOCKDOWN: 'false',
      ENABLE_SIGNATURE: 'false',
      ALLOWED_REFERERS: '',
      RATE_LIMIT_PER_MIN: '500',
    };
    const ip = '198.51.100.77';

    for (let i = 0; i < 21; i++) {
      const ctx = createExecutionContext();
      const res = await worker.fetch(
        new Request(`https://gateway.local/admin-missing-${i}.png`, {
          headers: { 'CF-Connecting-IP': ip },
        }),
        openEnv as any,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(404);
    }

    const ctxBan = createExecutionContext();
    const bannedRes = await worker.fetch(
      new Request('https://gateway.local/admin-missing-21.png', {
        headers: { 'CF-Connecting-IP': ip },
      }),
      openEnv as any,
      ctxBan,
    );
    await waitOnExecutionContext(ctxBan);
    expect(bannedRes.status).toBe(403);
    expect(await bannedRes.text()).toContain('Temporarily banned');
  });

  it('does not apply relaxed admin CSP to non-admin /admin* responses, while keeping /admin and /admin/* working', async () => {
    // 1. /admin/assets/:filename passes through public guards even under lockdown
    const ctxAsset = createExecutionContext();
    const assetRes = await worker.fetch(
      new Request(`https://gateway.local/admin/assets/${ADMIN_JS_FILENAME}`, {
        headers: { 'CF-Connecting-IP': '198.51.100.20' },
      }),
      baseEnv as any,
      ctxAsset,
    );
    await waitOnExecutionContext(ctxAsset);
    expect(assetRes.status).toBe(200);

    // 2. /admin and /admin/ reach adminAuthGuard (401 when unauthenticated, bypassing public guards)
    for (const adminPath of ['/admin', '/admin/']) {
      const ctxUnauth = createExecutionContext();
      const unauthRes = await worker.fetch(
        new Request(`https://gateway.local${adminPath}`, {
          headers: { 'CF-Connecting-IP': '198.51.100.21', Accept: 'text/html' },
        }),
        baseEnv as any,
        ctxUnauth,
      );
      await waitOnExecutionContext(ctxUnauth);
      expect(unauthRes.status).toBe(401);
    }

    // Authenticated /admin returns 200 with admin CSP
    const exp = Math.floor(Date.now() / 1000) + 300;
    const sig = await generateHMAC(`session:admin@example.com|${exp}`, baseEnv.SIGN_SECRET);
    const sessionCookie = `admin_session=admin@example.com.${exp}.${sig}`;

    const ctxAuth = createExecutionContext();
    const authRes = await worker.fetch(
      new Request('https://gateway.local/admin', {
        headers: {
          'CF-Connecting-IP': '198.51.100.21',
          Cookie: sessionCookie,
          Accept: 'text/html',
        },
      }),
      baseEnv as any,
      ctxAuth,
    );
    await waitOnExecutionContext(ctxAuth);
    expect(authRes.status).toBe(200);
    expect(authRes.headers.get('Content-Security-Policy') || '').toContain(
      "script-src 'self' 'unsafe-inline'",
    );

    // 3. /admin/api/stats passes public guards and reaches adminAuthGuard (401 when unauthenticated)
    const ctxApi = createExecutionContext();
    const apiRes = await worker.fetch(
      new Request('https://gateway.local/admin/api/stats', {
        headers: { 'CF-Connecting-IP': '198.51.100.22' },
      }),
      baseEnv as any,
      ctxApi,
    );
    await waitOnExecutionContext(ctxApi);
    expect(apiRes.status).toBe(401);

    // 4. Non-admin /admin-probe.html gets strict CSP (not unsafe-inline script-src)
    const ctxNonAdmin = createExecutionContext();
    const nonAdminRes = await worker.fetch(
      new Request('https://gateway.local/admin-probe.html', {
        headers: { 'CF-Connecting-IP': '198.51.100.23' },
      }),
      baseEnv as any,
      ctxNonAdmin,
    );
    await waitOnExecutionContext(ctxNonAdmin);
    expect(nonAdminRes.status).toBe(403);
    expect(nonAdminRes.headers.get('Content-Security-Policy') || '').not.toContain(
      "script-src 'self' 'unsafe-inline'",
    );
  });
});
