import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { AppEnvironment } from '../../src/types/env';
import { adminAuthGuard } from '../../src/middleware/adminAuth';
import uploadApi from '../../src/routes/admin/api/upload';
import { sha256 } from '../../src/utils/hash';
import { stripMetadata } from '../../src/utils/imageProcessor';

// Minimal valid 1x1 PNG buffers with distinct payloads (so distinct SHA-256 hashes)
const makePngBytes = (tagByte: number): Uint8Array =>
  new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a, // PNG signature
    0x00,
    0x00,
    0x00,
    0x0d,
    0x49,
    0x48,
    0x44,
    0x52, // IHDR
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x01,
    0x08,
    0x02,
    0x00,
    0x00,
    0x00,
    0x90,
    0x77,
    0x53,
    0xde,
    0x00,
    0x00,
    0x00,
    0x0c,
    0x49,
    0x44,
    0x41,
    0x54, // IDAT
    0x08,
    0xd7,
    0x63,
    0xf8,
    tagByte,
    0x00,
    0x00,
    0x00,
    0x05,
    0x00,
    0x01,
    0x0d,
    0x00,
    0x00,
    0x00,
    0x00,
    0x49,
    0x45,
    0x4e,
    0x44, // IEND
    0xae,
    0x42,
    0x60,
    0x82,
  ]);

interface PathRow {
  path: string;
  repo_id: string;
  size_bytes: number;
  hash: string;
}

interface TokenRow {
  token: string;
  name: string;
  permissions: string;
  path_prefix: string | null;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
}

const createMockD1 = (initialPaths: PathRow[], initialTokens: TokenRow[]) => {
  const paths = [...initialPaths];
  const tokens = [...initialTokens];
  const queries: string[] = [];

  const db: any = {
    paths,
    tokens,
    queries,
    prepare: (sql: string) => {
      const normalizedSql = sql.replace(/\s+/g, ' ').trim();
      const makeStmt = (params: any[]) => ({
        first: async () => {
          queries.push(normalizedSql);
          if (normalizedSql.startsWith('SELECT * FROM auth_tokens WHERE token = ?')) {
            return tokens.find((t) => t.token === params[0]) ?? null;
          }
          if (normalizedSql.startsWith('SELECT repo_id FROM paths WHERE path = ?')) {
            const row = paths.find((p) => p.path === params[0]);
            return row ? { repo_id: row.repo_id } : null;
          }
          if (normalizedSql.startsWith('SELECT value FROM system_config WHERE key = ?')) {
            return null;
          }
          return null;
        },
        all: async () => {
          queries.push(normalizedSql);
          if (
            normalizedSql.startsWith('SELECT path, repo_id as repoId FROM paths WHERE hash = ?')
          ) {
            return {
              results: paths
                .filter((p) => p.hash === params[0])
                .map((p) => ({ path: p.path, repoId: p.repo_id })),
            };
          }
          if (normalizedSql.startsWith('SELECT * FROM repos')) {
            return { results: [] };
          }
          return { results: [] };
        },
        run: async () => {
          queries.push(normalizedSql);
          if (normalizedSql.startsWith('DELETE FROM paths WHERE path = ?')) {
            const before = paths.length;
            for (let i = paths.length - 1; i >= 0; i--) {
              if (paths[i].path === params[0]) paths.splice(i, 1);
            }
            return { meta: { changes: before - paths.length } };
          }
          if (normalizedSql.startsWith('DELETE FROM paths WHERE hash = ?')) {
            throw new Error('Global DELETE FROM paths WHERE hash = ? must not be used');
          }
          return { meta: { changes: 1 } };
        },
      });
      return {
        ...makeStmt([]),
        bind: (...params: any[]) => makeStmt(params),
      };
    },
    batch: async (stmts: any[]) => {
      for (const s of stmts) {
        if (typeof s.run === 'function') await s.run();
      }
      return [];
    },
  };
  return db;
};

const createApp = () => {
  const app = new Hono<AppEnvironment>();
  app.use('/admin/*', adminAuthGuard);
  app.route('/admin/api/upload', uploadApi);
  return app;
};

