import { MiddlewareHandler } from 'hono';
import { AppEnvironment } from '../types/env';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { dbService } from '../services/database';
import { generateHMAC, timingSafeEqual } from '../utils/hmac';
import { normalizePath } from '../utils/path';
import { escapeHtml } from '../utils/escape';

export const checkPathPrefix = (
  tokenInfo: any,
  ...paths: (string | undefined | null)[]
): { ok: boolean; error?: string } => {
  if (!tokenInfo?.pathPrefix) return { ok: true };

  const prefix = tokenInfo.pathPrefix.replace(/^\/+|\/+$/g, '');
  for (const p of paths) {
    if (!p) continue;
    const normalized = normalizePath('/' + String(p).replace(/^\/+/, ''));
    if (!normalized) return { ok: false, error: 'Invalid path' };
    if (normalized !== '/' + prefix && !normalized.startsWith('/' + prefix + '/')) {
      return {
        ok: false,
        error: 'Token is restricted to path prefix: ' + tokenInfo.pathPrefix,
      };
    }
  }
  return { ok: true };
};

// SIGN_SECRET 配置告警只打一次，避免每个请求刷屏
let secretWarned = false;

const SESSION_TTL_SECONDS = 60 * 60 * 24; // 24 hours
const JWKS_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const JWKS_REFRESH_COOLDOWN_MS = 30 * 1000; // 30 seconds
const JWKS_FETCH_TIMEOUT_MS = 5 * 1000; // 5 seconds
const MAX_JWKS_CACHE_ENTRIES = 16;

interface JwksCacheEntry {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
  lastUnknownKidRefreshAt: number;
}

const jwksCache = new Map<string, JwksCacheEntry>();
const inflightJwksFetches = new Map<string, Promise<Map<string, CryptoKey> | null>>();
let jwksCacheGeneration = 0;

export const clearJwksCache = (): void => {
  jwksCacheGeneration++;
  jwksCache.clear();
  inflightJwksFetches.clear();
};

const normalizeTeamDomain = (raw: string): string => {
  return raw
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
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
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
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
          ['verify'],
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
  const hasFreshCache = cached !== undefined && now - cached.fetchedAt < JWKS_CACHE_TTL_MS;

  if (hasFreshCache) {
    const existingKey = cached.keys.get(kid);
    if (existingKey) return existingKey;
  }

  // Coalesce concurrent cold-start, TTL-expiry, and rotated-kid refreshes per certsUrl
  const inflight = inflightJwksFetches.get(certsUrl);
  if (inflight) {
    const keys = await inflight;
    return keys?.get(kid) ?? null;
  }

  if (hasFreshCache && now - cached.lastUnknownKidRefreshAt < JWKS_REFRESH_COOLDOWN_MS) {
    return null;
  }

  const isUnknownKidRefresh = hasFreshCache;
  const gen = jwksCacheGeneration;
  let fetchPromise!: Promise<Map<string, CryptoKey> | null>;
  fetchPromise = (async () => {
    try {
      const refreshedKeys = await fetchJwksKeys(certsUrl);
      const settledAt = Date.now();
      if (gen !== jwksCacheGeneration) {
        return refreshedKeys;
      }

      if (refreshedKeys) {
        if (jwksCache.size >= MAX_JWKS_CACHE_ENTRIES && !jwksCache.has(certsUrl)) {
          const oldestKey = jwksCache.keys().next().value;
          if (oldestKey) jwksCache.delete(oldestKey);
        }
        jwksCache.set(certsUrl, {
          keys: refreshedKeys,
          fetchedAt: settledAt,
          lastUnknownKidRefreshAt: isUnknownKidRefresh ? settledAt : 0,
        });
      } else if (isUnknownKidRefresh) {
        // Keep existing cached keys for valid kids, but enforce cooldown against unknown-kid bursts
        const currentEntry = jwksCache.get(certsUrl);
        if (currentEntry) {
          currentEntry.lastUnknownKidRefreshAt = settledAt;
        }
      }

      return refreshedKeys;
    } finally {
      if (inflightJwksFetches.get(certsUrl) === fetchPromise) {
        inflightJwksFetches.delete(certsUrl);
      }
    }
  })();

  inflightJwksFetches.set(certsUrl, fetchPromise);
  const keys = await fetchPromise;
  return keys?.get(kid) ?? null;
};

const verifyCloudflareAccessJwt = async (
  jwt: string,
  rawTeamDomain: string,
  expectedAud: string,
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

  const audMatches = Array.isArray(payload.aud) ? payload.aud.includes(aud) : payload.aud === aud;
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
    const isValid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sigBytes, signingInput);
    if (!isValid) return null;
  } catch {
    return null;
  }

  return payload.email.trim().toLowerCase();
};

