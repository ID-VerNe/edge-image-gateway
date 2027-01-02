-- Migration 003: Add uniquely indexed token_hash column to auth_tokens
-- Additive migration for existing D1 databases (apply once before deploying updated worker code).

ALTER TABLE auth_tokens ADD COLUMN token_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_tokens_token_hash ON auth_tokens(token_hash);
