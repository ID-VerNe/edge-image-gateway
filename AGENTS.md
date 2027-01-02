# Agent Instructions

## Package Manager & Repository Rules

- **Package Manager**: Strictly use `pnpm` (`pnpm@10.27.0`). Never use `npm` or `yarn`.
- **Line Endings**: All tracked text files must use `LF` line endings (see `.gitattributes`).
- **Secrets**: Never commit secrets, API keys, or private tokens (`wrangler.toml` is gitignored; use `wrangler.ci.toml` for CI/local verification).

## Local CI Verification Commands

Run the full set of CI checks locally before committing or opening a pull request:

```bash
# Root package checks (matches .github/workflows/deploy.yml verify job)
pnpm install --frozen-lockfile                # Install root dependencies (auto-installs Lefthook hooks locally)
pnpm check:eol                                # Verify LF-only line endings & binary declarations in git index
pnpm lint                                     # Run Biome linter across root & companion workers
pnpm format                                   # Auto-format code with Biome (2-space indent, single quotes, semicolons, LF)
pnpm check                                    # Run Biome strict CI check (lint + format)
pnpm check:admin-assets                       # Verify src/routes/admin/assets.generated.ts is up to date (read-only)
pnpm typecheck                                # TypeScript type checking
pnpm check:docs                               # Verify Markdown links & doc-code contracts
pnpm check:docs-contracts                     # Verify docs against live source contracts
pnpm check:bundle                             # Wrangler production bundle dry-run against wrangler.ci.toml
pnpm test                                     # Run Vitest test suite (requires wrangler.toml; copy wrangler.ci.toml if absent)
pnpm test:migrations                          # Run D1 migration parity tests against scripts/schema.sql
pnpm test:php                                 # Run PHP resize tests (requires PHP 8.3+ with gd extension)
```

### Companion Worker Verification

Each companion worker is a standalone pnpm package verified by the `verify-workers` matrix job in CI and deployed in dependency order (`img-resize-worker` → `resize-proxy` + `/health` probe → D1 migrations → `img-proxy` + `RESIZE_API_KEY` secret sync → `/healthz` probe) by the `deploy` job on `master` (`image-resize-worker` PHP tests require PHP 8.3+ with the `gd` extension):

```bash
(cd workers/image-resize-worker && pnpm install --frozen-lockfile && pnpm check:wasm && pnpm typecheck && pnpm test:php && pnpm check:bundle)
(cd workers/resize-proxy && pnpm install --frozen-lockfile && pnpm typecheck && pnpm check:bundle)
```

## Git Hooks (Lefthook)

- `pnpm install` automatically installs Lefthook hooks locally via `prepare` (skipped when `CI=true` or `.git` is absent).
- **`pre-commit`** (parallel): runs Biome on staged files (`pnpm exec biome check --staged --no-errors-on-unmatched`), `pnpm check:eol`, and (when `**/*.md` files are staged) `pnpm check:docs`.
- **`pre-push`**: runs `pnpm typecheck`.
