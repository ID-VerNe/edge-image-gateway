# 系统架构（模块实现细节）

> 本文档深入剖析 Edge Image Gateway 的模块级设计、可插拔存储 Provider 接口、双引擎图片缩放与降级、纯 JS 元数据脱敏算法、D1 关系型数据模型及核心业务数据流。若需了解全景架构图与生命周期，请先参阅 [架构总览](overview.md)。

---

## 1. 核心模块总览

系统在 Cloudflare Workers 上构建了高度解耦的模块化结构：

```
                    ┌─────────────────────────────────────────┐
                    │               客户端请求                │
                    └────────────────────┬────────────────────┘
                                         │
                    ┌────────────────────▼────────────────────┐
                    │          安全中间件链 (Middleware)       │
                    │  • rateLimitGuard (令牌桶 & KV 封禁)    │
                    │  • refererGuard (Referer 防盗链)        │
                    │  • signatureGuard (HMAC 签名与熔断)     │
                    │  • adminAuth (管理 Token / Access 鉴权) │
                    └────────────────────┬────────────────────┘
                                         │
                    ┌────────────────────▼────────────────────┐
                    │           repoRouter 调度中心           │
                    │  • 30s Isolate 内存快照缓存             │
                    │  • resolveForRead / resolveForWrite     │
                    └─────────┬─────────────────────┬─────────┘
                              │                     │
      ┌───────────────────────▼────────┐   ┌────────▼───────────────────────┐
      │      GitHub 存储后端层         │   │     双引擎图片缩放与降级       │
      │ • GitHubService (REST v3)      │   │ • IMAGE_RESIZE_WORKER (Binding)│
      │ • 批量树删除 & 配额监控         │   │ • RESIZE_PHP_URL (PHP 流式代理)│
      └───────────────┬────────────────┘   │ • X-Resize-Fallback & 60s 短TTL│
                      │                     └────────────────┬───────────────┘
                      │                                     │
      ┌───────────────▼─────────────────────────────────────▼───────────────┐
      │                      数据持久化与可观测性                           │
      │ • Cloudflare D1 (唯一权威数据库: repos, paths, providers, tokens)   │
      │ • Cloudflare R2 (CACHE_BUCKET: 图片处理变体缓存)                    │
      │ • Cloudflare KV (严格仅用于 ban::{ip} 与 alert_sent::{key})         │
      │ • alertThrottled (Telegram 跨 Isolate 4h 节流告警)                  │
      └─────────────────────────────────────────────────────────────────────┘
```

---

## 2. 多仓库存储架构 (GitHub Storage & Routing)

### 2.1 核心存储与路由契约 ([`src/services/repoRouter.ts`](../../src/services/repoRouter.ts) & [`src/services/github.ts`](../../src/services/github.ts))

后端存储统一使用 `GitHubService`（GitHub REST API v3），由 `repoRouter` 按路径映射、前缀规则与容量状态解析目标仓库：

```typescript
export interface ResolvedRepo {
  meta: RepoMeta;
  token: string;
}

// 读写解析入口：
// resolveForRead(path: string, env: Bindings): Promise<ResolvedRepo>
// resolveForWrite(env: Bindings, requiredBytes?: number): Promise<ResolvedRepo>
```

### 2.2 repoRouter 调度中心 ([`src/services/repoRouter.ts`](../../src/services/repoRouter.ts))

- **加载与缓存**：在 Worker 启动或首次请求时从 D1 `providers` 与 `repos` 表加载配置，在 Worker Isolate 内存中保持 **30 秒 TTL 缓存**，并发请求通过 Promise 去重。
- **读取解析 (`resolveForRead`)**：
  1. 优先根据 D1 `paths` / `path_providers` 表中的精准映射获取存储 Provider。
  2. 匹配 `route::read_rules` 前缀规则（如 `/photos/` → `github-main`）。
  3. 回退至 `route::current_write` 活跃写存储源。
  4. 最终兜底使用首个可用 Provider。
- **写入解析 (`resolveForWrite`)**：
  1. 校验当前写目标存储源的容量剩余（`used_bytes + requiredBytes <= capacity_limit_bytes`）。
  2. 若容量溢出，自动轮询并无缝切换至下一个状态为 `active` 且容量充裕的 Provider。

### 2.3 Provider 具体实现

1. **[`GitHubService`](../../src/services/github.ts)**
   - 通过 GitHub REST API v3 操作私有仓库。
   - 文件写入使用 PUT Contents API（Base64 编码，超过 1MB 使用 Git Data Blob API）。
   - 文件读取使用 Raw Accept Header，并自动监控 `X-RateLimit-Remaining`。

