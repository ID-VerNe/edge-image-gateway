# resize-proxy

Cloudflare Worker proxy that forwards image resize requests from `edge-image-gateway` to an upstream PHP resize backend (`php/resize.php`) behind a JS/AES challenge page.

It obtains and caches the upstream `__test` cookie via an optional `cookie-bridge` service (with an automatic fallback to a local Web Crypto AES-128-CBC challenge solver), coalesces concurrent cookie refreshes per Worker isolate, and retries once if the upstream returns a fresh challenge page.

## Endpoints

### `GET /health`

Unauthenticated readiness check. Validates that `RESIZE_PHP_BACKEND` and authentication (`RESIZE_API_KEY` or `ALLOW_UNAUTHENTICATED_DEV='true'|'1'`) are configured:
- Returns `200 OK` with `{ "ok": true, "status": "ok" }` when ready.
- Returns `503 Service Unavailable` with `{ "ok": false, "status": "misconfigured", "missing": [...] }` when required variables are missing.

### `POST /resize`

Proxies raw image bytes (request body) and resize query parameters to the upstream PHP resize endpoint derived from `RESIZE_PHP_BACKEND` (accepts either a full `.php` URL such as `https://example.com/resize/resize.php` or a base origin URL such as `https://example.com`, in which case `/resize/resize.php` is appended).

- **Authentication**: Requires the `X-Api-Key` header matching `RESIZE_API_KEY` (constant-time byte comparison).
  - Fails closed with HTTP `500` when `RESIZE_API_KEY` is unset, unless `ALLOW_UNAUTHENTICATED_DEV` is `'true'` or `'1'`.
  - Returns HTTP `401` on missing or mismatched `X-Api-Key`.
- **Forwarded query parameters**:
  - `w` / `width`
  - `h` / `height`
  - `q` / `quality`
  - `fit`
  - `g` / `gravity`
  - `dpr`
  - `enlarge`
  - `lossless=0` (forced on every upstream request)
- **Response headers**:
  - On `200`: `Content-Type: image/webp`, `Cache-Control: no-store`, and preserved `X-Resize-Source` / `X-Resize-Target` headers when returned by the upstream backend.
  - On errors (`4xx`/`5xx`): preserves upstream `X-Resize-Error` header when present.

All other routes/methods return `404 Not Found`.

## Architecture & Cookie Handling

1. **In-isolate cookie cache**: Caches the resolved `__test` cookie string in module memory (`cachedCookie`) with a monotonic generation counter (`cookieGeneration`).
2. **Singleflight refresh**: Concurrent requests that find an empty or invalidated cookie share a single in-flight `refreshCookie()` promise.
3. **Cookie resolution order**:
   - **Cookie bridge** (when `COOKIE_BRIDGE_URL` and `COOKIE_BRIDGE_KEY` are configured): sends `GET ${COOKIE_BRIDGE_URL}` (appending `?domain=${RESIZE_CHALLENGE_DOMAIN}` when `RESIZE_CHALLENGE_DOMAIN` is set) with `X-Bridge-Key: ${COOKIE_BRIDGE_KEY}` (timeout: `COOKIE_BRIDGE_TIMEOUT_MS`).
   - **Local AES-128-CBC solver fallback**: if the bridge is unconfigured or fails, fetches `https://${RESIZE_CHALLENGE_DOMAIN}/api/api.php` (falling back to the `RESIZE_PHP_BACKEND` origin when `RESIZE_CHALLENGE_DOMAIN` is unset; timeout: `CHALLENGE_TIMEOUT_MS`), extracts the hex `c` ciphertext from the challenge HTML, and decrypts the `__test` cookie via `node:crypto`.
4. **Challenge-retry guard**: If the upstream PHP endpoint returns HTTP `200` with non-WebP content containing a challenge page, the proxy invalidates `cachedCookie` only if `cookieGeneration` still matches the generation used for the request, refreshes once, and replays the `POST` body.

## Configuration

See `wrangler.ci.toml` for the base Worker configuration (`compatibility_date = "2025-09-27"`, `compatibility_flags = ["nodejs_compat"]`).

| Variable / Secret | Required | Default | Description |
| --- | --- | --- | --- |
| `RESIZE_API_KEY` | Yes (prod) | — | Shared API key validated via `X-Api-Key` and forwarded to the upstream PHP backend. |
| `ALLOW_UNAUTHENTICATED_DEV` | No | unset | Set to `'true'` or `'1'` to bypass `X-Api-Key` enforcement in local development. Never enable in production. |
| `RESIZE_PHP_BACKEND` | Yes | — | Base origin URL (e.g. `https://example.com`, auto-appends `/resize/resize.php`) or full `.php` endpoint URL (e.g. `https://example.com/resize/resize.php`). |
| `RESIZE_CHALLENGE_DOMAIN` | No | `RESIZE_PHP_BACKEND` origin | Optional domain used to solve or bridge the upstream challenge cookie (e.g. `example.com`). Appended as `?domain=` to `COOKIE_BRIDGE_URL` and targeted by the local solver when set. |
| `COOKIE_BRIDGE_URL` | No | unset | Optional HTTP endpoint that returns `{ "cookie": "...", "expires": ... }` for the challenge domain. |
| `COOKIE_BRIDGE_KEY` | No | unset | Shared secret sent in `X-Bridge-Key` when calling `COOKIE_BRIDGE_URL`. |
| `COOKIE_BRIDGE_TIMEOUT_MS` | No | `3000` | Timeout in milliseconds for `COOKIE_BRIDGE_URL` requests. |
| `CHALLENGE_TIMEOUT_MS` | No | `5000` | Timeout in milliseconds for local challenge HTML fetches. |
| `PHP_RESIZE_TIMEOUT_MS` | No | `15000` | Timeout in milliseconds for upstream `RESIZE_PHP_BACKEND` `POST` requests. |

## Development & Deployment

Run commands inside `workers/resize-proxy/` using `pnpm`:

```bash
# Local development server
pnpm dev

# Type-check TypeScript
pnpm typecheck

# Dry-run bundle check (matches CI)
pnpm check:bundle

# Deploy manually to Cloudflare Workers
pnpm deploy
```

In production, `.github/workflows/deploy.yml` automatically deploys `resize-proxy` right after `img-resize-worker` using `wrangler deploy --config wrangler.ci.toml --keep-vars` (preserving production secrets/vars and binding the `resize-proxy.yuuverne.site` custom domain), and verifies `GET https://resize-proxy.yuuverne.site/health` returns `200 ok` before deploying the root `img-proxy` gateway.
