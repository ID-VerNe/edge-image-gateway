import { Context } from 'hono';
import { AppEnvironment, Bindings } from '../types/env';
import { matchAllowedReferer, parseAllowedDomains } from './accessControl';

export interface ImageCorsPolicy {
  allowOrigin: string | null;
  varyOrigin: boolean;
}

const IMAGE_CORS_METHODS = 'GET, HEAD, OPTIONS';
const IMAGE_CORS_MAX_AGE = '86400';

/**
 * Parse a request `Origin` header into a canonical `scheme://host[:port]` URL,
 * rejecting missing, `null`, or non-http(s) origins.
 */
function parseValidOrigin(requestOrigin: string | null | undefined): URL | null {
  if (!requestOrigin) return null;
  const trimmed = requestOrigin.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.origin !== trimmed) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Match a validated request `Origin` against a comma-separated `CORS_ALLOW_ORIGIN` list.
 * Each entry may be a full origin (`https://example.com:8443`) or a domain/host pattern
 * (`example.com`, `localhost:5173`) compatible with `ALLOWED_REFERERS`.
 */
function matchesCorsAllowlist(originUrl: URL, entries: string[]): boolean {
  const originLower = originUrl.origin.toLowerCase();
  const domainEntries: string[] = [];

  for (const entry of entries) {
    if (entry.startsWith('http://') || entry.startsWith('https://')) {
      try {
        const parsedEntry = new URL(entry);
        if (parsedEntry.origin.toLowerCase() === originLower) {
          return true;
        }
      } catch {
        // Ignore malformed allowlist entry
      }
    } else {
      domainEntries.push(entry);
    }
  }

  if (domainEntries.length === 0) return false;
  return matchAllowedReferer(originUrl.origin, domainEntries) === 'allowed';
}

/**
 * Resolve CORS headers for image delivery responses based on `CORS_ALLOW_ORIGIN`
 * (or `ALLOWED_REFERERS` fallback when `CORS_ALLOW_ORIGIN` is unset).
 */
export function resolveImageCorsPolicy(
  requestOrigin: string | null | undefined,
  env: Pick<Bindings, 'CORS_ALLOW_ORIGIN' | 'ALLOWED_REFERERS'>,
): ImageCorsPolicy {
  const rawConfig = (env.CORS_ALLOW_ORIGIN || '').trim();

  if (rawConfig) {
    const lower = rawConfig.toLowerCase();
    if (lower === 'none') {
      return { allowOrigin: null, varyOrigin: false };
    }
    if (rawConfig === '*') {
      return { allowOrigin: '*', varyOrigin: false };
    }

    const entries = rawConfig
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    if (entries.includes('*')) {
      return { allowOrigin: '*', varyOrigin: false };
    }

    const parsedOrigin = parseValidOrigin(requestOrigin);
    if (!parsedOrigin) {
      return { allowOrigin: null, varyOrigin: false };
    }

    if (matchesCorsAllowlist(parsedOrigin, entries)) {
      return { allowOrigin: parsedOrigin.origin, varyOrigin: true };
    }
    return { allowOrigin: null, varyOrigin: false };
  }

  // Fallback to ALLOWED_REFERERS when CORS_ALLOW_ORIGIN is unset
  const allowedDomains = parseAllowedDomains(env.ALLOWED_REFERERS);
  if (allowedDomains.length === 0) {
    return { allowOrigin: '*', varyOrigin: false };
  }

  const parsedOrigin = parseValidOrigin(requestOrigin);
  if (!parsedOrigin) {
    return { allowOrigin: null, varyOrigin: false };
  }

  if (matchAllowedReferer(parsedOrigin.origin, allowedDomains) === 'allowed') {
    return { allowOrigin: parsedOrigin.origin, varyOrigin: true };
  }
  return { allowOrigin: null, varyOrigin: false };
}

/**
 * Append a token to the `Vary` header without overwriting or duplicating existing values.
 */
function appendVaryHeader(headers: Headers, token: string): void {
  const existing = headers.get('Vary');
  if (!existing) {
    headers.set('Vary', token);
    return;
  }
  const parts = existing
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === token.toLowerCase())) {
    return;
  }
  headers.set('Vary', [...parts, token].join(', '));
}

/**
 * Apply configured image CORS headers to an outgoing response `Headers` object.
 * Never emits `Access-Control-Allow-Credentials`.
 */
export function applyImageCorsHeaders(
  headers: Headers,
  requestOrigin: string | null | undefined,
  env: Pick<Bindings, 'CORS_ALLOW_ORIGIN' | 'ALLOWED_REFERERS'>,
): boolean {
  const policy = resolveImageCorsPolicy(requestOrigin, env);
  if (!policy.allowOrigin) {
    return false;
  }
  headers.set('Access-Control-Allow-Origin', policy.allowOrigin);
  headers.set('Access-Control-Allow-Methods', IMAGE_CORS_METHODS);
  if (policy.varyOrigin) {
    appendVaryHeader(headers, 'Origin');
  }
  return true;
}

/**
 * Handle `OPTIONS` CORS preflight requests for non-admin image delivery paths.
 */
export const handleImageCorsPreflight = (c: Context<AppEnvironment>) => {
  const path = c.req.path;
  if (path === '/admin' || path.startsWith('/admin/')) {
    return c.json({ error: 'Not Found' }, 404);
  }

  const headers = new Headers();
  const applied = applyImageCorsHeaders(headers, c.req.header('Origin'), c.env);
  if (applied) {
    headers.set('Access-Control-Max-Age', IMAGE_CORS_MAX_AGE);
    const reqHeaders = c.req.header('Access-Control-Request-Headers');
    if (reqHeaders && reqHeaders.trim()) {
      headers.set('Access-Control-Allow-Headers', reqHeaders.trim());
    }
  }

  return new Response(null, { status: 204, headers });
};
