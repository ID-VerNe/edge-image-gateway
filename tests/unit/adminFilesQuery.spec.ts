import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnvironment } from '../../src/types/env';

const m = vi.hoisted(() => ({
  getFile: vi.fn(),
  resolveForRead: vi.fn(),
  getRepoById: vi.fn(),
  getCurrentWriteId: vi.fn(),
}));

vi.mock('../../src/services/github', () => ({
  githubService: {
    getFile: (...args: any[]) => m.getFile(...(args as [])),
  },
}));

vi.mock('../../src/services/repoRouter', () => ({
  resolveForRead: (...args: any[]) => m.resolveForRead(...(args as [])),
  getRepoById: (...args: any[]) => m.getRepoById(...(args as [])),
  getCurrentWriteId: (...args: any[]) => m.getCurrentWriteId(...(args as [])),
}));

import queryApi from '../../src/routes/admin/api/files/query';

const ACTIVE_REPO = {
  meta: {
    id: 'v2',
    owner: 'org',
    name: 'images-v2',
    branch: 'main',
    status: 'active',
  },
  token: 'ghp_active',
};

const FULL_REPO = {
  meta: {
    id: 'v1',
    owner: 'org',
    name: 'images-v1',
    branch: 'main',
    status: 'full',
  },
  token: 'ghp_full',
};

const requestQuery = async (url: string, env: any = {}, tokenInfo?: any) => {
  const app = new Hono<AppEnvironment>();
  if (tokenInfo) {
    app.use('*', async (c, next) => {
      c.set('tokenInfo' as any, tokenInfo);
      await next();
    });
  }
  app.route('/admin/api/files', queryApi);
  return app.fetch(new Request(url), env);
};

describe('GET /admin/api/files projection, repoId scoping, and protection metadata', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.resolveForRead.mockResolvedValue(ACTIVE_REPO);
    m.getCurrentWriteId.mockResolvedValue('v2');
  });

  it('projects directory entries to required metadata fields and strips bloated GitHub payload fields', async () => {
    m.getFile.mockResolvedValue([
      {
        name: 'hero.png',
        path: 'public/hero.png',
        type: 'file',
        size: 12345,
        sha: 'abc123',
        url: 'https://api.github.com/repos/org/images-v2/contents/public/hero.png',
        html_url: 'https://github.com/org/images-v2/blob/main/public/hero.png',
        git_url: 'https://api.github.com/repos/org/images-v2/git/blobs/abc123',
        download_url: 'https://raw.githubusercontent.com/org/images-v2/main/public/hero.png',
        _links: { self: '...', git: '...', html: '...' },
        content: 'BASE64_SHOULD_NOT_LEAK',
        encoding: 'base64',
      },
      {
        name: 'private',
        path: 'private',
        type: 'dir',
        size: 0,
        sha: 'dirsha',
        url: 'https://api.github.com/...',
        _links: { self: '...' },
      },
    ]);

    const res = await requestQuery('http://localhost/admin/api/files?prefix=public', {
      SIGN_SECRET: 'super-secret-signing-key-1234',
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.repoId).toBe('v2');
    expect(body.repoStatus).toBe('active');
    expect(body.isWriteTarget).toBe(true);
    expect(body.canSign).toBe(true);
    expect(body.files).toHaveLength(2);

    const fileEntry = body.files[0];
    expect(fileEntry).toEqual({
      name: 'hero.png',
      path: 'public/hero.png',
      type: 'file',
      size: 12345,
      sha: 'abc123',
      isProtected: false,
    });
    expect(fileEntry.url).toBeUndefined();
    expect(fileEntry.html_url).toBeUndefined();
    expect(fileEntry.git_url).toBeUndefined();
    expect(fileEntry.download_url).toBeUndefined();
    expect(fileEntry._links).toBeUndefined();
    expect(fileEntry.content).toBeUndefined();
    expect(fileEntry.encoding).toBeUndefined();
  });

  it('marks protected files for strict paths / signature enabled / lockdown, and projects single-file objects', async () => {
    m.getFile.mockResolvedValue({
      name: 'secret.webp',
      path: 'private/secret.webp',
      type: 'file',
      size: 4096,
      sha: 'sec999',
      download_url: 'https://raw.githubusercontent.com/secret',
      content: 'SECRET_B64',
    });

    const res = await requestQuery('http://localhost/admin/api/files?prefix=private/secret.webp', {
      SIGN_SECRET: 'super-secret-signing-key-1234',
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.files).toHaveLength(1);
    expect(body.files[0]).toEqual({
      name: 'secret.webp',
      path: 'private/secret.webp',
      type: 'file',
      size: 4096,
      sha: 'sec999',
      isProtected: true,
      protectionReason: 'strict_path',
    });
    expect(body.files[0].content).toBeUndefined();
    expect(body.files[0].download_url).toBeUndefined();
  });

  it('supports explicit repoId scoping for full/readonly repositories and returns 404 for unknown repoId', async () => {
    m.getRepoById.mockResolvedValueOnce(FULL_REPO);
    m.getFile.mockResolvedValueOnce([
      { name: 'old.jpg', path: '2024/old.jpg', type: 'file', size: 2048 },
    ]);

    const res = await requestQuery('http://localhost/admin/api/files?prefix=2024&repoId=v1', {
      DB: {},
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(m.getRepoById).toHaveBeenCalledWith('v1', expect.anything());
    expect(body.repoId).toBe('v1');
    expect(body.repoStatus).toBe('full');
    expect(body.isWriteTarget).toBe(false);
    expect(body.files).toHaveLength(1);

    m.getRepoById.mockResolvedValueOnce(null);
    const notFound = await requestQuery(
      'http://localhost/admin/api/files?prefix=&repoId=missing-repo',
      { DB: {} },
    );
    expect(notFound.status).toBe(404);
  });

  it('enforces token pathPrefix on prefix query and filters returned files', async () => {
    const denied = await requestQuery(
      'http://localhost/admin/api/files?prefix=team-b',
      {},
      { pathPrefix: 'team-a/' },
    );
    expect(denied.status).toBe(403);

    m.getFile.mockResolvedValue([
      { name: 'a.png', path: 'team-a/a.png', type: 'file', size: 100 },
      { name: 'b.png', path: 'team-b/b.png', type: 'file', size: 200 },
    ]);
    const allowed = await requestQuery(
      'http://localhost/admin/api/files?prefix=team-a',
      {},
      { pathPrefix: 'team-a/' },
    );
    expect(allowed.status).toBe(200);
    const body = (await allowed.json()) as any;
    expect(body.files.map((f: any) => f.path)).toEqual(['team-a/a.png']);
  });
});
