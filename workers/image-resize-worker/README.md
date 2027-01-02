# image-resize-worker

Internal Cloudflare Worker that resizes JPEG/PNG/WebP → WebP using **WASM decoders**
(`mozjpeg`, `rust-png`, `libwebp`) + strip-tiled **WASM SIMD128** resize (`convolve_simd.wasm`,
with pure-JS `pica` fallback) + **WASM WebP encoder** (`libwebp`, SIMD with non-SIMD fallback).
Fits within the 128MB workerd memory limit even for 24MP (6000×4000) JPEG/PNG images.

Invoked by `edge-image-gateway` via service binding (`IMAGE_RESIZE_WORKER`) so the main Worker
does not depend on the paid Cloudflare Image Resizing feature.

## Pipeline

```
pre-decode bounds & param check
  → (animated WebP passthrough unless page=0; static non-animated WebP no-op passthrough)
  → decode (WASM)
  → zero-copy stride-aware crop + resize (strip-tiled WASM SIMD128 + pure-JS fallback)
  → release decoded source → deferred JPEG EXIF auto-orient (Orientation 1–8) → single-buffer in-place unsharp
  → encode (WASM WebP)
```

| stage | library | license |
|-------|---------|---------|
| JPEG decode | `@jsquash/jpeg` (mozjpeg WASM) | Apache-2.0 / BSD-3 |
| PNG decode | `@jsquash/png` (rust-png WASM) | Apache-2.0 / MIT |
| WebP decode / encode | `@jsquash/webp` (libwebp WASM) | Apache-2.0 / BSD-3 |
| Resize | strip-tiled `convolve_simd.wasm` + pure-JS `pica` fallback | MIT |
| Unsharp mask | self-contained single-buffer in-place IIR Gaussian blur | MIT |

## Develop & Deploy

```bash
pnpm install
pnpm build:wasm         # rebuild src/resize/convolve_simd.wasm (deterministic, Node-only)
pnpm check:wasm         # verify committed convolve_simd.wasm matches build-convolve-wasm.mjs
pnpm typecheck          # tsc --noEmit
pnpm check:bundle       # wrangler deploy --config wrangler.ci.toml --dry-run
pnpm test:php           # php test/resize_php_test.php (requires PHP 8.3+ with gd)
pnpm dev                # wrangler dev (local)
pnpm deploy             # wrangler deploy (manual)
```

In production, `.github/workflows/deploy.yml` automatically deploys `img-resize-worker` first
(using `wrangler deploy --config wrangler.ci.toml --keep-vars` so existing Worker secrets and vars
stay intact), before deploying `resize-proxy` and the root `img-proxy` gateway.

## Authentication

All routes except `GET /health` require the `X-Api-Key` header matching the `RESIZE_API_KEY`
secret (compared in constant time):

- If `RESIZE_API_KEY` is unset, requests **fail closed with HTTP `500`** unless
  `ALLOW_UNAUTHENTICATED_DEV` is `'true'` or `'1'`.
- Missing or mismatched `X-Api-Key` returns HTTP `401`.

## API

### `POST /resize`

Two body shapes supported:

**Binary body** (preferred via service binding):
```
POST /resize?w=300&h=200&fit=cover&g=ce&dpr=1&q=80&filter=lanczos3&lossless=0
X-Api-Key: <RESIZE_API_KEY>
Content-Type: application/octet-stream
<raw JPEG / PNG / WebP bytes>
→ 200 image/webp
```

**JSON body** (fallback):
```json
{ "image": "<base64>", "format": "jpeg", "width": 300, "height": 200, "quality": 80,
  "fit": "cover", "gravity": "ce", "dpr": 1, "enlarge": false,
  "filter": "lanczos3", "lossless": false,
  "unsharpAmount": 0, "unsharpRadius": 0.6, "unsharpThreshold": 0 }
```

