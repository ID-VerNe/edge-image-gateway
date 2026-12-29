# API 参考

## 概览

所有 API 端点托管在 Cloudflare Workers 上。基础 URL 格式：

```
https://{你的域名}
```

---

## 图片访问

### 获取图片

```
GET /{path}
```

获取图片或其它文件的原始内容，支持实时图片缩放与格式转换。

**路径参数**

| 参数 | 说明 |
|------|------|
| `path` | 文件在存储后端中的路径，支持多级目录 |

**查询参数（图片处理）**

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `w` | number | 原图宽度 | 目标宽度（像素），允许范围 `16`–`4096`（越界自动收敛，非数字丢弃） |
| `h` | number | 原图高度 | 目标高度（像素），允许范围 `16`–`4096`（越界自动收敛，非数字丢弃） |
| `q` | number | `80` | WebP 输出质量（`1`–`100`，越界自动收敛）。支持仅传 `q`（如 `?q=80`）进行无缩放 WebP 重编码 |
| `fit` | string | `cover` | 缩放模式：`cover`（同时指定 `w` 和 `h` 时居中裁剪填充目标宽高）/ `contain` / `inside` / `fill`。仅在指定 `w` 或 `h` 时生效，无尺寸时会被自动丢弃 |
| `enlarge` | boolean | `false` | 是否允许放大超过原图尺寸（`1` / `true` 启用）。默认禁止放大（`cover` 在原图小于目标框时按目标宽高比等比缩小输出框后再居中裁剪）；无尺寸时会被自动丢弃 |

> 图片缩放处理支持通过 PHP 缩放微服务（`RESIZE_PHP_URL`）或 Cloudflare Worker 服务绑定（`IMAGE_RESIZE_WORKER`）进行，统一输出 WebP 格式，并自动缓存在 Cloudflare 边缘节点与 R2 缓存桶中。仅指定单边尺寸（如 `?w=300` 或 `?h=300`）时保持原图宽高比缩放且不裁剪。

**诊断响应头**

| 响应头 | 说明 |
|--------|------|
| `X-Transform-Adjusted` | 当查询参数在归一化阶段被收敛、取整或丢弃时返回（例如 `w:clamped=4096, fit:dropped`），不影响规范缓存键 |
| `X-Resize-Error` | 缩放后端在输入超出像素/尺寸上限（> 24MP 或 > 8000px）返回 HTTP 413 时附带 `input-too-large`，网关据此将其归类为 `unsupported`（1 天边缘缓存，不触发故障告警） |
| `X-Resize-Fallback` | 缩放降级回原图时的原因：`unsupported`（输入不支持或超限，缓存 1 天）/ `backend` / `auth` / `network`（故障降级，缓存 60 秒） |
| `X-Cache` | 缓存状态：`HIT` / `R2-HIT` / `MISS` / `UNSUPPORTED` / `SKIP` / `FALLBACK` |

**响应**

| 状态码 | 说明 |
|--------|------|
| `200 OK` | 图片内容，包含适当的 `Content-Type` 和缓存头 |
| `304 Not Modified` | 客户端缓存有效（支持 `If-None-Match` / `If-Modified-Since`） |
| `403 Forbidden` | 防盗链拦截或签名无效 |
| `404 Not Found` | 文件不存在 |
| `429 Too Many Requests` | 速率超限 |

**示例**

```bash
# 获取原图
curl https://image.example.com/images/photo.jpg

# 获取 200x200 居中裁剪缩略图（默认 fit=cover, q=80, 不放大）
curl "https://image.example.com/images/photo.jpg?w=200&h=200"

# 居中裁剪 + 指定质量
curl "https://image.example.com/images/photo.jpg?w=400&h=400&fit=cover&q=90"

# 仅重编码 WebP 质量（不改变尺寸）
curl "https://image.example.com/images/photo.jpg?q=80"

# 允许放大超出原图尺寸
curl "https://image.example.com/images/photo.jpg?w=1200&h=800&fit=cover&enlarge=1"
```

---

## 分享链接

### 生成临时分享重定向链接

```
GET /share/{path}
```

生成一个带 HMAC 签名和过期时间的临时分享重定向链接。

**查询参数**

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `expires` | number | 当前时间 + 7 天 | 过期 Unix 时间戳（秒） |
| `filename` | string | 原始文件名 | 下载时的文件名（触发下载） |

**响应**

```
HTTP/1.1 302 Found
Location: /images/photo.jpg?__share_sig=abc...&__share_exp=1717200000
```

**示例**

