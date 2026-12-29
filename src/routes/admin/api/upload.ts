import { Hono } from 'hono';
import { Buffer } from 'node:buffer';
import { AppEnvironment } from '../../../types/env';
import { resolveForWrite, resolveForRead, RepoMeta } from '../../../services/repoRouter';
import { sha256 } from '../../../utils/hash';
import { stripMetadata } from '../../../utils/imageProcessor';
import { githubService } from '../../../services/github';
import { logger } from '../../../utils/logger';
import { dbService } from '../../../services/database';
import { normalizePath } from '../../../utils/path';
import { checkPathPrefix } from '../../../middleware/adminAuth';
import { mapGitHubError } from '../../../utils/githubError';

const uploadApi = new Hono<AppEnvironment>();

const MAX_UPLOAD_SIZE = 25 * 1024 * 1024; // 25MB

const ALLOWED_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'bmp', 'ico', 'tiff']);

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
  tiff: 'image/tiff'
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
const JPEG_SIGNATURE = [0xFF, 0xD8, 0xFF];
const GIF87A_SIGNATURE = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61];
const GIF89A_SIGNATURE = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
const BMP_SIGNATURE = [0x42, 0x4D];
const ICO_SIGNATURE = [0x00, 0x00, 0x01, 0x00];
const TIFF_LE_SIGNATURE = [0x49, 0x49, 0x2A, 0x00];
const TIFF_BE_SIGNATURE = [0x4D, 0x4D, 0x00, 0x2A];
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

  let text = new TextDecoder('utf-8').decode(headerSlice).replace(/^\uFEFF/, '').trimStart();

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
  if (startsWithBytes(bytes, GIF87A_SIGNATURE) || startsWithBytes(bytes, GIF89A_SIGNATURE)) return 'image/gif';

  // WebP: RIFF at 0-3 AND WEBP at 8-11
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  // AVIF: ftyp at 4-7 AND AVIF brand (avif, avis, or mif1) at 8-11
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (AVIF_BRANDS.has(brand)) return 'image/avif';
  }

  if (startsWithBytes(bytes, ICO_SIGNATURE)) return 'image/x-icon';
  if (startsWithBytes(bytes, TIFF_LE_SIGNATURE) || startsWithBytes(bytes, TIFF_BE_SIGNATURE)) return 'image/tiff';
  if (startsWithBytes(bytes, BMP_SIGNATURE)) return 'image/bmp';
  if (isSvgHeader(bytes)) return 'image/svg+xml';

  return null;
};

