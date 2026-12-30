# Edge Image Gateway 系统架构详解

## 1. 项目概述

**Edge Image Gateway** 是一个基于 **Cloudflare Workers + Hono** 构建的企业级边缘多仓库图片网关。系统通过统一路由层（`repoRouter`）与 `GitHubService` 支持将多个 **GitHub 私有仓库**作为低成本、高可靠的存储后端，并自动完成容量调度与跨仓库热迁移。

系统集成了**独立双引擎图片缩放（Standalone Image Resizing & PHP Stream Backend）**、**纯 JS 零依赖元数据隐私脱敏**、**D1 唯一权威数据库**、**多级协同缓存**、**精细化安全防护**以及**全功能 Web SPA 管理面板**（含内容哈希不可变静态资源与首屏并行加载），为现代 Web 应用提供 Serverless 免运维的边缘图片分发网关。

---

## 2. 总体架构图

```mermaid
graph TD
    Client["客户端 / 浏览器"] --> CF_Edge["Cloudflare 边缘网络"]

    subgraph CF_Workers ["Cloudflare Workers 主网关 (Edge Image Gateway)"]
        direction TB
        MW["中间件链: RateLimit → Referer → Signature → AdminAuth"] --> Router["路由与调度引擎"]
        Router --> ImageHandler["图片服务 Handler (image.ts)"]
        Router --> AdminPanel["管理面板 SPA & RESTful API"]
        Router --> StripMeta["纯 JS 元数据脱敏 (imageProcessor.ts)"]
    end

    CF_Edge --> CF_Workers

    subgraph StorageLayer ["多仓库路由层 (repoRouter - 30s Isolate 内存缓存)"]
        GH_Service["GitHubService (REST API v3，唯一后端)"]
    end

    CF_Workers --> StorageLayer

    subgraph ResizerCluster ["图片缩放集群 (替代已废弃的 cf.image 回环)"]
        Resize_Worker["IMAGE_RESIZE_WORKER (Service Binding)"]
        Resize_PHP["RESIZE_PHP_URL (PHP 半双工流式大图代理)"]
        Fallback["原图降级 (X-Resize-Fallback & 60s 短缓存)"]
    end

    ImageHandler --> ResizerCluster

    subgraph Persistence ["持久化与缓存层"]
        D1["Cloudflare D1 (唯一主数据库 - repos / providers / paths / tokens / audit)"]
        R2["Cloudflare R2 (CACHE_BUCKET - 图片处理变体缓存)"]
        KV["Cloudflare KV (严格仅用于 IP 封禁 / 告警节流 / API 配额)"]
        L1Cache["Workers Cache API (L1 边缘缓存)"]
    end

    CF_Workers --> Persistence

    subgraph External ["可观测性与通知"]
        TG["Telegram 节流告警 (alertThrottled)"]
        Sentry["Sentry 异常追踪"]
        CF_Access["Cloudflare Access Zero Trust"]
    end

    CF_Workers --> External
```

---

## 3. 请求生命周期与路由分发

### 3.1 安全中间件链

除 `/healthz` 健康检查端点外，每个 HTTP 请求依次穿过以下全局中间件：

1. **Rate Limiter（令牌桶速率限制与 404 惩罚封禁）**（[`src/middleware/rateLimit.ts`](../../src/middleware/rateLimit.ts)）
   - 内存（快速路径）+ KV（全局持久化）双层限流机制。
   - 区分公共图片流量与管理接口流量（独立配额，避免管理员被误杀）。
   - **404 惩罚机制**：当同一 IP 触发过多 404 时，自动在 KV 中写入 `ban::{ip}` 进行 5 分钟全局封禁。

2. **Referer Guard（防盗链）**（[`src/middleware/referer.ts`](../../src/middleware/referer.ts)）
   - 校验请求的 `Referer` / `Origin` 是否匹配 `ALLOWED_REFERERS` 白名单；当 `ALLOWED_REFERERS` 为空时禁用防盗链校验并直接放行。
   - 结合 `Sec-Fetch-Dest: image` 放行浏览器直接加载的正常图片请求，阻断无 Referer 的自动化爬虫。
   - `/healthz`、`/`、`/admin/*`、严格签名路径及同时携带 `sig` 与 `exp` 的请求自动跳过。

