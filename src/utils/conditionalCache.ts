/**
 * Shared HTTP conditional caching helpers (`If-None-Match` & `304 Not Modified`).
 */

const NOT_MODIFIED_PRESERVED_HEADERS = [
  'etag',
  'cache-control',
  'vary',
  'last-modified',
  'expires',
  'x-cache',
  'x-transform-adjusted',
  'x-content-type-options',
  'x-resize-fallback',
  'x-resize-skipped',
] as const;

/**
 * Check whether an `If-None-Match` request header matches a response `ETag`.
 * Supports strong ETags, weak `W/` ETags, comma-separated lists, and wildcard `*`.
 */
export const matchesIfNoneMatch = (
  ifNoneMatch: string | null | undefined,
  etag: string | null | undefined,
): boolean => {
  if (!ifNoneMatch || !etag) return false;
  const trimmed = ifNoneMatch.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const normalizedTarget = etag.trim().replace(/^W\//, '');
  if (!normalizedTarget) return false;
  return trimmed.split(',').some((candidate) => {
    const token = candidate.trim().replace(/^W\//, '');
    return token.length > 0 && token === normalizedTarget;
  });
};

/**
 * Build a `304 Not Modified` response with a `null` body, preserving RFC 9110
 * validator/cache headers, gateway diagnostic headers, and CORS headers.
 */
export const buildNotModifiedResponse = (sourceHeaders: Headers): Response => {
  const headers = new Headers();
  for (const name of NOT_MODIFIED_PRESERVED_HEADERS) {
    const value = sourceHeaders.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  sourceHeaders.forEach((value, key) => {
    if (key.toLowerCase().startsWith('access-control-')) {
      headers.set(key, value);
    }
  });
  return new Response(null, { status: 304, headers });
};
