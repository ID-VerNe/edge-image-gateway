import { Context, Next } from 'hono';
import { AppEnvironment } from '../types/env';
import { logger } from '../utils/logger';
import { normalizePath } from '../utils/path';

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

  // Skip referer check for strictly signed paths, system paths, or requests with a signature
  if (path === '/healthz' || path === '/' || path.startsWith('/admin') ||
      path.startsWith('/private/') || path.startsWith('/draft/') || path.startsWith('/raw/') ||
      sig) {
    return await next();
  }

  const referer = c.req.header('Referer');
  const origin = c.req.header('Origin');
  const fetchDest = c.req.header('Sec-Fetch-Dest');
  
  const allowedStr = c.env.ALLOWED_REFERERS || '';
  if (!allowedStr) return await next();

  const allowedDomains = allowedStr.split(',').map(d => d.trim().toLowerCase());

  // Handle Empty Referer
  if (!referer && !origin) {
    // If browser says it's an image load, allow it (e.g. direct access or image tag without referer policy)
    if (fetchDest === 'image') {
      return await next();
    }
    // Block automated tools/crawlers with no referer
    logger.warn('empty_referer_blocked', { path, ip: c.req.header('CF-Connecting-IP') });
    return c.text('Forbidden: Invalid Access Pattern', 403);
  }

  // Validate Referer/Origin
  const target = referer || origin || '';
  try {
    const url = new URL(target);
    const hostname = url.hostname.toLowerCase();
    // host 带端口（如 localhost:5173）。白名单项本身带端口时必须用它比，
    // 否则 http://localhost:5173 的 hostname 只有 "localhost"，永远匹配不上 "localhost:5173"。
    const host = url.host.toLowerCase();

    const isAllowed = allowedDomains.some(domain =>
      hostname === domain || hostname.endsWith(`.${domain}`) || host === domain
    );

    if (!isAllowed) {
      logger.warn('referer_blocked', { target, path });
      return c.text('Forbidden: Invalid Referer', 403);
    }
  } catch (e) {
    logger.warn('invalid_referer_format', { target });
    return c.text('Forbidden: Invalid Access Source', 403);
  }

  await next();
};
