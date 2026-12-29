import { MiddlewareHandler } from 'hono';
import { AppEnvironment } from '../types/env';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { dbService } from '../services/database';
import { generateHMAC, timingSafeEqual } from '../utils/hmac';
import { normalizePath } from '../utils/path';

export const checkPathPrefix = (tokenInfo: any, ...paths: (string | undefined | null)[]): { ok: boolean; error?: string } => {
  if (!tokenInfo?.pathPrefix) return { ok: true };
  
  const prefix = tokenInfo.pathPrefix.replace(/^\/+|\/+$/g, '');
  for (const p of paths) {
    if (!p) continue;
    const normalized = normalizePath('/' + String(p).replace(/^\/+/, ''));
    if (!normalized) return { ok: false, error: 'Invalid path' };
    if (normalized !== '/' + prefix && !normalized.startsWith('/' + prefix + '/')) {
      return { ok: false, error: 'Token is restricted to path prefix: ' + tokenInfo.pathPrefix };
    }
  }
  return { ok: true };
};

// SIGN_SECRET 配置告警只打一次，避免每个请求刷屏
let secretWarned = false;

const SESSION_TTL_SECONDS = 60 * 60 * 24; // 24 hours
const JWKS_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const JWKS_REFRESH_COOLDOWN_MS = 30 * 1000; // 30 seconds
const MAX_JWKS_CACHE_ENTRIES = 16;

interface JwksCacheEntry {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
  lastUnknownKidRefreshAt: number;
}

const jwksCache = new Map<string, JwksCacheEntry>();

export const clearJwksCache = (): void => {
  jwksCache.clear();
};

const normalizeTeamDomain = (raw: string): string => {
  return raw.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
};

const base64UrlToUint8Array = (input: string): Uint8Array | null => {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const base64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (base64.length % 4)) % 4;
  const padded = base64 + '='.repeat(padLen);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
};

const parseJsonSegment = <T = Record<string, unknown>>(segment: string): T | null => {
  const bytes = base64UrlToUint8Array(segment);
  if (!bytes) return null;
  try {
    const text = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as T;
  } catch {
    return null;
  }
};

const fetchJwksKeys = async (certsUrl: string): Promise<Map<string, CryptoKey> | null> => {
  try {
    const res = await fetch(certsUrl, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;

    const body: any = await res.json();
    if (!body || !Array.isArray(body.keys)) return null;

    const keys = new Map<string, CryptoKey>();
    for (const jwk of body.keys) {
      if (!jwk || typeof jwk !== 'object') continue;
      if (jwk.kty !== 'RSA' || typeof jwk.kid !== 'string' || !jwk.kid) continue;
      if (jwk.alg && jwk.alg !== 'RS256') continue;
      try {
        const key = await crypto.subtle.importKey(
          'jwk',
          jwk,
          { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
          false,
          ['verify']
        );
        keys.set(jwk.kid, key);
      } catch {
        // Skip malformed JWK entry
      }
    }
    return keys;
  } catch {
    return null;
  }
};

const getVerificationKey = async (certsUrl: string, kid: string): Promise<CryptoKey | null> => {
  const now = Date.now();
  const cached = jwksCache.get(certsUrl);

  if (cached && now - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
    const existingKey = cached.keys.get(kid);
    if (existingKey) return existingKey;

    // Unknown kid: allow bounded key-rotation refresh
    if (now - cached.lastUnknownKidRefreshAt < JWKS_REFRESH_COOLDOWN_MS) {
      return null;
    }

    cached.lastUnknownKidRefreshAt = now;
    const refreshedKeys = await fetchJwksKeys(certsUrl);
    if (!refreshedKeys) return null;

    jwksCache.set(certsUrl, {
      keys: refreshedKeys,
      fetchedAt: now,
      lastUnknownKidRefreshAt: now,
    });
    return refreshedKeys.get(kid) ?? null;
  }

  const keys = await fetchJwksKeys(certsUrl);
  if (!keys) return null;

  if (jwksCache.size >= MAX_JWKS_CACHE_ENTRIES && !jwksCache.has(certsUrl)) {
    const oldestKey = jwksCache.keys().next().value;
    if (oldestKey) jwksCache.delete(oldestKey);
  }

  jwksCache.set(certsUrl, {
    keys,
    fetchedAt: now,
    lastUnknownKidRefreshAt: 0,
  });

  return keys.get(kid) ?? null;
};

const verifyCloudflareAccessJwt = async (
  jwt: string,
  rawTeamDomain: string,
  expectedAud: string
): Promise<string | null> => {
  const teamDomain = normalizeTeamDomain(rawTeamDomain);
  const aud = expectedAud.trim();
  if (!teamDomain || !aud) return null;

  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;

  const header = parseJsonSegment<{ alg?: unknown; kid?: unknown }>(headerB64);
  const payload = parseJsonSegment<{
    iss?: unknown;
    aud?: unknown;
    exp?: unknown;
    nbf?: unknown;
    email?: unknown;
  }>(payloadB64);
  if (!header || !payload) return null;

  if (header.alg !== 'RS256') return null;
  if (typeof header.kid !== 'string' || !header.kid) return null;

  const expectedIssuer = `https://${teamDomain}`;
  if (payload.iss !== expectedIssuer) return null;

  const audMatches = Array.isArray(payload.aud)
    ? payload.aud.includes(aud)
    : payload.aud === aud;
  if (!audMatches) return null;

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= now) {
    return null;
  }
  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || payload.nbf > now)
  ) {
    return null;
  }

  if (typeof payload.email !== 'string' || !payload.email.trim()) return null;

  const sigBytes = base64UrlToUint8Array(sigB64);
  if (!sigBytes) return null;

  const certsUrl = `${expectedIssuer}/cdn-cgi/access/certs`;
  const key = await getVerificationKey(certsUrl, header.kid);
  if (!key) return null;

  try {
    const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const isValid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      sigBytes,
      signingInput
    );
    if (!isValid) return null;
  } catch {
    return null;
  }

  return payload.email.trim().toLowerCase();
};

