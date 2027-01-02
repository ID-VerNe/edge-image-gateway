import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnvironment } from '../../src/types/env';
import { githubService } from '../../src/services/github';
import { syncCapacity } from '../../src/services/cron';
import uploadApi from '../../src/routes/admin/api/upload';
import * as repoRouter from '../../src/services/repoRouter';
import { dbService } from '../../src/services/database';

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

describe('GitHubService consolidation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('getRepoInfo and createRepository send unified User-Agent and Authorization headers', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ size: 123 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const repo: repoRouter.ResolvedRepo = {
      meta: {
        id: 'repo1',
        owner: 'my-org',
        name: 'my-images',
        branch: 'main',
        status: 'active',
        createdAt: '',
        sizeBytes: 0,
        fileCount: 0,
        capacityLimitBytes: 1024 * 1024 * 1024,
        tokenSecretName: 'GITHUB_TOKEN',
      },
      token: 'ghp_test_token',
    };

    const infoRes = await githubService.getRepoInfo(repo);
    expect(infoRes.status).toBe(200);
    const [infoUrl, infoInit] = fetchSpy.mock.calls[0];
    expect(infoUrl).toBe('https://api.github.com/repos/my-org/my-images');
    const infoHeaders = new Headers(infoInit?.headers);
    expect(infoHeaders.get('Authorization')).toBe('Bearer ghp_test_token');
    expect(infoHeaders.get('User-Agent')).toBe('cf-worker-edge-image-gateway');
    expect(infoHeaders.get('Accept')).toBe('application/vnd.github.v3+json');

    await githubService.createRepository('new-images', 'ghp_create_token');
    const [createUrl, createInit] = fetchSpy.mock.calls[1];
    expect(createUrl).toBe('https://api.github.com/user/repos');
    const createHeaders = new Headers(createInit?.headers);
    expect(createHeaders.get('Authorization')).toBe('Bearer ghp_create_token');
    expect(createHeaders.get('User-Agent')).toBe('cf-worker-edge-image-gateway');
    expect(createHeaders.get('Content-Type')).toBe('application/json');
  });

  it('syncCapacity delegates repo metadata fetch to githubService.getRepoInfo using getTokenFromEnv', async () => {
    vi.spyOn(repoRouter, 'listAllRepos').mockResolvedValue([
      {
        id: 'repo-main',
        owner: 'org',
        name: 'bucket',
        branch: 'main',
        status: 'active',
        createdAt: '',
        sizeBytes: 0,
        fileCount: 0,
        capacityLimitBytes: 5 * 1024 * 1024 * 1024,
        tokenSecretName: 'GITHUB_TOKEN_CUSTOM',
      },
    ]);
    const getInfoSpy = vi.spyOn(githubService, 'getRepoInfo').mockResolvedValue(
      new Response(JSON.stringify({ size: 512 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const results = await syncCapacity({
      GITHUB_TOKEN: 'default-token',
      GITHUB_TOKEN_CUSTOM: 'custom-token',
    } as any);

    expect(getInfoSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        token: 'custom-token',
        meta: expect.objectContaining({ id: 'repo-main' }),
      }),
      expect.anything(),
      undefined,
    );
    expect(results).toEqual([{ id: 'repo-main', actualSizeBytes: 512 * 1024, updated: true }]);
  });

  it('uploadApi delegates PUT upload to githubService.putFile and preserves structured error mapping', async () => {
    vi.spyOn(repoRouter, 'resolveForWrite').mockResolvedValue({
      meta: {
        id: 'repo1',
        owner: 'org',
        name: 'images',
        branch: 'main',
        status: 'active',
        createdAt: '',
        sizeBytes: 0,
        fileCount: 0,
        capacityLimitBytes: 1024 * 1024 * 1024,
        tokenSecretName: 'GITHUB_TOKEN',
      },
      token: 'ghp_upload_token',
    });
    vi.spyOn(dbService, 'recordFileAddition').mockResolvedValue([] as any);

    const putSpy = vi.spyOn(githubService, 'putFile').mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 403,
        headers: {
          'X-RateLimit-Remaining': '0',
          'Content-Type': 'application/json',
        },
      }),
    );

    const app = new Hono<AppEnvironment>();
    app.route('/upload', uploadApi);

    const fd = new FormData();
    fd.append('file', new File([PNG_BYTES], 'sample.png', { type: 'image/png' }));
    fd.append('dedupe', 'none');

    const res = await app.fetch(
      new Request('http://localhost/upload', { method: 'POST', body: fd }),
      {} as any,
      { waitUntil: () => {} } as any,
    );

    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(429);
    const body: any = await res.json();
    expect(body).toEqual({
      error: 'API rate limit exceeded',
      code: 'STORAGE_RATE_LIMITED',
      retryable: true,
    });
  });

  it('rejects paths containing dot segments (. or ..) before issuing GitHub fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const repo: repoRouter.ResolvedRepo = {
      meta: {
        id: 'repo1',
        owner: 'my-org',
        name: 'my-images',
        branch: 'main',
        status: 'active',
        createdAt: '',
        sizeBytes: 0,
        fileCount: 0,
        capacityLimitBytes: 1024 * 1024 * 1024,
        tokenSecretName: 'GITHUB_TOKEN',
      },
      token: 'ghp_test_token',
    };

    for (const badPath of ['./private/canary.png', 'private/./canary.png', '../secret.png', '.']) {
      await expect(githubService.fetchRaw(badPath, repo)).rejects.toThrow(
        /Invalid GitHub path segment/,
      );
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects path-traversal owner/name and query-injecting branch while encoding nested slash branches', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ tree: [] }), { status: 200 }));

    const badOwnerRepo: repoRouter.ResolvedRepo = {
      meta: {
        id: 'bad1',
        owner: '..',
        name: 'user#',
        branch: 'main',
        status: 'active',
        createdAt: '',
        sizeBytes: 0,
        fileCount: 0,
        capacityLimitBytes: 1024,
        tokenSecretName: 'GITHUB_TOKEN',
      },
      token: 'ghp_test',
    };
    await expect(githubService.getRepoInfo(badOwnerRepo)).rejects.toThrow(/Invalid GitHub owner/);
    await expect(githubService.fileExists('a.png', badOwnerRepo)).rejects.toThrow(
      /Invalid GitHub owner/,
    );

    const badBranchRepo: repoRouter.ResolvedRepo = {
      meta: { ...badOwnerRepo.meta, owner: 'org', name: 'images', branch: 'main?foo=bar' },
      token: 'ghp_test',
    };
    await expect(githubService.getTree(badBranchRepo, true)).rejects.toThrow(
      /Invalid GitHub branch/,
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    const nestedBranchRepo: repoRouter.ResolvedRepo = {
      meta: { ...badOwnerRepo.meta, owner: 'org', name: 'images', branch: 'release/v1' },
      token: 'ghp_test',
    };
    await githubService.getTree(nestedBranchRepo, true);
    expect(String(fetchSpy.mock.calls[0][0])).toBe(
      'https://api.github.com/repos/org/images/git/trees/release/v1?recursive=1',
    );
    await githubService.fileExists('dir/a.png', nestedBranchRepo);
    expect(String(fetchSpy.mock.calls[1][0])).toBe(
      'https://api.github.com/repos/org/images/contents/dir/a.png?ref=release%2Fv1',
    );
  });
});
