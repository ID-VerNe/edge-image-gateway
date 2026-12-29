import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { AppEnvironment } from '../../src/types/env';
import { escapeHtml, encodeJsAttr, encodeJsAttrJson } from '../../src/utils/escape';
import repoApi from '../../src/routes/admin/api/repos';
import providersApi from '../../src/routes/admin/api/providers';
import { NAVIGATION } from '../../src/routes/admin/scripts/navigation';
import { RENDER } from '../../src/routes/admin/scripts/render';
import { PROVIDER_ACTIONS } from '../../src/routes/admin/scripts/actions/providerActions';
import { TOKEN_ACTIONS } from '../../src/routes/admin/scripts/actions/tokenActions';
import { UTILS } from '../../src/routes/admin/scripts/utils';
import { EVENTS } from '../../src/routes/admin/scripts/events';

describe('Admin UI XSS Remediation & Status Validation', () => {
  describe('encodeJsAttr & encodeJsAttrJson RFC 3986 encoding', () => {
    it('percent-encodes single quotes and RFC 3986 special characters', () => {
      const marker = "dir'marker(!*~)";
      const encoded = encodeJsAttr(marker);
      expect(encoded).not.toContain("'");
      expect(encoded).not.toContain('(');
      expect(encoded).not.toContain(')');
      expect(encoded).not.toContain('!');
      expect(encoded).not.toContain('*');
      expect(encoded).not.toContain('~');
      expect(encoded).toContain('%27');
      expect(decodeURIComponent(encoded)).toBe(marker);
    });

    it('encodeJsAttrJson percent-encodes single quotes in JSON payloads', () => {
      const payload = { id: "repo'marker", name: "a'b(c)!" };
      const encoded = encodeJsAttrJson(payload);
      expect(encoded).not.toContain("'");
      expect(encoded).toContain('%27');
      expect(JSON.parse(decodeURIComponent(encoded))).toEqual(payload);
    });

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
      for (const script of [NAVIGATION, RENDER, PROVIDER_ACTIONS, TOKEN_ACTIONS]) {
        expect(script).not.toMatch(/\bonclick=/i);
        expect(script).not.toMatch(/\bonchange=/i);
      }
    });

    it('escapes repo.status and provider.status with eHtml and avoids JSON serialization in HTML attributes', () => {
      expect(NAVIGATION).toContain("eHtml(String(repo.status || 'active').toUpperCase())");
      expect(PROVIDER_ACTIONS).toContain("eHtml(String(p.status || 'active').toUpperCase())");
      expect(NAVIGATION).not.toContain('encodedRepoJson');
      expect(PROVIDER_ACTIONS).not.toContain('encodeURIComponent(JSON.stringify(p))');
    });

    it('registers delegated listeners for all dynamic containers in events.ts', () => {
      for (const id of [
        'breadcrumbs',
        'file-tree-sidebar',
        'file-container',
        'repo-settings-list',
        'provider-list',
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

    const createProviderApp = () => {
      const app = new Hono<AppEnvironment>();
      app.route('/providers', providersApi);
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
        size_bytes: 0,
        file_count: 0,
        capacity_limit_bytes: 1024,
        token_secret_name: 'GITHUB_TOKEN',
      };
      const mockProvider = {
        id: 'prov1',
        type: 'github',
        name: 'GitHub Main',
        status: 'active',
        capacity_limit_bytes: 1024,
        used_bytes: 0,
        file_count: 0,
        settings: '{}',
      };
      return {
        prepare: (sql: string) => ({
          all: async () => {
            if (sql.includes('FROM repos')) return { results: [mockRepo] };
            if (sql.includes('FROM providers')) return { results: [mockProvider] };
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

    it('POST /admin/api/providers rejects invalid status with HTTP 400', async () => {
      const app = createProviderApp();
      const db = createMockDb();
      const req = new Request('http://localhost/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-new',
          type: 'github',
          name: 'Test',
          status: 'active<b data-inert="1">marker</b>',
        }),
      });

      const res = await app.fetch(req, { DB: db } as any, { waitUntil: () => {} } as any);
      expect(res.status).toBe(400);
      const data: any = await res.json();
      expect(data.error).toContain('Invalid status');
    });

    it('PUT /admin/api/providers/:id rejects invalid status with HTTP 400', async () => {
      const app = createProviderApp();
      const db = createMockDb();
      const req = new Request('http://localhost/providers/prov1', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'bogus-status' }),
      });

      const res = await app.fetch(req, { DB: db } as any, { waitUntil: () => {} } as any);
      expect(res.status).toBe(400);
      const data: any = await res.json();
      expect(data.error).toContain('Invalid status');
    });

    it('PUT /admin/api/providers/:id accepts valid allowlisted statuses', async () => {
      const app = createProviderApp();
      const db = createMockDb();
      for (const status of ['active', 'readonly', 'full', 'draining', 'inactive', 'archived']) {
        const req = new Request('http://localhost/providers/prov1', {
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