const verifySessionCookie = async (
  sessionToken: string,
  secret: string,
  adminEmails: string[]
): Promise<string | null> => {
  // Parse from right-to-left (`${email}.${exp}.${sig}`) so dots in emails remain intact
  const lastDotIndex = sessionToken.lastIndexOf('.');
  if (lastDotIndex <= 0) return null;

  const sig = sessionToken.substring(lastDotIndex + 1);
  if (!sig) return null;

  const emailAndExp = sessionToken.substring(0, lastDotIndex);
  const secondLastDotIndex = emailAndExp.lastIndexOf('.');
  if (secondLastDotIndex <= 0) return null;

  const email = emailAndExp.substring(0, secondLastDotIndex);
  const expStr = emailAndExp.substring(secondLastDotIndex + 1);

  if (!/^\d+$/.test(expStr)) return null;
  const exp = Number(expStr);
  if (!Number.isSafeInteger(exp) || exp <= 0) return null;

  const now = Math.floor(Date.now() / 1000);
  if (now > exp) return null;

  if (!adminEmails.includes(email)) return null;

  const expectedSig = await generateHMAC(`session:${email}|${exp}`, secret);
  if (!timingSafeEqual(sig, expectedSig)) return null;

  return email;
};

// @lat: [[adminAuth]]
export const adminAuthGuard: MiddlewareHandler<AppEnvironment> = async (c, next) => {
  const adminEmailsStr = c.env.ADMIN_EMAILS || '';
  const adminEmails = adminEmailsStr.split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
  const secret = c.env.SIGN_SECRET;

  const isValidSecret = secret && secret.length >= 16;
  if (!isValidSecret && !secretWarned) {
    secretWarned = true;
    console.warn('WARNING: SIGN_SECRET is not configured properly or too short (<16 chars) — session cookie auth disabled');
  }

  let tokenInfo: any = null;

  // 1. Check API Token (Authorization: Bearer <token>)
  const authHeader = c.req.header('Authorization');
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.substring(7);
    
    // Phase 3: D1 primary
    if (c.env.DB) {
      try {
        tokenInfo = await dbService.getToken(c.env.DB, token);
      } catch (e) {
        console.error('D1 token check failed:', e);
      }
    }

    if (tokenInfo) {
      // Expiry check
      if (tokenInfo.expiresAt && Date.now() > new Date(tokenInfo.expiresAt).getTime()) {
        return c.json({ error: 'Token expired' }, 403);
      }

      // @lat: [[adminAuth#Token Path Prefix Check]]
      // Path prefix check - Token with pathPrefix is restricted to file operations only
      if (tokenInfo.pathPrefix) {
        const reqPath = c.req.path.replace('/admin/api', '');
        
        const systemEndpoints = ['/repos/', '/providers/', '/audit', '/stats/', '/backfill/', '/cache/'];
        const isSystemRequest = systemEndpoints.some(ep => reqPath.startsWith(ep) || reqPath === ep.replace(/\/$/, ''));
        
        if (isSystemRequest) {
          return c.json({ error: 'Token with path restriction cannot access system endpoints' }, 403);
        }
      }

      // Scope check (POST, PUT, PATCH require 'write')
      const method = c.req.method;
      const scopes = tokenInfo.permissions || ['read', 'write', 'delete'];
      if ((method === 'POST' || method === 'PUT' || method === 'PATCH') && !scopes.includes('write')) {
        return c.json({ error: 'Write permission required' }, 403);
      }
      if (method === 'DELETE' && !scopes.includes('delete')) return c.json({ error: 'Delete permission required' }, 403);
      if (method === 'GET' && !scopes.includes('read')) return c.json({ error: 'Read permission required' }, 403);

      // Update last used timestamp (D1 only)
      if (c.env.DB) {
        c.executionCtx.waitUntil(dbService.updateTokenLastUsed(c.env.DB, token).catch(() => {}));
      }

      c.set('tokenInfo', tokenInfo);
      c.set('user', { email: `token:${tokenInfo.name || token.substring(0, 8)}` });
      return await next();
    }
  }

  // 2. Check Cloudflare Access JWT (Cf-Access-Jwt-Assertion header or CF_Authorization cookie)
  const cfAccessJwt =
    c.req.header('Cf-Access-Jwt-Assertion')?.trim() ||
    getCookie(c, 'CF_Authorization')?.trim();

  // 3. Check Session Cookie (HMAC-signed format: email.exp.signature)
  const sessionToken = getCookie(c, 'admin_session');

  let isAuthenticated = false;
  let authenticatedEmail = '';

  if (cfAccessJwt && c.env.CF_ACCESS_TEAM_DOMAIN && c.env.CF_ACCESS_AUD) {
    const verifiedEmail = await verifyCloudflareAccessJwt(
      cfAccessJwt,
      c.env.CF_ACCESS_TEAM_DOMAIN,
      c.env.CF_ACCESS_AUD
    );

    if (verifiedEmail && adminEmails.includes(verifiedEmail)) {
      isAuthenticated = true;
      authenticatedEmail = verifiedEmail;

      if (isValidSecret) {
        // 先清除旧版 path='/' 的裸邮箱 Cookie（历史部署残留，会与新签名 Cookie
        // 同名共存并被后写覆盖，导致回退认证解析出旧值而 401）
        deleteCookie(c, 'admin_session', { path: '/' });
        const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
        const sig = await generateHMAC(`session:${verifiedEmail}|${exp}`, secret);
        setCookie(c, 'admin_session', `${verifiedEmail}.${exp}.${sig}`, {
          path: '/admin',
          secure: true,
          httpOnly: true,
          sameSite: 'Strict',
          maxAge: SESSION_TTL_SECONDS
        });
      }
    }
  }

  if (!isAuthenticated && isValidSecret && sessionToken) {
    const verifiedSessionEmail = await verifySessionCookie(sessionToken, secret, adminEmails);
    if (verifiedSessionEmail) {
      isAuthenticated = true;
      authenticatedEmail = verifiedSessionEmail;
    }
  }

  if (adminEmails.length === 0) {
    return c.json({ error: 'Unauthorized: Admin not configured' }, 401);
  }

  if (!isAuthenticated) {
    return c.json({ error: 'Unauthorized: Access Denied' }, 401);
  }

  c.set('user', { email: authenticatedEmail });
  await next();
};