---

## 3. 双引擎图片缩放与弹性降级架构

网关彻底摒弃了依赖 Cloudflare 官方付费 Image Resizing 的 `cf.image` 本地回环方案，重构为**独立 Service Binding + 外部 PHP 流式代理 + 弹性原图降级**架构（[`src/routes/image.ts`](../../src/routes/image.ts)）。

### 3.1 双引擎缩放策略

```mermaid
flowchart TD
    Req["接收带处理参数请求 (?w=800&fit=cover)"] --> CheckPHP{"是否配置 RESIZE_PHP_URL ?"}
    CheckPHP -->|"是 (大图流式分支)"| PHPStream["流式转发源响应 Body (duplex: 'half')<br/>避免 20-50MB 原图撑爆 Workers 128MB 内存"]
    CheckPHP -->|"否 (Worker Service Binding 分支)"| WorkerBinding["读取 ArrayBuffer<br/>POST 至 IMAGE_RESIZE_WORKER 服务绑定"]
    PHPStream --> StatusCheck{"缩放后端响应是否成功 (200 OK) ?"}
    WorkerBinding --> StatusCheck
    StatusCheck -->|"成功"| WriteCache["写入 R2 变体缓存 & L1 边缘缓存 (7天)<br/>返回处理后图片 (X-Cache: MISS)"]
    StatusCheck -->|"失败 (鉴权/故障/超时)"| FallbackFlow["触发弹性降级与告警"]
```

1. **PHP 流式后端 (`RESIZE_PHP_URL`)**：
   - 针对 24MP+、体积达 20MB~50MB 的单反原图，Workers 若同时在内存中持有双份 Buffer 将逼近 128MB 限制并触发 10ms CPU 限制。
   - 网关采用半双工流式转发（`duplex: 'half'`），将源数据流直通 PHP 缩放服务器。
2. **独立缩放 Worker (`IMAGE_RESIZE_WORKER`)**：
   - 通过 Cloudflare Service Binding 零网络开销调用独立的纯 JS / WebAssembly 图片缩放 Worker。

### 3.2 弹性原图降级 (Fallback) 与防污染设计

当缩放后端因密钥错误（401/403）、服务崩溃（502/503）或网络超时失败时：
- **重新拉取原图**：网关重新从源存储拉取原始图流式返回给客户端，保障业务无感知、页面不裂图。
- **响应头标识**：
  - `X-Resize-Fallback: auth | backend | network`（明确标注降级原因）
  - `X-Cache: FALLBACK`
  - `Cache-Control: public, max-age=60`（**短 60 秒缓存，绝对不写入 R2 变体缓存**，防止在后端恢复后被 7 天长缓存固化原图）。
- **跨 Isolate 节流告警 ([`alertThrottled`](../../src/utils/notifications.ts))**：
  - 异步向管理员 Telegram 发送结构化 HTML 告警。
  - 基于 KV + 内存记录时间戳，同一错误类型在 4 小时内只告警一次，防止洪峰时打满 Telegram API。

---

## 4. 纯 JS 零依赖元数据脱敏算法

在图片上传全链路中，[`stripMetadata`](../../src/utils/imageProcessor.ts) 在 Worker 边缘对图像 ArrayBuffer 进行快速流式解析与脱敏：

### 4.1 JPEG Segment 过滤算法

1. 校验 JPEG 魔数（`0xFF 0xD8`）。
2. 逐段遍历 Marker：
   - 遇到 `0xE1`~`0xEF`（`APP1`~`APP15`，包含 EXIF、GPS、XMP、IPTC）：计算 Segment 长度并直接跳过，不拷入目标 Buffer。
   - 遇到 `0xE0`（`APP0 / JFIF`）：予以保留以维持标准 JPEG 文件结构。
   - 遇到 `0xDA`（`SOS - Start of Scan`）：元数据段解析结束，将后续全部图像熵编码数据一次性拷贝并返回。

### 4.2 PNG Chunk 过滤算法

1. 校验 PNG 8 字节文件签名（`89 50 4E 47 0D 0A 1A 0A`）。
2. 逐 Chunk 读取长度、Type、Data 及 CRC：
   - 若 Chunk Type 属于辅助/注释元数据块（`tEXt`, `zTXt`, `iTXt`, `pHYs`, `tIME`, `iCCP`, `eXIf`），则直接丢弃。
   - 核心必要 Chunk（`IHDR`, `PLTE`, `IDAT`, `IEND`）完整保留。
