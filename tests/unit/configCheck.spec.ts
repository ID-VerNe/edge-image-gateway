import { describe, it, expect } from 'vitest';
import { envSchema, checkConfig, DEFAULT_RATE_LIMIT_PER_MIN } from '../../src/utils/configCheck';

describe('envSchema (Zod Config Validation)', () => {
  it('基础合法配置 → 校验通过', () => {
    const validEnv = {
      GITHUB_USER: 'test-user',
      GITHUB_REPO: 'test-repo',
      GITHUB_BRANCH: 'main',
      GITHUB_TOKEN: 'ghp_abc123',
      SIGN_SECRET: 'secret_key_123456',
      ENVIRONMENT: 'production',
      ENABLE_SIGNATURE: 'true',
    };

    const result = envSchema.safeParse(validEnv);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.ENVIRONMENT).toBe('production');
    }
  });

  it('缺失必填字段 (GITHUB_USER) → 校验失败', () => {
    const invalidEnv = {
      GITHUB_REPO: 'test-repo',
      GITHUB_BRANCH: 'main',
      GITHUB_TOKEN: 'ghp_abc123',
      SIGN_SECRET: 'secret_key_123456',
    };

    const result = envSchema.safeParse(invalidEnv);
    expect(result.success).toBe(false);
    if (!result.success) {
      const errs = result.error.issues.map((e) => e.path[0]);
      expect(errs).toContain('GITHUB_USER');
    }
  });

  it('默认值注入测试', () => {
    const envWithMissingOptionals = {
      GITHUB_USER: 'test-user',
      GITHUB_REPO: 'test-repo',
      GITHUB_BRANCH: 'main',
      GITHUB_TOKEN: 'ghp_abc123',
      SIGN_SECRET: 'secret_key_123456',
    };

    const result = envSchema.safeParse(envWithMissingOptionals);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.ENVIRONMENT).toBe('production');
      expect(DEFAULT_RATE_LIMIT_PER_MIN).toBe(600);
      expect(result.data.RATE_LIMIT_PER_MIN).toBe(600);
      expect(result.data.CACHE_TTL_SECONDS).toBe(604800);
    }
  });

  it('成对配置校验：提供了 CF_API_TOKEN 但缺少 CF_ZONE_ID → 报错', () => {
    const env = {
      GITHUB_USER: 'test',
      GITHUB_REPO: 'test',
      GITHUB_BRANCH: 'main',
      GITHUB_TOKEN: 'ghp_abc123',
      SIGN_SECRET: 'secret_key_123456',
      CF_API_TOKEN: 'token_xxx',
      // Missing CF_ZONE_ID
    };

    const result = envSchema.safeParse(env);
    expect(result.success).toBe(false);
    if (!result.success) {
      const errMsg = result.error.issues[0].message;
      expect(errMsg).toBe('CF_ZONE_ID and CF_API_TOKEN must both be provided together');
    }
  });

  it('成对配置校验：提供了 TELEGRAM_BOT_TOKEN 但缺少 TELEGRAM_CHAT_ID → 报错', () => {
    const env = {
      GITHUB_USER: 'test',
      GITHUB_REPO: 'test',
      GITHUB_BRANCH: 'main',
      GITHUB_TOKEN: 'ghp_abc123',
      SIGN_SECRET: 'secret_key_123456',
      TELEGRAM_BOT_TOKEN: 'bot:123',
      // Missing TELEGRAM_CHAT_ID
    };

    const result = envSchema.safeParse(env);
    expect(result.success).toBe(false);
    if (!result.success) {
      const errMsg = result.error.issues[0].message;
      expect(errMsg).toBe('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must both be provided together');
    }
  });

  it('成对配置校验：仅提供 CF_ACCESS_TEAM_DOMAIN 或仅提供 CF_ACCESS_AUD → 报错', () => {
    const base = {
      GITHUB_USER: 'test',
      GITHUB_REPO: 'test',
      GITHUB_BRANCH: 'main',
      GITHUB_TOKEN: 'ghp_abc123',
      SIGN_SECRET: 'secret_key_123456',
    };

    const domainOnly = envSchema.safeParse({
      ...base,
      CF_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
    });
    expect(domainOnly.success).toBe(false);
    if (!domainOnly.success) {
      expect(domainOnly.error.issues[0].message).toBe(
        'CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must both be provided together',
      );
    }

    const audOnly = envSchema.safeParse({
      ...base,
      CF_ACCESS_AUD: 'aud-tag-secret',
    });
    expect(audOnly.success).toBe(false);
    if (!audOnly.success) {
      expect(audOnly.error.issues[0].message).toBe(
        'CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must both be provided together',
      );
    }
  });

  it('RESIZE_PHP_URL 校验：非 http/https URL 报错且不泄露原始值', () => {
    const base = {
      GITHUB_USER: 'test',
      GITHUB_REPO: 'test',
      GITHUB_BRANCH: 'main',
      GITHUB_TOKEN: 'ghp_abc123',
      SIGN_SECRET: 'secret_key_123456',
    };

    const malformed = envSchema.safeParse({
      ...base,
      RESIZE_PHP_URL: 'not-a-valid-url',
    });
    expect(malformed.success).toBe(false);
    if (!malformed.success) {
      expect(malformed.error.issues[0].path).toEqual(['RESIZE_PHP_URL']);
      expect(JSON.stringify(malformed.error.issues)).not.toContain('not-a-valid-url');
    }

    const ftpUrl = envSchema.safeParse({
      ...base,
      RESIZE_PHP_URL: 'ftp://secret:pass@example.com/resize',
    });
    expect(ftpUrl.success).toBe(false);
    if (!ftpUrl.success) {
      expect(JSON.stringify(ftpUrl.error.issues)).not.toContain('secret:pass');
    }
  });
});

