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
pnpm typecheck                                # TypeScript type checking
pnpm check:docs                               # Verify Markdown links resolve in GitHub
pnpm check:bundle                             # Wrangler production bundle dry-run against wrangler.ci.toml
pnpm test                                     # Run Vitest test suite (requires wrangler.toml; copy wrangler.ci.toml if absent)
```

### Companion Worker Verification

Each companion worker is a standalone pnpm package verified by the `verify-workers` matrix job in CI:

```bash
(cd workers/image-resize-worker && pnpm install --frozen-lockfile && pnpm typecheck)
(cd workers/resize-proxy && pnpm install --frozen-lockfile && pnpm typecheck)
```

## Git Hooks (Lefthook)

- `pnpm install` automatically installs Lefthook hooks locally via `prepare` (skipped when `CI=true` or `.git` is absent).
- **`pre-commit`** (parallel): runs `pnpm check:eol` and (when `*.md` files are staged) `pnpm check:docs`.
- **`pre-push`**: runs `pnpm typecheck`.
