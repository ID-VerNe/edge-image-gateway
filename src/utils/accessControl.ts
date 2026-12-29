export type RefererMatchResult = 'allowed' | 'disallowed' | 'invalid';

/**
 * Parse comma-separated ALLOWED_REFERERS into normalized lowercase domain entries.
 */
export function parseAllowedDomains(allowedReferers?: string): string[] {
  return (allowedReferers || '')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Match a Referer or Origin URL against an allowlist of domains (with optional port).
 * Returns:
 * - 'allowed': URL is valid and matches an allowed hostname, subdomain, or host:port
 * - 'disallowed': URL is valid but does not match any allowed domain
 * - 'invalid': URL cannot be parsed
 */
export function matchAllowedReferer(
  targetUrl: string,
  allowedDomains: string[],
): RefererMatchResult {
  let url: URL;
  try {
    url = new URL(targetUrl);
  } catch {
    return 'invalid';
  }

  const hostname = url.hostname.toLowerCase();
  // host 带端口（如 localhost:5173）。白名单项本身带端口时必须用它比，
  // 否则 http://localhost:5173 的 hostname 只有 "localhost"，永远匹配不上 "localhost:5173"。
  const host = url.host.toLowerCase();

  const isAllowed = allowedDomains.some(
    (domain) => hostname === domain || hostname.endsWith(`.${domain}`) || host === domain,
  );

  return isAllowed ? 'allowed' : 'disallowed';
}

/**
 * Check whether a normalized path belongs to strictly signed prefixes.
 */
export function isStrictSignedPath(path: string): boolean {
  return path.startsWith('/private/') || path.startsWith('/draft/') || path.startsWith('/raw/');
}
