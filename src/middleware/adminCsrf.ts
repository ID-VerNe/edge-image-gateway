import { Context, Next } from 'hono';
import { AppEnvironment } from '../types/env';
import { normalizePath } from '../utils/path';

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const BODY_CONTENT_TYPE_METHODS = new Set(['POST', 'PUT', 'PATCH']);

const NO_BODY_POST_PATTERNS = [
  /^\/api\/cache\/purge$/,
  /^\/api\/repos\/[^/]+\/sync$/,
  /^\/api\/repos\/migrations\/[^/]+\/resume$/,
];

const extractOrigin = (raw: string): string | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin === 'null') return null;
    return parsed.origin;
  } catch {
    return null;
  }
};

const isNoBodyPostRoute = (method: string, normalizedPath: string): boolean => {
  if (method !== 'POST') return false;
  return NO_BODY_POST_PATTERNS.some((pattern) => pattern.test(normalizedPath));
};

const hasEmptyBody = async (c: Context<AppEnvironment>): Promise<boolean> => {
  const contentLength = c.req.header('Content-Length');
  if (contentLength !== undefined) {
    const parsed = Number(contentLength.trim());
    if (!Number.isFinite(parsed) || parsed !== 0) {
      return false;
    }
  }

  if (c.req.raw.body === null) {
    return true;
  }

  try {
    const buf = await c.req.raw.clone().arrayBuffer();
    return buf.byteLength === 0;
  } catch {
    return false;
  }
};

const rejectCsrf = (c: Context<AppEnvironment>) => {
  c.header('Cache-Control', 'no-store');
  return c.json({ error: 'Forbidden: CSRF check failed' }, 403);
};

/**
 * CSRF protection middleware for cookie-authenticated Admin API mutations.
 * - Skips safe HTTP methods (GET, HEAD, OPTIONS) and Authorization: Bearer API token requests.
 * - Enforces Sec-Fetch-Site: same-origin when present.
 * - Enforces exact Origin (or Referer fallback when Origin is absent) match against request origin,
 *   failing closed when both Origin/Referer and Sec-Fetch-Site are missing.
 * - Enforces Content-Type on POST, PUT, and PATCH requests:
 *   - /admin/api/upload -> multipart/form-data
 *   - No-body POST routes (/admin/api/cache/purge, /admin/api/repos/:id/sync,
 *     /admin/api/repos/migrations/:jobId/resume) -> application/json or empty body without Content-Type
 *   - All other JSON endpoints -> application/json
 */
export const adminCsrfGuard = async (c: Context<AppEnvironment>, next: Next) => {
  const method = c.req.method.toUpperCase();
  if (!STATE_CHANGING_METHODS.has(method)) {
    return await next();
  }

  // Bearer API token clients are not vulnerable to ambient browser cookie CSRF
  if (c.get('tokenInfo')) {
    return await next();
  }

  // 1. Fetch Metadata check (Sec-Fetch-Site must be same-origin if present)
  const rawSecFetchSite = c.req.header('Sec-Fetch-Site');
  const hasSecFetchSite = rawSecFetchSite !== undefined;
  if (hasSecFetchSite) {
    if (rawSecFetchSite.trim().toLowerCase() !== 'same-origin') {
      return rejectCsrf(c);
    }
  }

  // 2. Origin / Referer exact origin match (fail closed if missing alongside missing Sec-Fetch-Site)
  const expectedOrigin = new URL(c.req.url).origin;
  const rawOrigin = c.req.header('Origin');
  const rawReferer = c.req.header('Referer');

  if (rawOrigin !== undefined) {
    const origin = extractOrigin(rawOrigin);
    if (!origin || origin !== expectedOrigin) {
      return rejectCsrf(c);
    }
  } else if (rawReferer !== undefined) {
    const refererOrigin = extractOrigin(rawReferer);
    if (!refererOrigin || refererOrigin !== expectedOrigin) {
      return rejectCsrf(c);
    }
  } else if (!hasSecFetchSite) {
    return rejectCsrf(c);
  }

  // 3. Content-Type enforcement on POST / PUT / PATCH
  if (BODY_CONTENT_TYPE_METHODS.has(method)) {
    const normalizedPath = normalizePath(new URL(c.req.url).pathname);
    if (!normalizedPath) {
      return rejectCsrf(c);
    }
    const apiPath = normalizedPath.startsWith('/admin/api')
      ? normalizedPath.slice('/admin'.length)
      : normalizedPath;

    const rawContentType = c.req.header('Content-Type') || '';
    const mediaType = rawContentType.split(';')[0].trim().toLowerCase();

    if (apiPath === '/api/upload') {
      if (mediaType !== 'multipart/form-data') {
        return rejectCsrf(c);
      }
    } else if (isNoBodyPostRoute(method, apiPath)) {
      if (mediaType === 'application/json') {
        // Allowed
      } else if (mediaType === '') {
        if (!(await hasEmptyBody(c))) {
          return rejectCsrf(c);
        }
      } else {
        return rejectCsrf(c);
      }
    } else if (mediaType !== 'application/json') {
      return rejectCsrf(c);
    }
  }

  return await next();
};
