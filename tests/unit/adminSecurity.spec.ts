import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { AppEnvironment } from '../../src/types/env';
import { escapeHtml } from '../../src/utils/escape';
import repoApi from '../../src/routes/admin/api/repos';
import { NAVIGATION } from '../../src/routes/admin/scripts/navigation';
import { RENDER } from '../../src/routes/admin/scripts/render';
import { TOKEN_ACTIONS } from '../../src/routes/admin/scripts/actions/tokenActions';
import { UTILS } from '../../src/routes/admin/scripts/utils';
import { EVENTS } from '../../src/routes/admin/scripts/events';

describe('Admin UI XSS Remediation & Status Validation', () => {
  describe('escapeHtml encoding', () => {
    it('escapeHtml escapes &, ", \', <, >', () => {
      expect(escapeHtml(`sample"data-inert='1'<b>&</b>`)).toBe(
        'sample&quot;data-inert=&#39;1&#39;&lt;b&gt;&amp;&lt;/b&gt;'
      );
    });
  });

  describe('Admin client templates eliminate dynamic inline handlers and harden eHtml', () => {
    it('eHtml replaces &, ", \', <, > explicitly without div.innerHTML', () => {
      expect(UTILS).not.toContain('d.innerHTML');
      expect(UTILS).toContain(".replace(/&/g, '&amp;')");
      expect(UTILS).toContain(".replace(/\"/g, '&quot;')");
      expect(UTILS).toContain(".replace(/'/g, '&#39;')");
      expect(UTILS).toContain(".replace(/</g, '&lt;')");
      expect(UTILS).toContain(".replace(/>/g, '&gt;')");
    });

    it('contains zero dynamic onclick= or onchange= attributes across admin renderers', () => {
      for (const script of [NAVIGATION, RENDER, TOKEN_ACTIONS]) {
        expect(script).not.toMatch(/\bonclick=/i);
        expect(script).not.toMatch(/\bonchange=/i);
      }
    });

    it('escapes repo.status with eHtml and avoids JSON serialization in HTML attributes', () => {
      expect(NAVIGATION).toContain("eHtml(String(repo.status || 'active').toUpperCase())");
      expect(NAVIGATION).not.toContain('encodedRepoJson');
    });

    it('registers delegated listeners for all dynamic containers in events.ts', () => {
      for (const id of [
        'breadcrumbs',
        'file-tree-sidebar',
        'file-container',
        'repo-settings-list',
        'token-list',
      ]) {
        expect(EVENTS).toContain(`getElementById('${id}')`);
      }
    });
  });

  describe('Server-side status allowlist validation', () => {
    const createRepoApp = () => {
      const app = new Hono<AppEnvironment>();
      app.route('/repos', repoApi);
      return app;
    };

    const createMockDb = () => {
      const mockRepo = {
        id: 'repo1',
        owner: 'org',
        name: 'images',
        branch: 'main',
        status: 'active',
        created_at: '2026-01-01T00:00:00Z',
        used_bytes: 0,
        file_count: 0,
        capacity_limit_bytes: 1024,
        token_secret_name: 'GITHUB_TOKEN',
      };
      return {
        batch: async () => [
          { results: [mockRepo] },
          { results: [] },
          { results: [] },
        ],
        prepare: (sql: string) => ({
          all: async () => {
            if (sql.includes('FROM repos')) return { results: [mockRepo] };
            return { results: [] };
          },
          bind: () => ({
            first: async () => null,
            all: async () => ({ results: [] }),
            run: async () => ({ success: true }),
          }),
        }),
      };
    };

    it('PUT /admin/api/repos/:id rejects HTML/invalid status with HTTP 400', async () => {
      const app = createRepoApp();
      const db = createMockDb();
      const req = new Request('http://localhost/repos/repo1', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'active<b data-inert="1">marker</b>' }),
      });

      const res = await app.fetch(req, { DB: db } as any, { waitUntil: () => {} } as any);
      expect(res.status).toBe(400);
      const data: any = await res.json();
      expect(data.error).toContain('Invalid status');
    });

    it('PUT /admin/api/repos/:id accepts valid allowlisted statuses', async () => {
      const app = createRepoApp();
      const db = createMockDb();
      for (const status of ['active', 'readonly', 'draining', 'archived']) {
        const req = new Request('http://localhost/repos/repo1', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status }),
        });
        const res = await app.fetch(req, { DB: db } as any, { waitUntil: () => {} } as any);
        expect(res.status).toBe(200);
      }
    });
  });
});