uploadApi.post('/', async (c) => {
  try {
    const contentLength = c.req.header('Content-Length');
    if (contentLength && parseInt(contentLength, 10) > MAX_UPLOAD_SIZE) {
      return c.json({ error: 'File too large (max 25MB)' }, 413);
    }

    const body = await c.req.parseBody();
    const file = body['file'];

    if (!file || !(file instanceof File)) {
      return c.json({ error: 'No file provided' }, 400);
    }

    if (file.size > MAX_UPLOAD_SIZE) {
      return c.json({ error: 'File too large (max 25MB)' }, 413);
    }

    let ext = (file.name.split('.').pop() || 'png').toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return c.json({ error: 'Unsupported file extension. Allowed: ' + Array.from(ALLOWED_EXTENSIONS).join(', ') }, 400);
    }

    const expectedMime = EXT_TO_MIME[ext];
    const clientMime = file.type;

    let arrayBuffer = await file.arrayBuffer();

    const detectedMime = detectMimeFromBytes(arrayBuffer);
    if (!detectedMime || detectedMime !== expectedMime) {
      return c.json({ error: 'File content does not match extension' }, 400);
    }

    if (clientMime && clientMime !== expectedMime && clientMime !== 'application/octet-stream') {
      if (ext !== 'jpg' && ext !== 'jpeg') {
        if (clientMime !== expectedMime) return c.json({ error: 'Unsupported file type' }, 400);
      }
    }

    // Enforce token pathPrefix authorization BEFORE any D1 lookup or GitHub HEAD probe
    const tokenInfo = c.get('tokenInfo') as any;
    let targetDir = typeof body['targetDir'] === 'string' ? body['targetDir'].replace(/^\/+|\/+$/g, '') : '';
    if (tokenInfo?.pathPrefix && !targetDir) {
      targetDir = tokenInfo.pathPrefix.replace(/^\/+|\/+$/g, '');
    }

    const prefixCheck = checkPathPrefix(tokenInfo, targetDir || '/');
    if (!prefixCheck.ok) {
      return c.json({ error: prefixCheck.error }, 403);
    }

    arrayBuffer = await stripMetadata(arrayBuffer, expectedMime);

    const hash = await sha256(arrayBuffer);

    const dedupePolicy = body['dedupe'] as string || 'reuse';

    if (dedupePolicy === 'reuse' && c.env.DB) {
      try {
        const queryRes = await c.env.DB.prepare(
          `SELECT path, repo_id as repoId FROM paths WHERE hash = ?`
        ).bind(hash).all();
        const rows = (queryRes?.results || []) as Array<{ path: string; repoId: string }>;
        const candidates = tokenInfo?.pathPrefix
          ? rows.filter(row => row?.path && checkPathPrefix(tokenInfo, row.path).ok)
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
              deduplicated: true
            });
          } else {
            await c.env.DB.prepare(`DELETE FROM paths WHERE path = ?`).bind(existing.path).run();
          }
        }
      } catch (e) {
        console.error('D1 deduplication check failed:', e);
      }
    }

    const baseName = file.name.replace(/\.[^/.]+$/, "").replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_').slice(0, 50);
    const ts = Date.now().toString(36).slice(-6);
    const fileName = `${baseName}-${hash.slice(0, 4)}${ts}.${ext}`;
    const path = targetDir ? `${targetDir}/${fileName}` : fileName;

    const normalized = normalizePath('/' + path);
    if (!normalized) {
      return c.json({ error: 'Invalid path or path traversal detected' }, 400);
    }

    const repo = await resolveForWrite(c.env, file.size);
    const base64Content = Buffer.from(arrayBuffer).toString('base64');
    
    const encodedPath = path.split('/').map(segment => encodeURIComponent(segment)).join('/');
    const githubUrl = `https://api.github.com/repos/${repo.meta.owner}/${repo.meta.name}/contents/${encodedPath}`;
    const githubRes = await fetch(githubUrl, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${repo.token}`,
        'Accept': 'application/vnd.github.v3+json',
        'User-Agent': 'cf-worker-img-proxy',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        message: `Upload ${path} via Admin UI`,
        content: base64Content,
        branch: repo.meta.branch
      })
    });

    if (!githubRes.ok) {
      const mapped = mapGitHubError(githubRes.status, 'Upload failed');
      return c.json({ error: mapped.error }, mapped.status as any);
    }

    const result = {
      url: `/${path}`,
      path,
      repo: repo.meta.id,
      size: file.size,
      sha256: hash,
      uploadedAt: new Date().toISOString()
    };

    if (c.env.DB) {
      await dbService.recordFileAddition(c.env.DB, path, repo.meta.id, file.size, hash);
    }

    const origin = c.env.APP_URL || new URL(c.req.url).origin;
    const fullUrl = `${origin}${result.url}`;

    const isApiRequest = !!c.req.header('Authorization');
    const responseData = { ...result, fullUrl, url: isApiRequest ? fullUrl : result.url, deduplicated: false };

    c.executionCtx.waitUntil(logger.recordAudit(c, 'UPLOAD_FILE', { 
      path: result.path, 
      size: result.size, 
      repoId: result.repo,
      isApi: isApiRequest
    }));

    return c.json(responseData);

  } catch (err: any) {
    logger.captureError(c, err, { event: 'upload_failed' });
    return c.json({ error: 'Upload failed' }, 500);
  }
});


export default uploadApi;