```bash
# 生成 24 小时后过期的分享链接
curl -v "https://image.example.com/share/images/photo.jpg?expires=$(( $(date +%s) + 86400 ))"
```

---

## 管理 API

管理 API 端点需要管理员认证，所有端点以 `/admin` 为前缀。

### 认证方式

管理面板与 API 支持以下认证方式：

1. **Cloudflare Access (Zero Trust)** — 自动识别 `Cf-Access-Authenticated-User-Email` 请求头与 HMAC 会话 Cookie。
2. **API 令牌（Bearer Token）** — 通过请求头 `Authorization: Bearer <token>` 认证。令牌存储在 D1 `auth_tokens` 表中，支持按权限（`read` / `write` / `delete`）、有效期限及路径前缀（`pathPrefix`）进行细粒度权限控制。

---

### 存储提供商管理（Storage Providers）

提供统一的多存储后端管理 API，支持 GitHub、Google Drive（OAuth 2.0）、S3 / Cloudflare R2 及 Memory 等存储提供商。

```
GET    /admin/api/providers                  # 列出所有存储提供商及当前写目标
POST   /admin/api/providers                  # 创建新存储提供商
PUT    /admin/api/providers/:id              # 更新存储提供商配置与容量
DELETE /admin/api/providers/:id              # 删除存储提供商（需无关联文件）
POST   /admin/api/providers/:id/route/write  # 切换当前活跃写入存储提供商
```

#### 1. 列出存储提供商

```http
GET /admin/api/providers
Authorization: Bearer <token>
```

**响应：**

```json
{
  "providers": [
    {
      "id": "github-main",
      "type": "github",
      "name": "GitHub Primary",
      "status": "active",
      "capacityLimitBytes": 5368709120,
      "usedBytes": 1048576,
      "fileCount": 42,
      "settings": {
        "owner": "my-org",
        "repo": "my-images",
        "branch": "main",
        "tokenSecretName": "GITHUB_TOKEN"
      }
    },
    {
      "id": "github-backup",
      "type": "github",
      "name": "GitHub Backup Storage",
      "status": "active",
      "capacityLimitBytes": 16106127360,
      "usedBytes": 5242880,
      "fileCount": 10,
      "settings": {
        "owner": "my-org",
        "repo": "image-storage-02",
        "branch": "main",
        "tokenSecretName": "GITHUB_TOKEN"
      }
    }
  ],
  "currentWriteId": "github-main"
}
```

#### 2. 创建存储提供商

```http
POST /admin/api/providers
Authorization: Bearer <token>
Content-Type: application/json

{
  "id": "github-backup",
  "type": "github",
  "name": "GitHub Backup Storage",
  "status": "active",
  "capacityLimitBytes": 16106127360,
  "settings": {
    "owner": "my-org",
    "repo": "image-storage-02",
    "branch": "main",
    "tokenSecretName": "GITHUB_TOKEN"
  }
}
```

**支持的 Provider 类型与配置字段：**

| 类型 (`type`) | 说明 | `settings` 常见配置项 |
|---------------|------|-----------------------|
| `github` | GitHub 仓库后端 | `owner`, `repo`, `branch`, `tokenSecretName` |

#### 3. 更新存储提供商

```http
PUT /admin/api/providers/:id
Authorization: Bearer <token>
Content-Type: application/json

{
  "name": "GitHub Primary (Expanded)",
  "capacityLimitBytes": 10737418240,
  "status": "active",
  "settings": {
    "owner": "my-org",
    "repo": "my-images",
    "branch": "main",
    "tokenSecretName": "GITHUB_TOKEN"
  }
}
```

#### 4. 删除存储提供商

```http
DELETE /admin/api/providers/:id
Authorization: Bearer <token>
```

> **注意**：如果该提供商下在 `path_providers` 表中仍有关联文件，接口将返回 `409 Conflict` 错误，需先迁移或删除文件后方可注销。

#### 5. 切换活跃写提供商

```http
POST /admin/api/providers/:id/route/write
Authorization: Bearer <token>
```

**响应：**

```json
{
  "success": true,
  "currentWriteId": "gdrive-backup"
}
```

---

### 仓库管理（GitHub Repositories）

针对 GitHub 存储后端的专用管理端点（与存储提供商机制保持兼容）：

```
GET    /admin/api/repos                  # 列出所有 GitHub 仓库及写目标
POST   /admin/api/repos                  # 注册/自动创建 GitHub 仓库
PUT    /admin/api/repos/:id              # 更新仓库配置
DELETE /admin/api/repos/:id              # 删除仓库配置
POST   /admin/api/repos/route/write      # 切换写仓库
POST   /admin/api/repos/:id/sync         # 从 GitHub 同步仓库文件统计
POST   /admin/api/repos/:id/migrate      # 启动跨仓库数据迁移任务
GET    /admin/api/repos/migrations/:jobId # 查询迁移任务进度
POST   /admin/api/repos/migrations/:jobId/resume # 恢复暂停的迁移任务
```