3. **Signature Guard（图片读取签名校验与紧急熔断）**（[`src/middleware/signature.ts`](../../src/middleware/signature.ts)）
   - **作用范围**：仅管控图片读取路由，显式跳过 `/healthz`、`/` 与 `/admin/*`（管理端接口与写操作由 `adminAuthGuard` 保护）。
   - **紧急熔断与全局签名**：`EMERGENCY_LOCKDOWN=true` 强制所有图片读取请求（含可信 Referer 来源）携带有效 HMAC 签名，否则返回 HTTP 403；`ENABLE_SIGNATURE=true` 强制非可信来源的图片读取携带有效签名（HTTP 403）。
   - **分级路径防御**：针对 `/private/`、`/draft/`、`/raw/` 等敏感前缀始终强制校验 `sig=HMAC-SHA256(path|exp)`。

4. **Admin Auth（管理面板鉴权）**（[`src/middleware/adminAuth.ts`](../../src/middleware/adminAuth.ts)）
   - 针对 `/admin` 路径（静态资源 `/admin/assets/:filename` 除外）支持 Bearer API Token（由 D1 `auth_tokens` 校验）、Cloudflare Access JWT（通过 `Cf-Access-Jwt-Assertion` 请求头或 `CF_Authorization` Cookie，结合 `CF_ACCESS_TEAM_DOMAIN`、`CF_ACCESS_AUD` 与 `ADMIN_EMAILS` 严格验证）及 HMAC 签名 `admin_session` Cookie。

---

### 3.2 可插拔路由调度与寻址

路由调度由 [`repoRouter`](../../src/services/repoRouter.ts) 统一管理：

```mermaid
flowchart TD
    Req["读取请求 GET /photos/example.jpg"] --> D1Check{"查询 D1 paths / path_providers"}
    D1Check -->|"命中记录"| GetProvider["获取对应 Provider (GitHub)"]
    D1Check -->|"未命中"| RuleCheck{"匹配前缀路由规则 (route::read_rules)"}
    RuleCheck -->|"命中规则"| RuleProvider["路由到指定 Provider"]
    RuleCheck -->|"未命中"| CurWrite["路由到当前活跃写 Provider (route::current_write)"]
    CurWrite --> FallbackFirst["兜底: 首个可用 Provider"]
    GetProvider --> FetchContent["从存储后端读取原始数据"]
    RuleProvider --> FetchContent
    FallbackFirst --> FetchContent
```

- **读取解析（`resolveForRead`）**：
  1. 查询 D1 中的 `paths` / `path_providers` 表进行精确路径寻址。
  2. 匹配 `route::read_rules` 前缀规则。
  3. 回退至 `route::current_write` 活跃写存储源或首个可用 Provider。
- **写入解析（`resolveForWrite`）**：
  1. 选择当前活跃写 Provider。
  2. 检查存储容量阈值（`used_bytes + size <= capacity_limit_bytes`），超限时自动无缝轮换至下一个活跃存储源。
- **Isolate 内存缓存**：Provider 实例及路由配置在 Worker Isolate 内存中缓存 30 秒，避免高频打挂 D1。

---

### 3.3 图片缩放处理与弹性降级链路

网关彻底废弃了已淘汰的 `cf.image` 本地回环方案，重构为**独立双引擎处理 + 原图无缝降级 + 节流告警**体系（[`src/routes/image.ts`](../../src/routes/image.ts)）：

```mermaid
sequenceDiagram
    autonumber
    actor Client as 客户端 / 浏览器
    participant Worker as Gateway Worker
    participant L1 as Workers Cache (L1)
    participant L2 as R2 Cache (L2)
    participant Storage as 存储后端 (GitHub)
    participant Resizer as 缩放引擎 (Service Binding / PHP)
    participant Admin as Telegram / 运维监控

    Client->>Worker: GET /photo.jpg?w=800&fit=cover
    Worker->>L1: 检查 L1 边缘缓存
    alt L1 命中
        L1-->>Client: 200 OK (X-Cache: HIT)
    else L1 未命中
        Worker->>L2: 检查 R2 变体缓存
        alt L2 命中
            L2-->>Worker: 返回变体 Body
            Worker->>L1: 回填 L1 缓存
            Worker-->>Client: 200 OK (X-Cache: R2-HIT)
        else L2 未命中
            Worker->>Storage: 拉取原始图片数据
            alt 配置了 RESIZE_PHP_URL (大图流式分支)
                Worker->>Resizer: 半双工流式转发 (duplex: half)
            else 未配置 (Worker Service Binding 分支)
                Worker->>Resizer: POST 二进制数据至 IMAGE_RESIZE_WORKER
            end
            
            alt 缩放处理成功
                Resizer-->>Worker: 200 OK (压缩后图片)
                Worker->>L2: 写入 R2 变体缓存 (immutable 7天)
                Worker->>L1: 写入 L1 边缘缓存 (immutable 7天)
                Worker-->>Client: 200 OK (X-Cache: MISS)
            else 缩放处理失败 (网络/鉴权/后端崩溃)
                Worker->>Storage: 重新拉取原图
                Worker->>Admin: 异步触发 alertThrottled (KV+内存4h节流告警)
                Note over Worker,Client: 降级返回原图，设置 Cache-Control: max-age=60<br/>X-Resize-Fallback: auth|backend|network<br/>严禁写入 R2，防止错误固化
                Worker-->>Client: 200 OK (X-Resize-Fallback: backend, X-Cache: FALLBACK)
            end
        end
    end
```

