-- Migration 002: Add cumulative progress counters to migration_tasks
-- Additive migration for existing D1 databases (apply once before deploying updated worker code).

ALTER TABLE migration_tasks ADD COLUMN total_files INTEGER NOT NULL DEFAULT 0;
ALTER TABLE migration_tasks ADD COLUMN migrated_files INTEGER NOT NULL DEFAULT 0;
ALTER TABLE migration_tasks ADD COLUMN failed_files INTEGER NOT NULL DEFAULT 0;
