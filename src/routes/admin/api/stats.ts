import { Hono } from 'hono';
import { AppEnvironment } from '../../../types/env';
import { listAllRepos } from '../../../services/repoRouter';
import { dbService } from '../../../services/database';
import { sha256 } from '../../../utils/hash';
import { requireD1 } from '../../../middleware/requireD1';
import { logger } from '../../../utils/logger';

const statsApi = new Hono<AppEnvironment>();

const OPAQUE_ID_REGEX = /^[0-9a-f]{64}$/i;
const FULL_TOKEN_REGEX = /^gt_[0-9a-f]{8,}$/i;
const ALLOWED_TOKEN_SCOPES = ['read', 'write', 'delete'] as const;
const ALLOWED_TOKEN_SCOPE_SET = new Set<string>(ALLOWED_TOKEN_SCOPES);

const scheduleWaitUntil = (c: any, promise: Promise<unknown>) => {
  try {
    c.executionCtx.waitUntil(promise);
  } catch {
    void promise;
  }
};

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
  repos.forEach((r) => {
    totalSize += r.sizeBytes || 0;
    totalFiles += r.fileCount || 0;
  });

  return c.json({
    repoCount: repos.length,
    totalSizeBytes: totalSize,
    totalFiles: totalFiles,
    repos: repos.map((r) => ({
      id: r.id,
      usagePercent: Math.round(((r.sizeBytes || 0) / (r.capacityLimitBytes || 1)) * 100),
    })),
  });
});

const isAdminUser = (c: any): boolean => {
  const user = c.get('user');
  return user && !user.email.startsWith('token:');
};

statsApi.get('/tokens', requireD1, async (c) => {
  if (!isAdminUser(c)) {
    return c.json({ error: 'Admin access required' }, 403);
  }

  if (c.env.DB) {
    try {
      const { results } = await c.env.DB.prepare(
        `SELECT token, token_hash as tokenHash, name, permissions, path_prefix as pathPrefix, created_at as createdAt, expires_at as expiresAt, last_used_at as lastUsedAt FROM auth_tokens ORDER BY created_at DESC`,
      ).all();
      if (results.length > 0) {
        const backfillTargets: Array<{ token: string; tokenHash: string }> = [];
        const items = await Promise.all(
          results.map(async (r: any) => {
            let opaqueId =
              typeof r.tokenHash === 'string' && OPAQUE_ID_REGEX.test(r.tokenHash)
                ? r.tokenHash.toLowerCase()
                : '';
            if (!opaqueId && r.token) {
              opaqueId = await computeOpaqueTokenId(r.token);
              backfillTargets.push({ token: r.token, tokenHash: opaqueId });
            }
            return {
              id: opaqueId,
              preview: formatTokenPreview(r.token),
              name: r.name,
              permissions: r.permissions ? JSON.parse(r.permissions) : ['read', 'write', 'delete'],
              pathPrefix: r.pathPrefix,
              createdAt: r.createdAt,
              expiresAt: r.expiresAt,
              lastUsedAt: r.lastUsedAt,
            };
          }),
        );

        if (backfillTargets.length > 0) {
          try {
            const stmts = backfillTargets.map((item) =>
              c.env
                .DB!.prepare(
                  `UPDATE auth_tokens SET token_hash = ? WHERE token = ? AND token_hash IS NULL`,
                )
                .bind(item.tokenHash, item.token),
            );
            if (typeof c.env.DB.batch === 'function') {
              await c.env.DB.batch(stmts);
            } else {
              for (const stmt of stmts) {
                await stmt.run();
              }
            }
          } catch (backfillErr) {
            console.error('D1 token_hash lazy backfill failed:', backfillErr);
          }
        }

        return c.json(items);
      }
    } catch (e) {
      console.error('D1 token list failed:', e);
      return c.json({ error: 'Failed to load API tokens' }, 500);
    }
  }

  return c.json([]);
});