3. 整个脱敏过程为单次内存线性扫描，耗时在 1~3ms 之间。

---

## 5. D1 唯一权威数据库设计

系统彻底废除了 KV 存储元数据的旧机制，所有关系数据与索引统一由 **Cloudflare D1 (SQLite)** 强一致持久化。

### 5.1 D1 表结构详解 ([`scripts/schema.sql`](../../scripts/schema.sql))

```sql
-- 1. 存储提供者注册表
CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,           -- 'github'
    name TEXT NOT NULL,
    config TEXT NOT NULL,         -- JSON: 认证凭据与特定参数
    status TEXT NOT NULL DEFAULT 'active', -- active, readonly, draining, archived
    capacity_limit_bytes INTEGER NOT NULL DEFAULT 5368709120,
    used_bytes INTEGER NOT NULL DEFAULT 0,
    file_count INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 2. 经典 GitHub 仓库表 (兼容性保留)
CREATE TABLE IF NOT EXISTS repos (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    branch TEXT NOT NULL DEFAULT 'main',
    status TEXT NOT NULL DEFAULT 'active',
    capacity_limit_bytes INTEGER NOT NULL,
    used_bytes INTEGER NOT NULL DEFAULT 0,
    file_count INTEGER NOT NULL DEFAULT 0,
    token_secret_name TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 3. 文件路径映射索引 (热路径，毫秒级定位)
CREATE TABLE IF NOT EXISTS paths (
    path TEXT PRIMARY KEY,
    repo_id TEXT NOT NULL,
    size_bytes INTEGER,
    hash TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (repo_id) REFERENCES repos(id)
);
CREATE INDEX IF NOT EXISTS idx_paths_repo_id ON paths(repo_id);

-- 4. 扩展 Provider 文件路径映射
CREATE TABLE IF NOT EXISTS path_providers (
    path TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL,
    repo_id TEXT,
    size_bytes INTEGER,
    hash TEXT,
    external_id TEXT,             -- 存储源特定外部 ID
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (provider_id) REFERENCES providers(id)
);
CREATE INDEX IF NOT EXISTS idx_path_providers_provider_id ON path_providers(provider_id);
CREATE INDEX IF NOT EXISTS idx_path_providers_repo_id ON path_providers(repo_id);

-- 5. API 认证令牌表
CREATE TABLE IF NOT EXISTS auth_tokens (
    token TEXT PRIMARY KEY,
    name TEXT,
    permissions TEXT,             -- JSON 字符串数组，如 ["read", "write"]
    path_prefix TEXT,             -- 限制上传/访问的目录前缀
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME,
    last_used_at DATETIME
);

-- 6. 操作审计日志
CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts DATETIME NOT NULL,
    action TEXT NOT NULL,
    user_email TEXT NOT NULL,
    ip TEXT NOT NULL,
    details TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);

-- 7. 全局运行时配置
CREATE TABLE IF NOT EXISTS system_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 8. 跨仓库迁移与文件移动任务（已有库升级需执行 scripts/migrations/002_add_migration_task_progress.sql）
CREATE TABLE IF NOT EXISTS migration_tasks (
    id TEXT PRIMARY KEY,
    source_path TEXT NOT NULL,
    target_path TEXT NOT NULL,
    status TEXT NOT NULL, -- pending, copied, verified, src_deleted, indexed, running, paused, done, failed
    file_size INTEGER,
    source_repo_id TEXT,
    target_repo_id TEXT,
    total_files INTEGER NOT NULL DEFAULT 0,
    migrated_files INTEGER NOT NULL DEFAULT 0,
    failed_files INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    start_time DATETIME NOT NULL,
    last_update DATETIME NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_migration_tasks_status ON migration_tasks(status);

-- 9. 缓存变体跟踪表（用于精准联动清除边缘缓存）
CREATE TABLE IF NOT EXISTS cache_variants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL,
    variant_url TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(path, variant_url)
);
CREATE INDEX IF NOT EXISTS idx_cache_variants_path ON cache_variants(path);
```

> **D1 守卫与增量迁移**：依赖 D1 的管理路由由 [`src/middleware/requireD1.ts`](../../src/middleware/requireD1.ts) 统一守卫（未绑定 `DB` 时返回 `503 Service Unavailable`）。存量数据库升级请按顺序执行 [`scripts/migrations/001_add_missing_indexes.sql`](../../scripts/migrations/001_add_missing_indexes.sql) 与 [`scripts/migrations/002_add_migration_task_progress.sql`](../../scripts/migrations/002_add_migration_task_progress.sql)。

