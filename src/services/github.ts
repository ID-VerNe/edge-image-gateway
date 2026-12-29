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
  ): Promise<Response> {
    const url = this.contentsUrl(path, repo, true);
    return this.request(
      url,
      repo,
      {
        method: 'GET',
        headers: { Accept: 'application/vnd.github.v3.raw' },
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
) => {
  return githubService.fetchRaw(path, repo, cfOptions, env, ctx);
};