Params (at least one of `w`/`width`, `h`/`height`, `q`/`quality`, or `lossless` is required;
quality-only re-encoding without `w`/`h` is supported):

| name | values | default |
|------|--------|---------|
| `width` / `w` | px | — |
| `height` / `h` | px | — |
| `quality` / `q` | 1-100 (lossy only) | `80` |
| `fit` | `cover` \| `contain` \| `inside` \| `fill` | `cover` |
| `gravity` / `g` | `ce` \| `no` \| `so` \| `ea` \| `we` \| `noea` \| `nowe` \| `soea` \| `sowe` (for `fit=cover`) | `ce` |
| `dpr` | number `> 0` (scales target dimensions) | `1` |
| `enlarge` | `1`/`true` to allow upscaling beyond source dimensions | `false` |
| `filter` | `box` \| `hamming` \| `lanczos2` \| `lanczos3` \| `mks2013` | `lanczos3` |
| `lossless` | `1`/`true` for VP8L lossless WebP | `false` |
| `unsharpAmount` | 0-100 (0 disables). Silently skipped for targets >8MP. | `0` |
| `unsharpRadius` | px, 0.5-2.0 | `0.6` |
| `unsharpThreshold` | 0-255 | `0` |
| `page` / `frame` | `page=0` (or alias `frame=1`) opts into extracting static frame 1 from animated WebP; otherwise animated WebP passes through with `X-Resize-Skipped: animated-webp` | — |
| `format` (JSON only) | `jpeg` \| `png` \| `webp` (optional input format hint) | auto-detect |

Response headers on `200`:
- `Content-Type: image/webp`
- `Cache-Control: no-store`
- `X-Resize-Filter`: filter used (omitted on animated WebP passthrough)
- `X-Resize-Skipped`: `animated-webp` (present only when an animated WebP passed through without `page=0`)
- `X-Resize-Source`: `<srcW>x<srcH>`
- `X-Resize-Target`: `<dstW>x<dstH>`
- `X-Unsharp-Skipped: 1` (present only when `unsharpAmount > 0` was skipped on >8MP targets)

Status codes: `200` WebP · `401` unauthorized · `413` input too large · `415` unsupported format ·
`422` bad params / decode fail · `500` server misconfigured (`RESIZE_API_KEY` unset) / encode fail.

### `GET /health` → `200 ok`

Unauthenticated health check.

## Limits (Free plan safe)

- **Max input (JPEG / PNG): 24MP** (e.g. 6000×4000) — RGBA decode buffer ~96MB, fits within
  the 128MB Worker memory limit with room for resize intermediates.
- **Max input (WebP): 8MP** — tighter bound to stay within the 128MB limit when decoding WebP.
- **Max dimension: 8000px** on any edge.
- **Unsharp mask:** applied only when the target image is ≤8MP. For larger
  targets (e.g. 4000×3000 → 3000×3000 ≈ 9MP) unsharp is silently skipped (`X-Unsharp-Skipped: 1`)
  to avoid the extra 16-bit Gaussian blur buffer pushing us over the 128MB wall.
- **CPU:** large downscale via Lanczos3 is O(srcW·destW + srcH·destH); the
  free-tier 10ms CPU wall may be hit for 24MP → small thumbnail. Measure before
  relying on it.

## PHP Backend (`php/resize.php`)

This directory also includes an alternative PHP GD resize endpoint (`php/resize.php`) used behind
`workers/resize-proxy`. It validates `X-Api-Key` against `RESIZE_API_KEY` (reading from the
process environment with a `.env` file fallback in the script directory) and is verified via
`pnpm test:php` (requires PHP 8.3+ with the `gd` extension).

## Source provenance

Extracted pica code preserves original fixed-point arithmetic and
`|0`-coerced hot loops verbatim — see `NOTICE.md` for the full list and
upstream commit. The two-stage tiling + WASM dispatch from pica was
intentionally dropped to keep the code self-contained.