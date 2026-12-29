import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { signatureGuard } from '../../src/middleware/signature';
import { generateHMAC } from '../../src/utils/hmac';
import { Context } from 'hono';
import worker from '../../src/index';

describe('signatureGuard', () => {
  const SECRET = 'test_secret_key_123456';

  const createMockContext = (
    path: string,
    searchParams: Record<string, string>,
    envOverrides: any = {},
    headers: Record<string, string> = {},
  ) => {
    const url = new URL(`https://example.com${path}`);
    for (const [k, v] of Object.entries(searchParams)) {
      url.searchParams.set(k, v);
    }

    return {
      req: {
        url: url.toString(),
        path,
        query: (k: string) => searchParams[k],
        header: (k: string) => headers[k] || headers[k.toLowerCase()] || undefined,
      },
      env: {
        SIGN_SECRET: SECRET,
        ENABLE_SIGNATURE: 'true',
        ...envOverrides,
      },
      text: (msg: string, status: number) => ({ type: 'text', msg, status }),
      json: (data: any, status: number) => ({ type: 'json', data, status }),
    } as unknown as Context;
  };

  const next = vi.fn().mockResolvedValue({ type: 'next' });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ========== 基础签名验证 ==========
  it('合法签名 + 未过期 → 放行', async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600; // 1 hour later
    const path = '/private/image.jpg';
    const sig = await generateHMAC(`${path}|${exp}`, SECRET);

    const c = createMockContext(path, { exp: exp.toString(), sig });
    const result = (await signatureGuard(c, next)) as any;
    expect(result.type).toBe('next');
    expect(next).toHaveBeenCalled();
  });

  it('签名正确但已过期 → 拒绝', async () => {
    const exp = Math.floor(Date.now() / 1000) - 3600; // 1 hour ago
    const path = '/private/image.jpg';
    const sig = await generateHMAC(`${path}|${exp}`, SECRET);

    const c = createMockContext(path, { exp: exp.toString(), sig });
    const result = (await signatureGuard(c, next)) as any;
    expect(result.status).toBe(403);
    expect(result.msg).toContain('Expired Signature');
    expect(next).not.toHaveBeenCalled();
  });

  it('伪造签名(随机字符串) → 拒绝', async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const c = createMockContext('/private/img.jpg', {
      exp: exp.toString(),
      sig: 'invalid_sig_abc',
    });
    const result = (await signatureGuard(c, next)) as any;
    expect(result.status).toBe(403);
    expect(result.msg).toContain('Invalid Signature');
  });

  it('篡改路径但复用旧签名 → 拒绝', async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const oldPath = '/private/old.jpg';
    const sig = await generateHMAC(`${oldPath}|${exp}`, SECRET); // Signature for old path

    // Attacker tries to use it for new path
    const c = createMockContext('/private/new.jpg', {
      exp: exp.toString(),
      sig,
    });
    const result = (await signatureGuard(c, next)) as any;
    expect(result.status).toBe(403);
  });

  // ========== 系统与内部路径绕过 ==========
  it('系统路径 (/healthz, /admin) → 自动跳过签名检查', async () => {
    let c = createMockContext('/healthz', {});
    let result = (await signatureGuard(c, next)) as any;
    expect(result.type).toBe('next');

    c = createMockContext('/admin/dashboard', {});
    result = (await signatureGuard(c, next)) as any;
    expect(result.type).toBe('next');
  });

  it('__internal_loopback 参数已废弃 → 即使带合法内部签名也不再绕过（死代码已删除）', async () => {
    const path = '/image.jpg';
    const internalSig = await generateHMAC(path, SECRET);
    const c = createMockContext(path, {
      __internal_loopback: 'true',
      __sig: internalSig,
    });
    const result = (await signatureGuard(c, next)) as any;
    // ENABLE_SIGNATURE=true 时无有效 exp/sig → 必须走正常签名校验并拒绝
    expect(result.status).toBe(403);
  });

  it('伪造 __internal_loopback 签名 → 不应被跳过', async () => {
    const path = '/private/secret.jpg';
    const c = createMockContext(path, {
      __internal_loopback: 'true',
      __sig: 'fake_sig',
    });
    const result = (await signatureGuard(c, next)) as any;
    expect(result.status).toBe(403);
  });

  // ========== ALLOWED_REFERERS 与防盗链/信任源 ==========
  it('配置白名单且 Referer 命中 → 放行非严格路径 (无需签名)', async () => {
    const c = createMockContext(
      '/public/photo.jpg',
      {},
      { ALLOWED_REFERERS: 'example.com, myblog.com', ENABLE_SIGNATURE: 'true' },
      { referer: 'https://myblog.com/page1', 'sec-fetch-dest': 'image' },
    );
    const result = (await signatureGuard(c, next)) as any;
    expect(result.type).toBe('next');
  });

  it('配置白名单但 Referer 不匹配 → 需要签名', async () => {
    const c = createMockContext(
      '/public/photo.jpg',
      {},
      { ALLOWED_REFERERS: 'example.com', ENABLE_SIGNATURE: 'true' },
      { referer: 'https://evil.com/page1', 'sec-fetch-dest': 'image' },
    );
    const result = (await signatureGuard(c, next)) as any;
    expect(result.status).toBe(403);
    expect(result.msg).toContain('signature required');
  });

  // ========== ENABLE_SIGNATURE=false 与 严格路径 (Tiered Path) ==========
  it('ENABLE_SIGNATURE=false 且无签名访问普通路径 → 放行', async () => {
    const c = createMockContext('/images/pic.jpg', {}, { ENABLE_SIGNATURE: 'false' });
    const result = (await signatureGuard(c, next)) as any;
    expect(result.type).toBe('next');
  });

  it('ENABLE_SIGNATURE=false 但访问 /private/ 路径 → 强制要求签名', async () => {
    const c = createMockContext('/private/secret.jpg', {}, { ENABLE_SIGNATURE: 'false' });
    const result = (await signatureGuard(c, next)) as any;
    expect(result.status).toBe(403);
    expect(result.msg).toContain('signature required');
  });

  it('ENABLE_SIGNATURE=false 且访问 /private/ 路径提供合法签名 → 放行', async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const path = '/private/secret.jpg';
    const sig = await generateHMAC(`${path}|${exp}`, SECRET);

    const c = createMockContext(path, { exp: exp.toString(), sig }, { ENABLE_SIGNATURE: 'false' });
    const result = (await signatureGuard(c, next)) as any;
    expect(result.type).toBe('next');
  });

  // ========== EMERGENCY_LOCKDOWN ==========
  it('EMERGENCY_LOCKDOWN=true → 拒绝任何未签名请求', async () => {
    // Even if it's a trusted referer and non-strict path
    const c = createMockContext(
      '/public/img.jpg',
      {},
      { EMERGENCY_LOCKDOWN: 'true', ALLOWED_REFERERS: 'example.com' },
      { referer: 'https://example.com' },
    );
    const result = (await signatureGuard(c, next)) as any;
    expect(result.status).toBe(403);
    expect(result.msg).toContain('Emergency Lockdown Active');
  });
  // ========== 白名单来源信任（含端口） ==========
  it('白名单带端口 + Referer 同端口 → 视为可信来源放行', async () => {
    const c = createMockContext(
      '/marin/a.jpg',
      {},
      {
        ENABLE_SIGNATURE: 'true',
        ALLOWED_REFERERS: 'yuuverne.site,localhost:5173',
      },
      { referer: 'http://localhost:5173/' },
    );
    const result = (await signatureGuard(c, next)) as any;
    expect(result.type).toBe('next');
    expect(next).toHaveBeenCalled();
  });

  it('白名单带端口 + 端口不同 → 不可信，未签名拒绝', async () => {
    const c = createMockContext(
      '/marin/a.jpg',
      {},
      {
        ENABLE_SIGNATURE: 'true',
        ALLOWED_REFERERS: 'yuuverne.site,localhost:5173',
      },
      { referer: 'http://localhost:5174/' },
    );
    const result = (await signatureGuard(c, next)) as any;
    expect(result.status).toBe(403);
    expect(result.msg).toContain('signature required');
  });

  it('白名单裸域名 + Referer 带端口 → hostname 命中放行', async () => {
    const c = createMockContext(
      '/marin/a.jpg',
      {},
      { ENABLE_SIGNATURE: 'true', ALLOWED_REFERERS: 'yuuverne.site' },
      { referer: 'https://yuuverne.site:8443/' },
    );
    const result = (await signatureGuard(c, next)) as any;
    expect(result.type).toBe('next');
  });

  it('白名单大写域名 + Referer 小写 → 放行', async () => {
    const c = createMockContext(
      '/marin/a.jpg',
      {},
      { ENABLE_SIGNATURE: 'true', ALLOWED_REFERERS: 'YuuVerne.Site' },
      { referer: 'https://yuuverne.site/' },
    );
    const result = (await signatureGuard(c, next)) as any;
    expect(result.type).toBe('next');
  });

  // ========== 管道符路径绕过防护 (|, %7C, %257C) ==========
  it('包含原始 |、%7C 或 %257C 的路径在 /private/ 下应返回 400 而非回落到 /', async () => {
    for (const badPath of [
      '/private/test|marker.png',
      '/private/test%7Cmarker.png',
      '/private/test%257Cmarker.png',
    ]) {
      const c = createMockContext(badPath, {}, { ENABLE_SIGNATURE: 'false' });
      const result = (await signatureGuard(c, next)) as any;
      expect(result.status).toBe(400);
      expect(next).not.toHaveBeenCalled();
    }
  });

  it('包含 | 或 %7C 的路径在 ENABLE_SIGNATURE=true 或 EMERGENCY_LOCKDOWN=true 下应返回 400', async () => {
    const cGlobal = createMockContext(
      '/public/test%7Cmarker.png',
      {},
      { ENABLE_SIGNATURE: 'true' },
    );
    const resGlobal = (await signatureGuard(cGlobal, next)) as any;
    expect(resGlobal.status).toBe(400);

    const cLockdown = createMockContext(
      '/public/test%7Cmarker.png',
      {},
      { ENABLE_SIGNATURE: 'false', EMERGENCY_LOCKDOWN: 'true' },
    );
    const resLockdown = (await signatureGuard(cLockdown, next)) as any;
    expect(resLockdown.status).toBe(400);
    expect(next).not.toHaveBeenCalled();
  });

  // ========== ?sig=1 绕过防护 ==========
  it('ENABLE_SIGNATURE=false 时携带裸 ?sig=1（缺少 exp）→ 拒绝 403', async () => {
    const c = createMockContext('/public/sample.png', { sig: '1' }, { ENABLE_SIGNATURE: 'false' });
    const result = (await signatureGuard(c, next)) as any;
    expect(result.status).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('ENABLE_SIGNATURE=false 时携带非法 ?sig=bad&exp=future → 拒绝 403', async () => {
    const exp = (Math.floor(Date.now() / 1000) + 3600).toString();
    const c = createMockContext(
      '/public/sample.png',
      { sig: 'bad', exp },
      { ENABLE_SIGNATURE: 'false' },
    );
    const result = (await signatureGuard(c, next)) as any;
    expect(result.status).toBe(403);
    expect(result.msg).toContain('Invalid Signature');
    expect(next).not.toHaveBeenCalled();
  });

  it('ENABLE_SIGNATURE=false 时携带合法 sig+exp → 放行', async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const path = '/public/sample.png';
    const sig = await generateHMAC(`${path}|${exp}`, SECRET);
    const c = createMockContext(path, { sig, exp: exp.toString() }, { ENABLE_SIGNATURE: 'false' });
    const result = (await signatureGuard(c, next)) as any;
    expect(result.type).toBe('next');
    expect(next).toHaveBeenCalled();
  });

  // ========== 点号路径段绕过防护 (., %2e, %252e) ==========
  it('包含编码点号路径段的严格路径请求 → 返回 400 或 403 并阻止放行', async () => {
    // WHATWG URL 解析器会将单层编码的 /%2e/ 规范化为 /private/canary.png，触发严格路径 403
    const singleEncoded = createMockContext(
      '/%2e/private/canary.png',
      {},
      { ENABLE_SIGNATURE: 'true', ALLOWED_REFERERS: 'yuuverne.site' },
      { referer: 'https://yuuverne.site/' },
    );
    const singleRes = (await signatureGuard(singleEncoded, next)) as any;
    expect(singleRes.status).toBe(403);
    expect(next).not.toHaveBeenCalled();

    // 双层编码 %252e 保留在 URL.pathname 中，由 normalizePath 解码后拒绝并返回 400
    const doubleEncodedPaths = [
      '/%252e/private/canary.png',
      '/%252e/draft/canary.png',
      '/%252e/raw/canary.png',
      '/private/%252e/file.png',
    ];

    for (const badPath of doubleEncodedPaths) {
      const c = createMockContext(
        badPath,
        {},
        { ENABLE_SIGNATURE: 'true', ALLOWED_REFERERS: 'yuuverne.site' },
        { referer: 'https://yuuverne.site/' },
      );
      const result = (await signatureGuard(c, next)) as any;
      expect(result.status, `path=${badPath}`).toBe(400);
      expect(next).not.toHaveBeenCalled();
    }
  });

  it('worker.fetch 对 /%252e/private/canary.png 返回 400 且不触发任何 GitHub fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const env = {
      SIGN_SECRET: SECRET,
      ENABLE_SIGNATURE: 'true',
      ALLOWED_REFERERS: 'yuuverne.site',
      GITHUB_USER: 'owner',
      GITHUB_REPO: 'repo',
      GITHUB_BRANCH: 'main',
      GITHUB_TOKEN: 'ghp_test',
    } as any;
    const ctx = { waitUntil: () => {} } as any;
    const headers = {
      Referer: 'https://yuuverne.site/',
      'CF-Connecting-IP': '198.51.100.10',
    };

    const controlRes = await worker.fetch(
      new Request('https://img.example.test/private/canary.png', { headers }),
      env,
      ctx,
    );
    expect(controlRes.status).toBe(403);

    const bypassRes = await worker.fetch(
      new Request('https://img.example.test/%252e/private/canary.png', { headers }),
      env,
      ctx,
    );
    expect([400, 403]).toContain(bypassRes.status);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
