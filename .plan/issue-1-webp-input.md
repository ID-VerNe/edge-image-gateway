# Issue #1 — WebP 输入静默降级：修复方案

## 决策记录

- 2026-11-29：WebP 输入上限 **8MP 已确认接受**。超出时回原图 + `max-age=86400` + `X-Resize-Fallback: unsupported`（见第五节内存实测）。
- 2026-11-29：文档失真（`format` 参数、`fit=scale-down/crop/pad`）拆为独立 issue #2，本文档只保留"实施后需同步的文档点"。

## 结论（先看这里）

真实生产链路是 **网关 → resize-proxy Worker → 第三方 PHP(GD)**，`RESIZE_PHP_URL` 一旦配置就完全绕过
`img-resize-worker`。所以线上 `X-Resize-Fallback: backend` 的直接原因是 **PHP 侧 415**，
而 issue 里定位的 worker 缺 WebP 解码是**同一缺陷的第二层**（worker 直连同样失败，且返回的是 500 而不是 415）。

修复 = 两处，缺一不可：

| # | 位置 | 改动 | 必要性 |
|---|------|------|--------|
| 1 | `workers/image-resize-worker` | 加 libwebp WASM 解码 + 头解析预检 + 修掉未捕获的 415 | WebP 真正能缩 |
| 2 | `src/routes/image.ts`（网关） | WebP 强制走 service binding；413/415 视为「不支持」→ 原图 + 长缓存 | 否则改动 1 在生产不生效 |

只做 1：生产还是走 PHP，仍降级。
只做 2：WebP 被路由到 worker，但 worker 回 500/415，仍降级（缓存策略变好而已）。

---

## 一、现场复现（生产，2026-11-29）

样本：`/marin/3CE71C2E7B54F7770A3B3EBB815F629A-946716hgrt.webp`（60374 B，508×1023，VP8X+ICC）

| 请求 | 结果 |
|------|------|
| 无参数 | 200，`image/webp`，60374 B，`immutable` |
| `?w=200&fit=cover&q=72` | 200，**60374 B 完全一致**，`Cache-Control: max-age=60`，`X-Cache: FALLBACK`，`X-Resize-Fallback: backend` |
| JPEG 控件 `?w=200&fit=cover&q=72` | 200，11024 B，`200x403` WebP，`immutable` |
| 直连 PHP `resize-proxy.yuuverne.site/resize` | **415** `{"error":"php resize failed: 415","detail":"unsupported input format"}` |
| 直连 `resize.img.yuuverne.site/resize` | **500** 纯文本 `Internal Server Error` |

第三行证明降级链路本身正常，只是 WebP 永远进不去缩放；第五行暴露第二个 bug：
`src/index.ts` 的格式探测用 IIFE 抛错，异常不在 try/catch 内，Hono 兜底成 500。

## 二、根因分三层

1. **PHP/GD 不具备 WebP 解码能力** → 415（生产实际命中）。
   `workers/image-resize-worker/php/resize.php` 的 `detectFormat()` 只认 JPEG/PNG。
   该 PHP 跑在带 JS challenge 的虚拟主机上，GD webp 内存受限（issue 已说明），**不建议在 PHP 侧补**。
2. **worker 无 WebP 解码**：`detectFormat()` 无 RIFF 分支，`src/decode/` 只有 jpeg/png。
3. **415 被吞成 500**：格式探测的 throw 在路由 try 之外，错误码失真。

## 三、方案对比

| 方案 | 做法 | 评价 |
|------|------|------|
| A. PHP 补 WebP | `imagecreatefromwebp` | ❌ 受虚拟主机内存与 GD 编译限制，且仍受 JS challenge 抖动影响 |
| B. 仅改缓存策略 | 415 时原图 + `immutable` | ⚠️ 止住回源放大，但 WebP 永远拿不到缩略图，issue 的核心诉求未解 |
| **C. worker 补解码 + 网关按格式分流** | 见下 | ✅ 唯一能真正产出缩略图；B 作为兜底一并吸收 |

## 四、实施（代码已在工作区，未提交、未部署）

### Step 1 — worker：格式探测 + 头解析

`src/utils.ts`
- `detectFormat()` 增加 `RIFF....WEBP` 分支。
- 新增 `readWebpDimensions()`：解析 VP8X / VP8 / VP8L 头，**解码前**拿宽高。
- `assertInputWithinBounds()` 增加 `maxPixels` 参数。

### Step 2 — worker：libwebp 解码

`src/wasm.ts` 增加 `decodeWebp()`（emscripten 工厂 + 静态 `.wasm` import，与 jpeg 同款；
`@jsquash/webp/decode.js` 因 `wasm-feature-detect` + 动态 import 在 workerd 不可用，故绕过它）。
新增 `src/decode/webp.ts` 薄包装；`types.ts` 的 `InputFormat` 加 `'webp'`。

### Step 3 — worker：路由与预检

