import { z } from 'zod';
import { Bindings } from '../types/env';

export const DEFAULT_RATE_LIMIT_PER_MIN = 600;

export const envSchema = z
  .object({
    GITHUB_USER: z.string().min(1, 'GITHUB_USER is required'),
    GITHUB_REPO: z.string().min(1, 'GITHUB_REPO is required'),
    GITHUB_TOKEN: z.string().min(1, 'GITHUB_TOKEN is required'),
    GITHUB_BRANCH: z.string().default('main'),
    SIGN_SECRET: z.string().min(16, 'SIGN_SECRET must be at least 16 characters'),
    CACHE_TTL_SECONDS: z.coerce.number().int().positive().optional().default(604800),
    RATE_LIMIT_PER_MIN: z.coerce
      .number()
      .int()
      .positive()
      .optional()
      .default(DEFAULT_RATE_LIMIT_PER_MIN),
    ENVIRONMENT: z.enum(['development', 'production']).default('production'),
    TELEGRAM_BOT_TOKEN: z.string().optional(),
    TELEGRAM_CHAT_ID: z.string().optional(),
    CF_ZONE_ID: z.string().optional(),
    CF_API_TOKEN: z.string().optional(),
    CF_ACCESS_TEAM_DOMAIN: z.string().optional(),
    CF_ACCESS_AUD: z.string().optional(),
    RESIZE_PHP_URL: z.string().optional(),
    RESIZE_API_KEY: z.string().optional(),
    CORS_ALLOW_ORIGIN: z.string().optional(),
  })
  .superRefine((env, ctx) => {
    // Paired configuration validation
    const tgPaired = !!env.TELEGRAM_BOT_TOKEN === !!env.TELEGRAM_CHAT_ID;
    if (!tgPaired) {
      ctx.addIssue({
        code: 'custom',
        path: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'],
        message: 'TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must both be provided together',
      });
    }
    const cfPaired = !!env.CF_ZONE_ID === !!env.CF_API_TOKEN;
    if (!cfPaired) {
      ctx.addIssue({
        code: 'custom',
        path: ['CF_ZONE_ID', 'CF_API_TOKEN'],
        message: 'CF_ZONE_ID and CF_API_TOKEN must both be provided together',
      });
    }
    const hasAccessDomain = !!env.CF_ACCESS_TEAM_DOMAIN?.trim();
    const hasAccessAud = !!env.CF_ACCESS_AUD?.trim();
    if (hasAccessDomain !== hasAccessAud) {
      ctx.addIssue({
        code: 'custom',
        path: ['CF_ACCESS_TEAM_DOMAIN', 'CF_ACCESS_AUD'],
        message: 'CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must both be provided together',
      });
    }
    const resizePhpUrl = env.RESIZE_PHP_URL?.trim();
    if (resizePhpUrl) {
      let validResizeUrl = false;
      try {
        const parsed = new URL(resizePhpUrl);
        validResizeUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        validResizeUrl = false;
      }
      if (!validResizeUrl) {
        ctx.addIssue({
          code: 'custom',
          path: ['RESIZE_PHP_URL'],
          message: 'RESIZE_PHP_URL must be a valid http:// or https:// URL',
        });
      }
    }
  });

// @lat: [[configCheck]]
export function checkConfig(env: Bindings) {
  const result = envSchema.safeParse(env);
  const issues: string[] = result.success
    ? []
    : result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
  const warnings: string[] = [];

  const environment = result.success
    ? result.data.ENVIRONMENT
    : env?.ENVIRONMENT === 'development'
      ? 'development'
      : 'production';

  const adminEmails =
    typeof env?.ADMIN_EMAILS === 'string'
      ? env.ADMIN_EMAILS.split(',')
          .map((e) => e.trim())
          .filter(Boolean)
      : [];
  const hasPlaceholderAdminEmail = adminEmails.some((email) => {
    const normalized = email.toLowerCase();
    return normalized === 'admin@example.com' || normalized === '__admin_emails__';
  });
  const hasAccessDomain =
    typeof env?.CF_ACCESS_TEAM_DOMAIN === 'string' && env.CF_ACCESS_TEAM_DOMAIN.trim().length > 0;
  const hasAccessAud =
    typeof env?.CF_ACCESS_AUD === 'string' && env.CF_ACCESS_AUD.trim().length > 0;

  if (environment === 'production' && hasPlaceholderAdminEmail) {
    issues.push(
      'ADMIN_EMAILS: contains a placeholder value in production (configure real admin email addresses)',
    );
  }

  if (adminEmails.length === 0) {
    warnings.push('ADMIN_EMAILS: not configured (admin panel login disabled)');
  } else if (!hasAccessDomain && !hasAccessAud) {
    warnings.push(
      'CF_ACCESS_TEAM_DOMAIN, CF_ACCESS_AUD: Cloudflare Access is not configured (browser login to /admin is disabled; D1 Bearer token auth still works)',
    );
  }

  if (!env?.DB) {
    warnings.push(
      'DB: D1 database binding is missing (API tokens, repo metadata, and audit logs unavailable)',
    );
  }

  const hasResizePhpUrl =
    typeof env?.RESIZE_PHP_URL === 'string' && env.RESIZE_PHP_URL.trim().length > 0;
  const hasResizeWorker = typeof env?.IMAGE_RESIZE_WORKER?.fetch === 'function';
  const hasResizeApiKey =
    typeof env?.RESIZE_API_KEY === 'string' && env.RESIZE_API_KEY.trim().length > 0;

  if ((hasResizePhpUrl || hasResizeWorker) && !hasResizeApiKey) {
    issues.push(
      'RESIZE_API_KEY: RESIZE_API_KEY is required when RESIZE_PHP_URL or IMAGE_RESIZE_WORKER is configured',
    );
  }

  if (hasResizePhpUrl && !hasResizeWorker) {
    warnings.push(
      'IMAGE_RESIZE_WORKER: not configured alongside RESIZE_PHP_URL (WebP resize requests will skip resizing and return original images)',
    );
  }

  return issues.length === 0
    ? { ok: true as const, warnings }
    : {
        ok: false as const,
        issues,
        warnings,
      };
}
