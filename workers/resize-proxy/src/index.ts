/**
 * resize-proxy
 *
 * Cloudflare Worker that proxies resize requests to an external PHP resize server
 * behind a JS challenge.
 *
 * 1. Optionally fetches valid cookie from cookie-bridge service (configured via COOKIE_BRIDGE_URL & COOKIE_BRIDGE_KEY)
 * 2. Falls back to local AES-128-CBC solver if bridge is unreachable or unconfigured
 * 3. Sets the `__test` cookie on the PHP resize request
 * 4. Forwards the image bytes to the PHP resize server
 * 5. Caches the cookie in-memory (per-worker isolate)
 *
 * POST /resize?w=300&h=200&q=80&fit=cover
 *   body: raw image bytes
 *   header: X-Api-Key (shared secret)
 *   → 200 image/webp
 */

import { Hono } from 'hono';
import { createDecipheriv } from 'node:crypto';

export interface Env {
  /** Shared secret for auth gate. */
  RESIZE_API_KEY?: string;

  /**
   * Explicit local-dev bypass flag ('true' or '1'). When RESIZE_API_KEY is
   * unset, /resize fails closed unless this flag is explicitly enabled.
   */
  ALLOW_UNAUTHENTICATED_DEV?: string;

  /** The PHP resize server URL (behind JS challenge). */
  RESIZE_PHP_BACKEND?: string;

  /** The JS challenge domain (may differ from resize backend). */
  RESIZE_CHALLENGE_DOMAIN?: string;

  /** Cookie Bridge Endpoint. */
  COOKIE_BRIDGE_URL?: string;

  /** Cookie Bridge API Key. */
  COOKIE_BRIDGE_KEY?: string;

  /** Optional timeout (ms) for cookie-bridge fetch. Defaults to 3000. */
  COOKIE_BRIDGE_TIMEOUT_MS?: string;

  /** Optional timeout (ms) for local JS challenge fetch. Defaults to 5000. */
  CHALLENGE_TIMEOUT_MS?: string;

  /** Optional timeout (ms) for upstream PHP resize fetch. Defaults to 15000. */
  PHP_RESIZE_TIMEOUT_MS?: string;
}

const app = new Hono<{ Bindings: Env }>();

const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

const DEFAULT_COOKIE_BRIDGE_TIMEOUT_MS = 3000;
const DEFAULT_CHALLENGE_TIMEOUT_MS = 5000;
const DEFAULT_PHP_RESIZE_TIMEOUT_MS = 15000;

// AES-128-CBC key and IV for local fallback
const AES_KEY_HEX = 'f655ba9d09a112d4968c63579db590b4';
const AES_IV_HEX = '98344c2eee86c3994890592585b49f80';

interface CookieEntry {
  cookie: string;
  generation: number;
}

// In-memory cookie cache & singleflight state (per-isolate, survives warm starts)
let cachedCookie: string | null = null;
let cookieExpiry = 0;
let cookieGeneration = 0;
let cookieRefreshPromise: Promise<CookieEntry> | null = null;

/** Reset isolate-scoped cookie cache and singleflight state (for unit tests). */
export function resetCookieCacheForTests(): void {
  cachedCookie = null;
  cookieExpiry = 0;
  cookieGeneration = 0;
  cookieRefreshPromise = null;
}

function parseTimeoutMs(raw: string | undefined, fallbackMs: number): number {
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, '0');
  }
  return hex;
}

function aesDecrypt(ciphertextHex: string, keyHex: string, ivHex: string): string {
  const key = hexToBytes(keyHex);
  const iv = hexToBytes(ivHex);
  const ct = hexToBytes(ciphertextHex);

  const decipher = createDecipheriv('aes-128-cbc', key, iv);
  decipher.setAutoPadding(false);
  const dec = decipher.update(ct) as Uint8Array;
  const final = decipher.final() as Uint8Array;

  const combined = new Uint8Array(dec.length + final.length);
  combined.set(dec);
  combined.set(final, dec.length);

  return bytesToHex(combined);
}

function extractCiphertext(html: string): string | null {
  const match = html.match(/c=toNumbers\("([a-fA-F0-9]{32})"\)/);
  return match?.[1] ?? null;
}

