# Claude Agent Instructions

## Project Overview

**Edge Image Gateway** is a high-performance, edge-native image gateway and hosting platform built on Cloudflare Workers and Hono. It features a pluggable multi-storage architecture, standalone dual-engine image resizing with resilient origin fallback, pure-JS metadata stripping, D1-first relational persistence, and fine-grained access control.

## Architecture

- **Multi-Repo Storage Routing**: Managed by [`repoRouter`](src/services/repoRouter.ts) (30s in-memory cache TTL per isolate).
  - [`GitHubService`](src/services/github.ts): Private/public GitHub repository storage via REST API.
- **Image Resizing & Processing**:
  - `IMAGE_RESIZE_WORKER` (Service Binding to `img-resize-worker`): Pure-JS/Photon resizing for standard images.
  - `RESIZE_PHP_URL`: External PHP backend proxy with `duplex: 'half'` streaming for large images (20–50MB) to bypass Workers 10ms CPU and 128MB RAM limits.
  - Resilient Origin Fallback: On failure, returns raw image with `X-Resize-Fallback: auth|backend|network`, 60s short TTL, without caching raw image to R2.
  - Throttled Telegram Alerts: [`alertThrottled`](src/utils/notifications.ts) using KV + memory deduplication across isolates (4-hour window).
- **Pure-JS Metadata Stripping**:
  - [`stripMetadata`](src/utils/imageProcessor.ts) strips JPEG APPn segments (APP1-APP15 EXIF/GPS) and PNG ancillary chunks (`tEXt`, `zTXt`, `iTXt`, `pHYs`, etc.) at zero cost.
- **Database (D1 Sole Primary)**:
  - Cloudflare D1 (SQLite) is the **only primary authoritative store** for all tables: `repos`, `providers`, `paths`, `path_providers`, `auth_tokens`, `audit_logs`, `system_config`, `migration_tasks`, `cache_variants`.
- **KV Usage (Strictly Restricted)**:
  - `ban::{ip}` for IP rate limit bans in [`rateLimitGuard`](src/middleware/rateLimit.ts).
  - `alert_sent::{key}` for cross-isolate notification throttling in [`alertThrottled`](src/utils/notifications.ts).
  - `github_rate::{repoId}` for GitHub API rate limit tracking.
  - **NEVER** write business metadata or file paths to KV.
- **Cache Hierarchy**:
  - L1: Cloudflare Workers Cache API (`caches.default`).
  - L2: Cloudflare R2 object storage (`CACHE_BUCKET`).
  - L3: Browser HTTP cache (`max-age=604800, immutable`).
  - L4: In-memory isolate cache (30s TTL for providers and config).

## Package Manager & Deployment Rules

- **Package Manager**: Strictly use `pnpm` (e.g. `pnpm install`, `pnpm test`, `pnpm typecheck`). Never use npm or yarn.
- **Production Deployment**:
  ```bash
  pnpm exec wrangler deploy --env production
  ```
  *(or `pnpm deploy` which executes `wrangler deploy --env production`)*.
- **DO NOT** run `wrangler deploy` without `--env production` unless targeting preview.
- **NEVER** commit secrets, API keys, or private tokens to git.

## Key Principles

### 1. D1-Only Data Persistence
- All metadata, paths, providers, tokens, and audit logs MUST be persisted in Cloudflare D1 via [`dbService`](src/services/database.ts).
- KV is NOT a data mirror and is strictly limited to ephemeral rate limits and alert timestamps.

### 2. Repository Routing & File Operations
- All read and write operations resolve target repositories through [`repoRouter`](src/services/repoRouter.ts) and interact with GitHub via [`GitHubService`](src/services/github.ts).
- Resolving files for reading uses `resolveForRead(path, env)`.
- Resolving files for writing uses `resolveForWrite(env, requiredBytes)`.

### 3. Graceful Fallback for Image Processing
- If resizing fails (auth, backend, network), never 500 or drop connection.
- Refetch raw origin, attach `X-Resize-Fallback` header, set short 60s cache (`max-age=60`), and trigger [`alertThrottled`](src/utils/notifications.ts).

### 4. Token Path Prefix Security
- When an API Token defines `pathPrefix`, uploads are automatically scoped and prefixed to that path to prevent unauthorized directory writes.

## Project Structure

```
src/
├── providers/             # Pluggable Storage Providers
│   ├── types.ts           # StorageProvider and ProviderResolver interfaces
│   ├── registry.ts        # ProviderRegistry with 30s cache TTL
│   ├── github/            # GitHubProvider implementation
│   ├── googledrive/       # GoogleDriveProvider implementation (OAuth2)
│   └── memory/            # MemoryProvider implementation
├── routes/
│   ├── image.ts           # Image serving, resizing, fallback, caching
│   └── admin/             # SPA Dashboard and REST APIs
│       └── api/           # Files, Repos, Providers, Stats, Upload, Audit
├── services/
│   ├── database.ts        # D1 SQL operations (authoritative store)
│   ├── github.ts          # GitHub REST API client
│   ├── repoRouter.ts      # Multi-repo compatibility router
│   ├── cron.ts            # Cron jobs for capacity sync & health
│   └── repoMigration.ts   # Cross-provider migration engine
├── middleware/
│   ├── rateLimit.ts       # Token bucket rate limiting & KV bans
│   ├── referer.ts         # Referer anti-hotlinking
│   ├── signature.ts       # HMAC-SHA256 URL signatures & emergency lockdown
│   └── adminAuth.ts       # Bearer Token & Cloudflare Access authentication
└── utils/
    ├── imageProcessor.ts  # Pure-JS JPEG APPn / PNG chunk metadata stripping
    ├── notifications.ts   # Telegram alerts with KV throttling (alertThrottled)
    ├── configCheck.ts     # Zod runtime config validation
    ├── cache.ts           # Edge cache variant manager
    └── r2Cache.ts         # R2 variant caching layer (L2)
```

## Common Development Commands

```bash
pnpm install                                  # Install dependencies (auto-installs Lefthook Git hooks locally)
pnpm dev                                      # Local development server
pnpm check:eol                                # Verify LF-only line endings & binary declarations in git index
pnpm lint                                     # Run Biome linter across root & companion workers
pnpm format                                   # Auto-format code with Biome (LF, 2-space indent, single quotes, semicolons)
pnpm check                                    # Run Biome strict CI check (lint + format)
pnpm typecheck                                # TypeScript type checking
pnpm check:docs                               # Verify Markdown links resolve in GitHub
pnpm check:bundle                             # Wrangler production bundle dry-run (wrangler.ci.toml)
pnpm test                                     # Run Vitest test suite
pnpm exec wrangler deploy --env production    # Deploy to production
```

### Companion Worker Verification

```bash
(cd workers/image-resize-worker && pnpm install --frozen-lockfile && pnpm typecheck)
(cd workers/resize-proxy && pnpm install --frozen-lockfile && pnpm typecheck)
```
