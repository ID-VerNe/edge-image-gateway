import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnvironment } from '../../src/types/env';

const m = vi.hoisted(() => ({
  r2Put: vi.fn(async () => undefined),
  r2Get: vi.fn(async () => null),
  resolveForRead: vi.fn(),
  fetchFromGitHub: vi.fn(),
  recordCacheVariant: vi.fn(async () => undefined),
}));

vi.mock('../../src/utils/r2Cache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/r2Cache')>();
  return {
    r2Cache: {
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

vi.mock('../../src/utils/cache', () => ({
  recordCacheVariant: (...args: any[]) => (m.recordCacheVariant as (...a: any[]) => any)(...args),
}));

import { handleImageRequest, resetInflightResizesForTests } from '../../src/routes/image';

const ORIGIN_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 10, 20, 30, 40]);
const RESIZED_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const makeOriginResponse = (bytes: Uint8Array = ORIGIN_BYTES) => {
  const origin = {
    status: 200,
    headers: new Headers({ 'Content-Type': 'image/jpeg' }),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    arrayBuffer: vi.fn(async () => bytes.buffer.slice(0)),
  };
  return origin as unknown as Response & typeof origin;
};

const createApp = () => {
  const app = new Hono<AppEnvironment>();
  app.get('/*', handleImageRequest);
  return app;
};

const makeEnv = (workerFetch: any) =>
  ({
    GITHUB_USER: 'u',
    GITHUB_REPO: 'r',
    GITHUB_BRANCH: 'main',
    GITHUB_TOKEN: 't',
    CACHE_TTL_SECONDS: '604800',
    IMAGE_RESIZE_WORKER: { fetch: workerFetch },
  }) as any;

describe('Cold resize miss coalescing in isolate memory', () => {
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

  it('coalesces 20 parallel cold-miss requests into 1 upstream fetch, 1 resize, 1 R2 put, and 1 D1 record', async () => {
    m.fetchFromGitHub.mockImplementation(async () => {
      await sleep(15);
      return makeOriginResponse();
    });
    const workerFetch = vi.fn(async () => {
      await sleep(15);
      return new Response(RESIZED_BYTES, {
        status: 200,
        headers: { 'Content-Type': 'image/webp' },
      });
    });

    const app = createApp();
    const env = makeEnv(workerFetch);
    const ctxs = Array.from({ length: 20 }, () => createExecutionContext());

    const responses = await Promise.all(
      ctxs.map((ctx) =>
        app.fetch(new Request('http://localhost/images/stampede-test.jpg?w=800'), env, ctx),
      ),
    );
    await Promise.all(ctxs.map((ctx) => waitOnExecutionContext(ctx)));

    expect(m.resolveForRead).toHaveBeenCalledTimes(1);
    expect(m.fetchFromGitHub).toHaveBeenCalledTimes(1);
    expect(workerFetch).toHaveBeenCalledTimes(1);
    expect(m.r2Put).toHaveBeenCalledTimes(1);
    expect(m.recordCacheVariant).toHaveBeenCalledTimes(1);

    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('image/webp');
      expect(res.headers.get('Cache-Control')).toContain('public');
      expect(res.headers.get('ETag')).toBeTruthy();
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(RESIZED_BYTES);
    }
  });

  it('coalesces equivalent normalized parameters (?w=800 & ?w=800.4) with distinct X-Transform-Adjusted headers', async () => {
    m.fetchFromGitHub.mockImplementation(async () => {
      await sleep(15);
      return makeOriginResponse();
    });
    const workerFetch = vi.fn(async () => {
      await sleep(15);
      return new Response(RESIZED_BYTES, {
        status: 200,
        headers: { 'Content-Type': 'image/webp' },
      });
    });

    const app = createApp();
    const env = makeEnv(workerFetch);
    const ctx1 = createExecutionContext();
    const ctx2 = createExecutionContext();

    const [res1, res2] = await Promise.all([
      app.fetch(new Request('http://localhost/images/norm-coalesce.jpg?w=800'), env, ctx1),
      app.fetch(new Request('http://localhost/images/norm-coalesce.jpg?w=800.4'), env, ctx2),
    ]);
    await Promise.all([waitOnExecutionContext(ctx1), waitOnExecutionContext(ctx2)]);

    expect(workerFetch).toHaveBeenCalledTimes(1);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(res1.headers.get('X-Transform-Adjusted')).toBeNull();
    expect(res2.headers.get('X-Transform-Adjusted')).toBe('w:rounded=800');
    expect(new Uint8Array(await res1.arrayBuffer())).toEqual(RESIZED_BYTES);
    expect(new Uint8Array(await res2.arrayBuffer())).toEqual(RESIZED_BYTES);
  });

  it('clears in-flight map in finally when leader fails so subsequent requests succeed', async () => {
    let attempt = 0;
    m.resolveForRead.mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('transient D1 error');
      }
      return {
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
      };
    });
    m.fetchFromGitHub.mockImplementation(async () => makeOriginResponse());
    const workerFetch = vi.fn(
      async () =>
        new Response(RESIZED_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        }),
    );

    const app = createApp();
    const env = makeEnv(workerFetch);

    const ctxFail = createExecutionContext();
    const failRes = await app.fetch(
      new Request('http://localhost/images/recover-after-error.jpg?w=400'),
      env,
      ctxFail,
    );
    await waitOnExecutionContext(ctxFail);
    expect(failRes.status).toBe(500);

    const ctxOk = createExecutionContext();
    const okRes = await app.fetch(
      new Request('http://localhost/images/recover-after-error.jpg?w=400'),
      env,
      ctxOk,
    );
    await waitOnExecutionContext(ctxOk);
    expect(okRes.status).toBe(200);
    expect(new Uint8Array(await okRes.arrayBuffer())).toEqual(RESIZED_BYTES);
  });
});
