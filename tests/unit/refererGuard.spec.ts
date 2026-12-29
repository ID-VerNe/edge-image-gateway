import { describe, it, expect, vi, beforeEach } from 'vitest';
import { refererGuard } from '../../src/middleware/referer';
import { Context } from 'hono';

describe('refererGuard', () => {
  const createMockContext = (
    path: string,
    headers: Record<string, string> = {},
    envOverrides: any = {},
    searchParams: Record<string, string> = {},
  ) => {
    const url = new URL(`https://img.yuuverne.site${path}`);
    for (const [k, v] of Object.entries(searchParams)) url.searchParams.set(k, v);

    return {
      req: {
        url: url.toString(),
        path,
        query: (k: string) => searchParams[k],
        header: (k: string) => {
          const lower = k.toLowerCase();
          for (const [key, value] of Object.entries(headers)) {
            if (key.toLowerCase() === lower) return value;
          }
          return undefined;
        },
      },
      env: {
        ALLOWED_REFERERS: 'yuuverne.site,localhost:5173',
        ...envOverrides,
      },
      text: (msg: string, status: number) => ({ type: 'text', msg, status }),
    } as unknown as Context;
  };

  const next = vi.fn().mockResolvedValue({ type: 'next' });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ========== 白名单命中 ==========
  it('完全匹配的域名 → 放行', async () => {
    const c = createMockContext('/marin/a.jpg', {
      Referer: 'https://yuuverne.site/page',
    });
    await refererGuard(c, next);
    expect(next).toHaveBeenCalled();
  });

  it('子域名 → 放行', async () => {
    const c = createMockContext('/marin/a.jpg', {
      Referer: 'https://img.yuuverne.site/page',
    });
    await refererGuard(c, next);
    expect(next).toHaveBeenCalled();
  });

  it('白名单带端口 + Referer 带同一端口 → 放行', async () => {
    const c = createMockContext('/marin/a.jpg', {
      Referer: 'http://localhost:5173/',
    });
    await refererGuard(c, next);
    expect(next).toHaveBeenCalled();
  });

  it('Origin 带同一端口（无 Referer）→ 放行', async () => {
    const c = createMockContext('/marin/a.jpg', {
      Origin: 'http://localhost:5173',
    });
    await refererGuard(c, next);
    expect(next).toHaveBeenCalled();
  });

  // ========== 端口不匹配 ==========
  it('白名单带端口 + 端口不同 → 拒绝', async () => {
    const c = createMockContext('/marin/a.jpg', {
      Referer: 'http://localhost:5174/',
    });
    const result = (await refererGuard(c, next)) as any;
    expect(result.status).toBe(403);
    expect(result.msg).toContain('Invalid Referer');
  });

  it('白名单只有裸域名 + 请求带端口 → 放行（hostname 匹配）', async () => {
    const c = createMockContext('/marin/a.jpg', {
      Referer: 'https://yuuverne.site:8443/',
    });
    await refererGuard(c, next);
    expect(next).toHaveBeenCalled();
  });

  // ========== 拦截 ==========
  it('不在白名单的域名 → 拒绝', async () => {
    const c = createMockContext('/marin/a.jpg', {
      Referer: 'https://evil.example.com/x',
    });
    const result = (await refererGuard(c, next)) as any;
    expect(result.status).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('后缀伪装（notyuuverne.site）→ 拒绝', async () => {
    const c = createMockContext('/marin/a.jpg', {
      Referer: 'https://notyuuverne.site/x',
    });
    const result = (await refererGuard(c, next)) as any;
    expect(result.status).toBe(403);
  });

  it('空 Referer 且无 Sec-Fetch-Dest → 拒绝', async () => {
    const c = createMockContext('/marin/a.jpg');
    const result = (await refererGuard(c, next)) as any;
    expect(result.status).toBe(403);
  });

  it('空 Referer 但 Sec-Fetch-Dest: image → 放行', async () => {
    const c = createMockContext('/marin/a.jpg', { 'Sec-Fetch-Dest': 'image' });
    await refererGuard(c, next);
    expect(next).toHaveBeenCalled();
  });

  it('非法 Referer 格式 → 拒绝', async () => {
    const c = createMockContext('/marin/a.jpg', { Referer: 'not a url' });
    const result = (await refererGuard(c, next)) as any;
    expect(result.status).toBe(403);
    expect(result.msg).toContain('Invalid Access Source');
  });

  // ========== 豁免路径 ==========
  it('带完整签名参数 (sig + exp) 的请求跳过校验', async () => {
    const c = createMockContext('/marin/a.jpg', {}, {}, { sig: 'abc', exp: '9999999999' });
    await refererGuard(c, next);
    expect(next).toHaveBeenCalled();
  });

  it('仅带 sig 缺少 exp 时不得跳过 Referer 校验（防 ?sig=1 绕过）', async () => {
    const cBlocked = createMockContext(
      '/marin/a.jpg',
      { Referer: 'https://evil.example.com/page' },
      {},
      { sig: '1' },
    );
    const resBlocked = (await refererGuard(cBlocked, next)) as any;
    expect(resBlocked.status).toBe(403);
    expect(next).not.toHaveBeenCalled();

    const cEmpty = createMockContext('/marin/a.jpg', {}, {}, { sig: '1' });
    const resEmpty = (await refererGuard(cEmpty, next)) as any;
    expect(resEmpty.status).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('/admin 路径跳过校验', async () => {
    const c = createMockContext('/admin/api/stats', {
      Referer: 'https://evil.example.com',
    });
    await refererGuard(c, next);
    expect(next).toHaveBeenCalled();
  });

  it('ALLOWED_REFERERS 为空或仅逗号空白 → 全部放行', async () => {
    const c = createMockContext('/marin/a.jpg', {}, { ALLOWED_REFERERS: '' });
    await refererGuard(c, next);
    expect(next).toHaveBeenCalled();

    vi.clearAllMocks();
    const cSpaces = createMockContext('/marin/a.jpg', {}, { ALLOWED_REFERERS: ' , ' });
    await refererGuard(cSpaces, next);
    expect(next).toHaveBeenCalled();
  });
});
