import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GitHubRateLimitError, githubService } from '../../src/services/github';
import type { ResolvedRepo } from '../../src/services/repoRouter';

const REPO: ResolvedRepo = {
  meta: {
    id: 'repo-1',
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

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

describe('GitHubService.deleteFilesBatch', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('删除 50 个文件仅执行 5 次 Git Data API 调用（加上 getTree 共 6 次）并创建 1 个非强推提交', async () => {
    const paths = Array.from({ length: 50 }, (_, i) => `folder/img-${i}.jpg`);
    const calls: Array<{ url: string; method: string; body?: any }> = [];

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });

      if (method === 'GET' && url.endsWith('/git/ref/heads/main')) {
        return jsonResponse({ object: { sha: 'head-sha-1' } });
      }
      if (method === 'GET' && url.endsWith('/git/commits/head-sha-1')) {
        return jsonResponse({ tree: { sha: 'base-tree-1' } });
      }
      if (method === 'POST' && url.endsWith('/git/trees')) {
        return jsonResponse({ sha: 'new-tree-1' }, 201);
      }
      if (method === 'POST' && url.endsWith('/git/commits')) {
        return jsonResponse({ sha: 'new-commit-1' }, 201);
      }
      if (method === 'PATCH' && url.endsWith('/git/refs/heads/main')) {
        return jsonResponse({ object: { sha: 'new-commit-1' } });
      }
      return jsonResponse({ message: 'unexpected' }, 500);
    });

    const result = await githubService.deleteFilesBatch(paths, REPO, 'Delete folder (50 files)');

    expect(result).toEqual({ ok: true, status: 200, commitSha: 'new-commit-1' });
    expect(fetchSpy).toHaveBeenCalledTimes(5);

    // Verify POST /git/trees payload
    expect(calls[2].method).toBe('POST');
    expect(calls[2].body.base_tree).toBe('base-tree-1');
    expect(calls[2].body.tree).toHaveLength(50);
    expect(calls[2].body.tree[0]).toEqual({
      path: 'folder/img-0.jpg',
      mode: '100644',
      type: 'blob',
      sha: null,
    });

    // Verify POST /git/commits payload
    expect(calls[3].body).toEqual({
      message: 'Delete folder (50 files)',
      tree: 'new-tree-1',
      parents: ['head-sha-1'],
    });

    // Verify PATCH /git/refs/heads/main never uses force: true
    expect(calls[4].body).toEqual({
      sha: 'new-commit-1',
      force: false,
    });
  });

  it('PATCH 返回 1 次 HTTP 422 冲突后自动基于最新 head 重试并成功，且绝不 force push', async () => {
    let attempt = 0;
    const patchBodies: any[] = [];

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (method === 'GET' && url.endsWith('/git/ref/heads/main')) {
        attempt++;
        return jsonResponse({ object: { sha: `head-sha-${attempt}` } });
      }
      if (method === 'GET' && url.includes('/git/commits/head-sha-')) {
        return jsonResponse({ tree: { sha: `base-tree-${attempt}` } });
      }
      if (method === 'POST' && url.endsWith('/git/trees')) {
        return jsonResponse({ sha: `new-tree-${attempt}` }, 201);
      }
      if (method === 'POST' && url.endsWith('/git/commits')) {
        return jsonResponse({ sha: `new-commit-${attempt}` }, 201);
      }
      if (method === 'PATCH' && url.endsWith('/git/refs/heads/main')) {
        patchBodies.push(body);
        if (attempt === 1) {
          return jsonResponse({ message: 'Update is not a fast forward' }, 422);
        }
        return jsonResponse({ object: { sha: `new-commit-${attempt}` } });
      }
      return jsonResponse({ message: 'unexpected' }, 500);
    });

    const result = await githubService.deleteFilesBatch(
      ['a/1.jpg', 'a/2.jpg'],
      REPO,
      'Delete dir a',
    );

    expect(result).toEqual({ ok: true, status: 200, commitSha: 'new-commit-2' });
    expect(attempt).toBe(2);
    expect(fetchSpy).toHaveBeenCalledTimes(10);
    expect(patchBodies).toEqual([
      { sha: 'new-commit-1', force: false },
      { sha: 'new-commit-2', force: false },
    ]);
  });

  it('PATCH 连续 3 次返回 HTTP 422 时停止重试并标记 conflict: true, fallbackEligible: false', async () => {
    let refReads = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method || 'GET';

      if (method === 'GET' && url.endsWith('/git/ref/heads/main')) {
        refReads++;
        return jsonResponse({ object: { sha: `head-${refReads}` } });
      }
      if (method === 'GET' && url.includes('/git/commits/')) {
        return jsonResponse({ tree: { sha: `tree-${refReads}` } });
      }
      if (method === 'POST' && url.endsWith('/git/trees')) {
        return jsonResponse({ sha: `new-tree-${refReads}` }, 201);
      }
      if (method === 'POST' && url.endsWith('/git/commits')) {
        return jsonResponse({ sha: `new-commit-${refReads}` }, 201);
      }
      if (method === 'PATCH' && url.endsWith('/git/refs/heads/main')) {
        return jsonResponse({ message: 'Update is not a fast forward' }, 422);
      }
      return jsonResponse({ message: 'unexpected' }, 500);
    });

    const result = await githubService.deleteFilesBatch(
      ['a/1.jpg', 'a/2.jpg'],
      REPO,
      'Delete dir a',
    );

    expect(refReads).toBe(3);
    expect(result).toEqual({
      ok: false,
      status: 422,
      conflict: true,
      fallbackEligible: false,
    });
  });

  it('Git Data API 返回 404/422 非冲突拒绝时标记 fallbackEligible: true，返回 401/500 时不回退', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ message: 'Not Found' }, 404),
    );
    const notFoundRes = await githubService.deleteFilesBatch(['a/1.jpg', 'a/2.jpg'], REPO, 'msg');
    expect(notFoundRes).toEqual({ ok: false, status: 404, fallbackEligible: true });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ message: 'Bad credentials' }, 401),
    );
    const authRes = await githubService.deleteFilesBatch(['a/1.jpg', 'a/2.jpg'], REPO, 'msg');
    expect(authRes).toEqual({ ok: false, status: 401, fallbackEligible: false });
  });

  it('propagates rateLimited: true on HTTP 403 with X-RateLimit-Remaining: 0', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 403,
        headers: { 'X-RateLimit-Remaining': '0' },
      }),
    );

    const res = await githubService.deleteFilesBatch(['a/1.jpg'], REPO, 'msg');
    expect(res).toEqual({
      ok: false,
      status: 403,
      rateLimited: true,
      fallbackEligible: false,
    });
  });
});

