import { describe, it, expect } from 'vitest';
import { envSchema, checkConfig } from '../../src/utils/configCheck';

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
      expect(result.data.RATE_LIMIT_PER_MIN).toBe(120);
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
});

describe('checkConfig (Admin & D1 Diagnostic Warnings)', () => {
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

  it('配置了 ADMIN_EMAILS 和 DB 后不产生告警且不泄露邮箱值', () => {
    const res = checkConfig({
      ...validCoreEnv,
      ADMIN_EMAILS: 'owner@example.com',
      DB: {} as any,
    });
    expect(res.ok).toBe(true);
    expect(res.warnings).toEqual([]);
    expect(JSON.stringify(res)).not.toContain('owner@example.com');
  });
});
