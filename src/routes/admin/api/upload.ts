import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { Buffer } from 'node:buffer';
import { AppEnvironment } from '../../../types/env';
import { resolveForWrite, resolveForRead } from '../../../services/repoRouter';
import { sha256 } from '../../../utils/hash';
import { stripMetadata } from '../../../utils/imageProcessor';
import { githubService } from '../../../services/github';
import { logger } from '../../../utils/logger';
import { dbService } from '../../../services/database';
import { normalizePath } from '../../../utils/path';
import { checkPathPrefix } from '../../../middleware/adminAuth';

const uploadApi = new Hono<AppEnvironment>();

const MAX_UPLOAD_SIZE = 25 * 1024 * 1024; // 25MB

const ALLOWED_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'svg',
  'bmp',
  'ico',
  'tiff',
]);

const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  tiff: 'image/tiff',
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const GIF87A_SIGNATURE = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61];
const GIF89A_SIGNATURE = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
const BMP_SIGNATURE = [0x42, 0x4d];
const ICO_SIGNATURE = [0x00, 0x00, 0x01, 0x00];
const TIFF_LE_SIGNATURE = [0x49, 0x49, 0x2a, 0x00];
const TIFF_BE_SIGNATURE = [0x4d, 0x4d, 0x00, 0x2a];
const AVIF_BRANDS = new Set(['avif', 'avis', 'mif1']);

const startsWithBytes = (bytes: Uint8Array, sig: number[], offset = 0): boolean => {
  if (bytes.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (bytes[offset + i] !== sig[i]) return false;
  }
  return true;
};

const isSvgHeader = (bytes: Uint8Array): boolean => {
  const headerSlice = bytes.subarray(0, Math.min(bytes.length, 1024));
  // Reject binary payloads containing NUL bytes
  for (let i = 0; i < headerSlice.length; i++) {
    if (headerSlice[i] === 0x00) return false;
  }

  let text = new TextDecoder('utf-8')
    .decode(headerSlice)
    .replace(/^\uFEFF/, '')
    .trimStart();

  // Strip optional leading XML declarations, comments, and SVG DOCTYPE declarations
  let prev = '';
  while (text !== prev) {
    prev = text;
    text = text
      .replace(/^<\?xml[\s\S]*?\?>/i, '')
      .replace(/^<!--[\s\S]*?-->/, '')
      .replace(/^<!DOCTYPE\s+svg[^>]*>/i, '')
      .trimStart();
  }

  return /^<svg(?=[\s>/]|$)/i.test(text);
};

export const detectMimeFromBytes = (buffer: ArrayBuffer): string | null => {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 2) return null;

  if (startsWithBytes(bytes, PNG_SIGNATURE)) return 'image/png';
  if (startsWithBytes(bytes, JPEG_SIGNATURE)) return 'image/jpeg';
  if (startsWithBytes(bytes, GIF87A_SIGNATURE) || startsWithBytes(bytes, GIF89A_SIGNATURE))
    return 'image/gif';

  // WebP: RIFF at 0-3 AND WEBP at 8-11
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  // AVIF: ftyp at 4-7 AND AVIF brand (avif, avis, or mif1) at 8-11
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (AVIF_BRANDS.has(brand)) return 'image/avif';
  }

  if (startsWithBytes(bytes, ICO_SIGNATURE)) return 'image/x-icon';
  if (startsWithBytes(bytes, TIFF_LE_SIGNATURE) || startsWithBytes(bytes, TIFF_BE_SIGNATURE))
    return 'image/tiff';
  if (startsWithBytes(bytes, BMP_SIGNATURE)) return 'image/bmp';
  if (isSvgHeader(bytes)) return 'image/svg+xml';

  return null;
};

interface StructuredUploadError {
  status: ContentfulStatusCode;
  body: {
    error: string;
    code: string;
    retryable: boolean;
  };
}

const sanitizeUpstreamMessage = (raw: unknown): string => {
  if (typeof raw !== 'string') return '';
  return raw
    .split(/\r?\n/)[0]
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]+/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
};

