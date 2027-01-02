import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Context } from 'hono';
import { rateLimitGuard } from '../../src/middleware/rateLimit';
import { mapGitHubError, sanitizeErrorMessage } from '../../src/utils/githubError';
import adminApp from '../../src/routes/admin';
import { generateHMAC } from '../../src/utils/hmac';
import { UTILS } from '../../src/routes/admin/scripts/utils';
import { NAVIGATION } from '../../src/routes/admin/scripts/navigation';
import { TOKEN_ACTIONS } from '../../src/routes/admin/scripts/actions/tokenActions';
import { FILE_ACTIONS } from '../../src/routes/admin/scripts/actions/fileActions';

describe('Admin API Error Contract & Client Recovery', () => {
  describe('rateLimitGuard JSON vs text responses', () => {
    const createMockContext = (ip: string, path: string, limit = '1') => {
      return {
        req: {
          path,
          header: (k: string) => (k === 'CF-Connecting-IP' ? ip : undefined),
        },
        env: {
          RATE_LIMIT_PER_MIN: limit,
          ADMIN_RATE_LIMIT_PER_MIN: limit,
        },
        res: { status: 200 },
        text: (msg: string, status: number, headers?: any) => ({
          type: 'text',
          msg,
          status,
          headers,
        }),
        json: (body: any, status: number, headers?: any) => ({
          type: 'json',
          body,
          status,
          headers,
        }),
        executionCtx: { waitUntil: vi.fn() },
      } as unknown as Context;
    };

    const next = vi.fn().mockResolvedValue(undefined);

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('returns JSON { error, retryAfter } with HTTP 429 on /admin/api/* routes', async () => {
      const ip = '198.51.100.10';
      await rateLimitGuard(createMockContext(ip, '/admin/api/files', '1'), next);
      await rateLimitGuard(createMockContext(ip, '/admin/api/files', '1'), next);
      const blocked = (await rateLimitGuard(
        createMockContext(ip, '/admin/api/files', '1'),
        next,
      )) as any;

      expect(blocked.type).toBe('json');
      expect(blocked.status).toBe(429);
      expect(blocked.body).toEqual({
        error: 'Too Many Requests',
        retryAfter: 60,
      });
      expect(blocked.headers).toEqual({ 'Retry-After': '60' });
    });

    it('keeps plain text 429 for non-API routes', async () => {
      const ip = '198.51.100.11';
      await rateLimitGuard(createMockContext(ip, '/public/photo.png', '1'), next);
      await rateLimitGuard(createMockContext(ip, '/public/photo.png', '1'), next);
      const blocked = (await rateLimitGuard(
        createMockContext(ip, '/public/photo.png', '1'),
        next,
      )) as any;

      expect(blocked.type).toBe('text');
      expect(blocked.status).toBe(429);
      expect(blocked.msg).toContain('Too Many Requests');
    });
  });

  describe('GitHub error mapping & sanitization', () => {
    it('maps upstream 401/403/404/409/422/5xx statuses to actionable sanitized messages', () => {
      expect(mapGitHubError(401).status).toBe(401);
      expect(mapGitHubError(401).error).toContain('authentication');
      expect(mapGitHubError(403).status).toBe(403);
      expect(mapGitHubError(404).status).toBe(404);
      expect(mapGitHubError(409).status).toBe(409);
      expect(mapGitHubError(422).status).toBe(422);
      expect(mapGitHubError(503).status).toBe(502);
    });

    it('redacts GitHub tokens and Bearer credentials in sanitizeErrorMessage', () => {
      const msg = sanitizeErrorMessage(
        new Error('Failed with ghp_secret1234567890 and Bearer abc.def.ghi'),
      );
      expect(msg).not.toContain('ghp_secret1234567890');
      expect(msg).not.toContain('abc.def.ghi');
      expect(msg).toContain('[redacted]');
    });
  });

  describe('/admin/api/cache/purge unified error envelope', () => {
    it('returns error alongside success: false and message when secrets are missing', async () => {
      const env = {
        ADMIN_EMAILS: 'admin@example.test',
        SIGN_SECRET: 'inert-test-secret-at-least-16-chars',
      } as any;
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const sig = await generateHMAC(`session:admin@example.test|${exp}`, env.SIGN_SECRET);
      const cookie = `admin_session=admin@example.test.${exp}.${sig}`;

      const res = await adminApp.fetch(
        new Request('https://localhost/api/cache/purge', {
          method: 'POST',
          headers: {
            Cookie: cookie,
            Origin: 'https://localhost',
            'Sec-Fetch-Site': 'same-origin',
          },
        }),
        env,
        { waitUntil: () => {} } as any,
      );
      expect(res.status).toBe(400);
      const data: any = await res.json();
      expect(data.success).toBe(false);
      expect(data.error).toBeTruthy();
      expect(data.message).toBe(data.error);
    });
  });

  describe('Client apiFetch & inline Retry error banners', () => {
    it('defines apiFetch and renderErrorState in utils.ts and wires all view loaders and batch mutations', () => {
      expect(UTILS).toContain('async function apiFetch(');
      expect(UTILS).toContain("contentType.includes('application/json')");
      expect(UTILS).toContain("res.headers.get('retry-after')");
      expect(UTILS).toContain('function renderErrorState(');
      expect(UTILS).toContain('data-action="retry-load"');

      expect(NAVIGATION).toContain("await apiFetch('/admin/api/stats')");
      expect(NAVIGATION).toContain("await apiFetch('/admin/api/repos')");
      expect(NAVIGATION).toContain("await apiFetch('/admin/api/files?prefix='");
      expect(NAVIGATION).toContain("await apiFetch('/admin/api/audit')");
      expect(TOKEN_ACTIONS).toContain("await apiFetch('/admin/api/stats/tokens')");
      expect(FILE_ACTIONS).toContain("await apiFetch('/admin/api/files/mutate'");
      expect(FILE_ACTIONS).toContain(
        "await apiFetch('/admin/api/files/' + encodeURIComponent(p) + '/move'",
      );
      expect(FILE_ACTIONS).toContain("await apiFetch('/admin/api/files/sign'");
    });
  });
});
