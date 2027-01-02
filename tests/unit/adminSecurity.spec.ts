import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { AppEnvironment } from '../../src/types/env';
import { escapeHtml } from '../../src/utils/escape';
import repoApi from '../../src/routes/admin/api/repos';
import { githubService } from '../../src/services/github';
import { invalidateRepoCache } from '../../src/services/repoRouter';
import { NAVIGATION } from '../../src/routes/admin/scripts/navigation';
import { RENDER } from '../../src/routes/admin/scripts/render';
import { TOKEN_ACTIONS } from '../../src/routes/admin/scripts/actions/tokenActions';
import { UTILS } from '../../src/routes/admin/scripts/utils';
import { EVENTS } from '../../src/routes/admin/scripts/events';

describe('Admin UI XSS Remediation & Status Validation', () => {
  describe('escapeHtml encoding', () => {
    it('escapeHtml escapes &, ", \', <, >', () => {
      expect(escapeHtml(`sample"data-inert='1'<b>&</b>`)).toBe(
        'sample&quot;data-inert=&#39;1&#39;&lt;b&gt;&amp;&lt;/b&gt;',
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
        batch: async () => [{ results: [mockRepo] }, { results: [] }, { results: [] }],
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

  describe('Repository metadata validation, transactional rename, status-safe sync, and pre-validated creation', () => {
    beforeEach(() => {
      vi.restoreAllMocks();
      invalidateRepoCache();
    });

    const createRepoApp = () => {
      const app = new Hono<AppEnvironment>();
      app.route('/repos', repoApi);
      return app;
    };

    const createRichMockDb = (repos: any[], config: Record<string, string> = {}) => {
      const batchCalls: any[][] = [];
      const runCalls: { sql: string; args: any[] }[] = [];

      const db: any = {
        batchCalls,
        runCalls,
        batch: async (stmts: any[]) => {
          batchCalls.push(stmts);
          // Handle loadRegistry's initial 3-statement batch read:
          // [0] SELECT * FROM repos
          // [1] SELECT value FROM system_config WHERE key = 'route::read_rules'
          // [2] SELECT value FROM system_config WHERE key = 'route::current_write'
          if (stmts.length === 3 && stmts[0]?.sql?.includes('FROM repos')) {
            return [
              { results: repos },
              {
                results:
                  config['route::read_rules'] !== undefined
                    ? [{ value: config['route::read_rules'] }]
                    : [],
              },
              {
                results:
                  config['route::current_write'] !== undefined
                    ? [{ value: config['route::current_write'] }]
                    : [],
              },
            ];
          }
          return stmts.map(() => ({ success: true, results: [] }));
        },
        prepare: (sql: string) => ({
          sql,
          all: async () => {
            if (sql.includes('FROM repos')) return { results: repos };
            if (sql.includes('FROM system_config')) {
              return {
                results: Object.entries(config).map(([key, value]) => ({
                  key,
                  value,
                })),
              };
            }
            return { results: [] };
          },
          bind: (...args: any[]) => ({
            sql,
            args,
            first: async () => {
              if (sql.includes('FROM system_config WHERE key = ?')) {
                const val = config[args[0]];
                return val !== undefined ? { value: val } : null;
              }
              return null;
            },
            all: async () => {
              if (sql.includes('FROM repos')) return { results: repos };
              return { results: [] };
            },
            run: async () => {
              runCalls.push({ sql, args });
              return { success: true };
            },
          }),
        }),
      };

      return db;
    };

    it('POST /repos rejects invalid id, reserved id fallback, invalid owner/name/branch, and non-allowlisted tokenSecretName with HTTP 400', async () => {
      const app = createRepoApp();
      const db = createRichMockDb([]);
      const fileExistsSpy = vi.spyOn(githubService, 'fileExists');
      const createRepoSpy = vi.spyOn(githubService, 'createRepository');

      const invalidPayloads = [
        { id: 'fallback', owner: 'org', name: 'images', branch: 'main' },
        { id: '../bad', owner: 'org', name: 'images', branch: 'main' },
        { id: 'valid-id', owner: 'bad/owner', name: 'images', branch: 'main' },
        { id: 'valid-id', owner: 'org', name: '..', branch: 'main' },
        { id: 'valid-id', owner: 'org', name: 'images', branch: 'main..bad' },
        {
          id: 'valid-id',
          owner: 'org',
          name: 'images',
          branch: 'main',
          tokenSecretName: 'SIGN_SECRET',
        },
      ];

      for (const payload of invalidPayloads) {
        const res = await app.fetch(
          new Request('http://localhost/repos', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          }),
          { DB: db, GITHUB_TOKEN: 'ghp_ok' } as any,
          { waitUntil: () => {} } as any,
        );
        expect(res.status).toBe(400);
      }
      expect(fileExistsSpy).not.toHaveBeenCalled();
      expect(createRepoSpy).not.toHaveBeenCalled();
    });

    it('POST /repos rejects duplicate id or duplicate owner/name BEFORE calling GitHub', async () => {
      const app = createRepoApp();
      const db = createRichMockDb([
        {
          id: 'existing-repo',
          owner: 'MyOrg',
          name: 'Images',
          branch: 'main',
          status: 'active',
          created_at: '2026-01-01T00:00:00Z',
          used_bytes: 0,
          file_count: 0,
          capacity_limit_bytes: 1024,
          token_secret_name: 'GITHUB_TOKEN',
        },
      ]);
      const fileExistsSpy = vi.spyOn(githubService, 'fileExists');
      const createRepoSpy = vi.spyOn(githubService, 'createRepository');

      // Duplicate ID
      const dupIdRes = await app.fetch(
        new Request('http://localhost/repos', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'existing-repo',
            owner: 'other',
            name: 'other',
            branch: 'main',
          }),
        }),
        { DB: db, GITHUB_TOKEN: 'ghp_ok' } as any,
        { waitUntil: () => {} } as any,
      );
      expect(dupIdRes.status).toBe(400);

      // Duplicate owner/name (case-insensitive)
      const dupOwnerNameRes = await app.fetch(
        new Request('http://localhost/repos', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'brand-new-id',
            owner: 'myorg',
            name: 'images',
            branch: 'main',
          }),
        }),
        { DB: db, GITHUB_TOKEN: 'ghp_ok' } as any,
        { waitUntil: () => {} } as any,
      );
      expect(dupOwnerNameRes.status).toBe(400);
      expect(fileExistsSpy).not.toHaveBeenCalled();
      expect(createRepoSpy).not.toHaveBeenCalled();
    });

    it('PUT /repos/:id executes atomic transactional rename in a single D1 batch updating all dependent tables and route configs', async () => {
      const app = createRepoApp();
      const db = createRichMockDb(
        [
          {
            id: 'old-repo',
            owner: 'org',
            name: 'images',
            branch: 'main',
            status: 'active',
            created_at: '2026-01-01T00:00:00Z',
            used_bytes: 500,
            file_count: 5,
            capacity_limit_bytes: 1024,
            token_secret_name: 'GITHUB_TOKEN',
          },
        ],
        {
          'route::current_write': 'old-repo',
          'route::read_rules': JSON.stringify([
            { prefix: 'photos/', repo: 'old-repo' },
            { prefix: 'other/', repo: 'another-repo' },
          ]),
        },
      );

      const res = await app.fetch(
        new Request('http://localhost/repos/old-repo', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ newId: 'new-repo' }),
        }),
        { DB: db } as any,
        { waitUntil: () => {} } as any,
      );

      expect(res.status).toBe(200);
      const renameBatch = db.batchCalls.find((stmts: any[]) =>
        stmts.some((s: any) => s.sql?.includes('DELETE FROM repos WHERE id = ?')),
      );
      expect(renameBatch).toBeDefined();

      const sqls: string[] = renameBatch!.map((s: any) => s.sql as string);
      // Verify FK-safe execution order: INSERT new -> UPDATE children & configs -> DELETE old
      expect(sqls[0]).toContain('INSERT INTO repos');
      expect(sqls[1]).toContain('UPDATE paths SET repo_id = ? WHERE repo_id = ?');
      expect(sqls[2]).toContain('UPDATE path_providers SET repo_id = ? WHERE repo_id = ?');
      expect(sqls[3]).toContain(
        'UPDATE migration_tasks SET source_repo_id = ? WHERE source_repo_id = ?',
      );
      expect(sqls[4]).toContain(
        'UPDATE migration_tasks SET target_repo_id = ? WHERE target_repo_id = ?',
      );
      expect(sqls.some((s: string) => s.includes('INSERT INTO system_config'))).toBe(true);
      expect(sqls[sqls.length - 1]).toContain('DELETE FROM repos WHERE id = ?');

      const configStmts = renameBatch!.filter((s: any) =>
        s.sql?.includes('INSERT INTO system_config'),
      );
      expect(
        configStmts.some(
          (s: any) => s.args[0] === 'route::current_write' && s.args[1] === 'new-repo',
        ),
      ).toBe(true);
      const readRuleStmt = configStmts.find((s: any) => s.args[0] === 'route::read_rules');
      expect(readRuleStmt).toBeDefined();
      expect(JSON.parse(readRuleStmt.args[1])).toEqual([
        { prefix: 'photos/', repo: 'new-repo' },
        { prefix: 'other/', repo: 'another-repo' },
      ]);
    });

    it('PUT /repos/:id rejects reserved newId fallback and duplicate owner/name', async () => {
      const app = createRepoApp();
      const db = createRichMockDb([
        {
          id: 'repo-1',
          owner: 'org',
          name: 'one',
          branch: 'main',
          status: 'active',
          created_at: '2026-01-01T00:00:00Z',
          used_bytes: 0,
          file_count: 0,
          capacity_limit_bytes: 1024,
          token_secret_name: 'GITHUB_TOKEN',
        },
        {
          id: 'repo-2',
          owner: 'org',
          name: 'two',
          branch: 'main',
          status: 'active',
          created_at: '2026-01-01T00:00:00Z',
          used_bytes: 0,
          file_count: 0,
          capacity_limit_bytes: 1024,
          token_secret_name: 'GITHUB_TOKEN',
        },
      ]);

      const reservedRes = await app.fetch(
        new Request('http://localhost/repos/repo-1', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ newId: 'fallback' }),
        }),
        { DB: db } as any,
        { waitUntil: () => {} } as any,
      );
      expect(reservedRes.status).toBe(400);

      const dupOwnerNameRes = await app.fetch(
        new Request('http://localhost/repos/repo-1', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ owner: 'ORG', name: 'TWO' }),
        }),
        { DB: db } as any,
        { waitUntil: () => {} } as any,
      );
      expect(dupOwnerNameRes.status).toBe(400);
    });

    it('POST /repos/:id/sync preserves existing status (e.g. draining) instead of resetting to active', async () => {
      const app = createRepoApp();
      const db = createRichMockDb([
        {
          id: 'draining-repo',
          owner: 'org',
          name: 'old-images',
          branch: 'main',
          status: 'draining',
          created_at: '2026-01-01T00:00:00Z',
          used_bytes: 0,
          file_count: 0,
          capacity_limit_bytes: 1024,
          token_secret_name: 'GITHUB_TOKEN',
        },
      ]);

      vi.spyOn(githubService, 'getTree').mockResolvedValue({
        truncated: false,
        tree: [
          { type: 'blob', path: 'a.png', sha: 's1', size: 120 },
          { type: 'blob', path: 'b.png', sha: 's2', size: 80 },
        ],
      });

      const res = await app.fetch(
        new Request('http://localhost/repos/draining-repo/sync', {
          method: 'POST',
        }),
        { DB: db, GITHUB_TOKEN: 'ghp_ok' } as any,
        { waitUntil: () => {} } as any,
      );

      expect(res.status).toBe(200);
      const data: any = await res.json();
      expect(data.sizeBytes).toBe(200);
      expect(data.fileCount).toBe(2);

      // Verify upsertRepo preserved status = 'draining' instead of resetting to 'active'
      const upsertRepoCalls = db.runCalls.filter((c: any) => c.sql.includes('INSERT INTO repos'));
      expect(upsertRepoCalls).toHaveLength(1);
      expect(upsertRepoCalls[0].args[0]).toBe('draining-repo');
      expect(upsertRepoCalls[0].args[4]).toBe('draining');
      expect(upsertRepoCalls[0].args[6]).toBe(200);
      expect(upsertRepoCalls[0].args[7]).toBe(2);
    });
  });
});