---

### 上传（管理面板与 API）

```http
POST /admin/api/upload
Authorization: Bearer <token>
Content-Type: multipart/form-data
```

**请求头：**

| 头 | 值 | 说明 |
|----|----|------|
| `Authorization` | `Bearer <token>` | 管理 API 令牌认证 |
| `Content-Type` | `multipart/form-data` | 表单上传 |

**请求体（multipart/form-data）：**

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `file` | File | 是 | 上传的图片文件（最大 25MB） |
| `targetDir` | string | 否 | 目标目录（不含文件名），如 `blog/2025`。若留空则上传至根目录 |
| `dedupe` | string | 否 | 去重策略，默认为 `reuse`（SHA-256 哈希匹配时直接复用已有文件） |

**上传核心特性：**

1. **自动前缀约束（Token `pathPrefix`）**：如果使用的 API 令牌配置了 `pathPrefix`（如 `/photos/`），若请求未指定 `targetDir`，系统会自动将图片归档至该前缀目录；若指定了 `targetDir`，则该目录必须位于 `pathPrefix` 之下，否则返回 `403 Forbidden`。
2. **SHA-256 哈希去重**：上传时自动计算图片内容 SHA-256 哈希。若开启 `dedupe=reuse` 且 D1 中已存在相同哈希的文件，且源存储中文件有效，则直接返回已存在的文件链接，并在响应中将 `deduplicated` 标记为 `true`。
3. **隐私元数据剥离**：自动剥离 EXIF 等隐私元数据。
4. **格式魔数校验**：严格校验图片内容文件头 Magic Bytes，防止扩展名伪造。

**成功响应（200 OK）：**

```json
{
  "url": "https://{你的域名}/blog/2025/photo-a1b2-xyz123.jpg",
  "fullUrl": "https://{你的域名}/blog/2025/photo-a1b2-xyz123.jpg",
  "path": "blog/2025/photo-a1b2-xyz123.jpg",
  "repo": "github-main",
  "size": 102400,
  "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "uploadedAt": "2026-08-28T08:00:00.000Z",
  "deduplicated": false
}
```

> **提示**：通过 API 请求（携带 `Authorization` 头）时，`url` 字段会自动填充为完整的绝对 URL（与 `fullUrl` 一致），方便客户端直接提取使用。

---

### 文件管理（Files）

```
GET    /admin/api/files                     # 列出目录文件（支持 prefix 参数）
POST   /admin/api/files/mkdir               # 新建目录
DELETE /admin/api/files/{path}              # 删除单个文件
DELETE /admin/api/files/{path}?type=dir&confirm=true # 批量递归删除目录
POST   /admin/api/files/mutate              # 文件重命名/变更
POST   /admin/api/files/{path}/move         # 移动文件至目标目录
GET    /admin/api/files/migrations/:id      # 查询文件移动/重命名异步任务状态
POST   /admin/api/files/sign                # 生成带签名的临时访问 URL
```

#### 1. 列出文件

```http
GET /admin/api/files?prefix=blog/2025
Authorization: Bearer <token>
```

#### 2. 创建目录

```http
POST /admin/api/files/mkdir
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "blog/2025/travel"
}
```

#### 3. 删除文件或目录

- **删除单个文件**：
  ```http
  DELETE /admin/api/files/blog/2025/photo.jpg
  Authorization: Bearer <token>
  ```

- **删除目录**：
  ```http
  DELETE /admin/api/files/blog/2025?type=dir&confirm=true
  Authorization: Bearer <token>
  ```
  > 目录删除单次请求最多支持删除 50 个文件，执行成功后将同时清理 D1 索引与边缘缓存。

#### 4. 移动与重命名文件

- **移动文件（`POST /admin/api/files/{path}/move`）**：
  ```http
  POST /admin/api/files/images/photo.jpg/move
  Authorization: Bearer <token>
  Content-Type: application/json

  {
    "targetDir": "archived/2025"
  }
  ```
  响应返回异步任务 ID：`{ "success": true, "taskId": "550e8400-...", "status": "pending" }`。

- **重命名文件（`POST /admin/api/files/mutate`）**：
  ```http
  POST /admin/api/files/mutate
  Authorization: Bearer <token>
  Content-Type: application/json

  {
    "action": "rename",
    "path": "images/old-name.jpg",
    "newPath": "images/new-name.jpg"
  }
  ```