---

### 5.2 KV 限定用途

Cloudflare KV 严格受限于以下瞬态键模式，严禁存入业务元数据：

| 键格式 | 类型 | 作用 | 写入时机 |
|--------|------|------|----------|
| `ban::{ip}` | `string` | 404 惩罚触发的全局 IP 封禁 (TTL 300s) | 仅在触发 404 封禁阈值时写入 |
| `alert_sent::{key}` | `string` | Telegram 跨 Isolate 告警节流时间戳 | 仅在触发告警时写入 (TTL 4h) |
| `github_rate::{repoId}` | `JSON` | GitHub API 剩余配额监控 | 随 GitHub 请求异步记录 |

---

## 6. 核心数据流实现

### 6.1 图片上传全链路

```mermaid
sequenceDiagram
    autonumber
    actor Client as 客户端 (PicGo/Typora/Web)
    participant MW as 中间件 (限流/Token鉴权)
    participant Upload as Upload Handler
    participant Processor as pure-JS stripMetadata
    participant Router as repoRouter
    participant GitHub as GitHubService
    participant D1 as Cloudflare D1

    Client->>MW: POST /admin/api/upload (multipart/form-data)
    MW->>MW: 校验 Bearer Token (D1 auth_tokens)
    MW->>Upload: 鉴权通过，传递 Context
    Upload->>Upload: 校验 MIME 类型与 25MB 大小限制
    Upload->>Upload: 计算 SHA-256 哈希
    Upload->>Processor: stripMetadata(buffer, mimeType)
    Processor-->>Upload: 返回脱敏后 ArrayBuffer
    Upload->>Router: resolveForWrite(env, size)
    Router-->>Upload: 选定活跃且容量充足的 GitHub 仓库
    Upload->>GitHub: putFile(finalPath, cleanBuffer, repo)
    GitHub-->>Upload: 上传成功 (sha)
    Upload->>D1: dbService.recordFileAddition(path, repoId, size, hash)
    Note over Upload,D1: 原子更新 D1 paths 并累加仓库 used_bytes
    Upload->>D1: 写入 D1 audit_logs 审计记录
    Upload-->>Client: 200 OK { url, fullUrl, path, sha256, size }
```

---

### 6.2 图片读取与缩放全链路

```mermaid
sequenceDiagram
    autonumber
    actor User as 访问者 / 浏览器
    participant MW as 中间件 (限流/防盗链/签名)
    participant L1 as Workers Cache (L1)
    participant L2 as R2 Bucket (L2)
    participant Handler as Image Handler
    participant Router as repoRouter
    participant Storage as GitHubService
    participant Resizer as 缩放引擎 (Service / PHP)

    User->>MW: GET /photos/pic.jpg?w=600&q=80
    MW->>Handler: 中间件校验通过
    Handler->>L1: caches.default.match(cacheKey)
    alt L1 命中
        L1-->>User: 200 OK (X-Cache: HIT)
    else L1 未命中
        Handler->>L2: CACHE_BUCKET.get(r2Key)
        alt L2 命中
            L2-->>Handler: 返回 R2 变体流
            Handler->>L1: ctx.waitUntil(cache.put)
            Handler-->>User: 200 OK (X-Cache: R2-HIT)
        else L2 未命中
            Handler->>Router: resolveForRead(path, env)
            Router-->>Handler: 返回目标 GitHub 仓库配置
            Handler->>Storage: fetchFromGitHub(path, repo)
            Storage-->>Handler: 200 OK 原始图片数据
            Handler->>Resizer: 执行缩放处理 (Worker / PHP 流式)
            alt 缩放成功
                Resizer-->>Handler: 200 OK 处理后数据
                Handler->>L2: 写入 R2 变体 (immutable 7天)
                Handler->>L1: 写入 L1 边缘缓存 (immutable 7天)
                Handler-->>User: 200 OK (X-Cache: MISS)
            else 缩放失败 (降级分支)
                Handler->>Storage: 重新拉取原图数据
                Handler->>User: 200 OK (X-Resize-Fallback: backend, X-Cache: FALLBACK, max-age=60)
            end
        end
    end
```

---

## 7. 部署与环境要求

- **构建与包管理**：**严格使用 `pnpm`**。
- **标准化部署指令**：
  ```bash
  pnpm exec wrangler deploy --env production
  ```