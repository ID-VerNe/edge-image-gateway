// @ts-ignore
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, afterEach } from 'vitest';
import app from '../src/index';
import { clearJwksCache } from '../src/middleware/adminAuth';
import { generateHMAC } from '../src/utils/hmac';

const createThrowingEnv = (environment?: string) => {
  const env: Record<string, unknown> = {};
  if (environment !== undefined) {
    env.ENVIRONMENT = environment;
  }
  Object.defineProperty(env, 'GITHUB_USER', {
    enumerable: true,
    get() {
      throw new Error('sensitive internal secret failure');
    },
  });
  return env as any;
};

describe('Edge Image Gateway Worker', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    clearJwksCache();
  });

  it('responds with 503 on /healthz when required config is missing', async () => {
    const request = new Request('http://localhost/healthz');
    const ctx = createExecutionContext();

    // We pass empty environment since healthz checks required bindings
    const response = await app.fetch(request, {} as any, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(503);
    const body: any = await response.json();
    // 空环境必然缺少 GITHUB_USER 等必填项 → ok=false + config_error
    expect(body.ok).toBe(false);
    expect(body.version).toBe('1.0.0');
    expect(body.status).toBe('config_error');
    expect(Array.isArray(body.warnings)).toBe(true);
    expect(body.warnings.some((w: string) => w.includes('ADMIN_EMAILS'))).toBe(true);
    expect(body.warnings.some((w: string) => w.includes('DB'))).toBe(true);
  });

  it('reports non-secret warnings on /healthz when ADMIN_EMAILS or DB is missing, and omits warnings when configured', async () => {
    const coreEnv = {
      GITHUB_USER: 'owner',
      GITHUB_REPO: 'repo',
      GITHUB_BRANCH: 'main',
      GITHUB_TOKEN: 'ghp_secret_value_should_not_leak',
      SIGN_SECRET: 'sign_secret_value_should_not_leak',
    };

    const ctx1 = createExecutionContext();
    const resMissing = await app.fetch(
      new Request('http://localhost/healthz'),
      coreEnv as any,
      ctx1,
    );
    await waitOnExecutionContext(ctx1);
    expect(resMissing.status).toBe(200);
    const bodyMissing: any = await resMissing.json();
    expect(bodyMissing.ok).toBe(true);
    expect(bodyMissing.warnings).toHaveLength(2);
    expect(JSON.stringify(bodyMissing)).not.toContain('ghp_secret_value_should_not_leak');
    expect(JSON.stringify(bodyMissing)).not.toContain('sign_secret_value_should_not_leak');

    const ctx2 = createExecutionContext();
    const resComplete = await app.fetch(
      new Request('http://localhost/healthz'),
      {
        ...coreEnv,
        ADMIN_EMAILS: 'secret-admin@example.com',
        CF_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
        CF_ACCESS_AUD: 'aud-secret-tag',
        DB: {},
      } as any,
      ctx2,
    );
    await waitOnExecutionContext(ctx2);
    expect(resComplete.status).toBe(200);
    const bodyComplete: any = await resComplete.json();
    expect(bodyComplete.ok).toBe(true);
    expect(bodyComplete.warnings).toBeUndefined();
    expect(JSON.stringify(bodyComplete)).not.toContain('secret-admin@example.com');
    expect(JSON.stringify(bodyComplete)).not.toContain('aud-secret-tag');
  });

  it('responds with 200 on /healthz when required config is present', async () => {
    const request = new Request('http://localhost/healthz');
    const ctx = createExecutionContext();

    const response = await app.fetch(
      request,
      {
        GITHUB_USER: 'octocat',
        GITHUB_REPO: 'images',
        GITHUB_TOKEN: 'ghp_test_token',
        ADMIN_EMAILS: 'admin@example.test',
        SIGN_SECRET: 'inert-test-secret-at-least-16-chars',
      } as any,
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(200);
    const body: any = await response.json();
    expect(body.ok).toBe(true);
    expect(body.status).toBe('ok');
  });

  describe('app.onError fail-closed error handling', () => {
    it('hides message and stack when ENVIRONMENT is undefined', async () => {
      const ctx = createExecutionContext();
      const res = await app.fetch(
        new Request('http://localhost/healthz'),
        createThrowingEnv(undefined),
        ctx,
      );
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(500);
      const body: any = await res.json();
      expect(body.error).toBe('Internal Server Error');
      expect(body.errorId).toBeTruthy();
      expect(body.message).toBeUndefined();
      expect(body.stack).toBeUndefined();
    });

    it('hides message and stack when ENVIRONMENT is production or misspelled', async () => {
      for (const envName of ['production', 'prod', 'staging']) {
        const ctx = createExecutionContext();
        const res = await app.fetch(
          new Request('http://localhost/healthz'),
          createThrowingEnv(envName),
          ctx,
        );
        await waitOnExecutionContext(ctx);

        expect(res.status).toBe(500);
        const body: any = await res.json();
        expect(body.error).toBe('Internal Server Error');
        expect(body.errorId).toBeTruthy();
        expect(body.message).toBeUndefined();
        expect(body.stack).toBeUndefined();
      }
    });

    it('includes message and stack only when ENVIRONMENT is development', async () => {
      const ctx = createExecutionContext();
      const res = await app.fetch(
        new Request('http://localhost/healthz'),
        createThrowingEnv('development'),
        ctx,
      );
      await waitOnExecutionContext(ctx);

      expect(res.status).toBe(500);
      const body: any = await res.json();
      expect(body.error).toBe('Unhandled Exception');
      expect(body.message).toBe('sensitive internal secret failure');
      expect(typeof body.stack).toBe('string');
      expect(body.errorId).toBeTruthy();
    });
  });

  describe('end-to-end security hardening checks', () => {
    const baseEnv = {
      ENVIRONMENT: 'production',
      ADMIN_EMAILS: 'admin@example.test',
      SIGN_SECRET: 'inert-test-secret-at-least-16-chars',
      ALLOWED_REFERERS: 'allowed.example',
      ENABLE_SIGNATURE: 'false',
      EMERGENCY_LOCKDOWN: 'false',
      RATE_LIMIT_PER_MIN: '600',
    } as any;

    it('rejects spoofed Cf-Access-Authenticated-User-Email with 401 and sets no cookie', async () => {
      const ctx = createExecutionContext();
      const spoofRes = await app.fetch(
        new Request('http://localhost/admin/api/stats', {
          headers: {
            'Cf-Access-Authenticated-User-Email': 'admin@example.test',
          },
        }),
        baseEnv,
        ctx,
      );
      await waitOnExecutionContext(ctx);

      expect(spoofRes.status).toBe(401);
      expect(spoofRes.headers.get('Set-Cookie')).toBeNull();
    });

    it('rejects replayed admin_session cookie after 30 days using fake timers', async () => {
      const t0 = new Date('2026-01-01T00:00:00Z').getTime();
      vi.useFakeTimers();
      vi.setSystemTime(t0);

      const exp = Math.floor(t0 / 1000) + 60 * 60 * 24;
      const sig = await generateHMAC(`session:admin@example.test|${exp}`, baseEnv.SIGN_SECRET);
      const cookieValue = `admin@example.test.${exp}.${sig}`;

      // Advance clock by 30 days
      vi.setSystemTime(t0 + 30 * 24 * 60 * 60 * 1000);
      const ctx = createExecutionContext();
      const replayRes = await app.fetch(
        new Request('https://localhost/admin', {
          headers: { Cookie: `admin_session=${cookieValue}` },
        }),
        baseEnv,
        ctx,
      );
      await waitOnExecutionContext(ctx);

      expect(replayRes.status).toBe(401);
    });

    it('rejects %7C pipe bypass on /private/ and under EMERGENCY_LOCKDOWN=true', async () => {
      const ctx1 = createExecutionContext();
      const controlRes = await app.fetch(
        new Request('http://localhost/private/normal.png'),
        baseEnv,
        ctx1,
      );
      await waitOnExecutionContext(ctx1);
      expect(controlRes.status).toBe(403);

      const ctx2 = createExecutionContext();
      const privatePipeRes = await app.fetch(
        new Request('http://localhost/private/test%7Cmarker.png'),
        baseEnv,
        ctx2,
      );
      await waitOnExecutionContext(ctx2);
      expect(privatePipeRes.status).toBe(400);

      const ctx3 = createExecutionContext();
      const lockdownPipeRes = await app.fetch(
        new Request('http://localhost/public/test%7Cmarker.png', {
          headers: { 'Sec-Fetch-Dest': 'image' },
        }),
        { ...baseEnv, EMERGENCY_LOCKDOWN: 'true' },
        ctx3,
      );
      await waitOnExecutionContext(ctx3);
      expect(lockdownPipeRes.status).toBe(400);
    });

    it('blocks bare ?sig=1 with disallowed or empty referer', async () => {
      const ctx1 = createExecutionContext();
      const resBypassReferer = await app.fetch(
        new Request('https://gateway.example/public/sample.png?sig=1', {
          headers: { Referer: 'https://blocked.example/page' },
        }),
        baseEnv,
        ctx1,
      );
      await waitOnExecutionContext(ctx1);
      expect(resBypassReferer.status).toBe(403);

      const ctx2 = createExecutionContext();
      const resBypassEmpty = await app.fetch(
        new Request('https://gateway.example/public/sample.png?sig=1'),
        baseEnv,
        ctx2,
      );
      await waitOnExecutionContext(ctx2);
      expect(resBypassEmpty.status).toBe(403);
    });
  });
});