const mapGitHubUploadError = async (githubRes: Response): Promise<StructuredUploadError> => {
  let upstreamMessage = '';
  try {
    const parsed = (await githubRes.json()) as { message?: unknown };
    upstreamMessage = sanitizeUpstreamMessage(parsed?.message);
  } catch {
    // Ignore non-JSON upstream error bodies
  }

  const status = githubRes.status;
  if (status === 401) {
    return {
      status: 401,
      body: {
        error: upstreamMessage || 'Storage authentication failed',
        code: 'STORAGE_AUTH_ERROR',
        retryable: false,
      },
    };
  }

  if (status === 403) {
    const remaining = githubRes.headers.get('X-RateLimit-Remaining');
    const hasRetryAfter = githubRes.headers.has('Retry-After');
    const isRateLimited =
      remaining === '0' || hasRetryAfter || /rate limit|abuse/i.test(upstreamMessage);
    if (isRateLimited) {
      return {
        status: 429,
        body: {
          error: upstreamMessage || 'Storage rate limit exceeded',
          code: 'STORAGE_RATE_LIMITED',
          retryable: true,
        },
      };
    }
    return {
      status: 403,
      body: {
        error: upstreamMessage || 'Storage permission denied',
        code: 'STORAGE_FORBIDDEN',
        retryable: false,
      },
    };
  }

  if (status === 404) {
    return {
      status: 404,
      body: {
        error: upstreamMessage || 'Storage repository or branch not found',
        code: 'STORAGE_NOT_FOUND',
        retryable: false,
      },
    };
  }

  if (status === 409) {
    return {
      status: 409,
      body: {
        error: upstreamMessage || 'Storage conflict while uploading file',
        code: 'STORAGE_CONFLICT',
        retryable: true,
      },
    };
  }

  if (status === 422) {
    return {
      status: 422,
      body: {
        error: upstreamMessage || 'Storage rejected upload payload',
        code: 'STORAGE_UNPROCESSABLE',
        retryable: false,
      },
    };
  }

  if (status === 429) {
    return {
      status: 429,
      body: {
        error: upstreamMessage || 'Storage rate limit exceeded',
        code: 'STORAGE_RATE_LIMITED',
        retryable: true,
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
};

const classifyCaughtUploadError = (err: unknown): StructuredUploadError => {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err ?? '');

  if (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    /network|fetch failed|timeout|timed out|econnreset|socket/i.test(msg)
  ) {
    return {
      status: 502,
      body: {
        error: 'Storage network error during upload',
        code: 'STORAGE_NETWORK_ERROR',
        retryable: true,
      },
    };
  }

  if (/quota|capacity|storage full/i.test(msg)) {
    return {
      status: 507,
      body: {
        error: 'Storage capacity exceeded',
        code: 'STORAGE_CAPACITY_EXCEEDED',
        retryable: false,
      },
    };
  }

  return {
    status: 500,
    body: {
      error: 'Upload failed',
      code: 'UPLOAD_INTERNAL_ERROR',
      retryable: false,
    },
  };
};

uploadApi.post('/', async (c) => {
  try {
    const contentLength = c.req.header('Content-Length');
    if (contentLength && parseInt(contentLength, 10) > MAX_UPLOAD_SIZE) {
      return c.json(
        {
          error: 'File too large (max 25MB)',
          code: 'FILE_TOO_LARGE',
          retryable: false,
        },
        413,
      );
    }

    const body = await c.req.parseBody();
    const file = body['file'];

    if (!file || !(file instanceof File)) {
      return c.json(
        {
          error: 'No file provided',
          code: 'NO_FILE_PROVIDED',
          retryable: false,
        },
        400,
      );
    }

    if (file.size > MAX_UPLOAD_SIZE) {
      return c.json(
        {
          error: 'File too large (max 25MB)',
          code: 'FILE_TOO_LARGE',
          retryable: false,
        },
        413,
      );
    }

    let ext = (file.name.split('.').pop() || 'png').toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return c.json(
        {
          error:
            'Unsupported file extension. Allowed: ' + Array.from(ALLOWED_EXTENSIONS).join(', '),
          code: 'UNSUPPORTED_FILE_EXTENSION',
          retryable: false,
        },
        400,
      );
    }

    const expectedMime = EXT_TO_MIME[ext];
    const clientMime = file.type;

    let arrayBuffer = await file.arrayBuffer();

    const detectedMime = detectMimeFromBytes(arrayBuffer);
    if (!detectedMime || detectedMime !== expectedMime) {
      return c.json(
        {
          error: 'File content does not match extension',
          code: 'MIME_CONTENT_MISMATCH',
          retryable: false,
        },
        400,
      );
    }

    const isAllowedClientMime =
      !clientMime ||
      clientMime === expectedMime ||
      clientMime === 'application/octet-stream' ||
      (ext === 'ico' && clientMime === 'image/vnd.microsoft.icon') ||
      ext === 'jpg' ||
      ext === 'jpeg';
    if (!isAllowedClientMime) {
      return c.json(
        {
          error: 'Unsupported file type',
          code: 'UNSUPPORTED_FILE_TYPE',
          retryable: false,
        },
        400,
      );
    }

    // Enforce token pathPrefix authorization BEFORE any D1 lookup or GitHub HEAD probe
    const tokenInfo = c.get('tokenInfo') as any;
    let targetDir =
      typeof body['targetDir'] === 'string' ? body['targetDir'].replace(/^\/+|\/+$/g, '') : '';
    if (tokenInfo?.pathPrefix && !targetDir) {
      targetDir = tokenInfo.pathPrefix.replace(/^\/+|\/+$/g, '');
    }

    const prefixCheck = checkPathPrefix(tokenInfo, targetDir || '/');
    if (!prefixCheck.ok) {
      return c.json(
        {
          error: prefixCheck.error,
          code: 'PATH_PREFIX_FORBIDDEN',
          retryable: false,
        },
        403,
      );
    }

    const rawStripColorProfile =
      typeof body['stripColorProfile'] === 'string'
        ? body['stripColorProfile'].trim().toLowerCase()
        : '';
    const stripColorProfile =
      rawStripColorProfile === 'true' || rawStripColorProfile === '1'
        ? true
        : rawStripColorProfile === 'false' || rawStripColorProfile === '0'
          ? false
          : c.env.STRIP_COLOR_PROFILE === 'true';

    arrayBuffer = await stripMetadata(arrayBuffer, expectedMime, {
      preserveColorProfile: !stripColorProfile,
    });

    const hash = await sha256(arrayBuffer);

    const dedupePolicy = (body['dedupe'] as string) || 'reuse';

    if (dedupePolicy === 'reuse' && c.env.DB) {
      try {
        const queryRes = await c.env.DB.prepare(
          `SELECT path, repo_id as repoId FROM paths WHERE hash = ?`,
        )
          .bind(hash)
          .all();
        const rows = (queryRes?.results || []) as Array<{
          path: string;
          repoId: string;
        }>;
        const candidates = tokenInfo?.pathPrefix
          ? rows.filter((row) => row?.path && checkPathPrefix(tokenInfo, row.path).ok)
          : rows;

        for (const existing of candidates) {
          const repoForOld = await resolveForRead(existing.path, c.env);
          const exists = await githubService.fileExists(existing.path, repoForOld);
          if (exists) {
            const isApiRequest = !!c.req.header('Authorization');
            const dedupeOrigin = c.env.APP_URL || new URL(c.req.url).origin;
            const dedupeFullUrl = `${dedupeOrigin}/${existing.path}`;
            return c.json({
              ...existing,
              url: isApiRequest ? dedupeFullUrl : '/' + existing.path,
              fullUrl: dedupeFullUrl,
              sha256: hash,
              deduplicated: true,
            });
          } else {
            await c.env.DB.prepare(`DELETE FROM paths WHERE path = ?`).bind(existing.path).run();
          }
        }
      } catch (e) {
        console.error('D1 deduplication check failed:', e);
      }
    }

    const baseName = file.name
      .replace(/\.[^/.]+$/, '')
      .replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_')
      .slice(0, 50);
    const ts = Date.now().toString(36).slice(-6);
    const fileName = `${baseName}-${hash.slice(0, 4)}${ts}.${ext}`;
    const path = targetDir ? `${targetDir}/${fileName}` : fileName;

    const normalized = normalizePath('/' + path);
    if (!normalized) {
      return c.json(
        {
          error: 'Invalid path or path traversal detected',
          code: 'INVALID_PATH',
          retryable: false,
        },
        400,
      );
    }

    const repo = await resolveForWrite(c.env, file.size);
    const base64Content = Buffer.from(arrayBuffer).toString('base64');

    const githubRes = await githubService.putFile(
      path,
      repo,
      base64Content,
      `Upload ${path} via Admin UI`,
      c.env,
      c.executionCtx,
    );

    if (!githubRes.ok) {
      const mapped = await mapGitHubUploadError(githubRes);
      return c.json(mapped.body, mapped.status);
    }

    const result = {
      url: `/${path}`,
      path,
      repo: repo.meta.id,
      size: file.size,
      sha256: hash,
      uploadedAt: new Date().toISOString(),
    };

    if (c.env.DB) {
      await dbService.recordFileAddition(c.env.DB, path, repo.meta.id, file.size, hash);
    }

    const origin = c.env.APP_URL || new URL(c.req.url).origin;
    const fullUrl = `${origin}${result.url}`;

    const isApiRequest = !!c.req.header('Authorization');
    const responseData = {
      ...result,
      fullUrl,
      url: isApiRequest ? fullUrl : result.url,
      deduplicated: false,
    };

    c.executionCtx.waitUntil(
      logger.recordAudit(c, 'UPLOAD_FILE', {
        path: result.path,
        size: result.size,
        repoId: result.repo,
        isApi: isApiRequest,
      }),
    );

    return c.json(responseData);
  } catch (err: any) {
    logger.captureError(c, err, { event: 'upload_failed' });
    const classified = classifyCaughtUploadError(err);
    return c.json(classified.body, classified.status);
  }
});

export default uploadApi;
