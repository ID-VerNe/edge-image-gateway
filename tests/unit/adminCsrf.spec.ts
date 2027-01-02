import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Hono } from 'hono';
import worker from '../../src/index';
import { adminCsrfGuard } from '../../src/middleware/adminCsrf';
import { AppEnvironment } from '../../src/types/env';
import { generateHMAC } from '../../src/utils/hmac';

describe('adminCsrfGuard unit tests', () => {
  const createGuardApp = (withBearerToken = false) => {
    const app = new Hono<AppEnvironment>();
    if (withBearerToken) {
      app.use('/admin/api/*', async (c, next) => {
        c.set('tokenInfo', {
          id: 'tok-1',
          name: 'ci-bot',
          permissions: ['read', 'write', 'delete'],
        } as any);
        await next();
      });
    }
    app.use('/admin/api/*', adminCsrfGuard);
    app.all('/admin/api/*', (c) => c.json({ ok: true }));
    return app;
  };

  it('rejects Sec-Fetch-Site: cross-site and same-site on POST/PUT/PATCH/DELETE with 403 and Cache-Control: no-store', async () => {
    const app = createGuardApp();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const site of ['cross-site', 'same-site', 'none']) {
        const res = await app.fetch(
          new Request('https://img.example.com/admin/api/stats/tokens', {
            method,
            headers: {
              'Sec-Fetch-Site': site,
              Origin: 'https://img.example.com',
              'Content-Type': 'application/json',
            },
            body: method === 'DELETE' ? undefined : JSON.stringify({ name: 'x' }),
          }),
        );
        expect(res.status).toBe(403);
        expect(res.headers.get('Cache-Control')).toContain('no-store');
        const data: any = await res.json();
        expect(data.error).toBe('Forbidden: CSRF check failed');
      }
    }
  });

  it('rejects mismatched Origin, Origin: null, mismatched Referer, and missing origin headers (fail closed)', async () => {
    const app = createGuardApp();

    const badCases: Array<Record<string, string>> = [
      {
        Origin: 'https://untrusted.example.org',
        'Content-Type': 'application/json',
      },
      {
        Origin: 'https://sibling.example.com',
        'Content-Type': 'application/json',
      },
      {
        Origin: 'http://img.example.com', // scheme mismatch
        'Content-Type': 'application/json',
      },
      {
        Origin: 'https://img.example.com:8443', // port mismatch
        'Content-Type': 'application/json',
      },
      {
        Origin: 'null',
        Referer: 'https://img.example.com/admin', // must not fall back when Origin is present
        'Content-Type': 'application/json',
      },
      {
        Referer: 'https://evil.example.org/page',
        'Content-Type': 'application/json',
      },
      {
        // Missing Origin, Referer, and Sec-Fetch-Site -> fail closed
        'Content-Type': 'application/json',
      },
    ];

    for (const headers of badCases) {
      const res = await app.fetch(
        new Request('https://img.example.com/admin/api/stats/tokens', {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: 'test' }),
        }),
      );
      expect(res.status).toBe(403);
      expect(res.headers.get('Cache-Control')).toContain('no-store');
    }
  });

  it('enforces Content-Type on POST/PUT/PATCH endpoints', async () => {
    const app = createGuardApp();
    const sameOriginHeaders = {
      Origin: 'https://img.example.com',
      'Sec-Fetch-Site': 'same-origin',
    };

    // text/plain on JSON endpoint -> 403
    const textPlainRes = await app.fetch(
      new Request('https://img.example.com/admin/api/stats/tokens', {
        method: 'POST',
        headers: { ...sameOriginHeaders, 'Content-Type': 'text/plain' },
        body: JSON.stringify({ name: 'bad' }),
      }),
    );
    expect(textPlainRes.status).toBe(403);

    // multipart/form-data on non-upload endpoint -> 403
    const wrongMultipartRes = await app.fetch(
      new Request('https://img.example.com/admin/api/stats/tokens', {
        method: 'POST',
        headers: {
          ...sameOriginHeaders,
          'Content-Type': 'multipart/form-data; boundary=---abc',
        },
        body: '---abc--',
      }),
    );
    expect(wrongMultipartRes.status).toBe(403);

    // application/json on upload endpoint -> 403
    const jsonUploadRes = await app.fetch(
      new Request('https://img.example.com/admin/api/upload', {
        method: 'POST',
        headers: { ...sameOriginHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );
    expect(jsonUploadRes.status).toBe(403);

    // multipart/form-data on /admin/api/upload -> 200
    const validUploadRes = await app.fetch(
      new Request('https://img.example.com/admin/api/upload', {
        method: 'POST',
        headers: {
          ...sameOriginHeaders,
          'Content-Type': 'multipart/form-data; boundary=---abc',
        },
        body: '---abc--',
      }),
    );
    expect(validUploadRes.status).toBe(200);

    // Empty-body POST on no-body routes -> 200
    for (const noBodyPath of [
      '/admin/api/cache/purge',
      '/admin/api/repos/repo-1/sync',
      '/admin/api/repos/migrations/job-123/resume',
    ]) {
      const okNoBody = await app.fetch(
        new Request(`https://img.example.com${noBodyPath}`, {
          method: 'POST',
          headers: sameOriginHeaders,
        }),
      );
      expect(okNoBody.status).toBe(200);

      // Non-empty body without Content-Type on no-body route -> 403
      const badNonEmpty = await app.fetch(
        new Request(`https://img.example.com${noBodyPath}`, {
          method: 'POST',
          headers: sameOriginHeaders,
          body: 'unexpected-body',
        }),
      );
      expect(badNonEmpty.status).toBe(403);

      // text/plain on no-body route -> 403
      const badTextPlain = await app.fetch(
        new Request(`https://img.example.com${noBodyPath}`, {
          method: 'POST',
          headers: { ...sameOriginHeaders, 'Content-Type': 'text/plain' },
        }),
      );
      expect(badTextPlain.status).toBe(403);
    }

    // Same-origin DELETE without Content-Type -> 200
    const deleteRes = await app.fetch(
      new Request('https://img.example.com/admin/api/stats/tokens/tok-1', {
        method: 'DELETE',
        headers: sameOriginHeaders,
      }),
    );
    expect(deleteRes.status).toBe(200);
  });

  it('allows safe GET requests and Bearer token mutations without browser headers', async () => {
    const cookieApp = createGuardApp(false);
    const getRes = await cookieApp.fetch(
      new Request('https://img.example.com/admin/api/stats', { method: 'GET' }),
    );
    expect(getRes.status).toBe(200);

    const bearerApp = createGuardApp(true);
    const postRes = await bearerApp.fetch(
      new Request('https://img.example.com/admin/api/stats/tokens', {
        method: 'POST',
        body: JSON.stringify({ name: 'cli' }),
      }),
    );
    expect(postRes.status).toBe(200);
  });
});

describe('Admin API CSRF integration against worker.fetch (src/index.ts)', () => {
  const secret = 'dummy-local-sign-secret-16chars';
  const adminEmail = 'admin@example.com';

  const makeSessionCookie = async () => {
    const exp = Math.floor(Date.now() / 1000) + 300;
    const sig = await generateHMAC(`session:${adminEmail}|${exp}`, secret);
    return `admin_session=${adminEmail}.${exp}.${sig}`;
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('blocks cross-site and sibling-subdomain POST /admin/api/stats/tokens without touching D1', async () => {
    const sessionCookie = await makeSessionCookie();
    const prepareSpy = vi.fn(() => ({
      bind: () => ({
        run: async () => ({ success: true }),
        first: async () => null,
        all: async () => ({ results: [] }),
      }),
    }));

    const env = {
      ADMIN_EMAILS: adminEmail,
      SIGN_SECRET: secret,
      DB: { prepare: prepareSpy },
    };

    // Cross-site text/plain POST
    const ctx1 = createExecutionContext();
    const res1 = await worker.fetch(
      new Request('https://img.example.com/admin/api/stats/tokens', {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          Origin: 'https://untrusted.example.org',
          'Sec-Fetch-Site': 'cross-site',
          'Content-Type': 'text/plain',
        },
        body: JSON.stringify({ name: 'csrf-cross-site-marker', scopes: ['read'] }),
      }),
      env as any,
      ctx1,
    );
    await waitOnExecutionContext(ctx1);
    expect(res1.status).toBe(403);
    expect(res1.headers.get('Cache-Control')).toContain('no-store');
    expect(prepareSpy).not.toHaveBeenCalled();

    // Sibling-subdomain same-site POST
    const ctx2 = createExecutionContext();
    const res2 = await worker.fetch(
      new Request('https://img.example.com/admin/api/stats/tokens', {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          Origin: 'https://sibling.example.com',
          'Sec-Fetch-Site': 'same-site',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'csrf-sibling-marker', scopes: ['read'] }),
      }),
      env as any,
      ctx2,
    );
    await waitOnExecutionContext(ctx2);
    expect(res2.status).toBe(403);
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  it('blocks cross-site empty-body POST /admin/api/cache/purge and allows same-origin purge', async () => {
    const sessionCookie = await makeSessionCookie();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));

    const env = {
      ADMIN_EMAILS: adminEmail,
      SIGN_SECRET: secret,
      CF_ZONE_ID: 'zone-123',
      CF_API_TOKEN: 'cf-token-123',
    };

    const ctxBlocked = createExecutionContext();
    const blockedRes = await worker.fetch(
      new Request('https://img.example.com/admin/api/cache/purge', {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          Origin: 'https://untrusted.example.org',
          'Sec-Fetch-Site': 'cross-site',
        },
      }),
      env as any,
      ctxBlocked,
    );
    await waitOnExecutionContext(ctxBlocked);
    expect(blockedRes.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();

    const ctxAllowed = createExecutionContext();
    const allowedRes = await worker.fetch(
      new Request('https://img.example.com/admin/api/cache/purge', {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          Origin: 'https://img.example.com',
          'Sec-Fetch-Site': 'same-origin',
        },
      }),
      env as any,
      ctxAllowed,
    );
    await waitOnExecutionContext(ctxAllowed);
    expect(allowedRes.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('allows same-origin Admin UI POST /admin/api/stats/tokens and Bearer token POST without browser headers', async () => {
    const sessionCookie = await makeSessionCookie();
    const bearerToken = 'gw_test_bearer_token_123456';

    const dbMock = {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          first: async () => {
            if (sql.includes('FROM auth_tokens') && args[0] === bearerToken) {
              return {
                token: bearerToken,
                name: 'cli-client',
                permissions: JSON.stringify(['read', 'write', 'delete']),
                path_prefix: null,
                created_at: '2026-01-01T00:00:00Z',
                expires_at: null,
                last_used_at: null,
              };
            }
            return null;
          },
          run: async () => ({ success: true }),
          all: async () => ({ results: [] }),
        }),
      }),
    };

    const env = {
      ADMIN_EMAILS: adminEmail,
      SIGN_SECRET: secret,
      DB: dbMock,
    };

    // 1. Same-origin cookie Admin UI request
    const ctxUi = createExecutionContext();
    const uiRes = await worker.fetch(
      new Request('https://img.example.com/admin/api/stats/tokens', {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          Origin: 'https://img.example.com',
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'legit-ui-token', permissions: ['read'] }),
      }),
      env as any,
      ctxUi,
    );
    await waitOnExecutionContext(ctxUi);
    expect(uiRes.status).toBe(200);

    // 2. Bearer API token request without Origin/Referer/Sec-Fetch-Site
    const ctxBearer = createExecutionContext();
    const bearerRes = await worker.fetch(
      new Request('https://img.example.com/admin/api/files/sign', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ path: '/private/sample.png', expiresIn: 300 }),
      }),
      env as any,
      ctxBearer,
    );
    await waitOnExecutionContext(ctxBearer);
    expect(bearerRes.status).toBe(200);
    const signedData: any = await bearerRes.json();
    expect(signedData.url).toContain('sig=');
  });
});