---

## 4. 存储后端与纯 JS 元数据脱敏

### 4.1 GitHub 存储与多仓库路由

系统以 GitHub 仓库作为唯一存储后端，通过仓库路由层统一管理读写目标：

- **[`GitHubService`](../../src/services/github.ts)**：基于 GitHub REST API v3 进行 Base64 / Blob 读写，支持自定义 Token 与 API 配额监控。
- **[`repoRouter`](../../src/services/repoRouter.ts)**：基于 D1 `repos` / `paths` / `system_config` 提供 `resolveForRead`、`resolveForWrite` 与 `getRepoSnapshot` 路由能力。

---

### 4.2 纯 JS 零依赖元数据脱敏

在图片上传阶段，系统调用 [`stripMetadata`](../../src/utils/imageProcessor.ts) 对图片执行纯内存字节清洗：

- **JPEG 脱敏**：解析 JPEG Segment 标记，安全跳过 `0xE1`~`0xEF`（`APP1`~`APP15`，包含 EXIF、XMP、IPTC、GPS 定位等信息），完整保留 `0xE0` (`JFIF`) 与扫描数据。
- **PNG 脱敏**：解析 PNG Chunks，剥离 `tEXt`、`zTXt`、`iTXt`、`pHYs`、`tIME`、`iCCP`、`eXIf` 等注释与环境元数据。
- **性能开销**：单次处理在 1~3ms 内完成，内存开销极低。

---

## 5. 权威持久化与数据模型

系统采用 **D1 作为唯一主数据库**，全面废除 KV 元数据双写。

### 5.1 Cloudflare D1 数据库（权威主存储）

| 表名 | 用途说明 | 关键字段 |
|------|----------|----------|
| `repos` | 仓库元数据 | `id`, `owner`, `name`, `branch`, `status`, `capacity_limit_bytes`, `used_bytes` |
| `providers` | 多 Provider 注册表 | `id`, `type`, `name`, `config`, `status`, `capacity_limit_bytes`, `used_bytes` |
| `paths` | 文件路径索引映射 | `path`, `repo_id`, `size_bytes`, `hash`, `created_at` |
| `path_providers` | 扩展 Provider 路径映射 | `path`, `provider_id`, `repo_id`, `external_id`, `size_bytes`, `hash` |
| `auth_tokens` | API 认证令牌 | `token`, `name`, `permissions`, `path_prefix`, `expires_at`, `last_used_at` |
| `audit_logs` | 管理操作审计日志 | `id`, `ts`, `action`, `user_email`, `ip`, `details` |
| `system_config` | 系统全局运行时配置 | `key`, `value`, `updated_at` |
| `migration_tasks`| 跨仓库迁移与文件移动任务状态 | `id`, `source_path`, `target_path`, `status`, `file_size`, `source_repo_id`, `target_repo_id`, `total_files`, `migrated_files`, `failed_files`, `error` |
| `cache_variants` | 缓存变体跟踪索引 | `id`, `path`, `variant_url`, `created_at` |

---

### 5.2 Cloudflare KV（受限辅助用途）

KV **不再存储任何业务元数据**，仅在以下场景作为瞬态计数与全局节流使用：

| 键模式 | 用途 | 生命周期 (TTL) |
|--------|------|----------------|
| `ban::{ip}` | 恶意 404 扫描触发的 IP 全局封禁标记 | 300 秒 (5 分钟) |
| `alert_sent::{key}` | Telegram 告警跨 Isolate 节流去重时间戳 | 配置时长（默认 4 小时） |
| `github_rate::{repoId}` | GitHub API 速率配额缓存监控 | 随 API 响应动态更新 |

---

## 6. 四级协同缓存架构

