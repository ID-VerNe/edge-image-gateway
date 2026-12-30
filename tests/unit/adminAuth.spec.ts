import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { adminAuthGuard, clearJwksCache } from '../../src/middleware/adminAuth';
import { generateHMAC } from '../../src/utils/hmac';
import { Hono } from 'hono';
import { AppEnvironment } from '../../src/types/env';

const toBase64Url = (input: Uint8Array | string): string => {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const createRsaKeyPair = async (kid: string) => {
  const keyPair = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;

  const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey;
  return {
    kid,
    privateKey: keyPair.privateKey,
    publicJwk: { ...publicJwk, kid, alg: 'RS256', use: 'sig' },
  };
};

const signJwt = async (
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> => {
  const encodedHeader = toBase64Url(JSON.stringify(header));
  const encodedPayload = toBase64Url(JSON.stringify(payload));
  const signingInput = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, signingInput);
  return `${encodedHeader}.${encodedPayload}.${toBase64Url(new Uint8Array(signature))}`;
};

describe('adminAuthGuard', () => {
  // SIGN_SECRET 安全校验要求 ≥16 字符，过短将禁用会话 Cookie 认证
  const secret = 'test-secret-16-chars-min!';
  const adminEmail = 'admin@example.com';
  const dottedEmail = 'first.last@example.com';
  const teamDomain = 'example-team.cloudflareaccess.com';
  const aud = 'test-cf-access-aud-tag';

  const createTestApp = () => {
    const app = new Hono<AppEnvironment>();
    app.use('/*', adminAuthGuard);
    app.all('/admin/api/test', (c) => c.json({ ok: true, user: c.get('user') }));
    app.all('/admin/api/files/*', (c) => c.json({ ok: true, user: c.get('user') }));
    app.post('/admin/api/upload', (c) => c.json({ ok: true, user: c.get('user') }));
    app.get('/admin', (c) => c.html('<html><body>Admin OK</body></html>'));
    return app;
  };

  beforeEach(() => {
    clearJwksCache();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('允许带合法 RS256 Cloudflare Access JWT (Cf-Access-Jwt-Assertion) 的请求并设置带过期时间的签名 Cookie', async () => {
    const key = await createRsaKeyPair('kid-1');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ keys: [key.publicJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const now = Math.floor(Date.now() / 1000);
    const jwt = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: key.kid, typ: 'JWT' },
      {
        iss: `https://${teamDomain}`,
        aud: [aud],
        exp: now + 300,
        nbf: now - 10,
        email: adminEmail,
      },
    );

    const app = createTestApp();
    const env = {
      ADMIN_EMAILS: adminEmail,
      SIGN_SECRET: secret,
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud,
    };
    const req = new Request('http://localhost/admin/api/test', {
      headers: {
        'Cf-Access-Jwt-Assertion': jwt,
        // Even if a different plaintext header is present, JWT email claim must win
        'Cf-Access-Authenticated-User-Email': 'spoofed@evil.test',
      },
    });

    const res = await app.fetch(req, env);
    expect(res.status).toBe(200);
    const data: any = await res.json();
    expect(data.user.email).toBe(adminEmail);

    const setCookie = res.headers.get('Set-Cookie') || '';
    expect(setCookie).toContain('admin_session=');
    expect(fetchSpy).toHaveBeenCalledWith(
      `https://${teamDomain}/cdn-cgi/access/certs`,
      expect.any(Object),
    );

    // Extract minted admin_session cookie and verify 3-part format works on subsequent request
    const match = setCookie.match(/admin_session=([^;]+)/);
    expect(match).toBeTruthy();
    const cookieVal = decodeURIComponent(match![1]);
    const replayRes = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: { Cookie: `admin_session=${cookieVal}` },
      }),
      env,
    );
    expect(replayRes.status).toBe(200);
  });

  it('允许通过 CF_Authorization Cookie 传递的合法 RS256 JWT', async () => {
    const key = await createRsaKeyPair('kid-cookie');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ keys: [key.publicJwk] }), { status: 200 }),
    );

    const now = Math.floor(Date.now() / 1000);
    const jwt = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: key.kid },
      {
        iss: `https://${teamDomain}`,
        aud: [aud],
        exp: now + 300,
        email: adminEmail,
      },
    );

    const app = createTestApp();
    const env = {
      ADMIN_EMAILS: adminEmail,
      SIGN_SECRET: secret,
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud,
    };
    const res = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: { Cookie: `CF_Authorization=${jwt}` },
      }),
      env,
    );
    expect(res.status).toBe(200);
  });

  it('遇到未知 kid 时刷新 JWKS 缓存并验证轮换后的新密钥', async () => {
    const key1 = await createRsaKeyPair('kid-old');
    const key2 = await createRsaKeyPair('kid-new');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ keys: [key1.publicJwk] }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ keys: [key2.publicJwk] }), {
          status: 200,
        }),
      );

    const now = Math.floor(Date.now() / 1000);
    const jwt1 = await signJwt(
      key1.privateKey,
      { alg: 'RS256', kid: key1.kid },
      {
        iss: `https://${teamDomain}`,
        aud: [aud],
        exp: now + 300,
        email: adminEmail,
      },
    );
    const jwt2 = await signJwt(
      key2.privateKey,
      { alg: 'RS256', kid: key2.kid },
      {
        iss: `https://${teamDomain}`,
        aud: [aud],
        exp: now + 300,
        email: adminEmail,
      },
    );

    const app = createTestApp();
    const env = {
      ADMIN_EMAILS: adminEmail,
      SIGN_SECRET: secret,
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud,
    };

    const res1 = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: { 'Cf-Access-Jwt-Assertion': jwt1 },
      }),
      env,
    );
    expect(res1.status).toBe(200);

    const res2 = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: { 'Cf-Access-Jwt-Assertion': jwt2 },
      }),
      env,
    );
    expect(res2.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('拒绝仅伪造 Cf-Access-Authenticated-User-Email 而无合法 JWT 的请求且不签发 Cookie', async () => {
    const app = createTestApp();
    const env = {
      ADMIN_EMAILS: adminEmail,
      SIGN_SECRET: secret,
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud,
    };
    const req = new Request('http://localhost/admin/api/test', {
      headers: { 'Cf-Access-Authenticated-User-Email': adminEmail },
    });

    const res = await app.fetch(req, env);
    expect(res.status).toBe(401);
    expect(res.headers.get('Set-Cookie')).toBeNull();
  });

  it('缺少 CF_ACCESS_TEAM_DOMAIN 或 CF_ACCESS_AUD 时 fail closed 返回 401', async () => {
    const key = await createRsaKeyPair('kid-1');
    const now = Math.floor(Date.now() / 1000);
    const jwt = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: key.kid },
      {
        iss: `https://${teamDomain}`,
        aud: [aud],
        exp: now + 300,
        email: adminEmail,
      },
    );

    const app = createTestApp();
    const res = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: {
          'Cf-Access-Jwt-Assertion': jwt,
          'Cf-Access-Authenticated-User-Email': adminEmail,
        },
      }),
      { ADMIN_EMAILS: adminEmail, SIGN_SECRET: secret },
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('Set-Cookie')).toBeNull();
  });

  it('拒绝过期、错误 aud、错误 iss、未生效 nbf 或签名篡改的 JWT', async () => {
    const key = await createRsaKeyPair('kid-check');
    const otherKey = await createRsaKeyPair('kid-check');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ keys: [key.publicJwk] }), { status: 200 }),
    );

    const now = Math.floor(Date.now() / 1000);
    const app = createTestApp();
    const env = {
      ADMIN_EMAILS: adminEmail,
      SIGN_SECRET: secret,
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud,
    };

    const badJwts = [
      // Expired
      await signJwt(
        key.privateKey,
        { alg: 'RS256', kid: key.kid },
        {
          iss: `https://${teamDomain}`,
          aud: [aud],
          exp: now - 10,
          email: adminEmail,
        },
      ),
      // Wrong audience
      await signJwt(
        key.privateKey,
        { alg: 'RS256', kid: key.kid },
        {
          iss: `https://${teamDomain}`,
          aud: ['wrong-aud'],
          exp: now + 300,
          email: adminEmail,
        },
      ),
      // Wrong issuer
      await signJwt(
        key.privateKey,
        { alg: 'RS256', kid: key.kid },
        {
          iss: 'https://evil.cloudflareaccess.com',
          aud: [aud],
          exp: now + 300,
          email: adminEmail,
        },
      ),
      // Future nbf
      await signJwt(
        key.privateKey,
        { alg: 'RS256', kid: key.kid },
        {
          iss: `https://${teamDomain}`,
          aud: [aud],
          exp: now + 600,
          nbf: now + 120,
          email: adminEmail,
        },
      ),
      // Signed with different RSA key (invalid signature)
      await signJwt(
        otherKey.privateKey,
        { alg: 'RS256', kid: key.kid },
        {
          iss: `https://${teamDomain}`,
          aud: [aud],
          exp: now + 300,
          email: adminEmail,
        },
      ),
      // Non-allowlisted email
      await signJwt(
        key.privateKey,
        { alg: 'RS256', kid: key.kid },
        {
          iss: `https://${teamDomain}`,
          aud: [aud],
          exp: now + 300,
          email: 'other@example.com',
        },
      ),
    ];

    for (const jwt of badJwts) {
      const res = await app.fetch(
        new Request('http://localhost/admin/api/test', {
          headers: { 'Cf-Access-Jwt-Assertion': jwt },
        }),
        env,
      );
      expect(res.status).toBe(401);
      expect(res.headers.get('Set-Cookie')).toBeNull();
    }
  });

  it('拒绝未签名的裸 Session Cookie (防 Cookie 伪造/提权)', async () => {
    const app = createTestApp();
    const env = { ADMIN_EMAILS: adminEmail, SIGN_SECRET: secret };
    const req = new Request('http://localhost/admin/api/test', {
      headers: { Cookie: `admin_session=${adminEmail}` },
    });

    const res = await app.fetch(req, env);
    expect(res.status).toBe(401);
  });

  it('允许带有有效 HMAC 签名与未过期时间戳的 3 段式 Session Cookie（含带点号邮箱）', async () => {
    const app = createTestApp();
    const env = {
      ADMIN_EMAILS: `${adminEmail},${dottedEmail}`,
      SIGN_SECRET: secret,
    };
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const sig = await generateHMAC(`session:${dottedEmail}|${exp}`, secret);
    const req = new Request('http://localhost/admin/api/test', {
      headers: { Cookie: `admin_session=${dottedEmail}.${exp}.${sig}` },
    });

    const res = await app.fetch(req, env);
    expect(res.status).toBe(200);
    const data: any = await res.json();
    expect(data.user.email).toBe(dottedEmail);
  });

  it('拒绝过期、篡改 exp、非数字 exp 及旧版 2 段式 Session Cookie', async () => {
    const app = createTestApp();
    const env = { ADMIN_EMAILS: adminEmail, SIGN_SECRET: secret };

    // 1. Expired 3-part cookie
    const expiredExp = Math.floor(Date.now() / 1000) - 60;
    const expiredSig = await generateHMAC(`session:${adminEmail}|${expiredExp}`, secret);
    const resExpired = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: {
          Cookie: `admin_session=${adminEmail}.${expiredExp}.${expiredSig}`,
        },
      }),
      env,
    );
    expect(resExpired.status).toBe(401);

    // 2. Tampered exp (signature computed for validExp, replayed with validExp + 100)
    const validExp = Math.floor(Date.now() / 1000) + 3600;
    const validSig = await generateHMAC(`session:${adminEmail}|${validExp}`, secret);
    const resTampered = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: {
          Cookie: `admin_session=${adminEmail}.${validExp + 100}.${validSig}`,
        },
      }),
      env,
    );
    expect(resTampered.status).toBe(401);

    // 3. Non-numeric exp
    const badExpSig = await generateHMAC(`session:${adminEmail}|notanumber`, secret);
    const resNonNumeric = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: {
          Cookie: `admin_session=${adminEmail}.notanumber.${badExpSig}`,
        },
      }),
      env,
    );
    expect(resNonNumeric.status).toBe(401);

    // 4. Legacy 2-part cookie (${email}.${sig})
    const legacySig = await generateHMAC(`session:${adminEmail}`, secret);
    const resLegacy = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: { Cookie: `admin_session=${adminEmail}.${legacySig}` },
      }),
      env,
    );
    expect(resLegacy.status).toBe(401);
  });

  it('PUT/PATCH 请求需要 write 权限，无 write 权限应返回 403', async () => {
    const app = createTestApp();
    const db: any = {
      prepare: () => ({
        bind: () => ({
          first: async () => ({
            token: 'read-only-token',
            name: 'Reader',
            permissions: JSON.stringify(['read']),
          }),
        }),
      }),
    };
    const env = { ADMIN_EMAILS: adminEmail, SIGN_SECRET: secret, DB: db };
    const req = new Request('http://localhost/admin/api/test', {
      method: 'PUT',
      headers: { Authorization: 'Bearer read-only-token' },
    });

    const res = await app.fetch(req, env);
    expect(res.status).toBe(403);
  });

  it('无效 Bearer Token 立即返回 401，绝不回退到有效的 admin_session Cookie 或 Cloudflare Access JWT', async () => {
    const key = await createRsaKeyPair('kid-no-fallthrough');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ keys: [key.publicJwk] }), { status: 200 }),
    );

    const now = Math.floor(Date.now() / 1000);
    const jwt = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: key.kid },
      {
        iss: `https://${teamDomain}`,
        aud: [aud],
        exp: now + 300,
        email: adminEmail,
      },
    );
    const exp = now + 3600;
    const sig = await generateHMAC(`session:${adminEmail}|${exp}`, secret);

    const db: any = {
      prepare: () => ({
        bind: () => ({
          first: async () => null,
        }),
      }),
    };

    const app = createTestApp();
    const env = {
      ADMIN_EMAILS: adminEmail,
      SIGN_SECRET: secret,
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud,
      DB: db,
    };

    const res = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: {
          Authorization: 'Bearer gt_invalid',
          'Cf-Access-Jwt-Assertion': jwt,
          Cookie: `admin_session=${adminEmail}.${exp}.${sig}`,
        },
      }),
      env,
    );

    expect(res.status).toBe(401);
    const body: any = await res.json();
    expect(body.error).toBe('Invalid API token');
    expect(res.headers.get('Set-Cookie')).toBeNull();
  });

  it('过期 Bearer Token 返回 401 Token expired（而非 403）', async () => {
    const app = createTestApp();
    const db: any = {
      prepare: () => ({
        bind: () => ({
          first: async () => ({
            token: 'gt_expired_token',
            name: 'Expired',
            permissions: JSON.stringify(['read', 'write']),
            expires_at: new Date(Date.now() - 60_000).toISOString(),
          }),
        }),
      }),
    };
    const env = { ADMIN_EMAILS: adminEmail, SIGN_SECRET: secret, DB: db };

    const res = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: { Authorization: 'Bearer gt_expired_token' },
      }),
      env,
    );

    expect(res.status).toBe(401);
    const body: any = await res.json();
    expect(body.error).toBe('Token expired');
  });

  it('携带 Bearer Token 但缺少 D1 DB 绑定时返回 503', async () => {
    const app = createTestApp();
    const env = { ADMIN_EMAILS: adminEmail, SIGN_SECRET: secret };

    const res = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: { Authorization: 'Bearer gt_some_token' },
      }),
      env,
    );

    expect(res.status).toBe(503);
  });

  it('浏览器访问 /admin 且 Accept: text/html 未认证时返回转义且不含敏感值的 HTML 401 引导页，而 /admin/api/* 保持 JSON 401', async () => {
    const app = createTestApp();
    const env = {
      ADMIN_EMAILS: adminEmail,
      SIGN_SECRET: secret,
      APP_TITLE: 'Gateway <script>alert(1)</script>',
    };

    // Browser HTML request to /admin
    const htmlRes = await app.fetch(
      new Request('http://localhost/admin', {
        headers: { Accept: 'text/html,application/xhtml+xml' },
      }),
      env,
    );
    expect(htmlRes.status).toBe(401);
    expect(htmlRes.headers.get('Content-Type')).toContain('text/html');
    expect(htmlRes.headers.get('Cache-Control')).toContain('no-store');
    const html = await htmlRes.text();
    expect(html).toContain('Admin Sign-In Required');
    expect(html).toContain('href="/admin"');
    // Escaped APP_TITLE, no raw script injection, no leaked secrets or emails
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain(adminEmail);
    expect(html).not.toContain(secret);

    // Browser HTML request when ADMIN_EMAILS is unset
    const unconfiguredRes = await app.fetch(
      new Request('http://localhost/admin', {
        headers: { Accept: 'text/html' },
      }),
      { SIGN_SECRET: secret },
    );
    expect(unconfiguredRes.status).toBe(401);
    expect(unconfiguredRes.headers.get('Content-Type')).toContain('text/html');
    const unconfiguredHtml = await unconfiguredRes.text();
    expect(unconfiguredHtml).toContain('Admin Access Not Configured');
    expect(unconfiguredHtml).toContain('ADMIN_EMAILS');

    // API path must ALWAYS return JSON 401 even when Accept: text/html
    const apiRes = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: { Accept: 'text/html' },
      }),
      env,
    );
    expect(apiRes.status).toBe(401);
    expect(apiRes.headers.get('Content-Type')).toContain('application/json');
    const apiBody: any = await apiRes.json();
    expect(apiBody.error).toContain('Unauthorized');
  });

  it('冷启动并发 5 个请求仅触发 1 次 JWKS fetch（singleflight 去重）', async () => {
    const key = await createRsaKeyPair('kid-cold-concurrent');
    let resolveFetch!: (res: Response) => void;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const now = Math.floor(Date.now() / 1000);
    const jwt = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: key.kid },
      {
        iss: `https://${teamDomain}`,
        aud: [aud],
        exp: now + 300,
        email: adminEmail,
      },
    );

    const app = createTestApp();
    const env = {
      ADMIN_EMAILS: adminEmail,
      SIGN_SECRET: secret,
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud,
    };

    const requests = Array.from({ length: 5 }, () =>
      app.fetch(
        new Request('http://localhost/admin/api/test', {
          headers: { 'Cf-Access-Jwt-Assertion': jwt },
        }),
        env,
      ),
    );

    // Wait a tick for all 5 requests to enter getVerificationKey
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    resolveFetch(
      new Response(JSON.stringify({ keys: [key.publicJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const responses = await Promise.all(requests);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    for (const res of responses) {
      expect(res.status).toBe(200);
    }
  });

  it('密钥轮换期间并发 5 个新 kid 请求共享 1 次刷新并全部返回 200，刷新后保留 30 秒冷却', async () => {
    const key1 = await createRsaKeyPair('kid-rot-1');
    const key2 = await createRsaKeyPair('kid-rot-2');
    const keyForged = await createRsaKeyPair('kid-forged');

    let resolveRotationFetch!: (res: Response) => void;
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ keys: [key1.publicJwk] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveRotationFetch = resolve;
          }),
      );

    const now = Math.floor(Date.now() / 1000);
    const jwt1 = await signJwt(
      key1.privateKey,
      { alg: 'RS256', kid: key1.kid },
      { iss: `https://${teamDomain}`, aud: [aud], exp: now + 300, email: adminEmail },
    );
    const jwt2 = await signJwt(
      key2.privateKey,
      { alg: 'RS256', kid: key2.kid },
      { iss: `https://${teamDomain}`, aud: [aud], exp: now + 300, email: adminEmail },
    );
    const jwtForged = await signJwt(
      keyForged.privateKey,
      { alg: 'RS256', kid: keyForged.kid },
      { iss: `https://${teamDomain}`, aud: [aud], exp: now + 300, email: adminEmail },
    );

    const app = createTestApp();
    const env = {
      ADMIN_EMAILS: adminEmail,
      SIGN_SECRET: secret,
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud,
    };

    // 1. Warm cache with key1
    const warmRes = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: { 'Cf-Access-Jwt-Assertion': jwt1 },
      }),
      env,
    );
    expect(warmRes.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // 2. Send 5 concurrent requests with rotated key2
    const rotatedReqs = Array.from({ length: 5 }, () =>
      app.fetch(
        new Request('http://localhost/admin/api/test', {
          headers: { 'Cf-Access-Jwt-Assertion': jwt2 },
        }),
        env,
      ),
    );

    await new Promise((r) => setTimeout(r, 10));
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    resolveRotationFetch(
      new Response(JSON.stringify({ keys: [key2.publicJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const rotatedResponses = await Promise.all(rotatedReqs);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    for (const res of rotatedResponses) {
      expect(res.status).toBe(200);
    }

    // 3. Subsequent unknown kid within 30s cooldown must NOT trigger another fetch
    const forgedRes = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: { 'Cf-Access-Jwt-Assertion': jwtForged },
      }),
      env,
    );
    expect(forgedRes.status).toBe(401);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('JWKS 请求携带超时 signal 并在超时中止后优雅回退到有效的 admin_session Cookie', async () => {
    const key = await createRsaKeyPair('kid-timeout');
    let capturedSignal: AbortSignal | null | undefined;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      capturedSignal = init?.signal;
      return Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'));
    });

    const now = Math.floor(Date.now() / 1000);
    const jwt = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: key.kid },
      { iss: `https://${teamDomain}`, aud: [aud], exp: now + 300, email: adminEmail },
    );
    const exp = now + 3600;
    const sig = await generateHMAC(`session:${adminEmail}|${exp}`, secret);

    const app = createTestApp();
    const env = {
      ADMIN_EMAILS: adminEmail,
      SIGN_SECRET: secret,
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud,
    };

    const res = await app.fetch(
      new Request('http://localhost/admin/api/test', {
        headers: {
          'Cf-Access-Jwt-Assertion': jwt,
          Cookie: `admin_session=${adminEmail}.${exp}.${sig}`,
        },
      }),
      env,
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.user.email).toBe(adminEmail);
  });
});
