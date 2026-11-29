# Issue #2 — 缩放文档与实现对齐：改写方案

## 目标

让 `USAGE.md` 的缩放章节与 `src/routes/image.ts` / `workers/image-resize-worker` 的实际行为逐条一致，
并把 `format`、`fit=scale-down/crop/pad` 这类"文档里有、代码里没有"的契约彻底删掉。

判据：文档里每一条都能在代码里指出出处；代码里每一个对外可见的分支（成功 / 降级 / 不支持 / 跳过）都在文档里有对应说明。

## 事实基线（已逐条核对代码）

| 事实 | 出处 |
|------|------|
| 网关只透传 `w`/`h`/`q`/`fit` 四个参数，其余参数被忽略且不进缓存键 | `src/routes/image.ts` `TRANSFORM_PARAMS` / `buildCacheUrl` |
| 输出恒为 WebP，没有 `format` 参数 | worker `index.ts` 固定 `Content-Type: image/webp`；PHP `resize.php` 同样 |
| `fit` 仅 `cover`/`contain`/`inside`/`fill`，默认 `cover` | worker `computeTarget()`；PHP `switch ($fit)`（两端口径一致） |
| `cover` **不裁剪**：等比放大到覆盖目标框，输出可能大于 `w×h` | `computeTarget()` 的 `scale = Math.max(...)` 分支 |
| `contain` 与 `inside` 完全等价 | 同一 `switch` 分支 |
| 只给 `q` 或 `fit`、不给 `w`/`h` → 422 → 降级原图 | worker `computeTarget()` 抛 `width or height required` |
| 目标任一边 >8000px → 422 | `MAX_DIM = 8000` |
| 输入上限：JPEG/PNG 24MP、WebP 8MP（8MP 为 libwebp 内存实测结论） | worker `MAX_INPUT_PIXELS` / `MAX_WEBP_INPUT_PIXELS` |
| WebP 一律走 service binding，JPEG/PNG 有 `RESIZE_PHP_URL` 时走 PHP | `src/routes/image.ts` `usePhpBackend` |
| 动态 WebP 只解首帧 | libwebp 单图 API（worker `decode/webp.ts` 注释） |
| 成功：`immutable` + `CACHE_TTL_SECONDS`（默认 604800），写 R2 | `image.ts` 头部逻辑 + `r2Cache.put` |
| 故障降级：`auth`/`backend`/`network`，60s，不写 R2，4h 节流告警 | `image.ts` + `alertThrottled` |
| worker 的 413/415：`unsupported`，86400，不写 R2，不告警 | `image.ts` `resizeUnsupported` |
| gif/svg/avif 带参数：原图直出，`X-Resize-Skipped`，86400，不写 R2 | `image.ts` `resizeSkipped` |
| `q` 默认值：worker 75 / PHP 80 | `encode/webp.ts` `DEFAULT_OPTIONS`；`resize.php` `$quality ?? 80` |

## 改动范围

1. `USAGE.md`「图片实时缩放与处理」整节重写
   - 双引擎说明改为"按格式/配置路由"，写清 WebP 与 JPEG/PNG 的分流。
   - 参数表只留 `w`/`h`/`q`/`fit`，删 `format` 行；补默认值、生效前置条件。
   - 新增「输入格式支持矩阵」（含 24MP/8MP、动态 WebP 首帧、gif/svg/avif 不缩放）。
   - 新增「fit 语义」小表（cover 不裁剪、contain≡inside、fill 拉伸）。
   - 示例换成真实有效的 URL（去掉 `format=`），补一个 `srcset` 用法。
2. `USAGE.md`「缩放降级与监控告警」扩写
   - 增加 `X-Resize-Fallback: unsupported` 与 `X-Resize-Skipped` 两个新语义。
   - 用一张表列全 `X-Cache` 取值与对应 TTL / 是否写 R2 / 是否告警。
3. `README.md` 一句话修正
   - 现写"优先使用 `IMAGE_RESIZE_WORKER` 或 `RESIZE_PHP_URL`"，实际是 **配置了 PHP 就优先 PHP（WebP 除外）**，改为准确描述。

## 不在本次范围

- `wrangler.toml.example`、CI 配置 → #4。
- 文档里 `file:///c:/Users/VerNe/...` 形式的本地绝对路径链接（USAGE/README/CLAUDE 共有几十处），属独立问题，另开 issue 处理。
- 任何代码行为调整（例如把 PHP 的 `q` 默认值对齐 worker）本次不做，只如实记录差异。

## 验证方式（文档类 PR 的"测试"）

1. **事实核对表**：把文档里的每个数值/分支与上表逐条对照，脚本化 grep 关键常量（`MAX_DIM`、`MAX_INPUT_PIXELS`、`MAX_WEBP_INPUT_PIXELS`、`DEFAULT_OPTIONS.quality`、`$quality ?? 80`、`TRANSFORM_PARAMS`）。
2. **反向检查**：`grep -n "format=\|scale-down\|crop\|pad" USAGE.md README.md` 必须无命中（除说明"不支持"的句子）。
3. **锚点检查**：改动后的标题必须仍与 TOC 锚点一致（不新增/删除二级标题）。
4. **回归**：`pnpm typecheck` + `vitest run` 保持绿色（本 PR 不动代码，用于确认没有误伤）。

## 交付

- 分支 `docs/resize-usage`，PR 关联 `Closes #2`。
- 部署：无（纯文档）。