describe('checkConfig (Admin, Access, Resize & D1 Diagnostics)', () => {
  const validCoreEnv: any = {
    GITHUB_USER: 'test-user',
    GITHUB_REPO: 'test-repo',
    GITHUB_BRANCH: 'main',
    GITHUB_TOKEN: 'ghp_abc123',
    SIGN_SECRET: 'secret_key_123456',
  };

  it('缺少 ADMIN_EMAILS 和 DB 绑定时返回非敏感字段名告警，但不破坏核心 ok 状态', () => {
    const res = checkConfig(validCoreEnv);
    expect(res.ok).toBe(true);
    expect(res.warnings).toHaveLength(2);
    expect(res.warnings.some((w) => w.includes('ADMIN_EMAILS'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('DB'))).toBe(true);
  });

  it('配置了 ADMIN_EMAILS 但未配置 Cloudflare Access 时返回 ok: true 并给出 Access 告警', () => {
    const res = checkConfig({
      ...validCoreEnv,
      ADMIN_EMAILS: 'owner@example.com',
      DB: {} as any,
    });
    expect(res.ok).toBe(true);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain('CF_ACCESS_TEAM_DOMAIN');
    expect(res.warnings[0]).toContain('CF_ACCESS_AUD');
    expect(JSON.stringify(res)).not.toContain('owner@example.com');
  });

  it('完整配置 ADMIN_EMAILS、CF Access 与 DB 后不产生告警且不泄露敏感值', () => {
    const res = checkConfig({
      ...validCoreEnv,
      ADMIN_EMAILS: 'owner@example.com',
      CF_ACCESS_TEAM_DOMAIN: 'myteam.cloudflareaccess.com',
      CF_ACCESS_AUD: 'aud-value-123',
      DB: {} as any,
    });
    expect(res.ok).toBe(true);
    expect(res.warnings).toEqual([]);
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('owner@example.com');
    expect(serialized).not.toContain('myteam.cloudflareaccess.com');
    expect(serialized).not.toContain('aud-value-123');
  });

  it('配置了 RESIZE_PHP_URL 或 IMAGE_RESIZE_WORKER 但缺少 RESIZE_API_KEY 时返回 ok: false', () => {
    const phpRes = checkConfig({
      ...validCoreEnv,
      RESIZE_PHP_URL: 'https://resize.example.com/resize',
      DB: {} as any,
    });
    expect(phpRes.ok).toBe(false);
    if (!phpRes.ok) {
      expect(phpRes.issues.some((i) => i.includes('RESIZE_API_KEY'))).toBe(true);
    }

    const workerRes = checkConfig({
      ...validCoreEnv,
      IMAGE_RESIZE_WORKER: { fetch: async () => new Response('ok') },
      DB: {} as any,
    });
    expect(workerRes.ok).toBe(false);
    if (!workerRes.ok) {
      expect(workerRes.issues.some((i) => i.includes('RESIZE_API_KEY'))).toBe(true);
    }

    const validResize = checkConfig({
      ...validCoreEnv,
      RESIZE_PHP_URL: 'https://resize.example.com/resize',
      IMAGE_RESIZE_WORKER: { fetch: async () => new Response('ok') },
      RESIZE_API_KEY: 'super-secret-resize-key',
      ADMIN_EMAILS: 'owner@example.com',
      CF_ACCESS_TEAM_DOMAIN: 'myteam.cloudflareaccess.com',
      CF_ACCESS_AUD: 'aud-value-123',
      DB: {} as any,
    });
    expect(validResize.ok).toBe(true);
    expect(validResize.warnings).toEqual([]);
    expect(JSON.stringify(validResize)).not.toContain('super-secret-resize-key');
  });

  it('配置了 RESIZE_PHP_URL 但未绑定 IMAGE_RESIZE_WORKER 时返回 ok: true 并给出非致命告警', () => {
    const res = checkConfig({
      ...validCoreEnv,
      RESIZE_PHP_URL: 'https://resize.example.com/resize',
      RESIZE_API_KEY: 'super-secret-resize-key',
      ADMIN_EMAILS: 'owner@example.com',
      CF_ACCESS_TEAM_DOMAIN: 'myteam.cloudflareaccess.com',
      CF_ACCESS_AUD: 'aud-value-123',
      DB: {} as any,
    });
    expect(res.ok).toBe(true);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain('RESIZE_PHP_URL');
    expect(res.warnings[0]).toContain('IMAGE_RESIZE_WORKER');
    expect(JSON.stringify(res)).not.toContain('super-secret-resize-key');
  });

  it('接受可选的 CORS_ALLOW_ORIGIN 配置项', () => {
    const res = envSchema.safeParse({
      ...validCoreEnv,
      CORS_ALLOW_ORIGIN: 'https://blog.example.com,https://docs.example.com',
    });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.CORS_ALLOW_ORIGIN).toBe('https://blog.example.com,https://docs.example.com');
    }
  });

  it('生产环境 ADMIN_EMAILS 包含占位符 admin@example.com 或 __ADMIN_EMAILS__ 时返回 ok: false 且不泄露邮箱值', () => {
    const placeholderDefault = checkConfig({
      ...validCoreEnv,
      ENVIRONMENT: 'production',
      ADMIN_EMAILS: 'admin@example.com',
      CF_ACCESS_TEAM_DOMAIN: 'myteam.cloudflareaccess.com',
      CF_ACCESS_AUD: 'aud-value-123',
      DB: {} as any,
    });
    expect(placeholderDefault.ok).toBe(false);
    if (!placeholderDefault.ok) {
      expect(placeholderDefault.issues.some((i) => i.includes('ADMIN_EMAILS'))).toBe(true);
      expect(JSON.stringify(placeholderDefault)).not.toContain('admin@example.com');
    }

    const mixedList = checkConfig({
      ...validCoreEnv,
      ENVIRONMENT: 'production',
      ADMIN_EMAILS: 'owner@site.com, Admin@Example.com ',
      CF_ACCESS_TEAM_DOMAIN: 'myteam.cloudflareaccess.com',
      CF_ACCESS_AUD: 'aud-value-123',
      DB: {} as any,
    });
    expect(mixedList.ok).toBe(false);
    if (!mixedList.ok) {
      expect(mixedList.issues.some((i) => i.includes('ADMIN_EMAILS'))).toBe(true);
      const serialized = JSON.stringify(mixedList);
      expect(serialized).not.toContain('owner@site.com');
      expect(serialized).not.toContain('Admin@Example.com');
    }

    const templatePlaceholder = checkConfig({
      ...validCoreEnv,
      ENVIRONMENT: 'production',
      ADMIN_EMAILS: '__ADMIN_EMAILS__',
      CF_ACCESS_TEAM_DOMAIN: 'myteam.cloudflareaccess.com',
      CF_ACCESS_AUD: 'aud-value-123',
      DB: {} as any,
    });
    expect(templatePlaceholder.ok).toBe(false);
    if (!templatePlaceholder.ok) {
      expect(templatePlaceholder.issues.some((i) => i.includes('ADMIN_EMAILS'))).toBe(true);
      expect(JSON.stringify(templatePlaceholder)).not.toContain('__ADMIN_EMAILS__');
    }
  });

  it('开发环境允许使用 admin@example.com 占位管理员邮箱', () => {
    const devRes = checkConfig({
      ...validCoreEnv,
      ENVIRONMENT: 'development',
      ADMIN_EMAILS: 'admin@example.com',
      CF_ACCESS_TEAM_DOMAIN: 'myteam.cloudflareaccess.com',
      CF_ACCESS_AUD: 'aud-value-123',
      DB: {} as any,
    });
    expect(devRes.ok).toBe(true);
    expect(devRes.warnings).toEqual([]);
  });
});