describe('Upload deduplication path prefix isolation', () => {
  const baseEnv = {
    GITHUB_USER: 'owner',
    GITHUB_REPO: 'repo',
    GITHUB_BRANCH: 'main',
    GITHUB_TOKEN: 'ghp_test',
    ADMIN_EMAILS: 'admin@example.com',
    SIGN_SECRET: 'test-secret-at-least-16-chars',
    APP_URL: 'https://img.example.com',
  };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects unauthorized targetDir with 403 BEFORE any D1 paths lookup or GitHub HEAD probe', async () => {
    const pngA = makePngBytes(0x11);
    const hashA = await sha256(
      await stripMetadata(pngA.buffer.slice(0) as ArrayBuffer, 'image/png'),
    );

    const db = createMockD1(
      [
        {
          path: 'private/marker.png',
          repo_id: 'fallback',
          size_bytes: pngA.length,
          hash: hashA,
        },
      ],
      [
        {
          token: 'gt_public_scoped_token',
          name: 'PublicScoped',
          permissions: JSON.stringify(['read', 'write']),
          path_prefix: 'public/',
          created_at: new Date().toISOString(),
          expires_at: null,
          last_used_at: null,
        },
      ],
    );

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const app = createApp();
    const form = new FormData();
    form.append('file', new File([pngA], 'marker.png', { type: 'image/png' }));
    form.append('targetDir', 'private');

    const res = await app.fetch(
      new Request('http://localhost/admin/api/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer gt_public_scoped_token' },
        body: form,
      }),
      { ...baseEnv, DB: db } as any,
      { waitUntil: () => {} } as any,
    );

    expect(res.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(db.queries.some((q: string) => q.includes('FROM paths'))).toBe(false);
  });

  it('does not disclose private/ path or delete private/ stale row for a public/-scoped token', async () => {
    const pngLive = makePngBytes(0x21);
    const pngStale = makePngBytes(0x22);
    const hashLive = await sha256(
      await stripMetadata(pngLive.buffer.slice(0) as ArrayBuffer, 'image/png'),
    );
    const hashStale = await sha256(
      await stripMetadata(pngStale.buffer.slice(0) as ArrayBuffer, 'image/png'),
    );

    const db = createMockD1(
      [
        {
          path: 'private/marker.png',
          repo_id: 'fallback',
          size_bytes: pngLive.length,
          hash: hashLive,
        },
        {
          path: 'private/stale-marker.png',
          repo_id: 'fallback',
          size_bytes: pngStale.length,
          hash: hashStale,
        },
      ],
      [
        {
          token: 'gt_public_scoped_token',
          name: 'PublicScoped',
          permissions: JSON.stringify(['read', 'write']),
          path_prefix: 'public/',
          created_at: new Date().toISOString(),
          expires_at: null,
          last_used_at: null,
        },
      ],
    );

    const headUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      const method = init?.method || 'GET';
      if (method === 'HEAD') {
        headUrls.push(url);
        return new Response(null, { status: 404 });
      }
      if (method === 'PUT') {
        return new Response(JSON.stringify({ content: { path: 'uploaded' } }), {
          status: 201,
        });
      }
      return new Response(null, { status: 200 });
    });

    const app = createApp();

    // 1. Live private/ hash must NOT be disclosed; uploads under public/
    const formA = new FormData();
    formA.append('file', new File([pngLive], 'marker.png', { type: 'image/png' }));
    formA.append('targetDir', 'public');
    const resA = await app.fetch(
      new Request('http://localhost/admin/api/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer gt_public_scoped_token' },
        body: formA,
      }),
      { ...baseEnv, DB: db } as any,
      { waitUntil: () => {} } as any,
    );
    expect(resA.status).toBe(200);
    const bodyA: any = await resA.json();
    expect(bodyA.deduplicated).toBe(false);
    expect(bodyA.path.startsWith('public/')).toBe(true);
    expect(bodyA.path).not.toBe('private/marker.png');

    // 2. Stale private/ hash must NOT be probed or deleted
    const formB = new FormData();
    formB.append('file', new File([pngStale], 'stale.png', { type: 'image/png' }));
    formB.append('targetDir', 'public');
    const resB = await app.fetch(
      new Request('http://localhost/admin/api/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer gt_public_scoped_token' },
        body: formB,
      }),
      { ...baseEnv, DB: db } as any,
      { waitUntil: () => {} } as any,
    );
    expect(resB.status).toBe(200);
    expect(headUrls).toEqual([]);
    expect(db.paths.some((p: PathRow) => p.path === 'private/stale-marker.png')).toBe(true);
  });

  it('deduplicates against same-prefix row even when private/ shares the same hash, and deletes only stale path', async () => {
    const png = makePngBytes(0x33);
    const hash = await sha256(await stripMetadata(png.buffer.slice(0) as ArrayBuffer, 'image/png'));

    const db = createMockD1(
      [
        {
          path: 'private/secret.png',
          repo_id: 'fallback',
          size_bytes: png.length,
          hash,
        },
        {
          path: 'public/stale.png',
          repo_id: 'fallback',
          size_bytes: png.length,
          hash,
        },
        {
          path: 'public/existing.png',
          repo_id: 'fallback',
          size_bytes: png.length,
          hash,
        },
      ],
      [
        {
          token: 'gt_public_scoped_token',
          name: 'PublicScoped',
          permissions: JSON.stringify(['read', 'write']),
          path_prefix: 'public/',
          created_at: new Date().toISOString(),
          expires_at: null,
          last_used_at: null,
        },
      ],
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : String(input);
      if (init?.method === 'HEAD') {
        if (url.includes('public/stale.png')) return new Response(null, { status: 404 });
        if (url.includes('public/existing.png')) return new Response(null, { status: 200 });
        throw new Error(`Unexpected HEAD probe outside prefix: ${url}`);
      }
      throw new Error(`Unexpected fetch: ${init?.method} ${url}`);
    });

    const app = createApp();
    const form = new FormData();
    form.append('file', new File([png], 'dup.png', { type: 'image/png' }));
    form.append('targetDir', 'public');

    const res = await app.fetch(
      new Request('http://localhost/admin/api/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer gt_public_scoped_token' },
        body: form,
      }),
      { ...baseEnv, DB: db } as any,
      { waitUntil: () => {} } as any,
    );

    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.deduplicated).toBe(true);
    expect(body.path).toBe('public/existing.png');
    // Stale public/ row deleted by exact path; private/ row untouched
    expect(db.paths.some((p: PathRow) => p.path === 'public/stale.png')).toBe(false);
    expect(db.paths.some((p: PathRow) => p.path === 'private/secret.png')).toBe(true);
    expect(db.paths.some((p: PathRow) => p.path === 'public/existing.png')).toBe(true);
  });

  it('prevents segment-boundary collision (pub/ token vs public/ path)', async () => {
    const png = makePngBytes(0x44);
    const hash = await sha256(await stripMetadata(png.buffer.slice(0) as ArrayBuffer, 'image/png'));

    const db = createMockD1(
      [
        {
          path: 'public/existing.png',
          repo_id: 'fallback',
          size_bytes: png.length,
          hash,
        },
      ],
      [
        {
          token: 'gt_pub_scoped_token',
          name: 'PubScoped',
          permissions: JSON.stringify(['read', 'write']),
          path_prefix: 'pub/',
          created_at: new Date().toISOString(),
          expires_at: null,
          last_used_at: null,
        },
      ],
    );

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ content: { path: 'uploaded' } }), {
        status: 201,
      }),
    );

    const app = createApp();

    // targetDir='public' must be rejected with 403 for 'pub/' token before D1/GitHub
    const formBadDir = new FormData();
    formBadDir.append('file', new File([png], 'a.png', { type: 'image/png' }));
    formBadDir.append('targetDir', 'public');
    const resBadDir = await app.fetch(
      new Request('http://localhost/admin/api/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer gt_pub_scoped_token' },
        body: formBadDir,
      }),
      { ...baseEnv, DB: db } as any,
      { waitUntil: () => {} } as any,
    );
    expect(resBadDir.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();

    // targetDir='pub' must NOT deduplicate against 'public/existing.png'
    const formGoodDir = new FormData();
    formGoodDir.append('file', new File([png], 'a.png', { type: 'image/png' }));
    formGoodDir.append('targetDir', 'pub');
    const resGoodDir = await app.fetch(
      new Request('http://localhost/admin/api/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer gt_pub_scoped_token' },
        body: formGoodDir,
      }),
      { ...baseEnv, DB: db } as any,
      { waitUntil: () => {} } as any,
    );
    expect(resGoodDir.status).toBe(200);
    const body: any = await resGoodDir.json();
    expect(body.deduplicated).toBe(false);
    expect(body.path.startsWith('pub/')).toBe(true);
  });

  it('preserves global deduplication for unrestricted tokens without pathPrefix', async () => {
    const png = makePngBytes(0x55);
    const hash = await sha256(await stripMetadata(png.buffer.slice(0) as ArrayBuffer, 'image/png'));

    const db = createMockD1(
      [
        {
          path: 'archive/original.png',
          repo_id: 'fallback',
          size_bytes: png.length,
          hash,
        },
      ],
      [
        {
          token: 'gt_unrestricted_token',
          name: 'FullAdminToken',
          permissions: JSON.stringify(['read', 'write']),
          path_prefix: null,
          created_at: new Date().toISOString(),
          expires_at: null,
          last_used_at: null,
        },
      ],
    );

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));

    const app = createApp();
    const form = new FormData();
    form.append('file', new File([png], 'dup.png', { type: 'image/png' }));
    form.append('targetDir', 'public');

    const res = await app.fetch(
      new Request('http://localhost/admin/api/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer gt_unrestricted_token' },
        body: form,
      }),
      { ...baseEnv, DB: db } as any,
      { waitUntil: () => {} } as any,
    );

    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.deduplicated).toBe(true);
    expect(body.path).toBe('archive/original.png');
  });
});