const verifySessionCookie = async (
  sessionToken: string,
  secret: string,
  adminEmails: string[],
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

const renderAdminLockoutHtml = (options: {
  appTitle: string;
  notConfigured: boolean;
  hasCfAccessConfig: boolean;
  hasDbBinding: boolean;
  retryPath: string;
}): string => {
  const safeTitle = escapeHtml(options.appTitle || 'Edge Image Gateway');
  const safeRetryPath = escapeHtml(options.retryPath || '/admin');

  const heading = options.notConfigured ? 'Admin Access Not Configured' : 'Admin Sign-In Required';

  const summary = options.notConfigured
    ? 'The admin panel is currently locked because no administrator allowlist is configured for this Worker.'
    : 'Your request could not be authenticated for the admin panel. A valid Cloudflare Access session or active admin session cookie is required.';

  const steps: string[] = options.notConfigured
    ? [
        'Set the <code>ADMIN_EMAILS</code> environment variable with a comma-separated list of authorized administrator emails.',
        'Configure Cloudflare Access with <code>CF_ACCESS_TEAM_DOMAIN</code> and <code>CF_ACCESS_AUD</code> to protect <code>/admin</code>.',
        'Ensure <code>SIGN_SECRET</code> (at least 16 characters) is configured for HMAC session cookies.',
      ]
    : [
        'Sign in through Cloudflare Access using an allowlisted administrator email address, then reload this page.',
        ...(!options.hasCfAccessConfig
          ? [
              'Verify that both <code>CF_ACCESS_TEAM_DOMAIN</code> and <code>CF_ACCESS_AUD</code> are configured in the Worker environment.',
            ]
          : []),
        'If your session expired, clear stale site cookies or re-authenticate via Cloudflare Access.',
      ];

  if (!options.hasDbBinding) {
    steps.push(
      'Bind a Cloudflare D1 database as <code>DB</code> if you plan to manage API tokens, repositories, or audit logs.',
    );
  }

  const stepsHtml = steps.map((step) => `<li>${step}</li>`).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeTitle} - ${escapeHtml(heading)}</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: #0d1117;
      color: #e6edf3;
    }
    .card {
      width: 100%;
      max-width: 540px;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 32px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
    }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      background: rgba(248, 81, 73, 0.16);
      color: #ff7b72;
      border: 1px solid rgba(248, 81, 73, 0.4);
      margin-bottom: 14px;
    }
    h1 {
      margin: 0 0 10px;
      font-size: 22px;
      line-height: 1.3;
      color: #f0f6fc;
    }
    p {
      margin: 0 0 18px;
      font-size: 14px;
      line-height: 1.6;
      color: #8b949e;
    }
    h2 {
      margin: 0 0 10px;
      font-size: 13px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #c9d1d9;
    }
    ul {
      margin: 0 0 24px;
      padding-left: 20px;
      font-size: 14px;
      line-height: 1.65;
      color: #c9d1d9;
    }
    li { margin-bottom: 8px; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12.5px;
      padding: 2px 6px;
      border-radius: 5px;
      background: #0d1117;
      border: 1px solid #30363d;
      color: #79c0ff;
    }
    .actions {
      display: flex;
      gap: 12px;
      align-items: center;
      flex-wrap: wrap;
    }
    .btn {
      display: inline-block;
      padding: 9px 16px;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 600;
      text-decoration: none;
      background: #238636;
      color: #ffffff;
      border: 1px solid rgba(240, 246, 252, 0.1);
    }
    .btn:hover { background: #1b6e2d; }
    .btn-secondary {
      background: transparent;
      color: #58a6ff;
      border: 1px solid #6e7681;
    }
    .btn-secondary:hover { background: rgba(88, 166, 255, 0.1); }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">HTTP 401 &middot; Unauthorized</div>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(summary)}</p>
    <h2>Recovery Steps</h2>
    <ul>${stepsHtml}</ul>
    <div class="actions">
      <a class="btn" href="${safeRetryPath}">Retry Admin Sign-In</a>
      <a class="btn btn-secondary" href="/healthz">Check /healthz</a>
    </div>
  </main>
</body>
</html>`;
};

// @lat: [[adminAuth]]
export const adminAuthGuard: MiddlewareHandler<AppEnvironment> = async (c, next) => {
  const adminEmailsStr = c.env.ADMIN_EMAILS || '';
  const adminEmails = adminEmailsStr
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const secret = c.env.SIGN_SECRET;

  const isValidSecret = secret && secret.length >= 16;
  if (!isValidSecret && !secretWarned) {
    secretWarned = true;
    console.warn(
      'WARNING: SIGN_SECRET is not configured properly or too short (<16 chars) — session cookie auth disabled',
    );
  }

  let tokenInfo: any = null;

  // 1. Check API Token (Authorization: Bearer <token>)
  // Fail fast whenever a Bearer header is supplied: never fall through to cookie/Access auth.
  const authHeader = c.req.header('Authorization');
  if (authHeader && /^Bearer(?:\s|$)/i.test(authHeader.trim())) {
    const token = authHeader.trim().slice(6).trim();
    if (!token) {
      return c.json({ error: 'Invalid API token' }, 401);
    }

    if (!c.env.DB) {
      return c.json({ error: 'Token authentication unavailable' }, 503);
    }

    try {
      tokenInfo = await dbService.getToken(c.env.DB, token);
    } catch (e) {
      console.error('D1 token check failed:', e);
      return c.json({ error: 'Token authentication unavailable' }, 503);
    }

    if (!tokenInfo) {
      return c.json({ error: 'Invalid API token' }, 401);
    }

    // Expiry check -> HTTP 401 (expired credentials)
    if (tokenInfo.expiresAt && Date.now() > new Date(tokenInfo.expiresAt).getTime()) {
      return c.json({ error: 'Token expired' }, 401);
    }

    // @lat: [[adminAuth#Token Path Prefix Check]]
    // Path prefix check - Token with pathPrefix is restricted to file operations only -> HTTP 403
    if (tokenInfo.pathPrefix) {
      const reqPath = c.req.path.replace('/admin/api', '');

      const systemEndpoints = ['/repos/', '/audit', '/stats/', '/cache/'];
      const isSystemRequest = systemEndpoints.some(
        (ep) => reqPath.startsWith(ep) || reqPath === ep.replace(/\/$/, ''),
      );

      if (isSystemRequest) {
        return c.json(
          {
            error: 'Token with path restriction cannot access system endpoints',
          },
          403,
        );
      }
    }

    // Scope check (POST, PUT, PATCH require 'write', except batch-delete which requires 'delete') -> HTTP 403
    const method = c.req.method;
    const isBatchDelete =
      method === 'POST' &&
      (c.req.path === '/admin/api/files/batch-delete' || c.req.path === '/api/files/batch-delete');
    const scopes = tokenInfo.permissions || ['read', 'write', 'delete'];
    if (isBatchDelete) {
      if (!scopes.includes('delete')) {
        return c.json({ error: 'Delete permission required' }, 403);
      }
    } else if (
      (method === 'POST' || method === 'PUT' || method === 'PATCH') &&
      !scopes.includes('write')
    ) {
      return c.json({ error: 'Write permission required' }, 403);
    }
    if (method === 'DELETE' && !scopes.includes('delete'))
      return c.json({ error: 'Delete permission required' }, 403);
    if (method === 'GET' && !scopes.includes('read'))
      return c.json({ error: 'Read permission required' }, 403);

    // Update last used timestamp (D1 only)
    try {
      c.executionCtx.waitUntil(dbService.updateTokenLastUsed(c.env.DB, token).catch(() => {}));
    } catch {
      // No ExecutionContext in direct unit tests
    }

    c.set('tokenInfo', tokenInfo);
    c.set('user', {
      email: `token:${tokenInfo.name || token.substring(0, 8)}`,
    });
    return await next();
  }

  // 2. Check Cloudflare Access JWT (Cf-Access-Jwt-Assertion header or CF_Authorization cookie)
  const cfAccessJwt =
    c.req.header('Cf-Access-Jwt-Assertion')?.trim() || getCookie(c, 'CF_Authorization')?.trim();

  // 3. Check Session Cookie (HMAC-signed format: email.exp.signature)
  const sessionToken = getCookie(c, 'admin_session');

  let isAuthenticated = false;
  let authenticatedEmail = '';

  if (cfAccessJwt && c.env.CF_ACCESS_TEAM_DOMAIN && c.env.CF_ACCESS_AUD) {
    const verifiedEmail = await verifyCloudflareAccessJwt(
      cfAccessJwt,
      c.env.CF_ACCESS_TEAM_DOMAIN,
      c.env.CF_ACCESS_AUD,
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
          maxAge: SESSION_TTL_SECONDS,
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

  const accept = c.req.header('Accept') || '';
  const isApiPath = c.req.path.startsWith('/admin/api/') || c.req.path === '/admin/api';
  const wantsHtml = !isApiPath && accept.includes('text/html');

  if (adminEmails.length === 0) {
    if (wantsHtml) {
      c.header('Cache-Control', 'no-store');
      return c.html(
        renderAdminLockoutHtml({
          appTitle: c.env.APP_TITLE || 'Edge Image Gateway',
          notConfigured: true,
          hasCfAccessConfig: !!(c.env.CF_ACCESS_TEAM_DOMAIN && c.env.CF_ACCESS_AUD),
          hasDbBinding: !!c.env.DB,
          retryPath: c.req.path || '/admin',
        }),
        401,
      );
    }
    return c.json({ error: 'Unauthorized: Admin not configured' }, 401);
  }

  if (!isAuthenticated) {
    if (wantsHtml) {
      c.header('Cache-Control', 'no-store');
      return c.html(
        renderAdminLockoutHtml({
          appTitle: c.env.APP_TITLE || 'Edge Image Gateway',
          notConfigured: false,
          hasCfAccessConfig: !!(c.env.CF_ACCESS_TEAM_DOMAIN && c.env.CF_ACCESS_AUD),
          hasDbBinding: !!c.env.DB,
          retryPath: c.req.path || '/admin',
        }),
        401,
      );
    }
    return c.json({ error: 'Unauthorized: Access Denied' }, 401);
  }

  c.set('user', { email: authenticatedEmail });
  await next();
};
