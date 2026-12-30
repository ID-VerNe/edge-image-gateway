# Third-Party Notices

This Worker composes code from several open-source projects.

## pica (nodeca/pica) — MIT
Copyright (c) Vitaly Puzrin.
Extracted resize algorithm from `src/mm_resize/` and `src/mm_unsharp_mask/`:
  - src/resize/convolve.ts (extended with stride-aware cropped input)
  - src/resize/core.ts (extended with bounded strip-tiled scheduling)
  - src/resize/filter_gen.ts
  - src/resize/filter_info.ts
  - src/resize/index.ts (orchestrator, adapted)
  - src/resize/unsharp.ts

## convolve_simd.wasm — MIT (Edge Image Gateway Contributors)
Self-contained WebAssembly SIMD128 convolution module (`src/resize/convolve_simd.wasm`)
implementing the same fixed-point packed `Int16Array` separable convolution passes as
`src/resize/convolve.ts` for bounded strip-tiled execution inside Cloudflare Workers.
- Source & reproducible build script: `scripts/build-convolve-wasm.mjs` (zero external
  toolchain dependencies; requires only Node.js)
- Reproducible build command:
  ```bash
  cd workers/image-resize-worker && pnpm build:wasm
  ```

## @jsquash/jpeg — Apache-2.0
Copyright 2020 Google Inc.
Used for JPEG decode via mozjpeg WASM (codec/dec/mozjpeg_dec.wasm).
Mozilla JPEG Encoder Project (mozjpeg) — BSD-3-Clause.

## @jsquash/png — Apache-2.0
Copyright 2020 Google Inc.
Used for PNG decode via rust-png WASM (codec/pkg/squoosh_png_bg.wasm).
rust-png — MIT / Apache-2.0.

## @jsquash/webp — Apache-2.0
Copyright 2020 Google Inc.
Used for WebP decode and encode via libwebp WASM (codec/dec/webp_dec.wasm,
codec/enc/webp_enc_simd.wasm, codec/enc/webp_enc.wasm).
libwebp — BSD-3-Clause.

## glur (dirkarnez/glur) — MIT
Used as-is via npm (mono16 gaussian blur, unsharp mask dependency).
