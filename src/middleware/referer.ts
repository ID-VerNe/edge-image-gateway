import { Context, Next } from 'hono';
import { AppEnvironment } from '../types/env';
import { logger } from '../utils/logger';
import { normalizePath } from '../utils/path';
import {
  parseAllowedDomains,
  matchAllowedReferer,
  isStrictSignedPath,
  isAdminRoutePath,
} from '../utils/accessControl';

/**
 * Hybrid Defense Referer Guard
 * 1. Skips check for /private/, /draft/, /raw/ (these strictly require HMAC signatures elsewhere).
 * 2. Enforces ALLOWED_REFERERS whitelist for general image access.
 * 3. Handles empty Referer using Sec-Fetch-Dest: image to allow legitimate browser loads while blocking tools.
 */
// @lat: [[referer]]
export const refererGuard = async (c: Context<AppEnvironment>, next: Next) => {
  const reqUrl = new URL(c.req.url);
  const normalized = normalizePath(reqUrl.pathname);
  if (!normalized) return c.text('Bad Request', 400);
  const path = normalized;

  const sig = c.req.query('sig');
  const exp = c.req.query('exp');

  // Skip referer check for strictly signed paths, system paths, or requests with both sig and exp
  if (
    path === '/healthz' ||
    path === '/' ||
    isAdminRoutePath(path) ||
    isStrictSignedPath(path) ||
    (sig && exp)
  ) {
    return await next();
  }

  const referer = c.req.header('Referer');
  const origin = c.req.header('Origin');
  const fetchDest = c.req.header('Sec-Fetch-Dest');

  const allowedDomains = parseAllowedDomains(c.env.ALLOWED_REFERERS);
  if (allowedDomains.length === 0) return await next();

  // Handle Empty Referer
  if (!referer && !origin) {
    // If browser says it's an image load, allow it (e.g. direct access or image tag without referer policy)
    if (fetchDest === 'image') {
      return await next();
    }
    // Block automated tools/crawlers with no referer
    logger.warn('empty_referer_blocked', {
      path,
      ip: c.req.header('CF-Connecting-IP'),
    });
    return c.text('Forbidden: Invalid Access Pattern', 403);
  }

  // Validate Referer/Origin
  const target = referer || origin || '';
  const match = matchAllowedReferer(target, allowedDomains);
  if (match === 'invalid') {
    logger.warn('invalid_referer_format', { target });
    return c.text('Forbidden: Invalid Access Source', 403);
  }
  if (match === 'disallowed') {
    logger.warn('referer_blocked', { target, path });
    return c.text('Forbidden: Invalid Referer', 403);
  }

  await next();
};
