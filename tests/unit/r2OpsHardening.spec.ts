import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// 拦截告警通道，验证 r2Cache.put 失败时会调用 alertThrottled
vi.mock('../../src/utils/notifications', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/notifications')>();
  return {
    ...actual,
    alertThrottled: vi.fn(),
  };
});

import { purgeFileCache, R2_PURGE_MAX_ROUNDS } from '../../src/utils/cache';
import { r2Cache } from '../../src/utils/r2Cache';
import { alertThrottled } from '../../src/utils/notifications';
import { createMockR2Bucket } from '../helpers/mockR2';

/** 最小 Bindings：purge 只需要 CACHE_BUCKET 与可选的 DB（这里返回空结果集）。 */
const makeEnv = (bucket: any) =>
  ({
    CACHE_BUCKET: bucket,
    DB: {
      prepare: () => ({
        bind: () => ({
          all: async () => ({ results: [] }),
          run: async () => ({}),
        }),
      }),
    },
  }) as any;

// console.* 的 spy 若写在用例里手动 mockRestore，一旦断言抛错就不会执行，
// 替身会泄漏到后续用例（issue #20）。afterEach 无论成败都会跑，故统一在此还原。
afterEach(() => {
  vi.restoreAllMocks();
});

describe('purgeFileCache R2 清理可观测性 (issue #12)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('单页正常清理路径不受影响：对象删净且 list 每页不超过 1000', async () => {
    // 日志是本 PR 唯一的运维可见性来源，必须被断言，否则被误删无人发现
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const bucket = createMockR2Bucket([
      'v2/images/a.jpg?w=100',
      'v2/images/a.jpg?w=200',
      'v2/images/other.jpg?w=100',
    ]);

    await purgeFileCache('images/a.jpg', makeEnv(bucket), 'https://img.example.com');

    // 前缀不匹配的对象必须保留
    expect(bucket.keys()).toEqual(['v2/images/other.jpg?w=100']);
    expect(bucket.listCalls().every((c) => c.limit <= 1000)).toBe(true);
    // 锁死完整文案：条数 2 与前缀都要在，否则「删了多少」被改成常量也无人发现
    // （只匹配 'R2 purge: removed' 前缀时，把 ${deleted} 改成 0 测试仍全绿）
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(
      'R2 purge: removed 2 object(s) under prefix "v2/images/a.jpg?"',
    );
  });

  it('list 永不返回空时在轮次上限处停止，不会无限循环', async () => {
    // 锁定常量值：上限被改大后这条测试仍应能发现行为漂移
    expect(R2_PURGE_MAX_ROUNDS).toBe(50);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const list = vi.fn().mockResolvedValue({
      objects: [{ key: 'v2/images/a.jpg?w=1' }],
      truncated: true,
      cursor: 'same-cursor',
    });
    const bucket = {
      list,
      delete: vi.fn().mockResolvedValue(undefined),
    } as any;

    await purgeFileCache('images/a.jpg', makeEnv(bucket), 'https://img.example.com');

    // r2VariantBaseKeys 会产出多个前缀，逐个断言：每个前缀都恰好打满上限
    const v2Calls = list.mock.calls.filter((c: any[]) => c[0].prefix === 'v2/images/a.jpg?');
    expect(v2Calls).toHaveLength(R2_PURGE_MAX_ROUNDS);
    expect(v2Calls.every((c: any[]) => c[0].limit === 1000)).toBe(true);
    // 命中上限必须留残留告警，否则「清理不彻底」会再次静默。
    // 断言完整文案：轮次上限 50、单页上限 1000、本轮实际删除数 50 三者缺一即红
    // （只匹配 'hit round cap' 前缀时，把上限数值改掉测试仍全绿）
    const expectedWarn =
      'R2 purge: hit round cap (50 × 1000) after 50 object(s), ' +
      '可能仍有残留 under prefix "v2/images/a.jpg?"';
    expect(warnSpy.mock.calls.map((c) => String(c[0]))).toContain(expectedWarn);
    // 恰好 4 条：r2VariantBaseKeys 产出 v2/、v2//、v1/、v1// 四个前缀，
    // 每个前缀都会打满 50 轮上限并各留一条残留告警。少一条说明某个前缀被漏清，
    // 此时 toContain 仍会通过，必须靠总条数兜住（只锁文案不锁条数会漏掉这类回归）。
    expect(warnSpy).toHaveBeenCalledTimes(4);
  });
});

describe('r2Cache.put 失败告警 (issue #12)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('put 抛错时触发 r2_put_failed 节流告警，且不泄露完整 URL 参数', async () => {
    const env: any = {
      CACHE_BUCKET: {
        put: async () => {
          throw new Error('R2 quota exceeded');
        },
      },
    };
    const ctx = { waitUntil: vi.fn() };

    await r2Cache.put(env, 'v2/pics/a.jpg?w=300&q=80', new ArrayBuffer(8), 'image/jpeg', ctx);

    expect(alertThrottled).toHaveBeenCalledTimes(1);
    const [key, message, , hours] = (alertThrottled as any).mock.calls[0];
    expect(key).toBe('r2_put_failed');
    expect(hours).toBe(4);
    // 只带 path，不带 query 参数
    expect(message).toContain('v2/pics/a.jpg');
    expect(message).not.toContain('w=300');
    expect(message).not.toContain('q=80');
    // 带错误摘要
    expect(message).toContain('R2 quota exceeded');
  });

  it('告警内容转义 HTML 特殊字符（parse_mode: HTML 下否则 Telegram 返回 400）', async () => {
    const env: any = {
      CACHE_BUCKET: {
        put: async () => {
          throw new Error('bucket <full> & broken');
        },
      },
    };

    await r2Cache.put(env, 'v2/pics/a<b>&c.jpg?w=1', new ArrayBuffer(8), 'image/jpeg');

    const [, message] = (alertThrottled as any).mock.calls[0];
    expect(message).toContain('v2/pics/a&lt;b&gt;&amp;c.jpg');
    expect(message).toContain('bucket &lt;full&gt; &amp; broken');
  });

  it('put 成功时不告警，且不再写入 cachedAt metadata', async () => {
    const put = vi.fn().mockResolvedValue(undefined);
    const env: any = { CACHE_BUCKET: { put } };

    await r2Cache.put(env, 'v2/pics/a.jpg?w=300', new ArrayBuffer(8), 'image/jpeg');

    expect(put).toHaveBeenCalledTimes(1);
    const options = put.mock.calls[0][2];
    expect(options.httpMetadata.contentType).toBe('image/jpeg');
    // cachedAt 是死字段（无读取点），已删除，避免误导后来者以为存在 TTL
    expect(options.customMetadata).toBeUndefined();
    expect(alertThrottled).not.toHaveBeenCalled();
  });
});