describe('GitHubService.putFilesBatch & getBlobBase64', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('putFilesBatch uploads blobs and creates a single non-force commit for multiple files', async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });

      if (method === 'POST' && url.endsWith('/git/blobs')) {
        return jsonResponse({ sha: `blob-${calls.length}` }, 201);
      }
      if (method === 'GET' && url.endsWith('/git/ref/heads/main')) {
        return jsonResponse({ object: { sha: 'head-1' } });
      }
      if (method === 'GET' && url.endsWith('/git/commits/head-1')) {
        return jsonResponse({ tree: { sha: 'base-tree-1' } });
      }
      if (method === 'POST' && url.endsWith('/git/trees')) {
        return jsonResponse({ sha: 'new-tree-1' }, 201);
      }
      if (method === 'POST' && url.endsWith('/git/commits')) {
        return jsonResponse({ sha: 'new-commit-1' }, 201);
      }
      if (method === 'PATCH' && url.endsWith('/git/refs/heads/main')) {
        return jsonResponse({ object: { sha: 'new-commit-1' } });
      }
      return jsonResponse({ message: 'unexpected' }, 500);
    });

    const result = await githubService.putFilesBatch(
      [
        { path: 'a.png', contentBase64: 'AQID' },
        { path: 'b.png', contentBase64: 'BAUG' },
      ],
      REPO,
      'Batch migrate 2 files',
    );

    expect(result).toEqual({
      ok: true,
      status: 200,
      commitSha: 'new-commit-1',
      uploadedPaths: ['a.png', 'b.png'],
      failedFiles: [],
    });
    const treeCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/git/trees'));
    expect(treeCall?.body.tree).toHaveLength(2);
    const patchCall = calls.find((c) => c.method === 'PATCH');
    expect(patchCall?.body).toEqual({ sha: 'new-commit-1', force: false });
  });

  it('putFilesBatch returns rateLimited: true on HTTP 403 rate limit', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 403,
        headers: { 'X-RateLimit-Remaining': '0' },
      }),
    );

    const result = await githubService.putFilesBatch(
      [{ path: 'a.png', contentBase64: 'AQID' }],
      REPO,
      'Batch migrate',
    );
    expect(result).toEqual({
      ok: false,
      status: 403,
      rateLimited: true,
      fallbackEligible: false,
      failedFiles: [],
    });
  });

  it('getBlobBase64 returns stripped base64, throws GitHubRateLimitError on 403 rate limit, and falls back to fetchRaw on large blob error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ content: 'QUJD\nREV\n', encoding: 'base64' }),
    );
    const b64 = await githubService.getBlobBase64('sha-small', 'a.png', REPO);
    expect(b64).toBe('QUJDREV');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('rate limited', {
        status: 403,
        headers: { 'X-RateLimit-Remaining': '0' },
      }),
    );
    await expect(githubService.getBlobBase64('sha-rl', 'b.png', REPO)).rejects.toBeInstanceOf(
      GitHubRateLimitError,
    );

    // Non-rate-limit 403 (e.g. blob > 100MB / API limit) falls back to fetchRaw
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('too large', { status: 403 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    const fallbackB64 = await githubService.getBlobBase64('sha-large', 'large.bin', REPO);
    expect(fallbackB64).toBe('AQID');
  });

  it('deleteFilesBatch returns fallbackEligible 502 on malformed JSON or missing SHA across steps 1-4', async () => {
    // Step 1: malformed JSON on /git/ref
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('not-json', { status: 200 }));
    const res1 = await githubService.deleteFilesBatch(['a.png'], REPO, 'Delete');
    expect(res1).toEqual({ ok: false, status: 502, fallbackEligible: true });

    // Step 2: missing tree.sha on /git/commits/:sha
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ object: { sha: 'head-1' } }))
      .mockResolvedValueOnce(jsonResponse({ tree: {} }));
    const res2 = await githubService.deleteFilesBatch(['a.png'], REPO, 'Delete');
    expect(res2).toEqual({ ok: false, status: 502, fallbackEligible: true });

    // Step 3: missing sha on POST /git/trees
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ object: { sha: 'head-1' } }))
      .mockResolvedValueOnce(jsonResponse({ tree: { sha: 'base-tree-1' } }))
      .mockResolvedValueOnce(jsonResponse({}, 201));
    const res3 = await githubService.deleteFilesBatch(['a.png'], REPO, 'Delete');
    expect(res3).toEqual({ ok: false, status: 502, fallbackEligible: true });

    // Step 4: malformed JSON on POST /git/commits
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ object: { sha: 'head-1' } }))
      .mockResolvedValueOnce(jsonResponse({ tree: { sha: 'base-tree-1' } }))
      .mockResolvedValueOnce(jsonResponse({ sha: 'new-tree-1' }, 201))
      .mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 201 }));
    const res4 = await githubService.deleteFilesBatch(['a.png'], REPO, 'Delete');
    expect(res4).toEqual({ ok: false, status: 502, fallbackEligible: true });
  });
});
