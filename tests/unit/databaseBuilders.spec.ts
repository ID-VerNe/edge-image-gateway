import { describe, it, expect } from 'vitest';
import {
  buildDecrementRepoUsageStatement,
  buildDeletePathStatement,
  buildIncrementRepoUsageStatement,
  buildSetConfigStatement,
  buildUpsertPathStatement,
  buildUpsertRepoStatement,
  buildUpsertTaskStatement,
} from '../../src/services/database';

const createRecordingDb = () => {
  const prepared: { sql: string; args: unknown[] }[] = [];
  const db = {
    prepared,
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => {
        const entry = { sql, args };
        prepared.push(entry);
        return entry;
      },
    }),
  } as unknown as D1Database & { prepared: { sql: string; args: unknown[] }[] };
  return db;
};

describe('Composable D1 statement builders (src/services/database.ts)', () => {
  it('buildIncrementRepoUsageStatement prepares usage increment SQL with positive delta', () => {
    const db = createRecordingDb();
    const stmt = buildIncrementRepoUsageStatement(db, 'repo-a', 2048, 3) as any;

    expect(stmt.sql).toContain('UPDATE repos');
    expect(stmt.sql).toContain('used_bytes = used_bytes + ?');
    expect(stmt.sql).toContain('file_count = file_count + ?');
    expect(stmt.args).toEqual([2048, 3, 'repo-a']);
  });

  it('buildDecrementRepoUsageStatement clamps used_bytes and file_count at zero', () => {
    const db = createRecordingDb();
    const stmt = buildDecrementRepoUsageStatement(db, 'repo-a', 1024, 2) as any;

    expect(stmt.sql).toContain('MAX(0, used_bytes - ?)');
    expect(stmt.sql).toContain('MAX(0, file_count - ?)');
    expect(stmt.args).toEqual([1024, 2, 'repo-a']);
  });

  it('buildUpsertPathStatement emits 4-column upsert with hash when provided and 3-column upsert preserving hash when omitted', () => {
    const db = createRecordingDb();
    const withHash = buildUpsertPathStatement(db, 'a/b.png', 'repo-1', 512, {
      hash: 'sha256-abc',
    }) as any;
    expect(withHash.sql).toContain('INSERT INTO paths (path, repo_id, size_bytes, hash)');
    expect(withHash.sql).toContain('hash = excluded.hash');
    expect(withHash.args).toEqual(['a/b.png', 'repo-1', 512, 'sha256-abc']);

    const withoutHash = buildUpsertPathStatement(db, 'a/c.png', 'repo-1', 256) as any;
    expect(withoutHash.sql).toContain('INSERT INTO paths (path, repo_id, size_bytes)');
    expect(withoutHash.sql).not.toContain('hash');
    expect(withoutHash.args).toEqual(['a/c.png', 'repo-1', 256]);
  });

  it('buildDeletePathStatement prepares DELETE FROM paths WHERE path = ?', () => {
    const db = createRecordingDb();
    const stmt = buildDeletePathStatement(db, 'folder/old.jpg') as any;

    expect(stmt.sql).toBe('DELETE FROM paths WHERE path = ?');
    expect(stmt.args).toEqual(['folder/old.jpg']);
  });

  it('buildUpsertRepoStatement prepares full repo upsert with defaults', () => {
    const db = createRecordingDb();
    const stmt = buildUpsertRepoStatement(db, {
      id: 'repo-new',
      owner: 'org',
      name: 'images',
      branch: 'main',
      status: 'active',
      createdAt: '2026-01-01T00:00:00Z',
      sizeBytes: 100,
      fileCount: 2,
      capacityLimitBytes: 1024,
      tokenSecretName: 'GITHUB_TOKEN',
    }) as any;

    expect(stmt.sql).toContain('INSERT INTO repos');
    expect(stmt.sql).toContain('ON CONFLICT(id) DO UPDATE SET');
    expect(stmt.args).toEqual([
      'repo-new',
      'org',
      'images',
      'main',
      'active',
      1024,
      100,
      2,
      'GITHUB_TOKEN',
    ]);
  });

  it('buildSetConfigStatement prepares system_config upsert', () => {
    const db = createRecordingDb();
    const stmt = buildSetConfigStatement(db, 'route::current_write', 'repo-new') as any;

    expect(stmt.sql).toContain('INSERT INTO system_config');
    expect(stmt.args.slice(0, 2)).toEqual(['route::current_write', 'repo-new']);
  });

  it('buildUpsertTaskStatement prepares migration_tasks upsert with all progress columns', () => {
    const db = createRecordingDb();
    const stmt = buildUpsertTaskStatement(db, {
      id: 'job-1',
      sourcePath: 'a.png',
      targetPath: '',
      status: 'paused',
      fileSize: 0,
      sourceRepoId: 'src',
      targetRepoId: 'dst',
      totalFiles: 10,
      migratedFiles: 4,
      failedFiles: 1,
      error: '[]',
      startTime: 1000,
      lastUpdate: 2000,
    }) as any;

    expect(stmt.sql).toContain('INSERT INTO migration_tasks');
    expect(stmt.args[0]).toBe('job-1');
    expect(stmt.args[3]).toBe('paused');
    expect(stmt.args[7]).toBe(10);
    expect(stmt.args[8]).toBe(4);
    expect(stmt.args[9]).toBe(1);
  });
});
