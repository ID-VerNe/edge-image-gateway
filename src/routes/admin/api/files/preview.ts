import { Hono } from 'hono';
import { AppEnvironment } from '../../../../types/env';
import { normalizePath } from '../../../../utils/path';
import { checkPathPrefix } from '../../../../middleware/adminAuth';
import { getRepoById, ResolvedRepo } from '../../../../services/repoRouter';
import { serveImageAsset } from '../../../image';

const previewApi = new Hono<AppEnvironment>();

previewApi.get('/', async (c) => {
  const rawPath = c.req.query('path') || '';
  const trimmed = rawPath.replace(/^\/+/, '');
  if (!trimmed) {
    return c.json({ error: 'Path is required' }, 400);
  }

  const normalized = normalizePath('/' + trimmed);
  if (!normalized || normalized === '/') {
    return c.json({ error: 'Invalid path or path traversal detected' }, 400);
  }

  const tokenInfo = c.get('tokenInfo' as any);
  const prefixCheck = checkPathPrefix(tokenInfo, normalized);
  if (!prefixCheck.ok) {
    return c.json({ error: prefixCheck.error }, 403);
  }

  let repoOverride: ResolvedRepo | undefined;
  const repoId = c.req.query('repoId')?.trim();
  if (repoId) {
    const resolved = await getRepoById(repoId, c.env);
    if (!resolved) {
      return c.json({ error: `Repository '${repoId}' not found` }, 404);
    }
    repoOverride = resolved;
  }

  const reqUrl = new URL(c.req.url);
  const download = reqUrl.searchParams.get('download') === '1';

  return serveImageAsset(c, normalized, reqUrl, {
    repoOverride,
    privateAdmin: true,
    download,
  });
});

export default previewApi;
