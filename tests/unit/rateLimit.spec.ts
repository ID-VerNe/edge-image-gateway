import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  rateLimitGuard,
  getNegativeBanCacheSize,
  getLocalCacheSize,
  getLocalBanCacheSize,
} from '../../src/middleware/rateLimit';
import { Context } from 'hono';

describe('rateLimitGuard', () => {
  const createMockContext = (ip: string, path: string, kvMock?: any) => {
    const executionCtx = {
      waitUntil: vi.fn((promise: Promise<any>) => promise),
    };
    return {
      req: {
        path,
        header: (k: string) => (k === 'CF-Connecting-IP' ? ip : undefined),
      },
      env: {
        RATE_LIMIT_PER_MIN: '2', // Strict limit for testing
        REPO_REGISTRY: kvMock,
      },
      res: {
        status: 200,
      },
      text: (msg: string, status: number, headers?: any) => ({
        type: 'text',
        msg,
        status,
        headers,
      }),
      executionCtx,
    } as unknown as Context;
  };

  const next = vi.fn().mockResolvedValue({ type: 'next' });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    // Assuming localCache and localBans in module are not exported,
    // we need to test state changes by simulating requests.
  });

  it('桶内有令牌 → 放行并扣减', async () => {
    const c = createMockContext('1.1.1.1', '/image.jpg');
    const result = (await rateLimitGuard(c, next)) as any;
    expect(result).toBeUndefined(); // Returns nothing when successful (calls next)
    expect(next).toHaveBeenCalled();
  });

  it('令牌耗尽 → 返回 429', async () => {
    const ip = '2.2.2.2';
    // Request 1: OK
    await rateLimitGuard(createMockContext(ip, '/a.jpg'), next);
    // Request 2: OK
    await rateLimitGuard(createMockContext(ip, '/b.jpg'), next);
    // Request 3: OK (Count=3 is > limit 2? The logic is `record.count > rateLimit`)
    await rateLimitGuard(createMockContext(ip, '/c.jpg'), next);
    // Request 4: Blocked (429)
    const result = (await rateLimitGuard(createMockContext(ip, '/d.jpg'), next)) as any;

    expect(result.status).toBe(429);
    expect(result.msg).toContain('Too Many Requests');
  });

  it('时间推进后令牌补充 → 重新放行', async () => {
    const ip = '3.3.3.3';
    await rateLimitGuard(createMockContext(ip, '/a.jpg'), next);
    await rateLimitGuard(createMockContext(ip, '/b.jpg'), next);
    await rateLimitGuard(createMockContext(ip, '/c.jpg'), next);
    const blockedRes = (await rateLimitGuard(createMockContext(ip, '/d.jpg'), next)) as any;
    expect(blockedRes.status).toBe(429);

    // Advance 60s
    vi.advanceTimersByTime(60001);

    // Should be allowed again
    const c = createMockContext(ip, '/e.jpg');
    const result = (await rateLimitGuard(c, next)) as any;
    expect(result).toBeUndefined();
  });

  it('不同 IP 互不影响', async () => {
    const ip1 = '4.4.4.4';
    const ip2 = '5.5.5.5';

    await rateLimitGuard(createMockContext(ip1, '/a.jpg'), next);
    await rateLimitGuard(createMockContext(ip1, '/b.jpg'), next);
    await rateLimitGuard(createMockContext(ip1, '/c.jpg'), next);
    const blockedRes = (await rateLimitGuard(createMockContext(ip1, '/d.jpg'), next)) as any;
    expect(blockedRes.status).toBe(429);

    // IP2 should still be allowed
    const c2 = createMockContext(ip2, '/e.jpg');
    const result2 = (await rateLimitGuard(c2, next)) as any;
    expect(result2).toBeUndefined();
  });

  it('/healthz 跳过限流；/admin 使用独立配额桶（pub 桶耗尽仍放行）', async () => {
    const ip = '7.7.7.7';
    // Exhaust tokens for this IP first
    await rateLimitGuard(createMockContext(ip, '/a.jpg'), next);
    await rateLimitGuard(createMockContext(ip, '/b.jpg'), next);
    await rateLimitGuard(createMockContext(ip, '/c.jpg'), next);

    // Normal path should be blocked
    const blockedRes = (await rateLimitGuard(createMockContext(ip, '/d.jpg'), next)) as any;
    expect(blockedRes.status).toBe(429);

    // /healthz 完全绕过限流（直接透传 next 结果）
    const cHealthz = createMockContext(ip, '/healthz');
    const resultHealthz = (await rateLimitGuard(cHealthz, next)) as any;
    expect(resultHealthz).toEqual({ type: 'next' });
    expect(next).toHaveBeenCalled();

    // /admin 不再跳过，但使用独立 admin 桶（默认 120/min），
    // pub 桶耗尽不影响 admin 请求放行
    const beforeCalls = next.mock.calls.length;
    const cAdmin = createMockContext(ip, '/admin/stats');
    const resultAdmin = (await rateLimitGuard(cAdmin, next)) as any;
    expect(resultAdmin).toBeUndefined(); // 放行：await next() 不返回值
    expect(next.mock.calls.length).toBe(beforeCalls + 1);
  });

  it('404 惩罚 → 超过阈值后被 Ban', async () => {
    const kvStore = new Map<string, string>();
    const kvMock = {
      get: async (k: string) => kvStore.get(k),
      put: async (k: string, v: string) => {
        kvStore.set(k, v);
      },
    };

    const ip = '6.6.6.6';

    // Create a specific context factory for this test with high limit
    const createMockContextHighLimit = (ipStr: string, pathStr: string, kv: any) => {
      const c = createMockContext(ipStr, pathStr, kv);
      c.env.RATE_LIMIT_PER_MIN = '100'; // High limit to avoid 429
      return c;
    };

    // Simulate 21 404 responses
    for (let i = 0; i < 21; i++) {
      const c = createMockContextHighLimit(ip, `/not-found-${i}.jpg`, kvMock);
      (c.res as any).status = 404;
      await rateLimitGuard(c, next);
      // Let promises in waitUntil resolve
      await new Promise((resolve) => process.nextTick(resolve));
    }

    // Now, request 22 should be blocked by localBans or KV Ban
    const cBlocked = createMockContext(ip, '/any.jpg', kvMock);
    const result = (await rateLimitGuard(cBlocked, next)) as any;
    expect(result.status).toBe(403);
    expect(result.msg).toContain('Temporarily banned');
  });

  it('未封禁 IP 连续请求 20 次 → 仅调用 1 次 kv.get 且携带 cacheTtl: 60', async () => {
    const kvMock = {
      get: vi.fn(async () => null),
      put: vi.fn(async () => undefined),
    };
    const ip = '10.0.0.1';

    for (let i = 0; i < 20; i++) {
      const c = createMockContext(ip, `/img-${i}.jpg`, kvMock);
      c.env.RATE_LIMIT_PER_MIN = '100';
      const res = await rateLimitGuard(c, next);
      expect(res).toBeUndefined();
    }

    expect(kvMock.get).toHaveBeenCalledTimes(1);
    expect(kvMock.get).toHaveBeenCalledWith(`ban::${ip}`, { cacheTtl: 60 });
  });

  it('负缓存 TTL 过期后 → 重新查询 KV 并生效远端封禁', async () => {
    let remoteBanned = false;
    const kvMock = {
      get: vi.fn(async () => (remoteBanned ? '1' : null)),
      put: vi.fn(async () => undefined),
    };
    const ip = '10.0.0.2';

    const c1 = createMockContext(ip, '/a.jpg', kvMock);
    c1.env.RATE_LIMIT_PER_MIN = '100';
    expect(await rateLimitGuard(c1, next)).toBeUndefined();
    expect(kvMock.get).toHaveBeenCalledTimes(1);

    // 远端其他 isolate 写入封禁，但在 60s 负缓存窗口内不查 KV
    remoteBanned = true;
    vi.advanceTimersByTime(30000);
    const c2 = createMockContext(ip, '/b.jpg', kvMock);
    c2.env.RATE_LIMIT_PER_MIN = '100';
    expect(await rateLimitGuard(c2, next)).toBeUndefined();
    expect(kvMock.get).toHaveBeenCalledTimes(1);

    // 超过 60s 负缓存 TTL 后，重新查 KV 并返回 403
    vi.advanceTimersByTime(31000);
    const c3 = createMockContext(ip, '/c.jpg', kvMock);
    c3.env.RATE_LIMIT_PER_MIN = '100';
    const res3 = (await rateLimitGuard(c3, next)) as any;
    expect(kvMock.get).toHaveBeenCalledTimes(2);
    expect(res3.status).toBe(403);
    expect(res3.msg).toContain('Temporarily banned');
  });

  it('命中负缓存的 IP 连续触发 21 次本地 404 → 第 22 次请求立即返回 403', async () => {
    const kvStore = new Map<string, string>();
    const kvMock = {
      get: vi.fn(async (k: string) => kvStore.get(k) ?? null),
      put: vi.fn(async (k: string, v: string) => {
        kvStore.set(k, v);
      }),
    };
    const ip = '10.0.0.3';

    // 先预热负缓存
    const warmCtx = createMockContext(ip, '/ok.jpg', kvMock);
    warmCtx.env.RATE_LIMIT_PER_MIN = '100';
    await rateLimitGuard(warmCtx, next);
    expect(kvMock.get).toHaveBeenCalledTimes(1);

    // 连续 21 次 404 触发本地封禁
    for (let i = 0; i < 21; i++) {
      const c = createMockContext(ip, `/missing-${i}.jpg`, kvMock);
      c.env.RATE_LIMIT_PER_MIN = '100';
      (c.res as any).status = 404;
      await rateLimitGuard(c, next);
    }

    // 第 22 次请求尽管仍在 60s 窗口内，也应立刻返回 403
    const blockedCtx = createMockContext(ip, '/after.jpg', kvMock);
    blockedCtx.env.RATE_LIMIT_PER_MIN = '100';
    const res = (await rateLimitGuard(blockedCtx, next)) as any;
    expect(res.status).toBe(403);
    expect(res.msg).toContain('Temporarily banned');
    expect(kvMock.put).toHaveBeenCalledTimes(1);
  });

  it('负缓存容量上限为 1000 → 超过上限时淘汰最旧条目保持有界', async () => {
    const kvMock = {
      get: vi.fn(async () => null),
      put: vi.fn(async () => undefined),
    };

    for (let i = 0; i < 1050; i++) {
      const ip = `10.1.${Math.floor(i / 256)}.${i % 256}`;
      const c = createMockContext(ip, '/x.jpg', kvMock);
      c.env.RATE_LIMIT_PER_MIN = '100';
      await rateLimitGuard(c, next);
    }

    expect(getNegativeBanCacheSize()).toBeLessThanOrEqual(1000);

    // 最早插入的 IP 已被淘汰，再次请求会触发新的 kv.get
    const callsBefore = kvMock.get.mock.calls.length;
    const oldestCtx = createMockContext('10.1.0.0', '/x.jpg', kvMock);
    oldestCtx.env.RATE_LIMIT_PER_MIN = '100';
    await rateLimitGuard(oldestCtx, next);
    expect(kvMock.get.mock.calls.length).toBe(callsBefore + 1);
  });

  it('KV 查询异常时不缓存错误 → 下一次请求重新查询 KV', async () => {
    const kvMock = {
      get: vi
        .fn()
        .mockRejectedValueOnce(new Error('KV transient error'))
        .mockResolvedValueOnce('1'),
      put: vi.fn(async () => undefined),
    };
    const ip = '10.0.0.9';

    const c1 = createMockContext(ip, '/a.jpg', kvMock);
    c1.env.RATE_LIMIT_PER_MIN = '100';
    expect(await rateLimitGuard(c1, next)).toBeUndefined();

    const c2 = createMockContext(ip, '/b.jpg', kvMock);
    c2.env.RATE_LIMIT_PER_MIN = '100';
    const res2 = (await rateLimitGuard(c2, next)) as any;
    expect(kvMock.get).toHaveBeenCalledTimes(2);
    expect(res2.status).toBe(403);
  });

  it('超过 1000 个唯一 IP 同分钟突发 → 所有本地 Map 保持有界且不触发 Map.entries() 全表扫描', async () => {
    const kvMock = {
      get: vi.fn(async () => null),
      put: vi.fn(async () => undefined),
    };
    const entriesSpy = vi.spyOn(Map.prototype, 'entries');

    for (let i = 0; i < 1200; i++) {
      const ip = `10.2.${Math.floor(i / 256)}.${i % 256}`;
      const c = createMockContext(ip, '/burst.jpg', kvMock);
      c.env.RATE_LIMIT_PER_MIN = '100';
      await rateLimitGuard(c, next);
    }

    expect(getNegativeBanCacheSize()).toBeLessThanOrEqual(1000);
    expect(getLocalCacheSize()).toBeLessThanOrEqual(1000);
    expect(entriesSpy).not.toHaveBeenCalled();

    // 跨分钟窗口轮转后，localCache 应被 O(1) clear() 清空并仅保留当前新请求条目
    vi.advanceTimersByTime(60001);
    const nextMinCtx = createMockContext('10.2.99.1', '/after-rollover.jpg', kvMock);
    nextMinCtx.env.RATE_LIMIT_PER_MIN = '100';
    await rateLimitGuard(nextMinCtx, next);
    expect(getLocalCacheSize()).toBe(1);
    expect(entriesSpy).not.toHaveBeenCalled();

    entriesSpy.mockRestore();
  });

  it('超过 1000 个被封禁 IP → localBans 通过 O(1) FIFO 淘汰保持有界', async () => {
    const kvMock = {
      get: vi.fn(async () => '1'),
      put: vi.fn(async () => undefined),
    };
    const entriesSpy = vi.spyOn(Map.prototype, 'entries');

    for (let i = 0; i < 1050; i++) {
      const ip = `10.3.${Math.floor(i / 256)}.${i % 256}`;
      const c = createMockContext(ip, '/banned.jpg', kvMock);
      const res = (await rateLimitGuard(c, next)) as any;
      expect(res.status).toBe(403);
    }

    expect(getLocalBanCacheSize()).toBeLessThanOrEqual(1000);
    expect(entriesSpy).not.toHaveBeenCalled();

    entriesSpy.mockRestore();
  });

  it('并发 20 次未封禁 IP 请求 → 合并为 1 次 kv.get 调用并全部放行', async () => {
    let resolveKv!: (val: string | null) => void;
    const kvMock = {
      get: vi.fn(
        () =>
          new Promise<string | null>((resolve) => {
            resolveKv = resolve;
          }),
      ),
      put: vi.fn(async () => undefined),
    };
    const ip = '10.9.0.1';

    const promises = Array.from({ length: 20 }, (_, i) => {
      const c = createMockContext(ip, `/concurrent-ok-${i}.jpg`, kvMock);
      c.env.RATE_LIMIT_PER_MIN = '100';
      return rateLimitGuard(c, next);
    });

    resolveKv(null);
    const results = await Promise.all(promises);

    expect(kvMock.get).toHaveBeenCalledTimes(1);
    expect(kvMock.get).toHaveBeenCalledWith(`ban::${ip}`, { cacheTtl: 60 });
    for (const res of results) {
      expect(res).toBeUndefined();
    }
  });

  it('并发 20 次已封禁 IP 请求 → 合并为 1 次 kv.get 调用并全部返回 403', async () => {
    let resolveKv!: (val: string | null) => void;
    const kvMock = {
      get: vi.fn(
        () =>
          new Promise<string | null>((resolve) => {
            resolveKv = resolve;
          }),
      ),
      put: vi.fn(async () => undefined),
    };
    const ip = '10.9.0.2';

    const promises = Array.from({ length: 20 }, (_, i) => {
      const c = createMockContext(ip, `/concurrent-ban-${i}.jpg`, kvMock);
      c.env.RATE_LIMIT_PER_MIN = '100';
      return rateLimitGuard(c, next);
    });

    resolveKv('1');
    const results = (await Promise.all(promises)) as any[];

    expect(kvMock.get).toHaveBeenCalledTimes(1);
    for (const res of results) {
      expect(res.status).toBe(403);
      expect(res.msg).toContain('Temporarily banned');
    }
  });

  it('负缓存 60s 过期后再次并发 20 次请求 → 仅触发 1 次新的 kv.get 调用', async () => {
    const kvMock = {
      get: vi.fn(async () => null),
      put: vi.fn(async () => undefined),
    };
    const ip = '10.9.0.3';

    await Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        const c = createMockContext(ip, `/burst1-${i}.jpg`, kvMock);
        c.env.RATE_LIMIT_PER_MIN = '100';
        return rateLimitGuard(c, next);
      }),
    );
    expect(kvMock.get).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(61000);

    await Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        const c = createMockContext(ip, `/burst2-${i}.jpg`, kvMock);
        c.env.RATE_LIMIT_PER_MIN = '100';
        return rateLimitGuard(c, next);
      }),
    );
    expect(kvMock.get).toHaveBeenCalledTimes(2);
  });

  it('并发突发期间 KV 瞬时异常 → 仅调用 1 次 kv.get、全部 fail-open 且后续请求重试 KV', async () => {
    let rejectKv!: (err: Error) => void;
    const kvMock = {
      get: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<string | null>((_resolve, reject) => {
              rejectKv = reject;
            }),
        )
        .mockResolvedValueOnce('1'),
      put: vi.fn(async () => undefined),
    };
    const ip = '10.9.0.4';

    const promises = Array.from({ length: 20 }, (_, i) => {
      const c = createMockContext(ip, `/err-${i}.jpg`, kvMock);
      c.env.RATE_LIMIT_PER_MIN = '100';
      return rateLimitGuard(c, next);
    });

    rejectKv(new Error('KV timeout'));
    const results = await Promise.all(promises);
    expect(kvMock.get).toHaveBeenCalledTimes(1);
    for (const res of results) {
      expect(res).toBeUndefined();
    }

    // Subsequent request should re-query KV because transient error was not cached
    const retryCtx = createMockContext(ip, '/after-err.jpg', kvMock);
    retryCtx.env.RATE_LIMIT_PER_MIN = '100';
    const retryRes = (await rateLimitGuard(retryCtx, next)) as any;
    expect(kvMock.get).toHaveBeenCalledTimes(2);
    expect(retryRes.status).toBe(403);
  });
});
