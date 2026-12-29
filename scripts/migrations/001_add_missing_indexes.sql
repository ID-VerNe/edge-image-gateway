-- Migration 001: Add missing secondary indexes for hot-path D1 queries
-- Idempotent: safe to run multiple times on existing databases.

CREATE INDEX IF NOT EXISTS idx_paths_hash ON paths(hash);
CREATE INDEX IF NOT EXISTS idx_migration_tasks_status ON migration_tasks(status);
CREATE INDEX IF NOT EXISTS idx_path_providers_repo_id ON path_providers(repo_id);
