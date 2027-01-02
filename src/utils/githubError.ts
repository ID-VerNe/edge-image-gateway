import type { ContentfulStatusCode } from 'hono/utils/http-status';

/**
 * Sanitize upstream GitHub API and internal error details so tokens,
 * stack traces, or raw internal HTML never leak to the admin client.
 */
export interface MappedApiError {
  status: number;
  error: string;
}

export interface StructuredUploadError {
  status: ContentfulStatusCode;
  body: {
    error: string;
    code: string;
    retryable: boolean;
  };
}

export interface RedactGitHubSecretsOptions {
  placeholder?: string;
  maxLength?: number;
  firstLineOnly?: boolean;
  collapseWhitespace?: boolean;
}

const GITHUB_TOKEN_REGEX = /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]+/g;
const BEARER_TOKEN_REGEX = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

interface GitHubStatusDescriptor {
  status: ContentfulStatusCode;
  apiError: string;
  uploadDefaultError: string;
  uploadCode: string;
  retryable: boolean;
}

const GITHUB_STATUS_TABLE: Record<number, GitHubStatusDescriptor> = {
  401: {
    status: 401,
    apiError: 'Storage authentication failed. Verify the configured GitHub token.',
    uploadDefaultError: 'Storage authentication failed',
    uploadCode: 'STORAGE_AUTH_ERROR',
    retryable: false,
  },
  403: {
    status: 403,
    apiError: 'Storage permission denied or GitHub API rate limit exceeded.',
    uploadDefaultError: 'Storage permission denied',
    uploadCode: 'STORAGE_FORBIDDEN',
    retryable: false,
  },
  404: {
    status: 404,
    apiError: 'Target repository, branch, or file path was not found.',
    uploadDefaultError: 'Storage repository or branch not found',
    uploadCode: 'STORAGE_NOT_FOUND',
    retryable: false,
  },
  409: {
    status: 409,
    apiError: 'Conflict detected while updating storage. Please retry.',
    uploadDefaultError: 'Storage conflict while uploading file',
    uploadCode: 'STORAGE_CONFLICT',
    retryable: true,
  },
  413: {
    status: 413,
    apiError: 'File too large for storage backend.',
    uploadDefaultError: 'File too large for storage backend',
    uploadCode: 'FILE_TOO_LARGE',
    retryable: false,
  },
  422: {
    status: 422,
    apiError: 'Storage backend rejected the request (invalid path or existing file conflict).',
    uploadDefaultError: 'Storage rejected upload payload',
    uploadCode: 'STORAGE_UNPROCESSABLE',
    retryable: false,
  },
  429: {
    status: 429,
    apiError: 'GitHub API rate limit exceeded. Please retry later.',
    uploadDefaultError: 'Storage rate limit exceeded',
    uploadCode: 'STORAGE_RATE_LIMITED',
    retryable: true,
  },
};

export function redactGitHubSecrets(
  raw: unknown,
  options: RedactGitHubSecretsOptions = {},
): string {
  if (typeof raw !== 'string') return '';
  const {
    placeholder = '[redacted]',
    maxLength = 180,
    firstLineOnly = false,
    collapseWhitespace = false,
  } = options;

  let text = firstLineOnly ? raw.split(/\r?\n/)[0] : raw;
  text = text
    .replace(BEARER_TOKEN_REGEX, `Bearer ${placeholder}`)
    .replace(GITHUB_TOKEN_REGEX, placeholder);

  if (collapseWhitespace) {
    text = text.replace(/\s+/g, ' ').trim();
  } else {
    text = text.replace(/[\r\n]+/g, ' ');
  }

  return text.slice(0, maxLength);
}

export function mapGitHubError(
  status: number,
  fallback = 'Storage operation failed',
): MappedApiError {
  const entry = GITHUB_STATUS_TABLE[status];
  if (entry) {
    return {
      status: entry.status,
      error: entry.apiError,
    };
  }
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

export async function mapGitHubUploadError(githubRes: Response): Promise<StructuredUploadError> {
  let upstreamMessage = '';
  try {
    const parsed = (await githubRes.json()) as { message?: unknown };
    upstreamMessage = redactGitHubSecrets(parsed?.message, {
      placeholder: '[REDACTED]',
      maxLength: 200,
      firstLineOnly: true,
      collapseWhitespace: true,
    });
  } catch {
    // Ignore non-JSON upstream error bodies
  }

  const status = githubRes.status;
  if (status === 403) {
    const remaining = githubRes.headers.get('X-RateLimit-Remaining');
    const hasRetryAfter = githubRes.headers.has('Retry-After');
    const isRateLimited =
      remaining === '0' || hasRetryAfter || /rate limit|abuse/i.test(upstreamMessage);
    if (isRateLimited) {
      const rateLimitEntry = GITHUB_STATUS_TABLE[429];
      return {
        status: rateLimitEntry.status,
        body: {
          error: upstreamMessage || rateLimitEntry.uploadDefaultError,
          code: rateLimitEntry.uploadCode,
          retryable: rateLimitEntry.retryable,
        },
      };
    }
  }

  const entry = GITHUB_STATUS_TABLE[status];
  if (entry) {
    return {
      status: entry.status,
      body: {
        error: upstreamMessage || entry.uploadDefaultError,
        code: entry.uploadCode,
        retryable: entry.retryable,
      },
    };
  }

  if (status >= 500) {
    return {
      status: 502,
      body: {
        error: upstreamMessage || 'Upstream storage service error',
        code: 'STORAGE_UPSTREAM_ERROR',
        retryable: true,
      },
    };
  }

  return {
    status: 502,
    body: {
      error: upstreamMessage || `Upstream storage error (HTTP ${status})`,
      code: 'STORAGE_UPLOAD_FAILED',
      retryable: false,
    },
  };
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

  const cleaned = redactGitHubSecrets(trimmed, {
    placeholder: '[redacted]',
    maxLength: 180,
    firstLineOnly: false,
    collapseWhitespace: false,
  });

  return cleaned || fallback;
}
