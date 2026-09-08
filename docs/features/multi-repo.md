# 多存储后端与多仓库管理

## 概述

Edge Image Gateway 采用了可插拔的**多存储后端（Multi-Provider）与多仓库（Multi-Repo）**架构。系统支持在多个 GitHub 仓库、Google Drive、S3/R2 或内存存储之间进行透明的读写路由与容量负载均衡，实现存储空间的无限水平扩展与异构云存储的统一接入。

---

## 核心架构与数据模型

系统元数据统一存储于 **Cloudflare D1** 数据库中（彻底去除了对 KV 的强依赖），核心关系表如下：

```
+-------------------+       +-----------------------+
|     providers     | 1   N |    path_providers     |
| (GitHub/GDrive/S3)|<------| (path -> provider_id) |
+-------------------+       +-----------------------+
          |                             |
          |兼容                         |兼容
          v                             v
+-------------------+       +-----------------------+
|       repos       | 1   N |         paths         |
| (GitHub 多仓库)    |<------| (path -> repo_id)     |
+-------------------+       +-----------------------+
```

### 1. 存储提供商表 (`providers`)

存储所有已接入的存储后端配置：

```sql
CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,                          -- 提供商唯一标识（如 "github-main"）
    type TEXT NOT NULL,                           -- 'github'
    name TEXT NOT NULL,                           -- 显示名称
    config TEXT NOT NULL,                         -- JSON: 驱动特有配置（Token 引用等）
    status TEXT NOT NULL DEFAULT 'active',        -- active, readonly, draining, archived
    capacity_limit_bytes INTEGER NOT NULL DEFAULT 5368709120, -- 容量上限（默认 5GB）
    used_bytes INTEGER NOT NULL DEFAULT 0,        -- 当前已用存储字节数
    file_count INTEGER NOT NULL DEFAULT 0,        -- 当前存储文件数
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

### 2. 路径映射表 (`path_providers` 与 `paths`)

记录每个文件的逻辑路径与实际存储位置的精确映射：

```sql
-- 多提供商路径索引（支持外部文件 ID）
CREATE TABLE IF NOT EXISTS path_providers (
    path TEXT PRIMARY KEY,                        -- 文件逻辑路径（如 "blog/2026/photo.jpg"）
    provider_id TEXT NOT NULL,                    -- 对应的 providers.id
    repo_id TEXT,                                 -- 兼容旧版 GitHub 仓库 ID
    size_bytes INTEGER,                           -- 文件大小
    hash TEXT,                                    -- SHA-256 哈希（用于全局去重）
    external_id TEXT,                             -- 提供商特有的外部标识
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (provider_id) REFERENCES providers(id)
);

