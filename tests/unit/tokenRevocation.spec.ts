import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { AppEnvironment } from '../../src/types/env';
import statsApi, {
  computeOpaqueTokenId,
  formatTokenPreview,
} from '../../src/routes/admin/api/stats';
import { TOKEN_ACTIONS } from '../../src/routes/admin/scripts/actions/tokenActions';
import { UTILS } from '../../src/routes/admin/scripts/utils';

interface StoredToken {
  token: string;
  name: string;
  permissions: string;
  path_prefix: string | null;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
}

const createMockTokenDb = () => {
  const rows: StoredToken[] = [];

  const db: any = {
    rows,
    prepare: (sql: string) => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      const makeStmt = (params: any[]) => ({
        all: async () => {
          if (normalized.startsWith('SELECT token, name')) {
            return {
              results: rows.map((r) => ({
                token: r.token,
                name: r.name,
                permissions: r.permissions,
                pathPrefix: r.path_prefix,
                createdAt: r.created_at,
                expiresAt: r.expires_at,
                lastUsedAt: r.last_used_at,
              })),
            };
          }
          if (normalized === 'SELECT token FROM auth_tokens') {
            return { results: rows.map((r) => ({ token: r.token })) };
          }
          return { results: [] };
        },
        run: async () => {
          if (normalized.startsWith('INSERT INTO auth_tokens')) {
            const [token, name, permissions, path_prefix, created_at, expires_at] = params;
            const idx = rows.findIndex((r) => r.token === token);
            const record: StoredToken = {
              token,
              name,
              permissions,
              path_prefix,
              created_at,
              expires_at,
              last_used_at: null,
            };
            if (idx >= 0) rows[idx] = record;
            else rows.push(record);
            return { meta: { changes: 1 } };
          }
          if (normalized === 'DELETE FROM auth_tokens WHERE token = ?') {
            const before = rows.length;
            for (let i = rows.length - 1; i >= 0; i--) {
              if (rows[i].token === params[0]) rows.splice(i, 1);
            }
            return { meta: { changes: before - rows.length } };
          }
          if (normalized.includes('LIKE')) {
            throw new Error('Ambiguous SQL LIKE deletion must not be used');
          }
          return { meta: { changes: 0 } };
        },
      });
      return {
        ...makeStmt([]),
        bind: (...params: any[]) => makeStmt(params),
      };
    },
  };

  return db;
};

const createStatsApp = (userEmail = 'admin@example.com') => {
  const app = new Hono<AppEnvironment>();
  app.use('*', async (c, next) => {
    c.set('user', { email: userEmail });
    await next();
  });
  app.route('/admin/api/stats', statsApi);
  return app;
};

describe('Opaque API token listing & revocation', () => {
  it('creates a token, lists deterministic opaque id + masked preview without raw secret, and revokes by opaque id', async () => {
    const db = createMockTokenDb();
    const app = createStatsApp();
    const env = { DB: db } as any;

    // 1. Create two tokens
    const createRes1 = await app.fetch(
      new Request('http://localhost/admin/api/stats/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'PicGo',
          scopes: ['read', 'write'],
          pathPrefix: 'blog/',
        }),
      }),
      env,
    );
    expect(createRes1.status).toBe(200);
    const created1: any = await createRes1.json();
    expect(created1.token).toMatch(/^gt_[0-9a-f]{48}$/);
    expect(created1.id).toBe(await computeOpaqueTokenId(created1.token));
    expect(created1.preview).toBe(formatTokenPreview(created1.token));

    const createRes2 = await app.fetch(
      new Request('http://localhost/admin/api/stats/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'CI', scopes: ['read'] }),
      }),
      env,
    );
    expect(createRes2.status).toBe(200);
    const created2: any = await createRes2.json();

    // 2. List tokens -> opaque SHA-256 id + preview, NO raw token value
    const listRes = await app.fetch(new Request('http://localhost/admin/api/stats/tokens'), env);
    expect(listRes.status).toBe(200);
    const listed: any[] = await listRes.json();
    expect(listed).toHaveLength(2);

    const item1 = listed.find((t) => t.name === 'PicGo');
    expect(item1).toBeTruthy();
    expect(item1.id).toBe(created1.id);
    expect(item1.id).toMatch(/^[0-9a-f]{64}$/);
    expect(item1.preview).toBe(`${created1.token.substring(0, 8)}****`);
    expect(item1.token).toBeUndefined();
    expect(JSON.stringify(listed)).not.toContain(created1.token);
    expect(JSON.stringify(listed)).not.toContain(created2.token);

    // 3. Revoke token 1 by opaque id
    const delRes = await app.fetch(
      new Request(`http://localhost/admin/api/stats/tokens/${encodeURIComponent(item1.id)}`, {
        method: 'DELETE',
      }),
      env,
    );
    expect(delRes.status).toBe(200);
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0].token).toBe(created2.token);

    // 4. Revoking the same opaque id again returns 404
    const delAgainRes = await app.fetch(
      new Request(`http://localhost/admin/api/stats/tokens/${encodeURIComponent(item1.id)}`, {
        method: 'DELETE',
      }),
      env,
    );
    expect(delAgainRes.status).toBe(404);
  });

  it('retains backward compatibility for revoking by full gt_ token value and rejects masked prefix', async () => {
    const db = createMockTokenDb();
    const app = createStatsApp();
    const env = { DB: db } as any;

    const createRes = await app.fetch(
      new Request('http://localhost/admin/api/stats/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'LegacyClient' }),
      }),
      env,
    );
    const created: any = await createRes.json();

    // Masked preview (e.g. gt_12345****) must be rejected with 400
    const badRes = await app.fetch(
      new Request(
        `http://localhost/admin/api/stats/tokens/${encodeURIComponent(created.preview)}`,
        {
          method: 'DELETE',
        },
      ),
      env,
    );
    expect(badRes.status).toBe(400);
    expect(db.rows).toHaveLength(1);

    // Full gt_ token must succeed with exact match
    const okRes = await app.fetch(
      new Request(`http://localhost/admin/api/stats/tokens/${encodeURIComponent(created.token)}`, {
        method: 'DELETE',
      }),
      env,
    );
    expect(okRes.status).toBe(200);
    expect(db.rows).toHaveLength(0);
  });

  it('forbids API token callers from managing tokens', async () => {
    const db = createMockTokenDb();
    const app = createStatsApp('token:PicGo');
    const env = { DB: db } as any;

    const res = await app.fetch(new Request('http://localhost/admin/api/stats/tokens'), env);
    expect(res.status).toBe(403);
  });

  it('frontend TOKEN_ACTIONS displays t.preview, passes opaque t.id via data-token-id, and surfaces server JSON error via apiRequest', () => {
    expect(TOKEN_ACTIONS).toContain('t.preview');
    expect(TOKEN_ACTIONS).toContain('const safeTokenId = eHtml(t.id)');
    expect(TOKEN_ACTIONS).toContain('data-action="delete-token" data-token-id="${safeTokenId}"');
    expect(TOKEN_ACTIONS).toContain(
      'await apiRequest(`/admin/api/stats/tokens/${encodeURIComponent(id)}`',
    );
    expect(TOKEN_ACTIONS).not.toMatch(/\bonclick=/i);
    expect(UTILS).toContain('data.error || data.message || errorFallback');
  });
});
