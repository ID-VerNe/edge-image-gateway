import { env } from 'cloudflare:test';
import { describe, it, expect, beforeAll } from 'vitest';
import schemaSql from '../../scripts/schema.sql?raw';
import migrationSql from '../../scripts/migrations/001_add_missing_indexes.sql?raw';

const splitSqlStatements = (sql: string): string[] => {
  const withoutComments = sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n');
  return withoutComments
    .split(';')
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt.length > 0);
};

const runSqlFile = async (db: D1Database, sql: string) => {
  const statements = splitSqlStatements(sql);
  for (const stmt of statements) {
    await db.prepare(stmt).run();
  }
};

const getQueryPlanDetails = async (
  db: D1Database,
  sql: string,
  params: unknown[] = [],
): Promise<string> => {
  const prepared = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  const bound = params.length > 0 ? prepared.bind(...params) : prepared;
  const { results } = await bound.all();
  return (results as Array<{ detail?: string }>).map((row) => row.detail || '').join('\n');
};

describe('D1 secondary indexes (EXPLAIN QUERY PLAN)', () => {
  const db = (env as unknown as { DB: D1Database }).DB;

  beforeAll(async () => {
    await runSqlFile(db, schemaSql);
  });

  it('paths WHERE hash = ? (SELECT) uses idx_paths_hash via SEARCH', async () => {
    const plan = await getQueryPlanDetails(
      db,
      'SELECT path, repo_id as repoId FROM paths WHERE hash = ?',
      ['abc123'],
    );
    expect(plan).toContain('SEARCH');
    expect(plan).toContain('idx_paths_hash');
    expect(plan).not.toContain('SCAN');
  });

  it('paths WHERE hash = ? (DELETE) uses idx_paths_hash via SEARCH', async () => {
    const plan = await getQueryPlanDetails(db, 'DELETE FROM paths WHERE hash = ?', ['abc123']);
    expect(plan).toContain('SEARCH');
    expect(plan).toContain('idx_paths_hash');
    expect(plan).not.toContain('SCAN');
  });

  it("migration_tasks WHERE status = 'paused' uses idx_migration_tasks_status via SEARCH", async () => {
    const plan = await getQueryPlanDetails(
      db,
      "SELECT * FROM migration_tasks WHERE status = 'paused'",
    );
    expect(plan).toContain('SEARCH');
    expect(plan).toContain('idx_migration_tasks_status');
    expect(plan).not.toContain('SCAN');
  });

  it('path_providers WHERE repo_id = ? (DELETE) uses idx_path_providers_repo_id via SEARCH', async () => {
    const plan = await getQueryPlanDetails(db, 'DELETE FROM path_providers WHERE repo_id = ?', [
      'repo-1',
    ]);
    expect(plan).toContain('SEARCH');
    expect(plan).toContain('idx_path_providers_repo_id');
    expect(plan).not.toContain('SCAN');
  });

  it('auth_tokens WHERE token_hash = ? (DELETE) uses idx_auth_tokens_token_hash via SEARCH', async () => {
    const plan = await getQueryPlanDetails(db, 'DELETE FROM auth_tokens WHERE token_hash = ?', [
      'a'.repeat(64),
    ]);
    expect(plan).toContain('SEARCH');
    expect(plan).toContain('idx_auth_tokens_token_hash');
    expect(plan).not.toContain('SCAN');
  });

  it('001_add_missing_indexes.sql is idempotent when re-executed on an indexed schema', async () => {
    await expect(runSqlFile(db, migrationSql)).resolves.toBeUndefined();
    await expect(runSqlFile(db, migrationSql)).resolves.toBeUndefined();
  });
});