-- GitHub 仓库路径表（保持向后兼容）
CREATE TABLE IF NOT EXISTS paths (
    path TEXT PRIMARY KEY,
    repo_id TEXT NOT NULL,
    size_bytes INTEGER,
    hash TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (repo_id) REFERENCES repos(id)
);
```

### 3. 系统配置表 (`system_config`)

保存当前活跃写目标及路由规则：

```sql
CREATE TABLE IF NOT EXISTS system_config (
    key TEXT PRIMARY KEY,                         -- 如 'route::current_write', 'route::read_rules'
    value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

---

## 支持的存储提供商（Storage Providers）

所有存储驱动均实现统一的 `StorageProvider` 接口（定义见 [src/providers/types.ts](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/providers/types.ts)），业务层与网关无感知底层差异。当前仅支持 GitHub 存储后端。

### 1. GitHub 存储提供商 (`github`)

- **驱动实现**：[src/providers/github/GitHubProvider.ts](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/providers/github/GitHubProvider.ts)
- **原理**：通过 GitHub REST API（Contents API / Git Data API）将文件以 Base64 编码提交到指定分支。
- **配置示例**：
  ```json
  {
    "owner": "my-org",
    "repo": "image-storage-01",
    "branch": "main",
    "tokenSecretName": "GITHUB_TOKEN"
  }
  ```
- **特性**：自动创建私有仓库、分支初始化（`.keep`）、SHA 校验与删除。

---

## 读写路由机制

### 1. 写入路由（Write Routing）

每次上传操作均写入唯一的**活跃写提供商（Current Write Provider）**：

1. **写目标解析**：从 D1 的 `system_config` 表读取 `route::current_write` 设定的提供商 ID。
2. **状态与容量校验**：
   - 检查提供商状态是否为 `active`。
   - 校验当前 `used_bytes + file_size` 是否超出 `capacity_limit_bytes`。
3. **熔断与自动切换**：若当前写提供商不可写或满容，系统自动切到下一个健康的 `active` 提供商；当所有存储后端均不可写时，返回 `503 Service Unavailable`。
4. **元数据原子入库**：上传成功后，原子写入 `path_providers` 与 `paths`，并累加该提供商的已用字节与文件计数。

### 2. 读取路由（Read Routing）

读取图片（`GET /{path}`）时，路由引擎按以下优先级解析源存储：

```
                [ GET /{path} 请求 ]
                         |
                         v
         +-------------------------------+
         |  1. 查询 D1 path_providers   |
         |     / paths 路径索引         |
         +-------------------------------+
                   |           |
               (命中)         (未命中)
                   |           |
                   v           v
           [ 定位对应 Provider ]   +-------------------------------+
                   |               |  2. 匹配 route::read_rules    |
                   |               |     前缀规则 (如 /blog/*)      |
                   |               +-------------------------------+
                   |                         |           |
                   |                     (命中)         (未命中)
                   |                         |           |
                   |                         v           v
                   |                 [ 路由至指定 Provider ]  [ 3. 回退至当前写 Provider ]
                   |                         |                      |
                   +-------------------------+----------------------+
                                             |
                                             v
                               [ 从对应存储获取并缓存 ]
```

---

## 文件迁移与重命名引擎

系统内置了基于任务状态机的异步文件移动/重命名引擎（[src/routes/admin/api/files/mutate.ts](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/routes/admin/api/files/mutate.ts)），确保大文件迁移与重命名操作的可靠性与幂等性。

### 迁移任务状态机 (`migration_tasks`)

```
 pending (任务创建)
    │
    ▼
 copied (已写入目标路径/存储)
    │
    ▼
 verified (校验目标文件完整性)
    │
    ▼
 src_deleted (成功删除旧源文件)
    │
    ▼
 indexed (D1 索引更新与用量统计平衡)
    │
    ▼
 done (清理旧路径边缘缓存并完成审计)
```

> 若执行过程中遇到超时或网络故障，任务会标记为 `failed` 并支持重试，同时不会提前删除源文件，确保数据零丢失。

---

## 跨仓库全量迁移（Repo Migration）

当单个 GitHub 仓库容量达到上限或需要整理归档时，可使用内置的跨仓库迁移服务（[src/services/repoMigration.ts](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/services/repoMigration.ts)）：

1. **发起迁移**：在管理面板中选择源仓库与目标仓库，或调用 `POST /admin/api/repos/:id/migrate`。
2. **状态流转**：源仓库自动标记为 `draining`（可读不可写），目标仓库接收新文件。
3. **断点续传**：利用 GitHub Tree API 遍历文件，逐个复制、验证并更新 D1 索引；若触发 GitHub 速率限制，任务会自动暂停并在下次 Cron 调度中自动恢复。
4. **清理与注销**：全量搬迁完成后，可安全删除或归档源仓库。

---

## 最佳实践与建议

1. **容量规划**：
   - GitHub 单仓库推荐上限为 **5GB**，避免单仓库历史 Commit 记录过大导致 API 响应减慢。
   - Google Drive 单盘容量建议规划在 15GB ~ 2TB 范围内。
2. **混合存储策略**：
   - 生产主站图片写入 GitHub 或 Google Drive。
   - 结合 Cloudflare R2 缓存层（`r2Cache`），高频访问图片由 R2 与 CDN 边缘节点直接命中，减少对后端 API 的请求配额消耗。
3. **D1 数据安全**：
   - 定期通过 `wrangler d1 export` 备份 D1 数据库。