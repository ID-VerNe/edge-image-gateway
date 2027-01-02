import { describe, it, expect, vi } from 'vitest';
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
  token_hash: string | null;
  name: string;
  permissions: string;
  path_prefix: string | null;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
}

interface StoredAuditLog {
  ts: string;
  action: string;
  user_email: string;
  ip: string;
  details: string;
}

const createMockTokenDb = () => {
  const rows: StoredToken[] = [];
  const auditLogs: StoredAuditLog[] = [];
  const executedSql: string[] = [];

  const db: any = {
    rows,
    auditLogs,
    executedSql,
    batch: async (stmts: Array<{ run: () => Promise<any> }>) => {
      const results = [];
      for (const stmt of stmts) {
        results.push(await stmt.run());
      }
      return results;
    },
    prepare: (sql: string) => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      const makeStmt = (params: any[]) => ({
        all: async () => {
          executedSql.push(normalized);
          if (normalized.startsWith('SELECT token, token_hash')) {
            return {
              results: rows.map((r) => ({
                token: r.token,
                tokenHash: r.token_hash,
                name: r.name,
                permissions: r.permissions,
                pathPrefix: r.path_prefix,
                createdAt: r.created_at,
                expiresAt: r.expires_at,
                lastUsedAt: r.last_used_at,
              })),
            };
          }
          if (normalized === 'SELECT token FROM auth_tokens WHERE token_hash IS NULL') {
            return {
              results: rows.filter((r) => r.token_hash == null).map((r) => ({ token: r.token })),
            };
          }
          if (normalized === 'SELECT token FROM auth_tokens') {
            throw new Error('Unbounded SELECT token FROM auth_tokens must not be executed');
          }
          return { results: [] };
        },
        run: async () => {
          executedSql.push(normalized);
          if (normalized.startsWith('INSERT INTO auth_tokens')) {
            const [token, token_hash, name, permissions, path_prefix, created_at, expires_at] =
              params;
            const idx = rows.findIndex((r) => r.token === token);
            const record: StoredToken = {
              token,
              token_hash: token_hash ?? null,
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
          if (
            normalized ===
            'UPDATE auth_tokens SET token_hash = ? WHERE token = ? AND token_hash IS NULL'
          ) {
            const [tokenHash, token] = params;
            const row = rows.find((r) => r.token === token && r.token_hash == null);
            if (row) {
              row.token_hash = tokenHash;
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          }
          if (normalized === 'DELETE FROM auth_tokens WHERE token_hash = ?') {
            const before = rows.length;
            for (let i = rows.length - 1; i >= 0; i--) {
              if (rows[i].token_hash === params[0]) rows.splice(i, 1);
            }
            return { meta: { changes: before - rows.length } };
          }
          if (normalized === 'DELETE FROM auth_tokens WHERE token = ?') {
            const before = rows.length;
            for (let i = rows.length - 1; i >= 0; i--) {
              if (rows[i].token === params[0]) rows.splice(i, 1);
            }
            return { meta: { changes: before - rows.length } };
          }
          if (normalized.startsWith('INSERT INTO audit_logs')) {
            const [ts, action, user_email, ip, details] = params;
            auditLogs.push({ ts, action, user_email, ip, details });
            return { meta: { changes: 1 } };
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
  it('creates a token with token_hash, lists without recomputing SHA-256, revokes via indexed token_hash, and records audit logs without raw secrets', async () => {
    const db = createMockTokenDb();
    const app = createStatsApp();
    const env = { DB: db } as any;
    const waitUntilPromises: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waitUntilPromises.push(p) } as any;

    // 1. Create two tokens
    const createRes1 = await app.fetch(
      new Request('http://localhost/admin/api/stats/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'PicGo',
          scopes: ['read', 'write', 'read'],
          pathPrefix: 'blog/',
        }),
      }),
      env,
      ctx,
    );
    expect(createRes1.status).toBe(200);
    const created1: any = await createRes1.json();
    expect(created1.token).toMatch(/^gt_[0-9a-f]{48}$/);
    expect(created1.id).toBe(await computeOpaqueTokenId(created1.token));
    expect(created1.preview).toBe(formatTokenPreview(created1.token));
    expect(created1.permissions).toEqual(['read', 'write']);
    expect(db.rows[0].token_hash).toBe(created1.id);

    const createRes2 = await app.fetch(
      new Request('http://localhost/admin/api/stats/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'CI', scopes: ['read'] }),
      }),
      env,
      ctx,
    );
    expect(createRes2.status).toBe(200);
    const created2: any = await createRes2.json();

    // 2. List tokens -> uses stored token_hash with 0 SHA-256 calls and NO raw token value
    const digestSpy = vi.spyOn(crypto.subtle, 'digest');
    const listRes = await app.fetch(
      new Request('http://localhost/admin/api/stats/tokens'),
      env,
      ctx,
    );
    expect(listRes.status).toBe(200);
    expect(digestSpy).not.toHaveBeenCalled();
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

    // 3. Revoke token 1 by opaque id -> 1 indexed DELETE by token_hash, 0 SHA-256 calls
    db.executedSql.length = 0;
    const delRes = await app.fetch(
      new Request(`http://localhost/admin/api/stats/tokens/${encodeURIComponent(item1.id)}`, {
        method: 'DELETE',
      }),
      env,
      ctx,
    );
    await Promise.all(waitUntilPromises);
    expect(delRes.status).toBe(200);
    expect(digestSpy).not.toHaveBeenCalled();
    expect(db.executedSql[0]).toBe('DELETE FROM auth_tokens WHERE token_hash = ?');
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0].token).toBe(created2.token);
    digestSpy.mockRestore();

    // Verify CREATE_TOKEN and DELETE_TOKEN audit logs recorded without raw gt_ secrets
    const createAudits = db.auditLogs.filter((l: StoredAuditLog) => l.action === 'CREATE_TOKEN');
    const deleteAudits = db.auditLogs.filter((l: StoredAuditLog) => l.action === 'DELETE_TOKEN');
    expect(createAudits).toHaveLength(2);
    expect(deleteAudits).toHaveLength(1);
    expect(JSON.stringify(db.auditLogs)).not.toContain(created1.token);
    expect(JSON.stringify(db.auditLogs)).not.toContain(created2.token);
    expect(JSON.parse(deleteAudits[0].details).id).toBe(created1.id);

    // 4. Revoking the same opaque id again returns 404 and does not write another audit row
    const delAgainRes = await app.fetch(
      new Request(`http://localhost/admin/api/stats/tokens/${encodeURIComponent(item1.id)}`, {
        method: 'DELETE',
      }),
      env,
      ctx,
    );
    await Promise.all(waitUntilPromises);
    expect(delAgainRes.status).toBe(404);
    expect(db.auditLogs.filter((l: StoredAuditLog) => l.action === 'DELETE_TOKEN')).toHaveLength(1);
  });

  it('lazily backfills null token_hash on GET and falls back to token_hash IS NULL on legacy DELETE', async () => {
    const db = createMockTokenDb();
    const legacyToken1 = 'gt_111111111111111111111111111111111111111111111111';
    const legacyToken2 = 'gt_222222222222222222222222222222222222222222222222';
    const legacyHash1 = await computeOpaqueTokenId(legacyToken1);
    const legacyHash2 = await computeOpaqueTokenId(legacyToken2);

    db.rows.push(
      {
        token: legacyToken1,
        token_hash: null,
        name: 'Legacy1',
        permissions: '["read"]',
        path_prefix: null,
        created_at: '2026-01-01T00:00:00Z',
        expires_at: null,
        last_used_at: null,
      },
      {
        token: legacyToken2,
        token_hash: null,
        name: 'Legacy2',
        permissions: '["read"]',
        path_prefix: null,
        created_at: '2026-01-02T00:00:00Z',
        expires_at: null,
        last_used_at: null,
      },
    );

    const app = createStatsApp();
    const env = { DB: db } as any;

    // Revoke legacyToken1 BEFORE backfill runs -> falls back to WHERE token_hash IS NULL
    const delRes = await app.fetch(
      new Request(`http://localhost/admin/api/stats/tokens/${legacyHash1}`, {
        method: 'DELETE',
      }),
      env,
    );
    expect(delRes.status).toBe(200);
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0].token).toBe(legacyToken2);
    expect(db.executedSql).toContain('SELECT token FROM auth_tokens WHERE token_hash IS NULL');

    // Listing lazily backfills legacyToken2.token_hash
    const listRes = await app.fetch(new Request('http://localhost/admin/api/stats/tokens'), env);
    expect(listRes.status).toBe(200);
    const listed: any[] = await listRes.json();
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(legacyHash2);
    expect(db.rows[0].token_hash).toBe(legacyHash2);
  });

  it('returns HTTP 500 when D1 fails during GET /admin/api/stats/tokens instead of returning 200 []', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failingDb = {
      prepare: () => ({
        all: async () => {
          throw new Error('D1 connection lost');
        },
      }),
    };
    const app = createStatsApp();
    const res = await app.fetch(new Request('http://localhost/admin/api/stats/tokens'), {
      DB: failingDb,
    } as any);
    expect(res.status).toBe(500);
    const body: any = await res.json();
    expect(body.error).toBe('Failed to load API tokens');
    errSpy.mockRestore();
  });

  it('rejects empty or invalid scopes with HTTP 400 on POST /admin/api/stats/tokens', async () => {
    const db = createMockTokenDb();
    const app = createStatsApp();
    const env = { DB: db } as any;

    for (const badScopes of [[], ['admin'], ['read', 'superuser'], 'read', null]) {
      const res = await app.fetch(
        new Request('http://localhost/admin/api/stats/tokens', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'BadScopeToken', scopes: badScopes }),
        }),
        env,
      );
      expect(res.status).toBe(400);
    }
    expect(db.rows).toHaveLength(0);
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
