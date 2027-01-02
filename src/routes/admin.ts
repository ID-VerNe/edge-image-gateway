import { Hono } from 'hono';
import { AppEnvironment } from '../types/env';
import { adminAuthGuard } from '../middleware/adminAuth';
import { adminCsrfGuard } from '../middleware/adminCsrf';

// Import UI Components
import { PARTIALS } from './admin/partials';
import {
  ADMIN_CSS_FILENAME,
  ADMIN_JS_FILENAME,
  ADMIN_STATIC_ASSETS,
} from './admin/assets.generated';

import { escapeHtml } from '../utils/escape';
import { sha256 } from '../utils/hash';
import { logger } from '../utils/logger';

// Import Sub-Routers
import repoApi from './admin/api/repos';
import fileApi from './admin/api/files';
import uploadApi from './admin/api/upload';
import statsApi from './admin/api/stats';
import auditApi from './admin/api/audit';

const adminApp = new Hono<AppEnvironment>();

// Public immutable static assets (CSS/JS only; zero user data, secrets, or env values)
adminApp.get('/assets/:filename', (c) => {
  const filename = c.req.param('filename');
  const asset = Object.prototype.hasOwnProperty.call(ADMIN_STATIC_ASSETS, filename)
    ? ADMIN_STATIC_ASSETS[filename]
    : undefined;
  if (!asset) {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Cache-Control', 'no-store');
    return c.text('Not Found', 404);
  }
  c.header('Content-Type', asset.contentType);
  c.header('Cache-Control', 'public, max-age=31536000, immutable');
  c.header('X-Content-Type-Options', 'nosniff');
  return c.body(asset.content, 200);
});

// Apply auth middleware to all protected admin routes (HTML shell + /api/*)
adminApp.use('/*', adminAuthGuard);

// Force no-cache for all API routes except successful private preview responses
adminApp.use('/api/*', async (c, next) => {
  await next();
  const isPreview =
    c.req.path === '/admin/api/files/preview' || c.req.path === '/api/files/preview';
  if (
    isPreview &&
    c.res.status === 200 &&
    c.res.headers.get('Cache-Control')?.startsWith('private,')
  ) {
    return;
  }
  c.header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  c.header('Pragma', 'no-cache');
  c.header('Expires', '0');
});

// Enforce CSRF protection on cookie-authenticated Admin API mutations
adminApp.use('/api/*', adminCsrfGuard);

// Mount API Sub-Routers
adminApp.route('/api/repos', repoApi);
adminApp.route('/api/files', fileApi);
adminApp.route('/api/upload', uploadApi);
adminApp.route('/api/stats', statsApi);
adminApp.route('/api/audit', auditApi);

// Cache Purge
adminApp.post('/api/cache/purge', async (c) => {
  const zoneId = c.env.CF_ZONE_ID;
  const apiToken = c.env.CF_API_TOKEN;

  if (!zoneId || !apiToken) {
    const message = 'CF_ZONE_ID or CF_API_TOKEN not configured. Please set them as secrets.';
    return c.json(
      {
        success: false,
        error: message,
        message,
      },
      400,
    );
  }

  try {
    const cfRes = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/purge_cache`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ purge_everything: true }),
    });

    if (!cfRes.ok) {
      const message = 'Cloudflare API error';
      return c.json({ success: false, error: message, message }, 500);
    }

    try {
      c.executionCtx.waitUntil(logger.recordAudit(c, 'PURGE_CACHE', { scope: 'global' }));
    } catch {
      void logger.recordAudit(c, 'PURGE_CACHE', { scope: 'global' });
    }

    return c.json({ success: true, message: 'Global cache purge successful' });
  } catch (err: any) {
    const message = 'Cache purge failed';
    return c.json({ success: false, error: message, message }, 500);
  }
});

// --- Admin UI Entry Point ---

// JSON 值内联进 <script> 时转义 < 为 \u003c，
// 防止值中包含 </script> 提前闭合标签导致页面破坏/XSS
const jsonForScript = (v: unknown): string => JSON.stringify(v ?? '').replace(/</g, '\\u003c');

const matchesIfNoneMatch = (ifNoneMatch: string | undefined, etag: string): boolean => {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === '*') return true;
  const normalizedTarget = etag.replace(/^W\//, '');
  return trimmed.split(',').some((candidate) => {
    const token = candidate.trim().replace(/^W\//, '');
    return token === normalizedTarget;
  });
};

adminApp.get('/', async (c) => {
  const user = c.get('user') as any;
  const userEmail = user?.email || 'Admin';
  const appTitle = c.env.APP_TITLE || 'Edge Image Gateway';

  const rawHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(appTitle)} - Admin</title>
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="icon" type="image/png" href="/favicon.png">
<link rel="shortcut icon" href="/favicon.ico">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="preload" as="style" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" onload="this.onload=null;this.rel='stylesheet'">
<noscript><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap"></noscript>
<link rel="stylesheet" href="/admin/assets/${ADMIN_CSS_FILENAME}">
</head>
<body>
${PARTIALS.header(userEmail, appTitle)}
<div class="app-container">
${PARTIALS.sidebar(appTitle)}
<main id="admin-main" tabindex="-1">
${PARTIALS.sessionExpiredBanner}
${PARTIALS.mainFiles}
${PARTIALS.mainRepos}
${PARTIALS.mainTokens}
${PARTIALS.mainAudit}
</main>
</div>
${PARTIALS.modals}
<script>window.DEFAULT_GITHUB_USER=${jsonForScript(c.env.GITHUB_USER)};window.DEFAULT_GITHUB_REPO=${jsonForScript(c.env.GITHUB_REPO)};</script>
<script src="/admin/assets/${ADMIN_JS_FILENAME}"></script>
</body>
</html>`;

  const html = rawHtml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\r?\n[ \t]+/g, '\n')
    .replace(/>[ \t]*\n+[ \t]*(?=<)/g, '>')
    .replace(/>\n/g, '>')
    .replace(/\n(?=<)/g, '')
    .replace(/ xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
    .trim();
  const digest = await sha256(new TextEncoder().encode(html).buffer as ArrayBuffer);
  const etag = `"${digest.slice(0, 16)}"`;

  c.header('Cache-Control', 'private, no-cache');
  c.header('Vary', 'Cookie');
  c.header('ETag', etag);

  if (matchesIfNoneMatch(c.req.header('If-None-Match'), etag)) {
    return c.body(null, 304);
  }

  return c.html(html);
});

export default adminApp;