#### 5. 查询文件移动任务状态

```http
GET /admin/api/files/migrations/:id
Authorization: Bearer <token>
```

**响应：**

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "sourcePath": "images/old-name.jpg",
  "targetPath": "images/new-name.jpg",
  "status": "done",
  "fileSize": 102400,
  "startTime": 1717200000000,
  "lastUpdate": 1717200002000
}
```

任务状态流转：`pending` → `copied` → `verified` → `src_deleted` → `indexed` → `done`（失败时为 `failed`）。

#### 6. 生成签名访问链接

```http
POST /admin/api/files/sign
Authorization: Bearer <token>
Content-Type: application/json

{
  "path": "/private/document.jpg",
  "expires": 86400
}
```

**响应：**

```json
{
  "success": true,
  "sig": "a1b2c3d4...",
  "exp": 1717286400,
  "url": "https://{你的域名}/private/document.jpg?sig=a1b2c3d4...&exp=1717286400"
}
```

---

### 数据回填（Backfill）端点说明

```http
POST /admin/api/backfill/start
```

> **说明（已停用 / Deprecated）**：
> Edge Image Gateway 已全面切换为 Cloudflare D1 作为主存储数据库（包括路径映射、提供商元数据、API 令牌及审计日志），已彻底移除对 KV 的元数据存储依赖。
> 因此 `/admin/api/backfill/start` 端点已停用，调用时将返回 HTTP 400 状态码：
> ```json
> {
>   "success": false,
>   "error": "KV backfill is no longer available. All data is D1-only."
> }
> ```

---

### 系统统计与监控

```http
GET /admin/api/stats
Authorization: Bearer <token>
```

**响应：**

```json
{
  "totalRepos": 3,
  "totalFiles": 1250,
  "totalSizeBytes": 2147483648,
  "totalSizeFormatted": "2.00 GB",
  "repos": [
    {
      "id": "github-main",
      "fileCount": 500,
      "sizeBytes": 1073741824,
      "sizeFormatted": "1.00 GB",
      "capacityPercent": 20.0
    }
  ]
}
```

---

### 审计日志（Audit Logs）

```http
GET /admin/api/audit?limit=50
Authorization: Bearer <token>
```

**响应：**

```json
{
  "entries": [
    {
      "id": 1,
      "ts": "2026-08-28T08:00:00.000Z",
      "action": "UPLOAD_FILE",
      "user_email": "admin@example.com",
      "ip": "203.0.113.1",
      "details": "{\"path\":\"blog/photo.jpg\",\"size\":102400,\"repoId\":\"github-main\"}"
    }
  ]
}
```

---

### 边缘缓存清理

```http
POST /admin/api/cache/purge
Authorization: Bearer <token>
```

调用 Cloudflare 官方 API 触发全局缓存清除（需配置 `CF_ZONE_ID` 和 `CF_API_TOKEN`）。

---

## 健康检查

```http
GET /healthz
```

无需认证，返回系统健康状态与 GitHub API 速率限制指标。

**响应：**

```json
{
  "ok": true,
  "version": "1.0.0",
  "status": "ok",
  "env_configured": true,
  "config": "valid",
  "githubRate": [
    {
      "repo": "github-main",
      "limit": 5000,
      "remaining": 4980,
      "reset": 1717200000
    }
  ],
  "features": {
    "signature": true,
    "referer_protection": true
  }
}
```

---

## 状态码汇总

| HTTP 状态码 | 含义 | 常见原因 |
|-------------|------|----------|
| `200` | 成功 | 请求处理成功 |
| `302` | 重定向 | 分享链接生成重定向 |
| `304` | 未修改 | 客户端浏览器缓存有效 |
| `400` | 请求错误 | 参数缺失、魔数校验失败或路径非法 |
| `401` | 未授权 | 缺少认证信息或 Session 过期 |
| `403` | 禁止访问 | 签名无效、超出 Token `pathPrefix` 范围或防盗链拦截 |
| `404` | 不存在 | 文件或路径不存在 |
| `409` | 资源冲突 | 删除提供商时仍有文件映射，或 ID 已存在 |
| `413` | 请求体过大 | 上传文件超过 25MB |
| `429` | 请求过多 | 触发速率限制 |
| `500` | 服务器错误 | 存储提供商后端或内部执行异常 |
| `502` | 网关错误 | 源站或图片缩放服务无响应 |
| `503` | 服务不可用 | 所有写存储提供商均不可用 |