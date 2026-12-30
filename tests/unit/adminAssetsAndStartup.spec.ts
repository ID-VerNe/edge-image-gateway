import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import app from '../../src/index';
import adminApp from '../../src/routes/admin';
import {
  ADMIN_CSS_CONTENT,
  ADMIN_CSS_FILENAME,
  ADMIN_CSS_HASH,
  ADMIN_JS_CONTENT,
  ADMIN_JS_FILENAME,
  ADMIN_JS_HASH,
} from '../../src/routes/admin/assets.generated';
import { NAVIGATION } from '../../src/routes/admin/scripts/navigation';
import { REPO_ACTIONS } from '../../src/routes/admin/scripts/actions/repoActions';
import { UTILS } from '../../src/routes/admin/scripts/utils';
import { generateHMAC } from '../../src/utils/hmac';

const createAuthEnvAndCookie = async () => {
  const env = {
    ENVIRONMENT: 'production',
    ADMIN_EMAILS: 'admin@example.test',
    SIGN_SECRET: 'inert-test-secret-at-least-16-chars',
    GITHUB_USER: 'secret-owner-check',
    GITHUB_REPO: 'secret-repo-check',
    APP_TITLE: 'Edge Image Gateway',
  } as any;
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const sig = await generateHMAC(`session:admin@example.test|${exp}`, env.SIGN_SECRET);
  const cookie = `admin_session=admin@example.test.${exp}.${sig}`;
  return { env, cookie };
};

describe('Admin SPA Startup Parallelization & Client-Derived Stats', () => {
  it('runs applyRouteFromHash and loadRepos concurrently in init() without calling loadStats()', () => {
    expect(NAVIGATION).toContain('function renderStatsFromRepos(repoList)');
    expect(NAVIGATION).toContain(
      'await Promise.all([applyRouteFromHash({ initial: true }), loadRepos()]);',
    );
    expect(NAVIGATION).not.toContain('await loadStats();');
    expect(REPO_ACTIONS).not.toContain('loadStats()');
  });

  it('derives stats from /admin/api/repos on startup with zero /admin/api/stats requests and handles errors', async () => {
    const requestedUrls: string[] = [];
    const elements: Record<string, any> = {
      'stat-repos': { textContent: '-' },
      'stat-files': { textContent: '-' },
      'stat-size': { textContent: '-' },
      'repo-settings-list': { innerHTML: '', contains: () => false },
      'file-container': { innerHTML: '', className: '', contains: () => false },
      'file-tree-sidebar': { innerHTML: '', contains: () => false },
      breadcrumbs: { innerHTML: '', contains: () => false },
      'main-files': { hidden: false },
      'main-repos': { hidden: true },
      'nav-settings': { classList: { add: () => {}, remove: () => {} }, setAttribute: () => {} },
    };

    const mockDocument = {
      activeElement: null,
      getElementById: (id: string) => elements[id] || null,
      querySelectorAll: () => [],
      querySelector: () => null,
    };

    const mockWindow = {
      location: { hash: '', origin: 'https://img.example.test' },
      addEventListener: () => {},
    };

    const createRunner = (fetchImpl: (url: string) => Promise<any>, initialHash = '') => {
      mockWindow.location.hash = initialHash;
      requestedUrls.length = 0;
      const fn = new Function(
        'document',
        'window',
        'apiFetch',
        'renderFileList',
        'announceStatus',
        'renderErrorState',
        `
          let currentPath = '';
          let repos = [];
          let selectedFiles = new Set();
          ${UTILS.split('// Shared client API fetch')[0]}
          ${NAVIGATION}
          return { init, loadRepos, renderStatsFromRepos, switchView };
        `,
      );
      return fn(
        mockDocument,
        mockWindow,
        (url: string) => {
          requestedUrls.push(url);
          return fetchImpl(url);
        },
        () => {},
        () => {},
        () => {},
      );
    };

    // 1. Default Files view startup: /admin/api/files and /admin/api/repos run concurrently, zero /admin/api/stats
    let resolveFiles!: (v: any) => void;
    let resolveRepos!: (v: any) => void;
    const filesPromise = new Promise((r) => {
      resolveFiles = r;
    });
    const reposPromise = new Promise((r) => {
      resolveRepos = r;
    });

    const runner = createRunner(async (url) => {
      if (url.startsWith('/admin/api/files')) return filesPromise;
      if (url === '/admin/api/repos') return reposPromise;
      throw new Error('Unexpected fetch: ' + url);
    }, '');

    const initPromise = runner.init();
    // Both requests must have been dispatched before either resolves
    expect(requestedUrls).toContain('/admin/api/files?prefix=');
    expect(requestedUrls).toContain('/admin/api/repos');
    expect(requestedUrls).not.toContain('/admin/api/stats');

    resolveFiles({ files: [] });
    resolveRepos({
      currentWriteId: 'r1',
      repos: [
        {
          id: 'r1',
          owner: 'o',
          name: 'n1',
          branch: 'main',
          status: 'active',
          sizeBytes: 1024,
          fileCount: 3,
          capacityLimitBytes: 10000,
        },
        {
          id: 'r2',
          owner: 'o',
          name: 'n2',
          branch: 'main',
          status: 'active',
          sizeBytes: 2048,
          fileCount: 7,
          capacityLimitBytes: 10000,
        },
      ],
    });
    await initPromise;

    expect(elements['stat-repos'].textContent).toBe(2);
    expect(elements['stat-files'].textContent).toBe(10);
    expect(elements['stat-size'].textContent).toBe('3 KB');

    // 2. Empty repos list updates stats to zeros
    await runner.loadRepos({ repos: [], currentWriteId: null });
    expect(elements['stat-repos'].textContent).toBe(0);
    expect(elements['stat-files'].textContent).toBe(0);
    expect(elements['stat-size'].textContent).toBe('0 Bytes');

    // 3. Direct #view=repos startup fetches /admin/api/repos once and /admin/api/stats zero times
    const reposHashRunner = createRunner(async (url) => {
      if (url === '/admin/api/repos') {
        return {
          currentWriteId: 'r1',
          repos: [
            {
              id: 'r1',
              owner: 'o',
              name: 'n1',
              branch: 'main',
              status: 'active',
              sizeBytes: 512,
              fileCount: 1,
              capacityLimitBytes: 10000,
            },
          ],
        };
      }
      throw new Error('Unexpected fetch: ' + url);
    }, '#view=repos');
    await reposHashRunner.init();
    expect(requestedUrls).toEqual(['/admin/api/repos']);
    expect(elements['stat-repos'].textContent).toBe(1);
    expect(elements['stat-files'].textContent).toBe(1);
    expect(elements['stat-size'].textContent).toBe('512 Bytes');

    // 4. Failed loadRepos() sets stat counters to 'Err'
    const errRunner = createRunner(async () => {
      throw new Error('Network down');
    });
    await errRunner.loadRepos();
    expect(elements['stat-repos'].textContent).toBe('Err');
    expect(elements['stat-files'].textContent).toBe('Err');
    expect(elements['stat-size'].textContent).toBe('Err');
  });
});

