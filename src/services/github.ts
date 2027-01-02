import { Buffer } from 'node:buffer';
import { ResolvedRepo } from './repoRouter';
import { alertThrottled } from '../utils/notifications';

export interface GitHubItem {
  name: string;
  path: string;
  sha: string;
  size: number;
  url: string;
  html_url: string;
  git_url: string;
  download_url: string;
  type: 'file' | 'dir';
  content?: string;
  encoding?: string;
}

export interface GitHubBatchDeleteResult {
  ok: boolean;
  status: number;
  conflict?: boolean;
  fallbackEligible?: boolean;
  commitSha?: string;
}

const MAX_BATCH_DELETE_ATTEMPTS = 3;

const isGitDataFallbackStatus = (status: number): boolean =>
  status === 400 || status === 404 || status === 409 || status === 422;

// @lat: [[github]]
export class GitHubService {
  private userAgent = 'cf-worker-edge-image-gateway';

  private authHeaders(token: string, extra?: HeadersInit): Headers {
    const headers = new Headers(extra || {});

    if (!headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${token}`);
    }

    if (!headers.has('Accept')) {
      headers.set('Accept', 'application/vnd.github.v3+json');
    }

    if (!headers.has('User-Agent')) {
      headers.set('User-Agent', this.userAgent);
    }

    return headers;
  }

  private async request(
    url: string,
    repo: ResolvedRepo,
    options: RequestInit = {},
    env?: any,
    ctx?: any,
  ): Promise<Response> {
    const headers = this.authHeaders(repo.token, options.headers);

    const res = await fetch(url, { ...options, headers });

    // @lat: [[github#Rate Limit Monitoring]]
    // Monitor Rate Limit — alert when low, no KV writes
    const remaining = res.headers.get('X-RateLimit-Remaining');
    if (remaining && parseInt(remaining, 10) < 1000 && env) {
      alertThrottled(
        'gh_rate_limit',
        `🛑 <b>GitHub API Rate Limit Warning</b>\nRemaining: <b>${remaining}</b> / ${res.headers.get('X-RateLimit-Limit')}\nReset: ${new Date(parseInt(res.headers.get('X-RateLimit-Reset') || '0', 10) * 1000).toLocaleString()}`,
        env,
        2,
        ctx,
      );
    }

    return res;
  }

  private encodePath(path: string): string {
    const segments = path.split('/');
    if (segments.some((segment) => segment === '.' || segment === '..')) {
      throw new Error(`Invalid GitHub path segment in "${path}"`);
    }
    return segments.map((segment) => encodeURIComponent(segment)).join('/');
  }

  private contentsUrl(path: string, repo: ResolvedRepo, includeRef: boolean = false): string {
    const encodedPath = this.encodePath(path);
    const base = `https://api.github.com/repos/${repo.meta.owner}/${repo.meta.name}/contents/${encodedPath}`;
    return includeRef ? `${base}?ref=${repo.meta.branch}` : base;
  }

  async getRepoInfo(repo: ResolvedRepo, env?: any, ctx?: any): Promise<Response> {
    const url = `https://api.github.com/repos/${repo.meta.owner}/${repo.meta.name}`;
    return this.request(url, repo, {}, env, ctx);
  }

  async fetchRaw(
    path: string,
    repo: ResolvedRepo,
    cfOptions?: RequestInitCfProperties,
    env?: any,
    ctx?: any,
    ifNoneMatch?: string,
  ): Promise<Response> {
    const url = this.contentsUrl(path, repo, true);
    const headers: Record<string, string> = { Accept: 'application/vnd.github.v3.raw' };
    if (ifNoneMatch) {
      headers['If-None-Match'] = ifNoneMatch;
    }
    return this.request(
      url,
      repo,
      {
        method: 'GET',
        headers,
        cf: cfOptions,
      },
      env,
      ctx,
    );
  }

  async fileExists(path: string, repo: ResolvedRepo, env?: any, ctx?: any): Promise<boolean> {
    const url = this.contentsUrl(path, repo, true);
    const res = await this.request(url, repo, { method: 'HEAD' }, env, ctx);
    return res.status === 200;
  }

  async getFile(
    path: string,
    repo: ResolvedRepo,
    env?: any,
    ctx?: any,
  ): Promise<GitHubItem | null> {
    const url = this.contentsUrl(path, repo, true);
    const res = await this.request(url, repo, {}, env, ctx);
    if (!res.ok) return null;
    return res.json();
  }

  /**
   * Returns stripped base64 content for a repository file.
   * For files <= 1 MB, uses the inline `content` field from `getFile`.
   * For files > 1 MB where GitHub Contents API omits `content`, falls back to
   * the Git Blobs API (`GET /repos/:owner/:repo/git/blobs/:sha`) and then `fetchRaw`.
   */
  async getFileContentBase64(
    path: string,
    repo: ResolvedRepo,
    fileData?: GitHubItem | null,
    env?: any,
    ctx?: any,
  ): Promise<string> {
    const item = fileData ?? (await this.getFile(path, repo, env, ctx));
    if (!item || Array.isArray(item)) {
      throw new Error('Source file not found');
    }

    if (typeof item.content === 'string') {
      const stripped = item.content.replace(/\s+/g, '');
      if (stripped.length > 0 || item.size === 0) {
        return stripped;
      }
    }

    // Fallback 1: Git Blobs API supports files up to 100 MB in base64
    if (item.sha) {
      const blobUrl = `https://api.github.com/repos/${repo.meta.owner}/${repo.meta.name}/git/blobs/${encodeURIComponent(item.sha)}`;
      const blobRes = await this.request(blobUrl, repo, {}, env, ctx);
      if (blobRes.ok) {
        const blobData = (await blobRes.json()) as {
          content?: string;
          encoding?: string;
        };
        if (blobData?.encoding === 'base64' && typeof blobData.content === 'string') {
          return blobData.content.replace(/\s+/g, '');
        }
      }
    }

    // Fallback 2: Raw file fetch encoded safely via Buffer (avoids call-stack overflow on large files)
    const rawRes = await this.fetchRaw(path, repo, undefined, env, ctx);
    if (!rawRes.ok) {
      throw new Error(`Failed to fetch raw file content (HTTP ${rawRes.status})`);
    }
    const buf = await rawRes.arrayBuffer();
    return Buffer.from(buf).toString('base64');
  }

  async putFile(
    path: string,
    repo: ResolvedRepo,
    contentBase64: string,
    message: string,
    env?: any,
    ctx?: any,
  ): Promise<Response> {
    const url = this.contentsUrl(path, repo);
    return this.request(
      url,
      repo,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message,
          content: contentBase64,
          branch: repo.meta.branch,
        }),
      },
      env,
      ctx,
    );
  }

  async deleteFile(
    path: string,
    repo: ResolvedRepo,
    sha: string,
    message: string,
    env?: any,
    ctx?: any,
  ): Promise<Response> {
    const url = this.contentsUrl(path, repo);
    return this.request(
      url,
      repo,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message,
          sha,
          branch: repo.meta.branch,
        }),
      },
      env,
      ctx,
    );
  }

  /**
   * Atomically deletes multiple file paths in one commit via the Git Data API:
   * 1. GET /git/ref/heads/:branch -> current head commit SHA
   * 2. GET /git/commits/:sha -> base_tree SHA
   * 3. POST /git/trees -> new tree with sha: null for deleted blobs
   * 4. POST /git/commits -> new commit pointing to new tree and current head
   * 5. PATCH /git/refs/heads/:branch (force: false) -> fast-forward branch
   *
   * Retries up to 3 times with short jittered backoff when PATCH returns HTTP 422
   * due to a non-fast-forward concurrent branch update.
   */
  async deleteFilesBatch(
    paths: string[],
    repo: ResolvedRepo,
    message: string,
    env?: any,
    ctx?: any,
  ): Promise<GitHubBatchDeleteResult> {
    if (paths.length === 0) {
      return { ok: true, status: 200 };
    }

    const repoBase = `https://api.github.com/repos/${repo.meta.owner}/${repo.meta.name}`;
    const encodedBranch = this.encodePath(repo.meta.branch);
    const refGetUrl = `${repoBase}/git/ref/heads/${encodedBranch}`;
    const refPatchUrl = `${repoBase}/git/refs/heads/${encodedBranch}`;

    for (let attempt = 0; attempt < MAX_BATCH_DELETE_ATTEMPTS; attempt++) {
      // 1. Read current branch head ref
      const refRes = await this.request(refGetUrl, repo, { method: 'GET' }, env, ctx);
      if (!refRes.ok) {
        return {
          ok: false,
          status: refRes.status,
          fallbackEligible: isGitDataFallbackStatus(refRes.status),
        };
      }
      const refData = (await refRes.json().catch(() => null)) as {
        object?: { sha?: string };
      } | null;
      const headSha = refData?.object?.sha;
      if (!headSha) {
        return { ok: false, status: 502, fallbackEligible: true };
      }

      // 2. Read current head commit to get base_tree SHA
      const commitRes = await this.request(
        `${repoBase}/git/commits/${encodeURIComponent(headSha)}`,
        repo,
        { method: 'GET' },
        env,
        ctx,
      );
      if (!commitRes.ok) {
        return {
          ok: false,
          status: commitRes.status,
          fallbackEligible: isGitDataFallbackStatus(commitRes.status),
        };
      }
      const commitData = (await commitRes.json().catch(() => null)) as {
        tree?: { sha?: string };
      } | null;
      const baseTreeSha = commitData?.tree?.sha;
      if (!baseTreeSha) {
        return { ok: false, status: 502, fallbackEligible: true };
      }

      // 3. Create new tree removing target blobs (sha: null)
      const treeRes = await this.request(
        `${repoBase}/git/trees`,
        repo,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            base_tree: baseTreeSha,
            tree: paths.map((path) => ({
              path,
              mode: '100644',
              type: 'blob',
              sha: null,
            })),
          }),
        },
        env,
        ctx,
      );
      if (!treeRes.ok) {
        return {
          ok: false,
          status: treeRes.status,
          fallbackEligible: isGitDataFallbackStatus(treeRes.status),
        };
      }
      const treeData = (await treeRes.json().catch(() => null)) as { sha?: string } | null;
      const newTreeSha = treeData?.sha;
      if (!newTreeSha) {
        return { ok: false, status: 502, fallbackEligible: true };
      }

      // 4. Create commit pointing to new tree and current branch head
      const newCommitRes = await this.request(
        `${repoBase}/git/commits`,
        repo,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message,
            tree: newTreeSha,
            parents: [headSha],
          }),
        },
        env,
        ctx,
      );
      if (!newCommitRes.ok) {
        return {
          ok: false,
          status: newCommitRes.status,
          fallbackEligible: isGitDataFallbackStatus(newCommitRes.status),
        };
      }
      const newCommitData = (await newCommitRes.json().catch(() => null)) as {
        sha?: string;
      } | null;
      const newCommitSha = newCommitData?.sha;
      if (!newCommitSha) {
        return { ok: false, status: 502, fallbackEligible: true };
      }

      // 5. Fast-forward branch ref (never force-push)
      const patchRes = await this.request(
        refPatchUrl,
        repo,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sha: newCommitSha,
            force: false,
          }),
        },
        env,
        ctx,
      );
      if (patchRes.ok) {
        return { ok: true, status: patchRes.status, commitSha: newCommitSha };
      }

      // Non-fast-forward conflict: retry from latest branch head with short jittered backoff
      if (patchRes.status === 422) {
        if (attempt < MAX_BATCH_DELETE_ATTEMPTS - 1) {
          const delayMs = 25 * (attempt + 1) + Math.floor(Math.random() * 25);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        return {
          ok: false,
          status: 422,
          conflict: true,
          fallbackEligible: false,
        };
      }

      return {
        ok: false,
        status: patchRes.status,
        fallbackEligible: isGitDataFallbackStatus(patchRes.status),
      };
    }

    return { ok: false, status: 422, conflict: true, fallbackEligible: false };
  }

  async getTree(
    repo: ResolvedRepo,
    recursive: boolean = false,
    env?: any,
    ctx?: any,
  ): Promise<any> {
    const url = `https://api.github.com/repos/${repo.meta.owner}/${repo.meta.name}/git/trees/${repo.meta.branch}${recursive ? '?recursive=1' : ''}`;
    const res = await this.request(url, repo, {}, env, ctx);
    if (!res.ok) return null;
    return res.json();
  }

  async createRepository(name: string, token: string): Promise<Response> {
    const url = 'https://api.github.com/user/repos';
    const headers = this.authHeaders(token, {
      'Content-Type': 'application/json',
    });

    return fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name,
        private: true,
        description: 'Image storage for Edge Image Gateway',
        auto_init: false,
      }),
    });
  }
}

export const githubService = new GitHubService();

// Keep backward compatibility for image routing
export const fetchFromGitHub = async (
  path: string,
  repo: ResolvedRepo,
  cfOptions?: RequestInitCfProperties,
  env?: any,
  ctx?: any,
  ifNoneMatch?: string,
) => {
  return githubService.fetchRaw(path, repo, cfOptions, env, ctx, ifNoneMatch);
};
