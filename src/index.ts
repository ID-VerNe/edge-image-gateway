import { Hono } from 'hono';
import { AppEnvironment } from './types/env';
import { refererGuard } from './middleware/referer';
import { rateLimitGuard } from './middleware/rateLimit';
import { signatureGuard } from './middleware/signature';
import { handleImageRequest } from './routes/image';
import { handleImageCorsPreflight } from './utils/cors';
import adminApp from './routes/admin';
import { syncCapacity } from './services/cron';
import { logger } from './utils/logger';
import { alertThrottled } from './utils/notifications';

import { checkConfig } from './utils/configCheck';
import { normalizePath } from './utils/path';
import { isAdminRoutePath } from './utils/accessControl';

import { FAVICON_PNG_BASE64, FAVICON_ICO_BASE64 } from './utils/favicon';

// @lat: [[index]]
const app = new Hono<AppEnvironment>();

app.get('/healthz', async (c) => {
  const cfg = checkConfig(c.env);

  return c.json(
    {
      ok: cfg.ok,
      status: cfg.ok ? 'ok' : 'config_error',
      // 仅返回字段名级诊断信息（不含值），供管理员定位缺失配置
      ...(cfg.ok ? {} : { issues: cfg.issues }),
      ...(cfg.warnings.length > 0 ? { warnings: cfg.warnings } : {}),
      version: '1.0.0',
    },
    cfg.ok ? 200 : 503,
  );
});

app.use('/*', async (c, next) => {
  await next();
  c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  // 安全响应头按内容类型分流：
  // - 仅 /admin 的 HTML 需要放宽 script-src（内联脚本 + 内联事件处理器 + CF Insights 注入）
  // - 其余 HTML（门户首页）保持严格 CSP，防止未来注入点被 unsafe-inline 完全放行
  // - SVG 以 CSP 禁脚本（替代 Content-Disposition 下载，保留浏览器直接浏览能力）
  // - X-Frame-Options 仅对 HTML 设置，避免误伤 iframe/object 方式嵌入的图片消费场景
  const contentType = c.res.headers.get('content-type') || '';
  const isHtml = contentType.includes('text/html');
  const normalizedPath = normalizePath(c.req.path);
  const isAdminPage = isHtml && normalizedPath !== null && isAdminRoutePath(normalizedPath);

  if (isHtml) {
    c.header('X-Frame-Options', 'DENY');
  }
  if (isAdminPage) {
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com; base-uri 'self'; form-action 'self'",
    );
  } else if (contentType.includes('image/svg+xml')) {
    c.header(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
  } else {
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self'; base-uri 'self'",
    );
  }
});

app.get('/favicon.png', (c) => {
  const binary = atob(FAVICON_PNG_BASE64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  c.header('Content-Type', 'image/png');
  c.header('Cache-Control', 'public, max-age=86400');
  return c.body(bytes);
});

app.get('/favicon.ico', (c) => {
  const binary = atob(FAVICON_ICO_BASE64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  c.header('Content-Type', 'image/x-icon');
  c.header('Cache-Control', 'public, max-age=86400');
  return c.body(bytes);
});

app.use('/*', rateLimitGuard);
app.use('/*', refererGuard);
app.use('/*', signatureGuard);

app.onError((err, c) => {
  const errorId = crypto.randomUUID();
  const isDev = c.env.ENVIRONMENT === 'development';

  console.error(`[${errorId}]`, err.stack ?? err);
  logger.captureError(c, err, {
    path: c.req.path,
    method: c.req.method,
    errorId,
  });

  // Telegram 告警附带错误摘要（管理员私有频道，非对外泄露）；HTML 转义防止消息解析失败
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  c.executionCtx.waitUntil(
    alertThrottled(
      'global_500',
      `🔥 <b>Critical System Error (500)</b>\nPath: <code>${esc(c.req.path)}</code>\nMethod: <b>${c.req.method}</b>\nError ID: <code>${errorId}</code>\nError: <code>${esc(err.message || String(err))}</code>`,
      c.env,
      1,
    ),
  );

  // 生产环境保留 errorId 供报障关联日志，但不暴露 message/stack
  const body = isDev
    ? {
        error: 'Unhandled Exception',
        message: err.message,
        stack: err.stack,
        errorId,
      }
    : { error: 'Internal Server Error', errorId };

  return c.json(body, 500);
});

app.notFound((c) => {
  return c.json({ error: 'Not Found' }, 404);
});

app.use('/admin/api/*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  c.header('Pragma', 'no-cache');
  c.header('Expires', '0');
});
app.route('/admin', adminApp);

app.options('/*', handleImageCorsPreflight);
app.get('/*', handleImageRequest);

// @lat: [[index#Scheduled Tasks]]
export default {
  fetch: app.fetch,
  scheduled: async (_event: any, env: AppEnvironment['Bindings'], ctx: any) => {
    ctx.waitUntil(
      (async () => {
        try {
          const results = await syncCapacity(env, ctx);
          logger.info('cron_sync_capacity', { results });
        } catch (err: any) {
          logger.error('cron_sync_capacity_error', { message: err.message });
        }
      })(),
    );
  },
};
