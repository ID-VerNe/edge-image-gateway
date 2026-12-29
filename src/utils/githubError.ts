/**
 * Sanitize upstream GitHub API and internal error details so tokens,
 * stack traces, or raw internal HTML never leak to the admin client.
 */
export interface MappedApiError {
  status: number;
  error: string;
}

export function mapGitHubError(
  status: number,
  fallback = 'Storage operation failed',
): MappedApiError {
  switch (status) {
    case 401:
      return {
        status: 401,
        error: 'Storage authentication failed. Verify the configured GitHub token.',
      };
    case 403:
      return {
        status: 403,
        error: 'Storage permission denied or GitHub API rate limit exceeded.',
      };
    case 404:
      return {
        status: 404,
        error: 'Target repository, branch, or file path was not found.',
      };
    case 409:
      return {
        status: 409,
        error: 'Conflict detected while updating storage. Please retry.',
      };
    case 413:
      return {
        status: 413,
        error: 'File too large for storage backend.',
      };
    case 422:
      return {
        status: 422,
        error: 'Storage backend rejected the request (invalid path or existing file conflict).',
      };
    default:
      if (status >= 500) {
        return {
          status: 502,
          error: `Upstream storage service error (HTTP ${status}). Please retry later.`,
        };
      }
      return {
        status: status >= 400 && status < 500 ? status : 500,
        error: fallback,
      };
  }
}

export function sanitizeErrorMessage(err: unknown, fallback = 'Operation failed'): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (!raw) return fallback;

  const trimmed = raw.trim();
  if (/timed out/i.test(trimmed)) {
    return 'Operation timed out. Please retry.';
  }
  if (/source file not found/i.test(trimmed)) {
    return 'Source file not found.';
  }
  if (/target verification failed/i.test(trimmed)) {
    return 'Target file verification failed after copy.';
  }
  if (/source deletion failed/i.test(trimmed)) {
    return 'Failed to remove source file after copy.';
  }
  if (/copy failed/i.test(trimmed)) {
    const statusMatch = trimmed.match(/\b(401|403|404|409|413|422|5\d\d)\b/);
    if (statusMatch) {
      return mapGitHubError(parseInt(statusMatch[1], 10), 'Failed to copy file to target storage.')
        .error;
    }
    return 'Failed to copy file to target storage.';
  }

  // Strip potential secrets/tokens and keep concise single-line text
  const cleaned = trimmed
    .replace(/(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]+/g, '[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 180);

  return cleaned || fallback;
}
