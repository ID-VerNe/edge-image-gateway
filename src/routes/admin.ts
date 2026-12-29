import { Hono } from 'hono';
import { AppEnvironment } from '../types/env';
import { adminAuthGuard } from '../middleware/adminAuth';

// Import UI Components
import { CSS } from './admin/styles';
import { PARTIALS } from './admin/partials';
import { SCRIPTS } from './admin/scripts';

import { escapeHtml } from '../utils/escape';

// Import Sub-Routers
import repoApi from './admin/api/repos';
import fileApi from './admin/api/files';
import uploadApi from './admin/api/upload';
import statsApi from './admin/api/stats';
import auditApi from './admin/api/audit';
import backfillApi from './admin/api/backfill';
import providersApi from './admin/api/providers';

const adminApp = new Hono<AppEnvironment>();

// Apply auth middleware to all admin routes
adminApp.use('/*', adminAuthGuard);

// Force no-cache for all API routes
adminApp.use('/api/*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  c.header('Pragma', 'no-cache');
  c.header('Expires', '0');
});

// Mount API Sub-Routers
adminApp.route('/api/repos', repoApi);
adminApp.route('/api/files', fileApi);
adminApp.route('/api/upload', uploadApi);
adminApp.route('/api/stats', statsApi);
adminApp.route('/api/audit', auditApi);
adminApp.route('/api/backfill', backfillApi);
adminApp.route('/api/providers', providersApi);

// Cache Purge
adminApp.post('/api/cache/purge', async (c) => {
  const zoneId = c.env.CF_ZONE_ID;
  const apiToken = c.env.CF_API_TOKEN;

  if (!zoneId || !apiToken) {
    const message = 'CF_ZONE_ID or CF_API_TOKEN not configured. Please set them as secrets.';
    return c.json({ 
      success: false, 
      error: message,
      message
    }, 400);
  }

  try {
    const cfRes = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/purge_cache`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ purge_everything: true })
    });

    if (!cfRes.ok) {
      const message = 'Cloudflare API error';
      return c.json({ success: false, error: message, message }, 500);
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
const jsonForScript = (v: unknown): string =>
  JSON.stringify(v ?? '').replace(/</g, '\\u003c');

adminApp.get('/', (c) => {
  const user = c.get('user') as any;
  const userEmail = user?.email || 'Admin';
  const appTitle = c.env.APP_TITLE || 'Edge Image Gateway';

  return c.html(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="utf-8">
      <title>${escapeHtml(appTitle)} - Admin</title>
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <link rel="icon" type="image/png" href="/favicon.png">
      <link rel="shortcut icon" href="/favicon.ico">
      <link rel="preconnect" href="https://fonts.googleapis.com">
      <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
      <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
      <style>${CSS}</style>
    </head>
    <body>
      ${PARTIALS.header(userEmail, appTitle)}

      <div class="app-container">
        <div id="sidebar-backdrop" class="sidebar-backdrop" hidden></div>
        ${PARTIALS.sidebar(appTitle)}
        <main id="admin-main" tabindex="-1">
          ${PARTIALS.mainFiles}
          ${PARTIALS.mainRepos}
          ${PARTIALS.mainProviders}
          ${PARTIALS.mainTokens}
          ${PARTIALS.mainAudit}
        </main>
      </div>

      ${PARTIALS.modals}

      <script>
        window.DEFAULT_GITHUB_USER = ${jsonForScript(c.env.GITHUB_USER)};
        window.DEFAULT_GITHUB_REPO = ${jsonForScript(c.env.GITHUB_REPO)};
        ${SCRIPTS}
      </script>
    </body>
    </html>
  `);
});

export default adminApp;
