import { Hono } from 'hono';
import { AppEnvironment } from '../../../types/env';
import { listAllRepos } from '../../../services/repoRouter';
import { dbService } from '../../../services/database';
import { logger } from '../../../utils/logger';
import { sha256 } from '../../../utils/hash';

const statsApi = new Hono<AppEnvironment>();

const OPAQUE_ID_REGEX = /^[0-9a-f]{64}$/i;
const FULL_TOKEN_REGEX = /^gt_[0-9a-f]{8,}$/i;

export const computeOpaqueTokenId = async (token: string): Promise<string> => {
  const bytes = new TextEncoder().encode(token);
  return sha256(bytes.buffer as ArrayBuffer);
};

export const formatTokenPreview = (token: string): string => {
  return token ? `${token.substring(0, 8)}****` : '';
};

statsApi.get('/', async (c) => {
  const repos = await listAllRepos(c.env);
  let totalSize = 0;
  let totalFiles = 0;
  repos.forEach(r => {
    totalSize += r.sizeBytes || 0;
    totalFiles += r.fileCount || 0;
  });

  return c.json({
    repoCount: repos.length,
    totalSizeBytes: totalSize,
    totalFiles: totalFiles,
    repos: repos.map(r => ({
      id: r.id,
      usagePercent: Math.round(((r.sizeBytes || 0) / (r.capacityLimitBytes || 1)) * 100)
    }))
  });
});

statsApi.post('/cache/purge', async (c) => {
  return c.json({ success: true, message: 'Cache purge request received (Note: Workers Cache API is colocation-specific)' });
});

const isAdminUser = (c: any): boolean => {
  const user = c.get('user');
  return user && !user.email.startsWith('token:');
};

statsApi.get('/tokens', async (c) => {
  if (!isAdminUser(c)) {
    return c.json({ error: 'Admin access required' }, 403);
  }

  if (c.env.DB) {
    try {
      const { results } = await c.env.DB.prepare(
        `SELECT token, name, permissions, path_prefix as pathPrefix, created_at as createdAt, expires_at as expiresAt, last_used_at as lastUsedAt FROM auth_tokens ORDER BY created_at DESC`
      ).all();
      if (results.length > 0) {
        const items = await Promise.all(
          results.map(async (r: any) => ({
            id: r.token ? await computeOpaqueTokenId(r.token) : '',
            preview: formatTokenPreview(r.token),
            name: r.name,
            permissions: r.permissions ? JSON.parse(r.permissions) : ['read', 'write', 'delete'],
            pathPrefix: r.pathPrefix,
            createdAt: r.createdAt,
            expiresAt: r.expiresAt,
            lastUsedAt: r.lastUsedAt,
          }))
        );
        return c.json(items);
      }
    } catch (e) {
      console.error('D1 token list failed:', e);
    }
  }

  return c.json([]);
});

statsApi.post('/tokens', async (c) => {
  if (!isAdminUser(c)) {
    return c.json({ error: 'Admin access required' }, 403);
  }

  const { name, scopes, pathPrefix, expiresInDays } = await c.req.json() as any;
  if (!name) return c.json({ error: 'Token name is required' }, 400);

  const randomBytes = new Uint8Array(24);
  crypto.getRandomValues(randomBytes);
  const tokenHex = Array.from(randomBytes).map(b => b.toString(16).padStart(2, '0')).join('');
  const token = `gt_${tokenHex}`;
  const now = new Date().toISOString();
  
  let expiresAtStr: string | undefined;
  if (expiresInDays) {
    const expDate = new Date();
    expDate.setDate(expDate.getDate() + parseInt(expiresInDays, 10));
    expiresAtStr = expDate.toISOString();
  }

  const permissions = Array.isArray(scopes) ? scopes : ['read', 'write', 'delete'];
  
  if (c.env.DB) {
    await dbService.upsertToken(c.env.DB, token, name, now, permissions, pathPrefix, expiresAtStr);
  }

  const id = await computeOpaqueTokenId(token);
  const preview = formatTokenPreview(token);
  return c.json({ success: true, id, preview, token, name, permissions, pathPrefix, expiresAt: expiresAtStr });
});

statsApi.delete('/tokens/:id', async (c) => {
  if (!isAdminUser(c)) {
    return c.json({ error: 'Admin access required' }, 403);
  }

  const id = c.req.param('id');
  const isOpaqueId = OPAQUE_ID_REGEX.test(id);
  const isFullToken = FULL_TOKEN_REGEX.test(id);
  if (!isOpaqueId && !isFullToken) {
    return c.json({ error: 'Invalid token id' }, 400);
  }

  if (c.env.DB) {
    if (isFullToken) {
      const { meta } = await c.env.DB.prepare(
        'DELETE FROM auth_tokens WHERE token = ?'
      ).bind(id).run();
      if (!meta?.changes) {
        return c.json({ error: 'Token not found' }, 404);
      }
    } else {
      const targetId = id.toLowerCase();
      const { results } = await c.env.DB.prepare('SELECT token FROM auth_tokens').all();
      let matchedToken: string | null = null;
      for (const row of results as Array<{ token?: string }>) {
        if (row?.token && (await computeOpaqueTokenId(row.token)) === targetId) {
          matchedToken = row.token;
          break;
        }
      }
      if (!matchedToken) {
        return c.json({ error: 'Token not found' }, 404);
      }
      const { meta } = await c.env.DB.prepare(
        'DELETE FROM auth_tokens WHERE token = ?'
      ).bind(matchedToken).run();
      if (!meta?.changes) {
        return c.json({ error: 'Token not found' }, 404);
      }
    }
  }

  return c.json({ success: true });
});

export default statsApi;
