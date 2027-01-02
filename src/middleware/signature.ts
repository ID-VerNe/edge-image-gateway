import { Context, Next } from 'hono';
import { AppEnvironment } from '../types/env';
import { generateHMAC, timingSafeEqual } from '../utils/hmac';
import { logger } from '../utils/logger';
import { normalizePathForHMAC } from '../utils/path';
import {
  parseAllowedDomains,
  matchAllowedReferer,
  isStrictSignedPath,
} from '../utils/accessControl';

/**
 * Hardened Signature Middleware (Plan D Implementation)
 * 1. Emergency Lockdown Check
 * 2. Trusted Context (Referer/Origin + Sec-Fetch) bypass
 * 3. Tiered Path Defense (/private/, /draft/, /raw/ forced signature)
 * 4. HMAC Validation with Expiry
 */
// @lat: [[signature]]
export const signatureGuard = async (c: Context<AppEnvironment>, next: Next) => {
  const reqUrl = new URL(c.req.url);
  const path = normalizePathForHMAC(reqUrl.pathname);
  if (!path) {
    return c.text('Bad Request', 400);
  }

  // 1. Skip for OPTIONS preflight, health check, root, or admin paths
  if (
    c.req.method === 'OPTIONS' ||
    path === '/healthz' ||
    path === '/' ||
    path.startsWith('/admin')
  ) {
    return await next();
  }

  const sig = c.req.query('sig');
  const exp = c.req.query('exp');

  // 2. Emergency Lockdown Switch
  const isLockdown = c.env.EMERGENCY_LOCKDOWN === 'true';
  if (isLockdown) {
    if (!sig)
      return c.text(
        'Forbidden: Emergency Lockdown Active. All access requires valid signature.',
        403,
      );
  }

  // 3. Trusted Source Identification (The "Crawler Barrier")
  const referer = c.req.header('Referer');
  const origin = c.req.header('Origin');
  const fetchDest = c.req.header('Sec-Fetch-Dest'); // "image" for <img>
  const allowedReferers = parseAllowedDomains(c.env.ALLOWED_REFERERS);

  const isAllowedSource = (urlStr: string | undefined) =>
    Boolean(urlStr && matchAllowedReferer(urlStr, allowedReferers) === 'allowed');

  // Logic: Is this a trusted browser-based request from our allowed sites?
  // Note: Empty referer is NOT trusted by default.
  const isTrustedSource =
    (isAllowedSource(referer) || isAllowedSource(origin)) && (fetchDest === 'image' || !fetchDest);

  // @lat: [[signature#Tiered Path Defense]]
  // 4. Tiered Path Defense
  const isStrictPath = isStrictSignedPath(path);
  const isGlobalSignEnabled = c.env.ENABLE_SIGNATURE === 'true';

  // Bypass logic: Trusted sources bypass signature for non-strict/non-lockdown paths when unsigned
  if (isTrustedSource && !isStrictPath && !isLockdown && !sig) {
    return await next();
  }

  // 5. Signature Enforcement
  if (!sig) {
    // Only force signature if:
    // - Global lockdown is active
    // - It's a strict path (/private/, /draft/, /raw/)
    // - Global mandatory signature is enabled via config
    if (isLockdown || isStrictPath || isGlobalSignEnabled) {
      logger.warn('access_denied_no_sig', { path, referer });
      return c.text('Forbidden: Valid signature required for this access method or path.', 403);
    }
    // Otherwise, allow access (especially for direct browser visits to public images)
    return await next();
  }

  // Whenever sig is present (even if ENABLE_SIGNATURE !== 'true'), enforce full exp + HMAC validation
  if (!exp) {
    logger.warn('access_denied_no_sig', { path, referer });
    return c.text('Forbidden: Valid signature required for this access method or path.', 403);
  }

  // @lat: [[signature#HMAC Signature Format]]
  // 6. Signature Validation
  const expNum = parseInt(exp, 10);
  if (isNaN(expNum) || expNum < Math.floor(Date.now() / 1000)) {
    logger.warn('expired_signature', { path, exp });
    return c.text('Forbidden: Expired Signature', 403);
  }

  const secret = c.env.SIGN_SECRET;
  if (!secret) {
    logger.error('invalid_signature', {
      path,
      provided: sig.slice(0, 8) + '...',
    });
    return c.text('Forbidden: Invalid Signature', 403);
  }

  const message = `${path}|${exp}`;
  const expectedSig = await generateHMAC(message, secret);

  if (!timingSafeEqual(sig, expectedSig)) {
    logger.error('invalid_signature', {
      path,
      provided: sig.slice(0, 8) + '...',
    });
    return c.text('Forbidden: Invalid Signature', 403);
  }

  return await next();
};
