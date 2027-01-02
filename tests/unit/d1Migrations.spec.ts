import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import schemaSql from '../../scripts/schema.sql?raw';

const migrationModules = (
  import.meta as ImportMeta & {
    glob: (
      pattern: string,
      options: { query: string; import: string; eager: boolean },
    ) => Record<string, string>;
  }
).glob('../../scripts/migrations/*.sql', {
  query: '?raw',
  import: 'default',
  eager: true,
});

// Baseline schema prior to 001_add_missing_indexes.sql and 002_add_migration_task_progress.sql.
const BASELINE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS repos (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    branch TEXT NOT NULL DEFAULT 'main',
    status TEXT NOT NULL DEFAULT 'active',
    capacity_limit_bytes INTEGER NOT NULL,
    used_bytes INTEGER NOT NULL DEFAULT 0,
    file_count INTEGER NOT NULL DEFAULT 0,
    token_secret_name TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS paths (
    path TEXT PRIMARY KEY,
    repo_id TEXT NOT NULL,
    size_bytes INTEGER,
    hash TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (repo_id) REFERENCES repos(id)
);
CREATE INDEX IF NOT EXISTS idx_paths_repo_id ON paths(repo_id);

CREATE TABLE IF NOT EXISTS auth_tokens (
    token TEXT PRIMARY KEY,
    name TEXT,
    permissions TEXT,
    path_prefix TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME,
    last_used_at DATETIME
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts DATETIME NOT NULL,
    action TEXT NOT NULL,
    user_email TEXT NOT NULL,
    ip TEXT NOT NULL,
    details TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_audit_logs_ts ON audit_logs(ts);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action);

CREATE TABLE IF NOT EXISTS migration_tasks (
    id TEXT PRIMARY KEY,
    source_path TEXT NOT NULL,
    target_path TEXT NOT NULL,
    status TEXT NOT NULL,
    file_size INTEGER,
    source_repo_id TEXT,
    target_repo_id TEXT,
    error TEXT,
    start_time DATETIME NOT NULL,
    last_update DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS system_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS cache_variants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL,
    variant_url TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(path, variant_url)
);
CREATE INDEX IF NOT EXISTS idx_cache_variants_path ON cache_variants(path);

CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    config TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    capacity_limit_bytes INTEGER NOT NULL DEFAULT 5368709120,
    used_bytes INTEGER NOT NULL DEFAULT 0,
    file_count INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS path_providers (
    path TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL,
    repo_id TEXT,
    size_bytes INTEGER,
    hash TEXT,
    external_id TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (provider_id) REFERENCES providers(id)
);
CREATE INDEX IF NOT EXISTS idx_path_providers_provider_id ON path_providers(provider_id);
`;

interface ColumnSnapshot {
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

interface IndexSnapshot {
  table: string;
  unique: number;
  columns: string[];
}

interface SchemaSnapshot {
  tables: Record<string, Record<string, ColumnSnapshot>>;
  indexes: Record<string, IndexSnapshot>;
}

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

const runSqlFile = async (db: D1Database, sql: string): Promise<void> => {
  for (const stmt of splitSqlStatements(sql)) {
    await db.prepare(stmt).run();
  }
};

const resetDatabase = async (db: D1Database): Promise<void> => {
  await db.prepare('PRAGMA foreign_keys = OFF').run();
  const { results } = await db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
    )
    .all();
  for (const row of results as Array<{ name: string }>) {
    await db.prepare(`DROP TABLE IF EXISTS "${row.name}"`).run();
  }
  await db.prepare('PRAGMA foreign_keys = ON').run();
};

const inspectSchema = async (db: D1Database): Promise<SchemaSnapshot> => {
  const tables: Record<string, Record<string, ColumnSnapshot>> = {};
  const indexes: Record<string, IndexSnapshot> = {};

  const { results: tableRows } = await db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    )
    .all();

  for (const { name: tableName } of tableRows as Array<{ name: string }>) {
    const { results: colRows } = await db.prepare(`PRAGMA table_info("${tableName}")`).all();
    const cols: Record<string, ColumnSnapshot> = {};
    for (const col of colRows as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>) {
      cols[col.name] = {
        type: col.type,
        notnull: col.notnull,
        dflt_value: col.dflt_value,
        pk: col.pk,
      };
    }
    tables[tableName] = cols;

    const { results: idxListRows } = await db.prepare(`PRAGMA index_list("${tableName}")`).all();
    for (const idx of idxListRows as Array<{ name: string; unique: number }>) {
      if (idx.name.startsWith('sqlite_')) continue;
      const { results: idxInfoRows } = await db.prepare(`PRAGMA index_info("${idx.name}")`).all();
      const orderedCols = (idxInfoRows as Array<{ seqno: number; name: string }>)
        .sort((a, b) => a.seqno - b.seqno)
        .map((c) => c.name);
      indexes[idx.name] = {
        table: tableName,
        unique: idx.unique,
        columns: orderedCols,
      };
    }
  }

  return { tables, indexes };
};

const getOrderedMigrations = (): Array<{ name: string; sql: string }> =>
  Object.entries(migrationModules)
    .map(([filePath, sql]) => ({
      name: filePath.split('/').pop() || filePath,
      sql,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

describe('D1 Migrations Parity', () => {
  const db = (env as unknown as { DB: D1Database }).DB;

  it('discovers all SQL migrations in lexicographical order', () => {
    const migrations = getOrderedMigrations();
    expect(migrations.length).toBeGreaterThanOrEqual(2);
    expect(migrations.map((m) => m.name)).toContain('001_add_missing_indexes.sql');
    expect(migrations.map((m) => m.name)).toContain('002_add_migration_task_progress.sql');

    const names = migrations.map((m) => m.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });

  it('applying all migrations on baseline schema achieves table, column, and index parity with scripts/schema.sql', async () => {
    // 1. Capture expected schema from fresh scripts/schema.sql
    await resetDatabase(db);
    await runSqlFile(db, schemaSql);
    const expectedSchema = await inspectSchema(db);

    // 2. Apply baseline schema and execute every migration in lexicographical order
    await resetDatabase(db);
    await runSqlFile(db, BASELINE_SCHEMA_SQL);
    const migrations = getOrderedMigrations();
    for (const migration of migrations) {
      await runSqlFile(db, migration.sql);
    }
    const migratedSchema = await inspectSchema(db);

    // 3. Assert exact parity for tables, column definitions, and indexes
    expect(Object.keys(migratedSchema.tables).sort()).toEqual(
      Object.keys(expectedSchema.tables).sort(),
    );
    expect(migratedSchema.tables).toEqual(expectedSchema.tables);
    expect(migratedSchema.indexes).toEqual(expectedSchema.indexes);

    // 4. Verify migration_tasks progress columns accept writes matching runtime expectations
    await expect(
      db
        .prepare(
          `INSERT INTO migration_tasks (id, source_path, target_path, status, total_files, migrated_files, failed_files, start_time, last_update)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          'task-1',
          'a/b.png',
          'c/d.png',
          'running',
          10,
          4,
          1,
          '2027-01-01T00:00:00Z',
          '2027-01-01T00:00:01Z',
        )
        .run(),
    ).resolves.toBeDefined();
  });
});
