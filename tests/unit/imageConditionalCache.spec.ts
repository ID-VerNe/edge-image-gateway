import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { AppEnvironment } from '../../src/types/env';
import { matchesIfNoneMatch } from '../../src/utils/conditionalCache';
import { createMockR2Bucket } from '../helpers/mockR2';

const m = vi.hoisted(() => ({
  resolveForRead: vi.fn(),
  fetchFromGitHub: vi.fn(),
}));

vi.mock('../../src/services/repoRouter', () => ({
  resolveForRead: (...args: any[]) => m.resolveForRead(...args),
}));

vi.mock('../../src/services/github', () => ({
  fetchFromGitHub: (...args: any[]) => m.fetchFromGitHub(...args),
}));

import { handleImageRequest, resetInflightResizesForTests } from '../../src/routes/image';

const ORIGIN_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const RESIZED_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 7, 8, 9, 10]);

const createApp = () => {
  const app = new Hono<AppEnvironment>();
  app.get('/*', handleImageRequest);
  return app;
};

const makeEnv = (overrides: Record<string, any> = {}) =>
  ({
    GITHUB_USER: 'u',
    GITHUB_REPO: 'r',
    GITHUB_BRANCH: 'main',
    GITHUB_TOKEN: 't',
    CACHE_TTL_SECONDS: '604800',
    ALLOWED_REFERERS: '',
    ...overrides,
  }) as any;

describe('ETag headers & 304 Not Modified conditional caching', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetInflightResizesForTests();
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

  it('matchesIfNoneMatch handles strong, weak W/, comma-separated lists, wildcard *, and empty inputs', () => {
    expect(matchesIfNoneMatch('"abc"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('W/"abc"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"abc"', 'W/"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"other", W/"abc", "z"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('*', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"xyz"', '"abc"')).toBe(false);
    expect(matchesIfNoneMatch(undefined, '"abc"')).toBe(false);
    expect(matchesIfNoneMatch('"abc"', null)).toBe(false);
  });

  it('computes SHA-256 ETag on resized MISS, persists to R2 customMetadata, and returns 304 on Edge HIT and R2 HIT', async () => {
    const r2 = createMockR2Bucket();
    m.fetchFromGitHub.mockImplementation(
      async () =>
        new Response(ORIGIN_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' },
        }),
    );
    const workerFetch = vi.fn(
      async () =>
        new Response(RESIZED_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        }),
    );

    const app = createApp();
    const env = makeEnv({ CACHE_BUCKET: r2, IMAGE_RESIZE_WORKER: { fetch: workerFetch } });

    // 1. Cold resized MISS -> 200 with ETag
    const ctx1 = createExecutionContext();
    const res1 = await app.fetch(
      new Request('http://localhost/images/cond-resized.jpg?w=300'),
      env,
      ctx1,
    );
    await waitOnExecutionContext(ctx1);

    expect(res1.status).toBe(200);
    const etag = res1.headers.get('ETag');
    expect(etag).toMatch(/^"[a-f0-9]{32}"$/);

    // Verify client If-None-Match was NOT forwarded to GitHub for resizable variant
    expect(m.fetchFromGitHub).toHaveBeenCalledTimes(1);
    expect(m.fetchFromGitHub.mock.calls[0][5]).toBeUndefined();

    // 2. Edge Cache HIT with weak ETag -> 304 Not Modified
    const ctx2 = createExecutionContext();
    const res2 = await app.fetch(
      new Request('http://localhost/images/cond-resized.jpg?w=300', {
        headers: { 'If-None-Match': `W/${etag}` },
      }),
      env,
      ctx2,
    );
    await waitOnExecutionContext(ctx2);

    expect(res2.status).toBe(304);
    expect(res2.headers.get('ETag')).toBe(etag);
    expect(res2.headers.get('X-Cache')).toBe('HIT');
    expect(await res2.text()).toBe('');

    // 3. R2 HIT (different path seeded directly in R2 with legacy httpEtag) -> 304 Not Modified
    await r2.put('v2/images/legacy-r2.jpg?w=200', RESIZED_BYTES, {
      httpMetadata: { contentType: 'image/webp' },
    });
    const ctx3 = createExecutionContext();
    const res3 = await app.fetch(
      new Request('http://localhost/images/legacy-r2.jpg?w=200', {
        headers: { 'If-None-Match': '"r2-v2/images/legacy-r2.jpg?w=200"' },
      }),
      env,
      ctx3,
    );
    await waitOnExecutionContext(ctx3);

    expect(res3.status).toBe(304);
    expect(res3.headers.get('X-Cache')).toBe('R2-HIT');
    expect(res3.headers.get('ETag')).toBe('"r2-v2/images/legacy-r2.jpg?w=200"');
  });

  it('forwards If-None-Match on direct unresized fetches and handles upstream 304 cleanly', async () => {
    m.fetchFromGitHub.mockResolvedValueOnce(
      new Response(null, {
        status: 304,
        headers: { ETag: '"gh-raw-etag-99"' },
      }),
    );

    const app = createApp();
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request('http://localhost/images/unresized-304.jpg', {
        headers: { 'If-None-Match': '"gh-raw-etag-99"' },
      }),
      makeEnv(),
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(m.fetchFromGitHub).toHaveBeenCalledTimes(1);
    expect(m.fetchFromGitHub.mock.calls[0][5]).toBe('"gh-raw-etag-99"');
    expect(res.status).toBe(304);
    expect(res.headers.get('ETag')).toBe('"gh-raw-etag-99"');
    expect(res.headers.get('Cache-Control')).toContain('public');
  });

  it('keeps unresized 200 streaming and returns 304 if origin ETag matches If-None-Match', async () => {
    const cancelSpy = vi.fn(async () => undefined);
    const origin = {
      status: 200,
      headers: new Headers({ 'Content-Type': 'image/jpeg', ETag: '"origin-match-1"' }),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(ORIGIN_BYTES);
          controller.close();
        },
        cancel: cancelSpy,
      }),
      arrayBuffer: vi.fn(async () => ORIGIN_BYTES.buffer),
    };
    m.fetchFromGitHub.mockResolvedValueOnce(origin as any);

    const app = createApp();
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request('http://localhost/images/unresized-match.jpg', {
        headers: { 'If-None-Match': '*' },
      }),
      makeEnv(),
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(origin.arrayBuffer).not.toHaveBeenCalled();
    expect(res.status).toBe(304);
    expect(res.headers.get('ETag')).toBe('"origin-match-1"');
  });
});
