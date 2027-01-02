import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnvironment } from '../../src/types/env';

// 用 vi.hoisted 保证 mock 工厂里可安全引用（vi.mock 会被提前到 import 之前）
const m = vi.hoisted(() => ({
  r2Put: vi.fn(async () => undefined),
  r2Get: vi.fn(async () => null),
  resolveForRead: vi.fn(),
  fetchFromGitHub: vi.fn(),
}));

vi.mock('../../src/utils/r2Cache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/r2Cache')>();
  return {
    r2Cache: {
      // generateKey 保持真实实现，断言 key 形态即对生产的回归保护
      generateKey: actual.r2Cache.generateKey,
      get: (...args: any[]) => m.r2Get(...(args as [])),
      put: (...args: any[]) => m.r2Put(...(args as [])),
    },
  };
});

vi.mock('../../src/services/repoRouter', () => ({
  resolveForRead: (...args: any[]) => m.resolveForRead(...args),
}));

vi.mock('../../src/services/github', () => ({
  fetchFromGitHub: (...args: any[]) => m.fetchFromGitHub(...args),
}));

import { handleImageRequest, resetInflightResizesForTests } from '../../src/routes/image';

const ORIGIN_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const RESIZED_BYTES = new Uint8Array([1, 1, 1, 1, 9, 9]);

/**
 * 源响应的替身：body 是真实流，arrayBuffer 是 spy。
 * workerd 不允许子类化/打桩 Response 实例方法，所以用鸭子类型替身，
 * 好处是可以直接断言「路由有没有对源响应调用 arrayBuffer()」。
 */
const originResponse = (bytes: Uint8Array = ORIGIN_BYTES) => {
  const origin = {
    status: 200,
    headers: new Headers({ 'Content-Type': 'image/jpeg' }),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    arrayBuffer: vi.fn(async () => bytes.buffer as ArrayBuffer),
  };
  return origin as unknown as Response & typeof origin;
};

const createApp = () => {
  const app = new Hono<AppEnvironment>();
  app.get('/*', handleImageRequest);
  return app;
};

const baseEnv = (workerFetch: any = vi.fn()) =>
  ({
    GITHUB_USER: 'u',
    GITHUB_REPO: 'r',
    GITHUB_BRANCH: 'main',
    GITHUB_TOKEN: 't',
    CACHE_TTL_SECONDS: '604800',
    IMAGE_RESIZE_WORKER: { fetch: workerFetch },
  }) as any;

const request = async (url: string, env: any) => {
  const app = createApp();
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(url), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
};