```
┌──────────────────────────────────────────────────────────┐
│ L1: Workers Cache API (caches.default - 边缘节点 CDN 缓存) │
└────────────────────────────┬─────────────────────────────┘
                             │ (L1 未命中)
┌────────────────────────────▼─────────────────────────────┐
│ L2: Cloudflare R2 Bucket (CACHE_BUCKET - 处理后变体缓存)  │
└────────────────────────────┬─────────────────────────────┘
                             │ (L2 未命中)
┌────────────────────────────▼─────────────────────────────┐
│ 存储后端回源 (GitHub 多仓库)                              │
└────────────────────────────┬─────────────────────────────┘
                             │ (回源处理后写入 L2/L1)
┌────────────────────────────▼─────────────────────────────┐
│ L3: 浏览器强缓存 (Cache-Control: public, max-age=604800)  │
└──────────────────────────────────────────────────────────┘
│ L4: 仓库路由内存缓存 (Worker Isolate 内存，30s TTL)       │
└──────────────────────────────────────────────────────────┘
```

1. **L1 Workers Cache**：Cloudflare 边缘缓存，7 天 TTL，极速响应。
2. **L2 R2 Cache**：针对归一化后的 `w`、`h`、`q`、`fit`、`g`、`enlarge`（`dpr` 折算进 `w`/`h`）等处理变体，按规范参数键持久化到 R2，回源命中后自动回填 L1。
3. **L3 Browser Cache**：向客户端输出 `immutable` 长缓存响应头（管理面板静态资源 `/admin/assets/:filename` 同样通过内容哈希启用 1 年 `immutable` 缓存，`/admin` HTML 使用 `ETag` + `304` 协商缓存）。
4. **L4 In-Memory Cache**：Worker Isolate 内存中缓存仓库配置与 D1 路由快照 30 秒。

> **降级防污染保障**：若图片缩放触发 Fallback，响应头强制设为 `max-age=60`，且跳过 R2 写入，确保缩放服务恢复后客户端能立即重新获取缩放图片。

---

## 7. 环境变量与配置

| 变量 / 资源 | 类型 | 必填 | 说明 |
|-------------|------|------|------|
| `DB` | D1 Binding | 是 | **D1 数据库主存储绑定** |
| `CACHE_BUCKET` | R2 Binding | 否 | R2 变体缓存存储桶绑定 |
| `IMAGE_RESIZE_WORKER` | Service Binding | 否 | 独立缩放 Worker 服务绑定 |
| `RESIZE_PHP_URL` | Vars | 否 | PHP 流式缩放代理后端 URL |
| `RESIZE_API_KEY` | Secret | 否 | 缩放后端统一鉴权密钥 |
| `REPO_REGISTRY` | KV Binding | 否 | KV 命名空间（仅用于限流与告警节流） |
| `SIGN_SECRET` | Secret | 是 | HMAC-SHA256 签名密钥（>= 16 字符） |
| `GITHUB_USER` | Vars | 是 | 默认 GitHub 用户名 |
| `GITHUB_REPO` | Vars | 是 | 默认 GitHub 仓库名 |
| `GITHUB_TOKEN` | Secret | 是 | 默认 GitHub Personal Access Token |
| `ADMIN_EMAILS` | Vars | 否 | 管理员邮箱白名单 (Cloudflare Access) |
| `CF_ACCESS_TEAM_DOMAIN` | Vars / Secret | 否 | Cloudflare Access Team Domain（与 `CF_ACCESS_AUD` 成对配置） |
| `CF_ACCESS_AUD` | Vars / Secret | 否 | Cloudflare Access Application Audience (AUD) Tag |
| `ALLOWED_REFERERS` | Vars | 否 | 防盗链允许域名白名单（留空时禁用 Referer 校验） |
| `ENABLE_SIGNATURE` | Vars | 否 | 全局图片读取签名开关（`true`/`false`，跳过 `/admin/*`、`/healthz`、`/`，未签名返回 403） |
| `EMERGENCY_LOCKDOWN` | Vars | 否 | 紧急熔断开关（`true`/`false`，强制所有图片读取签名并返回 403，跳过 `/admin/*`、`/healthz`、`/`） |
| `RATE_LIMIT_PER_MIN` | Vars | 否 | 公共接口每分钟限流（默认 600） |
| `CACHE_TTL_SECONDS` | Vars | 否 | 缓存 TTL（默认 604800，即 7 天） |
| `TELEGRAM_BOT_TOKEN` | Secret | 否 | Telegram 告警机器人 Token |
| `TELEGRAM_CHAT_ID` | Secret | 否 | Telegram 告警接收 Chat ID |

---

## 8. 技术栈与包管理

- **运行时环境**：Cloudflare Workers (V8 Isolates, `nodejs_compat`)
- **Web 框架**：Hono v4
- **主数据库**：Cloudflare D1 (SQLite)
- **变体缓存**：Cloudflare R2
- **包管理器**：**pnpm**（严禁使用 npm/yarn）
- **部署指令**：`pnpm exec wrangler deploy --env production`
- **数据校验**：Zod
- **测试套件**：Vitest + @cloudflare/vitest-pool-workers