# 入门指南

Edge Image Gateway 是一个基于 **Cloudflare Workers + Hono** 构建的高性能、可插拔多存储边缘图片网关。

---

## 5 分钟快速开始

1. **阅读概览**：查阅 [README.md](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/README.md) 了解整体设计与特性。
2. **初始化与部署**：参考 [部署指南](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/deployment/deployment.md) 初始化 D1 数据库结构，并执行 `pnpm exec wrangler deploy --env production`。
3. **日常使用与集成**：查看 [使用指南](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/USAGE.md) 体验图片上传、实时缩放、元数据脱敏与第三方客户端接入。

---

## 核心架构概念

| 概念 | 说明 |
|------|------|
| **可插拔存储 (Storage Providers)** | 由 [`ProviderRegistry`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/providers/registry.ts) 统一调度，当前以 [`GitHubProvider`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/providers/github/GitHubProvider.ts) 作为唯一后端（私有/公开 GitHub 仓库），具备 30s 内存缓存与自动故障切换 |
| **D1 唯一权威数据库** | Cloudflare D1 (SQLite) 是系统的唯一主数据源，存储所有存储源配置、路径映射、API Token、系统配置及审计日志。**KV 不再承担任何元数据持久化职责** |
| **独立双引擎缩放与弹性降级** | 通过 Service Binding 接入独立缩放 Worker（[`IMAGE_RESIZE_WORKER`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/routes/image.ts)）处理常规图片，针对超大原始图支持通过 `RESIZE_PHP_URL` 进行流式代理处理。缩放异常时自动回退为原图输出（`X-Resize-Fallback: auth\|backend\|network`，60s 短缓存）并触发节流告警（[`alertThrottled`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/utils/notifications.ts)） |
| **纯 JS 零依赖隐私脱敏** | 上传图片时由边缘纯 JS 算法（[`stripMetadata`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/utils/imageProcessor.ts)）毫秒级过滤 JPEG `APP1`~`APP15` (EXIF/GPS) 及 PNG 辅助文本 Chunks |
| **多级协同缓存体系** | L1 Workers 边缘缓存 + L2 R2 图片变体缓存 + L3 浏览器强缓存 + L4 Provider 内存注册表缓存 |
| **KV 严格受限用途** | KV 仅在极少数高频瞬态场景下使用：IP 封禁（`ban::${ip}`）、Telegram 告警跨 Isolate 节流（`alert_sent::${key}`）与 GitHub API 配额监控 |

---

## 支持的图片格式与限制

- **支持格式**：`image/png`、`image/jpeg`、`image/webp`、`image/avif`、`image/gif`、`image/svg+xml`
- **单文件大小限制**：默认 **25MB**
- **缩放输出格式**：`webp`、`avif`、`jpeg`、`png`（支持质量、宽度、高度、裁剪模式调节）