describe('原图直出保持流式、不写 R2 (issue #10)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetInflightResizesForTests();
    m.r2Get.mockResolvedValue(null);
    m.resolveForRead.mockResolvedValue({
      meta: {
        id: 'repo-1',
        owner: 'u',
        name: 'r',
        branch: 'main',
        status: 'active',
        createdAt: '',
        sizeBytes: 0,
        fileCount: 0,
        capacityLimitBytes: 1e9,
        tokenSecretName: 'GITHUB_TOKEN',
      },
      token: 't',
    });
  });

  it('无 ?w 的图片请求：响应保持流式直出，不写 R2', async () => {
    const origin = originResponse();
    m.fetchFromGitHub.mockResolvedValue(origin);

    const res = await request('http://localhost/images/a.jpg', baseEnv());

    expect(res.status).toBe(200);
    // 未调用 finalResponse.arrayBuffer()：源响应整图没有被读进内存
    expect(origin.arrayBuffer).not.toHaveBeenCalled();
    expect(m.r2Get).not.toHaveBeenCalled();
    expect(m.r2Put).not.toHaveBeenCalled();
    // 流式返回的内容依然完整
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGIN_BYTES);
    expect(res.headers.get('X-Cache')).toBe('MISS');
  });

  it('带 ?w=100 且后端成功：查询一次 R2 并只写一次 R2 变体', async () => {
    m.fetchFromGitHub.mockResolvedValue(originResponse());
    const workerFetch = vi.fn(
      async () =>
        new Response(RESIZED_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        }),
    );

    const res = await request('http://localhost/images/b.jpg?w=100', baseEnv(workerFetch));

    expect(res.status).toBe(200);
    expect(m.r2Get).toHaveBeenCalledTimes(1);
    expect(workerFetch).toHaveBeenCalledTimes(1);
    expect(m.r2Put).toHaveBeenCalledTimes(1);
    const [env, key, , mime] = m.r2Put.mock.calls[0] as any[];
    expect((env as any).IMAGE_RESIZE_WORKER).toBeTruthy();
    expect(key).toBe('v2/images/b.jpg?w=100');
    expect(mime).toBe('image/webp');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(RESIZED_BYTES);
  });

  it('缩放后端故障走 fallback：worker 分支复用 originBytesCache（仅拉源一次），不写 R2，返回 60s 短缓存 + 降级标记', async () => {
    const origins: any[] = [];
    m.fetchFromGitHub.mockImplementation(async () => {
      const o = originResponse();
      origins.push(o);
      return o;
    });
    const workerFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'decode failed', detail: 'corrupt header' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    const res = await request('http://localhost/images/c.jpg?w=100', baseEnv(workerFetch));

    expect(res.status).toBe(200);
    expect(m.r2Put).not.toHaveBeenCalled();
    expect(res.headers.get('X-Resize-Fallback')).toBe('backend');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    // worker 分支已缓冲 originBytesCache，降级直接复用，不再二次拉取 GitHub
    expect(m.fetchFromGitHub).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGIN_BYTES);
  });

  it('PHP 缩放后端故障走 fallback：流式重拉一次 GitHub，不调用 arrayBuffer()', async () => {
    const origins: any[] = [];
    m.fetchFromGitHub.mockImplementation(async () => {
      const o = originResponse();
      origins.push(o);
      return o;
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'php resize failed: 502', detail: 'upstream down' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    try {
      const envPhp = {
        ...baseEnv(),
        RESIZE_PHP_URL: 'https://resize.example.com/resize',
        RESIZE_API_KEY: 'test-key',
      };
      const res = await request('http://localhost/images/php-fail.jpg?w=100', envPhp);

      expect(res.status).toBe(200);
      expect(res.headers.get('X-Resize-Fallback')).toBe('backend');
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
      expect(m.fetchFromGitHub).toHaveBeenCalledTimes(2);
      expect(origins[0].arrayBuffer).not.toHaveBeenCalled();
      expect(origins[1].arrayBuffer).not.toHaveBeenCalled();
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGIN_BYTES);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('stalled IMAGE_RESIZE_WORKER aborts at RESIZE_TIMEOUT_MS and falls back with cached origin bytes', async () => {
    m.fetchFromGitHub.mockImplementation(async () => originResponse());
    const workerFetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(
              init.signal?.reason ?? new DOMException('The operation was aborted', 'TimeoutError'),
            );
          });
        }),
    );

    const env = { ...baseEnv(workerFetch), RESIZE_TIMEOUT_MS: '50' };
    const start = Date.now();
    const res = await request('http://localhost/images/timeout-worker.jpg?w=100', env);
    const elapsed = Date.now() - start;

    expect(res.status).toBe(200);
    expect(elapsed).toBeLessThan(1500);
    expect(res.headers.get('X-Resize-Fallback')).toBe('network');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(m.fetchFromGitHub).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGIN_BYTES);
  });

  it('stalled RESIZE_PHP_URL aborts at RESIZE_TIMEOUT_MS and falls back with network header', async () => {
    m.fetchFromGitHub.mockImplementation(async () => originResponse());
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(
              init.signal?.reason ?? new DOMException('The operation was aborted', 'TimeoutError'),
            );
          });
        }),
    );

    try {
      const env = {
        ...baseEnv(),
        RESIZE_PHP_URL: 'https://resize.example.com/resize',
        RESIZE_API_KEY: 'test-key',
        RESIZE_TIMEOUT_MS: '50',
      };
      const start = Date.now();
      const res = await request('http://localhost/images/timeout-php.jpg?w=100', env);
      const elapsed = Date.now() - start;

      expect(res.status).toBe(200);
      expect(elapsed).toBeLessThan(1500);
      expect(res.headers.get('X-Resize-Fallback')).toBe('network');
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
      expect(m.fetchFromGitHub).toHaveBeenCalledTimes(2);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGIN_BYTES);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('后端返回 415（格式不支持）：回原图、不写 R2、1 天缓存', async () => {
    m.fetchFromGitHub.mockImplementation(async () => originResponse());
    const workerFetch = vi.fn(async () => new Response('unsupported', { status: 415 }));

    const res = await request('http://localhost/images/e.png?w=100', baseEnv(workerFetch));

    expect(res.status).toBe(200);
    expect(m.r2Put).not.toHaveBeenCalled();
    expect(res.headers.get('X-Resize-Fallback')).toBe('unsupported');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=86400');
  });

  it('不可缩放格式（gif）带变换参数：跳过 R2 查询，流式直出，不写 R2', async () => {
    const origin = originResponse();
    m.fetchFromGitHub.mockResolvedValue(origin);

    const res = await request('http://localhost/images/d.gif?w=100', baseEnv());

    expect(res.status).toBe(200);
    expect(origin.arrayBuffer).not.toHaveBeenCalled();
    expect(m.r2Get).not.toHaveBeenCalled();
    expect(m.r2Put).not.toHaveBeenCalled();
    expect(res.headers.get('X-Resize-Skipped')).toBe('unsupported-input');
  });

  it('非图片路径：跳过 R2 查询与写入', async () => {
    const origin = originResponse();
    m.fetchFromGitHub.mockResolvedValue(origin);

    const res = await request('http://localhost/docs/readme.txt', baseEnv());

    expect(res.status).toBe(200);
    expect(m.r2Get).not.toHaveBeenCalled();
    expect(m.r2Put).not.toHaveBeenCalled();
  });

  it('仅携带非法变换参数（?w=abc）：归一化后跳过 R2 查询与写入', async () => {
    const origin = originResponse();
    m.fetchFromGitHub.mockResolvedValue(origin);

    const res = await request('http://localhost/images/invalid-param.jpg?w=abc', baseEnv());

    expect(res.status).toBe(200);
    expect(m.r2Get).not.toHaveBeenCalled();
    expect(m.r2Put).not.toHaveBeenCalled();
    expect(res.headers.get('X-Cache')).toBe('MISS');
  });

  it('可缩放图片带有效变换参数且 R2 命中：调用一次 r2Cache.get 并返回 X-Cache: R2-HIT', async () => {
    m.r2Get.mockResolvedValueOnce({
      body: RESIZED_BYTES,
      writeHttpMetadata: (headers: Headers) => {
        headers.set('Content-Type', 'image/webp');
      },
    } as any);

    const res = await request('http://localhost/images/hit.jpg?w=100', baseEnv());

    expect(res.status).toBe(200);
    expect(m.r2Get).toHaveBeenCalledTimes(1);
    expect(m.fetchFromGitHub).not.toHaveBeenCalled();
    expect(res.headers.get('X-Cache')).toBe('R2-HIT');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(RESIZED_BYTES);
  });

  it('未配置任何缩放后端（无 RESIZE_PHP_URL 与 IMAGE_RESIZE_WORKER）：返回原图 + X-Resize-Skipped: unconfigured、仅拉源一次、不写 R2', async () => {
    const origin = originResponse();
    m.fetchFromGitHub.mockResolvedValue(origin);

    const envWithoutResizer = {
      GITHUB_USER: 'u',
      GITHUB_REPO: 'r',
      GITHUB_BRANCH: 'main',
      GITHUB_TOKEN: 't',
      CACHE_TTL_SECONDS: '604800',
    } as any;

    const res = await request('http://localhost/images/no-resizer.jpg?w=400', envWithoutResizer);

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Resize-Skipped')).toBe('unconfigured');
    expect(res.headers.get('X-Resize-Fallback')).toBeNull();
    expect(res.headers.get('X-Cache')).toBe('SKIP');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(m.fetchFromGitHub).toHaveBeenCalledTimes(1);
    expect(origin.arrayBuffer).not.toHaveBeenCalled();
    expect(m.r2Put).not.toHaveBeenCalled();
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGIN_BYTES);
  });

  it('WebP 请求仅配置 RESIZE_PHP_URL 但未绑定 IMAGE_RESIZE_WORKER：跳过缩放并返回 X-Resize-Skipped: unconfigured', async () => {
    const origin = originResponse();
    m.fetchFromGitHub.mockResolvedValue(origin);

    const envPhpOnly = {
      GITHUB_USER: 'u',
      GITHUB_REPO: 'r',
      GITHUB_BRANCH: 'main',
      GITHUB_TOKEN: 't',
      CACHE_TTL_SECONDS: '604800',
      RESIZE_PHP_URL: 'https://resize.example.com/resize',
    } as any;

    const res = await request('http://localhost/images/no-worker.webp?w=400', envPhpOnly);

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Resize-Skipped')).toBe('unconfigured');
    expect(res.headers.get('X-Cache')).toBe('SKIP');
    expect(m.fetchFromGitHub).toHaveBeenCalledTimes(1);
    expect(origin.arrayBuffer).not.toHaveBeenCalled();
    expect(m.r2Put).not.toHaveBeenCalled();
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGIN_BYTES);
  });
});