function resolvePhpBackend(backend: string): { phpUrl: URL; origin: string } {
  const parsed = new URL(backend.trim());
  const origin = parsed.origin;
  const trimmedPath = parsed.pathname.replace(/\/+$/, '');
  const endpointPath = /\.php$/i.test(trimmedPath)
    ? trimmedPath
    : `${trimmedPath}/resize/resize.php`;
  const phpUrl = new URL(endpointPath, origin);
  return { phpUrl, origin };
}

function normalizeChallengeDomain(raw: string | undefined): {
  host: string;
  origin: string;
} | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    return { host: parsed.host, origin: parsed.origin };
  }
  const host = trimmed.replace(/^\/+|\/+$/g, '').split('/')[0];
  if (!host) return null;
  return { host, origin: `https://${host}` };
}

async function solveChallengeLocally(
  challengeOrigin: string,
  timeoutMs: number,
): Promise<string | null> {
  const challengeUrl = `${challengeOrigin.replace(/\/+$/, '')}/api/api.php`;

  const resp = await fetch(challengeUrl, {
    headers: {
      'User-Agent': CHROME_UA,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  const html = await resp.text();
  const ciphertext = extractCiphertext(html);
  if (!ciphertext) return null;

  try {
    return aesDecrypt(ciphertext, AES_KEY_HEX, AES_IV_HEX);
  } catch {
    return null;
  }
}

async function refreshCookie(env: Env): Promise<CookieEntry> {
  const bridgeTimeoutMs = parseTimeoutMs(
    env.COOKIE_BRIDGE_TIMEOUT_MS,
    DEFAULT_COOKIE_BRIDGE_TIMEOUT_MS,
  );
  const challengeTimeoutMs = parseTimeoutMs(env.CHALLENGE_TIMEOUT_MS, DEFAULT_CHALLENGE_TIMEOUT_MS);
  const challengeDomain = normalizeChallengeDomain(env.RESIZE_CHALLENGE_DOMAIN);

  // 1. Try cookie-bridge first (if configured in environment)
  const bridgeUrl = env.COOKIE_BRIDGE_URL;
  const bridgeKey = env.COOKIE_BRIDGE_KEY;

  if (bridgeUrl && bridgeKey) {
    try {
      let targetBridgeUrl = bridgeUrl;
      if (challengeDomain) {
        const parsedBridge = new URL(bridgeUrl);
        parsedBridge.searchParams.set('domain', challengeDomain.host);
        targetBridgeUrl = parsedBridge.toString();
      }
      const bridgeResp = await fetch(targetBridgeUrl, {
        headers: {
          'X-Bridge-Key': bridgeKey,
          'User-Agent': CHROME_UA,
        },
        signal: AbortSignal.timeout(bridgeTimeoutMs),
      });

      if (bridgeResp.ok) {
        const data = (await bridgeResp.json()) as {
          cookie?: string;
          expires?: number;
        };
        if (data?.cookie) {
          const refreshedAt = Date.now();
          cachedCookie = data.cookie;
          cookieExpiry =
            data.expires && data.expires > refreshedAt
              ? data.expires - 60000
              : refreshedAt + 5 * 60 * 60 * 1000;
          cookieGeneration += 1;
          return { cookie: cachedCookie, generation: cookieGeneration };
        }
      }
    } catch (err) {
      console.error('Failed to fetch from cookie-bridge, falling back to local solver...', err);
    }
  }

  // 2. Fallback to local JS challenge solver
  const backend = env.RESIZE_PHP_BACKEND;
  if (!backend && !challengeDomain) {
    throw new Error('RESIZE_PHP_BACKEND is not configured');
  }

  const challengeOrigin = challengeDomain
    ? challengeDomain.origin
    : resolvePhpBackend(backend!).origin;

  const localCookie = await solveChallengeLocally(challengeOrigin, challengeTimeoutMs);
  if (localCookie) {
    const refreshedAt = Date.now();
    cachedCookie = localCookie;
    cookieExpiry = refreshedAt + 5 * 60 * 60 * 1000;
    cookieGeneration += 1;
    return { cookie: localCookie, generation: cookieGeneration };
  }

  throw new Error('Failed to obtain cookie from both cookie-bridge and local solver');
}

/**
 * Get a valid __test cookie with isolate-level singleflight coalescing:
 * 1. When failedGeneration is provided, only invalidate cache if the current
 *    generation still matches failedGeneration (so stale retries never wipe a
 *    newer cookie already stored by an earlier retry).
 * 2. Read from in-memory cache if still valid.
 * 3. Share any in-flight refresh promise across concurrent callers.
 * 4. Request from cookie-bridge (if configured) or fallback to local solver.
 */
async function getCookie(env: Env, options?: { failedGeneration?: number }): Promise<CookieEntry> {
  if (options?.failedGeneration !== undefined && cookieGeneration === options.failedGeneration) {
    cachedCookie = null;
    cookieExpiry = 0;
  }

  const now = Date.now();
  if (cachedCookie && now < cookieExpiry) {
    return { cookie: cachedCookie, generation: cookieGeneration };
  }

  if (cookieRefreshPromise) {
    return cookieRefreshPromise;
  }

  const refreshPromise = refreshCookie(env).finally(() => {
    if (cookieRefreshPromise === refreshPromise) {
      cookieRefreshPromise = null;
    }
  });
  cookieRefreshPromise = refreshPromise;
  return refreshPromise;
}

// ─── Auth gate (protect /resize, not /health) ───────────────────────────────────

function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

app.use('/resize', async (c, next) => {
  const expected = c.env?.RESIZE_API_KEY;
  if (!expected) {
    const allowDev = c.env?.ALLOW_UNAUTHENTICATED_DEV;
    if (allowDev === 'true' || allowDev === '1') {
      return next();
    }
    return c.json({ error: 'RESIZE_API_KEY is not configured' }, 500 as any);
  }
  const provided = c.req.header('x-api-key');
  if (!provided || !timingSafeEqual(provided, expected)) {
    return c.json({ error: 'unauthorized' }, 401 as any);
  }
  await next();
});

// ─── Health ───────────────────────────────────────────────────────────────────

app.get('/health', (c) => {
  const missing: string[] = [];
  if (!c.env?.RESIZE_PHP_BACKEND?.trim()) {
    missing.push('RESIZE_PHP_BACKEND');
  }
  const hasApiKey = Boolean(c.env?.RESIZE_API_KEY?.trim());
  const allowDev =
    c.env?.ALLOW_UNAUTHENTICATED_DEV === 'true' || c.env?.ALLOW_UNAUTHENTICATED_DEV === '1';
  if (!hasApiKey && !allowDev) {
    missing.push('RESIZE_API_KEY');
  }
  if (missing.length > 0) {
    return c.json({ ok: false, status: 'misconfigured', missing }, 503 as any);
  }
  return c.json({ ok: true, status: 'ok' }, 200 as any);
});

// ─── Resize proxy helpers ─────────────────────────────────────────────────────

function postToPhp(
  phpUrl: URL,
  backendOrigin: string,
  cookie: string,
  apiKey: string | undefined,
  imageBytes: ArrayBuffer,
  timeoutMs: number,
): Promise<Response> {
  const normalizedOrigin = backendOrigin.replace(/\/+$/, '');
  const cookieStr = `__test=${cookie}; CONSENT=YES+`;
  return fetch(phpUrl.toString(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'User-Agent': CHROME_UA,
      Cookie: cookieStr,
      Referer: `${normalizedOrigin}/?i=2`,
      Origin: normalizedOrigin,
      ...(apiKey ? { 'X-Api-Key': apiKey } : {}),
    },
    body: imageBytes,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function isWebpMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46
  );
}

function webpResponse(body: ArrayBuffer, upstreamHeaders: Headers): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'image/webp',
    'Cache-Control': 'no-store',
  };
  const resizeSource = upstreamHeaders.get('X-Resize-Source');
  if (resizeSource) {
    headers['X-Resize-Source'] = resizeSource;
  }
  const resizeTarget = upstreamHeaders.get('X-Resize-Target');
  if (resizeTarget) {
    headers['X-Resize-Target'] = resizeTarget;
  }
  return new Response(body, {
    status: 200,
    headers,
  });
}

function phpErrorResponse(resp: Response, respBody: ArrayBuffer): Response {
  const text = new TextDecoder().decode(respBody);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const resizeError = resp.headers.get('X-Resize-Error');
  if (resizeError) {
    headers['X-Resize-Error'] = resizeError;
  }
  return new Response(
    JSON.stringify({
      error: `php resize failed: ${resp.status}`,
      detail: text.slice(0, 500),
    }),
    {
      status: resp.status,
      headers,
    },
  );
}

// ─── Resize proxy ─────────────────────────────────────────────────────────────

app.post('/resize', async (c) => {
  const backend = c.env.RESIZE_PHP_BACKEND;
  if (!backend) {
    return c.json({ error: 'RESIZE_PHP_BACKEND is not configured' }, 500 as any);
  }

  let phpUrl: URL;
  let backendOrigin: string;
  try {
    ({ phpUrl, origin: backendOrigin } = resolvePhpBackend(backend));
  } catch {
    return c.json({ error: 'RESIZE_PHP_BACKEND is invalid' }, 500 as any);
  }

  // Forward query params
  const q = c.req.query.bind(c.req);
  const w = q('w') || q('width');
  const h = q('h') || q('height');
  const quality = q('q') || q('quality');
  const fit = q('fit');
  const g = q('g') || q('gravity');
  const dpr = q('dpr');
  const enlarge = q('enlarge');
  if (w) phpUrl.searchParams.set('w', w);
  if (h) phpUrl.searchParams.set('h', h);
  if (quality) phpUrl.searchParams.set('q', quality);
  if (fit) phpUrl.searchParams.set('fit', fit);
  if (g) phpUrl.searchParams.set('g', g);
  if (dpr) phpUrl.searchParams.set('dpr', dpr);
  if (enlarge) phpUrl.searchParams.set('enlarge', enlarge);
  phpUrl.searchParams.set('lossless', '0');

  // Read image bytes
  const imageBytes = await c.req.arrayBuffer().catch(() => null);
  if (!imageBytes || imageBytes.byteLength === 0) {
    return c.json({ error: 'empty request body' }, 400 as any);
  }

  // Get __test cookie
  let cookieEntry: CookieEntry;
  try {
    cookieEntry = await getCookie(c.env);
  } catch (e: any) {
    return c.json({ error: `cookie retrieval failed: ${e.message}` }, 502 as any);
  }

  const phpTimeoutMs = parseTimeoutMs(c.env.PHP_RESIZE_TIMEOUT_MS, DEFAULT_PHP_RESIZE_TIMEOUT_MS);

  try {
    const phpResp = await postToPhp(
      phpUrl,
      backendOrigin,
      cookieEntry.cookie,
      c.env.RESIZE_API_KEY,
      imageBytes,
      phpTimeoutMs,
    );

    const respBody = await phpResp.arrayBuffer();
    const respBytes = new Uint8Array(respBody);

    if (!phpResp.ok) {
      return phpErrorResponse(phpResp, respBody);
    }

    // Check if the response is valid WebP (starts with RIFF header)
    if (!isWebpMagic(respBytes)) {
      const text = new TextDecoder().decode(respBody);
      // If challenge HTML returned, refresh cookie (coalesced by generation) and retry once
      if (text.includes('aes.js') || text.includes('toNumbers')) {
        try {
          const freshEntry = await getCookie(c.env, {
            failedGeneration: cookieEntry.generation,
          });
          const retryResp = await postToPhp(
            phpUrl,
            backendOrigin,
            freshEntry.cookie,
            c.env.RESIZE_API_KEY,
            imageBytes,
            phpTimeoutMs,
          );

          const retryBody = await retryResp.arrayBuffer();
          const retryBytes = new Uint8Array(retryBody);

          if (!retryResp.ok) {
            return phpErrorResponse(retryResp, retryBody);
          }

          if (isWebpMagic(retryBytes)) {
            return webpResponse(retryBody, retryResp.headers);
          }

          const retryText = new TextDecoder().decode(retryBody);
          return c.json(
            {
              error: 'cookie rejected (retry)',
              detail: retryText.slice(0, 500),
            },
            502 as any,
          );
        } catch (retryErr: any) {
          return c.json({ error: `retry failed: ${retryErr.message}` }, 502 as any);
        }
      }

      return c.json(
        { error: 'response is not valid WebP', detail: text.slice(0, 500) },
        502 as any,
      );
    }

    return webpResponse(respBody, phpResp.headers);
  } catch (e: any) {
    return c.json({ error: `php resize error: ${e.message}` }, 502 as any);
  }
});

export default app;