describe('Hashed Admin Assets, Immutable Caching & Slim HTML', () => {
  it('serves hashed CSS and JS with immutable Cache-Control, nosniff, and zero secrets/user data', async () => {
    expect(ADMIN_CSS_FILENAME).toBe(`app.${ADMIN_CSS_HASH}.css`);
    expect(ADMIN_JS_FILENAME).toBe(`app.${ADMIN_JS_HASH}.js`);
    expect(ADMIN_CSS_HASH).toMatch(/^[0-9a-f]{12}$/);
    expect(ADMIN_JS_HASH).toMatch(/^[0-9a-f]{12}$/);

    const { env } = await createAuthEnvAndCookie();

    // Unauthenticated asset requests succeed (public immutable static assets)
    const cssCtx = createExecutionContext();
    const cssRes = await app.fetch(
      new Request(`https://localhost/admin/assets/${ADMIN_CSS_FILENAME}`),
      env,
      cssCtx,
    );
    await waitOnExecutionContext(cssCtx);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get('Content-Type')).toBe('text/css; charset=utf-8');
    expect(cssRes.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(cssRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const cssBody = await cssRes.text();
    expect(cssBody).toBe(ADMIN_CSS_CONTENT);
    expect(cssBody).not.toContain('admin@example.test');
    expect(cssBody).not.toContain('secret-owner-check');

    const jsCtx = createExecutionContext();
    const jsRes = await app.fetch(
      new Request(`https://localhost/admin/assets/${ADMIN_JS_FILENAME}`),
      env,
      jsCtx,
    );
    await waitOnExecutionContext(jsCtx);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('Content-Type')).toBe('application/javascript; charset=utf-8');
    expect(jsRes.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(jsRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const jsBody = await jsRes.text();
    expect(jsBody).toBe(ADMIN_JS_CONTENT);
    expect(jsBody).not.toContain('admin@example.test');
    expect(jsBody).not.toContain('inert-test-secret');
    expect(jsBody).not.toContain('secret-owner-check');
    // Verify minified JS includes items 1, 3, and 4
    expect(jsBody).toContain('renderStatsFromRepos');
    expect(jsBody).toContain('gateway_upload_optimize');
    expect(jsBody).toContain('buildResizedImageUrl');
  });

  it('returns HTTP 404 for unknown or stale asset filenames', async () => {
    const { env } = await createAuthEnvAndCookie();
    const res = await adminApp.fetch(new Request('https://localhost/assets/app.invalid.js'), env, {
      waitUntil: () => {},
    } as any);
    expect(res.status).toBe(404);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('keeps adminAuthGuard blocking unauthenticated GET /admin and /admin/api/* with HTTP 401', async () => {
    const { env } = await createAuthEnvAndCookie();

    const htmlRes = await adminApp.fetch(new Request('https://localhost/'), env, {
      waitUntil: () => {},
    } as any);
    expect(htmlRes.status).toBe(401);

    const apiRes = await adminApp.fetch(new Request('https://localhost/api/repos'), env, {
      waitUntil: () => {},
    } as any);
    expect(apiRes.status).toBe(401);
  });

  it('renders slim HTML (<35KB), non-blocking Google Fonts, proper script order, and ETag/304 on GET /admin', async () => {
    const { env, cookie } = await createAuthEnvAndCookie();

    const ctx1 = createExecutionContext();
    const res1 = await app.fetch(
      new Request('https://localhost/admin', { headers: { Cookie: cookie } }),
      env,
      ctx1,
    );
    await waitOnExecutionContext(ctx1);

    expect(res1.status).toBe(200);
    expect(res1.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(res1.headers.get('Vary')).toBe('Cookie');
    const etag = res1.headers.get('ETag');
    expect(etag).toBeTruthy();

    const html = await res1.text();
    const rawBytes = new TextEncoder().encode(html).length;
    expect(rawBytes).toBeLessThan(35000);

    // Links hashed CSS and JS
    expect(html).toContain(`<link rel="stylesheet" href="/admin/assets/${ADMIN_CSS_FILENAME}">`);
    expect(html).toContain(`<script src="/admin/assets/${ADMIN_JS_FILENAME}"></script>`);

    // Non-blocking Google Fonts (no synchronous rel="stylesheet" outside <noscript>)
    const headMatch = html.match(/<head>([\s\S]*?)<\/head>/i);
    expect(headMatch).toBeTruthy();
    const headWithoutNoscript = headMatch![1].replace(/<noscript>[\s\S]*?<\/noscript>/gi, '');
    expect(headWithoutNoscript).not.toMatch(
      /<link[^>]*fonts\.googleapis\.com[^>]*rel="stylesheet"/i,
    );
    expect(headWithoutNoscript).not.toMatch(
      /<link[^>]*rel="stylesheet"[^>]*fonts\.googleapis\.com/i,
    );
    expect(headMatch![1]).toContain('rel="preload" as="style"');

    // Script execution order: DOM markup -> inline DEFAULT_GITHUB_* globals -> external hashed script
    const mainIdx = html.indexOf('</main>');
    const globalsIdx = html.indexOf('window.DEFAULT_GITHUB_USER=');
    const scriptIdx = html.indexOf(`<script src="/admin/assets/${ADMIN_JS_FILENAME}"></script>`);
    expect(mainIdx).toBeGreaterThan(-1);
    expect(globalsIdx).toBeGreaterThan(mainIdx);
    expect(scriptIdx).toBeGreaterThan(globalsIdx);

    // Matching If-None-Match returns HTTP 304 with empty body
    const ctx2 = createExecutionContext();
    const res304 = await app.fetch(
      new Request('https://localhost/admin', {
        headers: { Cookie: cookie, 'If-None-Match': etag! },
      }),
      env,
      ctx2,
    );
    await waitOnExecutionContext(ctx2);
    expect(res304.status).toBe(304);
    expect(await res304.text()).toBe('');
    expect(res304.headers.get('ETag')).toBe(etag);
    expect(res304.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(res304.headers.get('Vary')).toBe('Cookie');
  });
});