statsApi.post('/tokens', requireD1, async (c) => {
  if (!isAdminUser(c)) {
    return c.json({ error: 'Admin access required' }, 403);
  }

  const { name, scopes, pathPrefix, expiresInDays } = (await c.req.json()) as any;
  if (!name) return c.json({ error: 'Token name is required' }, 400);

  let permissions: string[] = [...ALLOWED_TOKEN_SCOPES];
  if (scopes !== undefined) {
    if (!Array.isArray(scopes) || scopes.length === 0) {
      return c.json(
        { error: 'At least one permission scope (read, write, delete) is required' },
        400,
      );
    }
    const deduped: string[] = [];
    for (const scope of scopes) {
      if (typeof scope !== 'string' || !ALLOWED_TOKEN_SCOPE_SET.has(scope)) {
        return c.json(
          { error: `Invalid permission scope. Allowed: ${ALLOWED_TOKEN_SCOPES.join(', ')}` },
          400,
        );
      }
      if (!deduped.includes(scope)) {
        deduped.push(scope);
      }
    }
    permissions = deduped;
  }

  const randomBytes = new Uint8Array(24);
  crypto.getRandomValues(randomBytes);
  const tokenHex = Array.from(randomBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const token = `gt_${tokenHex}`;
  const now = new Date().toISOString();

  let expiresAtStr: string | undefined;
  if (expiresInDays) {
    const expDate = new Date();
    expDate.setDate(expDate.getDate() + parseInt(expiresInDays, 10));
    expiresAtStr = expDate.toISOString();
  }

  const id = await computeOpaqueTokenId(token);
  const preview = formatTokenPreview(token);

  if (c.env.DB) {
    await dbService.upsertToken(
      c.env.DB,
      token,
      name,
      now,
      permissions,
      pathPrefix,
      expiresAtStr,
      id,
    );
  }

  scheduleWaitUntil(
    c,
    logger.recordAudit(c, 'CREATE_TOKEN', {
      id,
      name,
      permissions,
      pathPrefix: pathPrefix || null,
      expiresAt: expiresAtStr || null,
    }),
  );

  return c.json({
    success: true,
    id,
    preview,
    token,
    name,
    permissions,
    pathPrefix,
    expiresAt: expiresAtStr,
  });
});

statsApi.delete('/tokens/:id', requireD1, async (c) => {
  if (!isAdminUser(c)) {
    return c.json({ error: 'Admin access required' }, 403);
  }

  const id = c.req.param('id');
  const isOpaqueId = OPAQUE_ID_REGEX.test(id);
  const isFullToken = FULL_TOKEN_REGEX.test(id);
  if (!isOpaqueId && !isFullToken) {
    return c.json({ error: 'Invalid token id' }, 400);
  }

  let auditTokenId = isOpaqueId ? id.toLowerCase() : '';

  if (c.env.DB) {
    if (isFullToken) {
      const { meta } = await c.env.DB.prepare('DELETE FROM auth_tokens WHERE token = ?')
        .bind(id)
        .run();
      if (!meta?.changes) {
        return c.json({ error: 'Token not found' }, 404);
      }
      auditTokenId = await computeOpaqueTokenId(id);
    } else {
      const targetId = id.toLowerCase();
      const { meta } = await c.env.DB.prepare('DELETE FROM auth_tokens WHERE token_hash = ?')
        .bind(targetId)
        .run();

      if (!meta?.changes) {
        // Fallback only for pre-migration legacy rows where token_hash IS NULL
        const { results } = await c.env.DB.prepare(
          'SELECT token FROM auth_tokens WHERE token_hash IS NULL',
        ).all();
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
        const { meta: fallbackMeta } = await c.env.DB.prepare(
          'DELETE FROM auth_tokens WHERE token = ?',
        )
          .bind(matchedToken)
          .run();
        if (!fallbackMeta?.changes) {
          return c.json({ error: 'Token not found' }, 404);
        }
      }
      auditTokenId = targetId;
    }
  }

  scheduleWaitUntil(c, logger.recordAudit(c, 'DELETE_TOKEN', { id: auditTokenId }));

  return c.json({ success: true });
});

export default statsApi;