`src/index.ts`
- 格式探测改为显式判空 `return jsonError(c, 'unsupported input format', 415)`，**修掉 500**。
- WebP 分支：先 `readWebpDimensions()` + `assertInputWithinBounds(..., MAX_WEBP_INPUT_PIXELS)`，再解码。
- `MAX_WEBP_INPUT_PIXELS = 8_000_000`（JPEG/PNG 的 24MP 上限对 WebP 不成立，见内存实测）。

### Step 4 — 网关：按格式分流 + 确定性失败长缓存

`src/routes/image.ts`
- `isResizable = /\.(jpe?g|png|webp)$/i`：gif/svg/avif 不再进缩放（原来必然 415+60s）。
- `usePhpBackend = !!RESIZE_PHP_URL && !isWebp`：WebP 一律 service binding。
- 后端返回 413/415 → `resizeUnsupported`：回原图，`Cache-Control: max-age=86400`，
  `X-Resize-Fallback: unsupported`，`X-Cache: UNSUPPORTED`，**不进 Telegram 告警**，
  可写边缘/R2（结果确定，1 天后自愈），且不登记为 cache variant。
- 401/5xx/网络异常 → 维持原语义（60s + 不写 R2 + 节流告警）。

## 五、本地实测（`wrangler dev --local`，真实 wasm）

| 用例 | 结果 |
|------|------|
| WebP 1200×1800 `?w=480&q=72` | **200**，31754 B，`X-Resize-Target: 480x720`，产物确为 480×720 WebP |
| WebP 2400×3200（7.68MP，贴上限） | 200，29960 B → 480×640，无 OOM |
| WebP 4000×6000（24MP） | **413**（解码前拒绝，未分配内存） |
| 随机字节 | **415 JSON**（修复前：500） |
| JPEG 4000×6000 控件 | 200 → 480×720，行为不变 |
| 带 alpha 的 lossless WebP | 200，输出仍含 alpha |
| 真实样本 508×1023 VP8X+ICC | 200 → 200×403 |

解码开销（Node 内实测同一 wasm 模块，heap 为准）：

| 输入 | 解码耗时 | wasm heap | RGBA 输出 |
|------|---------|-----------|-----------|
| 1MP | 33 ms | — | 4 MB |
| 8MP | 197 ms | 36 MB | 29 MB |
| 12MP | 352 ms | 56 MB | 46 MB |
| 24MP | 1229 ms | 113 MB | 92 MB |
| 54MP | 1474 ms | 252 MB | 206 MB |

libwebp 的解码结果会**拷贝出 wasm heap**（已验证 buffer 不同源），峰值 ≈ 2×RGBA。
12MP 已到 104MB，加 resize 中间缓冲必撞 128MB；故 WebP 上限定 8MP。

`tsc --noEmit`（网关 + worker）通过，`vitest` 42/42 通过。

## 六、部署顺序与回滚

```bash
# 1) 先 worker（网关分流后立刻需要它具备能力）
cd workers/image-resize-worker && pnpm exec wrangler deploy

# 2) 再网关
pnpm exec wrangler deploy --env production
```

回滚：网关回滚到 `RESIZE_PHP_URL` 优先即回到旧行为；worker 回滚只影响 WebP（网关会把 415/500 降级）。
不需要清缓存：旧降级响应 TTL 只有 60s，且从未写入 R2。

## 七、验收

```bash
curl -sD- -o /tmp/o.webp \
  "https://img.yuuverne.site/marin/3CE71C2E7B54F7770A3B3EBB815F629A-946716hgrt.webp?w=200&fit=cover&q=72" \
  -H "Referer: https://marin.yuuverne.site/" | grep -Ei "HTTP/|content-length|x-resize|x-cache|cache-control"
```

期望：`200`、`X-Resize-Target: 200x403`、体积 ~5–8KB、`immutable`、首次 `X-Cache: MISS` 再请求 `HIT`、
无 `X-Resize-Fallback`。再验一张 >8MP 的 WebP：`X-Resize-Fallback: unsupported` + `max-age=86400`。

## 八、遗留与后续

1. **文档失真**（issue 方向 3）：`USAGE.md` 现在写的 `format` 参数、`scale-down/crop/pad` 均未实现；
   已拆到 **#2** 单独处理（含输入能力矩阵、降级语义、`q` 默认值差异）。
   注意 PHP 只支持 `cover/contain`，`inside/fill` 在 JPEG/PNG 上会 422 → 建议网关对 PHP 分支做归一化。
2. 动态 WebP 只取首帧（libwebp 单图 API），需在文档注明。
3. 413 路径会多一次回源 `refetchOrigin()`（大图多一次 egress）；可改为在 worker 分支复用已读 buffer。
4. 建议给 `detectFormat` / `readWebpDimensions` 补单测（当前 worker 无测试框架，可先在根 `vitest` 里跑纯函数）。
5. 中期可考虑 `WebPDecodeRGBAInto` 缩放解码（省内存、支持更大输入），需换 wasm 构建，成本较高。
