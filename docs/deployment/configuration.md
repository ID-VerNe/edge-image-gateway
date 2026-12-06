# 配置说明

## 概览

Edge Image Gateway 的配置分为三个层次：

1. **环境变量 / Secrets** — 在 `wrangler.toml` 或 Cloudflare Dashboard / CLI 中配置
2. **D1 动态配置** — 通过管理面板或直接操作 D1 数据库的运行时配置（元数据与路由配置的唯一真实来源）
3. **wrangler 配置** — Workers 部署配置文件，包含 D1 数据库、R2 缓存桶、服务绑定（Service Bindings）及环境隔离

---

## 环境变量与 Secrets

### 必需变量

| 变量 / Secret | 类型 | 说明 | 示例 |
|---|---|---|---|
| `ENVIRONMENT` | 明文 | 运行环境标识（`production` 或 `development`）。生产环境下自动隐藏错误堆栈 | `production` |
| `GITHUB_USER` | 明文 | 默认 GitHub 用户名或组织名（作为默认存储后端兜底） | `ID-VerNe` |
| `GITHUB_REPO` | 明文 | 默认 GitHub 仓库名 | `picbed-storage` |
| `GITHUB_BRANCH` | 明文 | 仓库分支 | `main` |
| `GITHUB_TOKEN` | **Secret** | GitHub Personal Access Token，需具备 `repo` / `Contents` 读写权限 | `ghp_xxx` |
| `SIGN_SECRET` | **Secret** | HMAC-SHA256 签名密钥（至少 16 字符），用于上传鉴权与临时分享链接 | 随机强字符串 |

---

### 可选变量与 Secrets

| 变量 / Secret / 绑定 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `ALLOWED_REFERERS` | 明文 | `*`（允许所有） | 防盗链白名单，多个域名以逗号分隔（如 `https://example.com,https://blog.example.com`）。设为空字符串时仅允许无 Referer 的直接请求 |
| `CACHE_TTL_SECONDS` | 明文 | `604800` | CDN 边缘及浏览器成功响应的缓存时间（秒），默认 7 天 |
| `ENABLE_SIGNATURE` | 明文 | `false` | 是否全局强制启用写操作签名认证。设为 `true` 后所有上传/删除操作必须携带有效 HMAC 签名 |
| `RATE_LIMIT_PER_MIN` | 明文 | `600` | 公共图片访问流量的 IP 速率限制（每分钟每 IP 最大请求数） |
| `ADMIN_RATE_LIMIT_PER_MIN` | 明文 | `120` | 管理端 API (`/admin/*`) 的独立限流阈值，防止高频攻击或误伤批量操作 |
| `APP_TITLE` | 明文 | `Edge Image Gateway` | 网关首页与管理面板展示标题 |
| `APP_DESCRIPTION` | 明文 | `Ready to serve images.` | 首页副标题与描述文字 |
| `APP_URL` | 明文 | 无 | 网关部署的完整根 URL（如 `https://img.example.com`），用于生成绝对图片链接与 OpenAPI 规范 |
| `ADMIN_EMAILS` | 明文 | 无 | 管理员邮箱白名单（逗号分隔），用于 Cloudflare Access (Zero Trust) 身份认证匹配 |
| `EMERGENCY_LOCKDOWN` | 明文 | `false` | 紧急熔断开关。设为 `true` 后立即拒绝所有写操作与迁移任务（返回 503） |
| `RESIZE_PHP_URL` | 明文 | 无 | 外部 PHP / libvips 图片缩放服务地址（如 `https://resize-proxy.example.com/resize`）。配置后优先将大分辨率图片交由外部服务处理以规避 Workers CPU 限制 |
| `IMAGE_RESIZE_WORKER` | **绑定** | 无 | 服务绑定（Service Binding），绑定至独立的纯 JS 图片缩放 Worker (`image-resize-worker`)，替代收费的 Cloudflare Image Resizing |
| `RESIZE_API_KEY` | **Secret** | 无 | 图片缩放服务的通信鉴权密钥（作为 `X-Api-Key` 请求头注入到缩放 Worker 或 PHP 代理请求中） |
| `GOOGLE_DRIVE_CLIENT_ID` | **Secret** | 无 | Google Drive OAuth 2.0 客户端 ID，用于 Google Drive 存储后端 |
| `GOOGLE_DRIVE_CLIENT_SECRET` | **Secret** | 无 | Google Drive OAuth 2.0 客户端密钥 |
| `GOOGLE_DRIVE_REFRESH_TOKEN` | **Secret** | 无 | Google Drive OAuth 2.0 长期刷新令牌 (Refresh Token) |
| `ADMIN_TOTP_SECRET` | **Secret** | 无 | 管理面板 TOTP 双因素认证密钥（Base32 格式），未配置 Zero Trust 时的备用认证方式 |
| `CF_ZONE_ID` | 明文 | 无 | Cloudflare Zone ID，配合 `CF_API_TOKEN` 实现管理端一键 Purge 缓存 |
| `CF_API_TOKEN` | **Secret** | 无 | Cloudflare API Token（需具备 `Cache Purge` 权限） |
| `SENTRY_DSN` | **Secret** | 无 | Sentry DSN，用于生产环境未捕获异常上报 |
| `TELEGRAM_BOT_TOKEN` | **Secret** | 无 | Telegram Bot Token，用于发送系统告警与缩放故障通知 |
| `TELEGRAM_CHAT_ID` | **Secret** | 无 | Telegram 目标 Chat/Channel ID，与 `TELEGRAM_BOT_TOKEN` 必须成对配置 |
| `ANALYTICS_ENGINE` | **绑定** | 无 | Cloudflare Analytics Engine 数据集绑定，用于吞吐量与请求量指标分析 |
| `REPO_REGISTRY` | **KV 绑定** | - | **⚠️ 已弃用 (DEPRECATED)**：系统已全面迁移至 D1 数据库作为单一真实源，KV 不再用于仓库元数据存储，建议从配置中移除 |

---

## 在 wrangler.toml 中配置

参考项目的 [wrangler.toml.example](../../wrangler.toml.example) 与实际配置文件 `wrangler.toml`：

```toml
name = "picbed-cf-github"
main = "src/index.ts"
compatibility_date = "2024-05-31"
compatibility_flags = ["nodejs_compat"]

# 1. D1 数据库（核心主数据库，必须绑定）
[[d1_databases]]
binding = "DB"
database_name = "img-host"
database_id = "your-d1-database-id"

# 2. R2 存储桶（用于缩放图片变体缓存）
[[r2_buckets]]
binding = "CACHE_BUCKET"
bucket_name = "img-host-cache"

# 3. 独立纯 JS 图片缩放 Worker 服务绑定（替代 Cloudflare 付费 Image Resizing）
services = [
  { binding = "IMAGE_RESIZE_WORKER", service = "img-resize-worker" }
]

# 4. 环境变量（全局默认 / 开发环境）
[vars]
ENVIRONMENT = "development"
GITHUB_USER = "ID-VerNe"
GITHUB_REPO = "picbed-storage"
GITHUB_BRANCH = "main"
APP_TITLE = "VerNe's Image Host"
APP_DESCRIPTION = "Ready to serve images from private storage."
EMERGENCY_LOCKDOWN = "false"
ADMIN_EMAILS = "admin@example.com"
ALLOWED_REFERERS = "example.com,blog.example.com"
CACHE_TTL_SECONDS = "604800"
ENABLE_SIGNATURE = "true"
RATE_LIMIT_PER_MIN = "600"
ADMIN_RATE_LIMIT_PER_MIN = "120"
# RESIZE_PHP_URL = "https://your-server.com/resize.php"

# 5. 生产环境隔离配置
[env.production]
name = "img-proxy"
compatibility_flags = ["nodejs_compat"]
routes = [{ pattern = "img.example.com", custom_domain = true }]

d1_databases = [
  { binding = "DB", database_name = "img-host", database_id = "your-production-d1-id" }
]

r2_buckets = [
  { binding = "CACHE_BUCKET", bucket_name = "img-host-cache" }
]

services = [
  { binding = "IMAGE_RESIZE_WORKER", service = "img-resize-worker" }
]

[env.production.vars]
ENVIRONMENT = "production"
GITHUB_USER = "ID-VerNe"
GITHUB_REPO = "picbed-storage"
GITHUB_BRANCH = "main"
APP_TITLE = "VerNe's Image Host"
APP_DESCRIPTION = "Ready to serve images from private storage."
EMERGENCY_LOCKDOWN = "false"
ADMIN_EMAILS = "admin@example.com"
ALLOWED_REFERERS = "example.com,blog.example.com"
CACHE_TTL_SECONDS = "604800"
ENABLE_SIGNATURE = "true"
RATE_LIMIT_PER_MIN = "600"
ADMIN_RATE_LIMIT_PER_MIN = "120"
RESIZE_PHP_URL = "https://resize-proxy.example.com/resize"

[observability.logs]
enabled = true
invocation_logs = true
```

### Secrets 设置命令

所有敏感信息必须使用 `pnpm exec wrangler secret put` 写入 Cloudflare 密钥管理：

```bash
# 核心秘钥
pnpm exec wrangler secret put GITHUB_TOKEN --env production
pnpm exec wrangler secret put SIGN_SECRET --env production

# 图片缩放安全通信 Key
pnpm exec wrangler secret put RESIZE_API_KEY --env production

# Google Drive 存储提供商凭证（若启用 Google Drive 后端）
pnpm exec wrangler secret put GOOGLE_DRIVE_CLIENT_ID --env production
pnpm exec wrangler secret put GOOGLE_DRIVE_CLIENT_SECRET --env production
pnpm exec wrangler secret put GOOGLE_DRIVE_REFRESH_TOKEN --env production

# 管理认证与运维监控
pnpm exec wrangler secret put ADMIN_TOTP_SECRET --env production
pnpm exec wrangler secret put CF_API_TOKEN --env production
pnpm exec wrangler secret put TELEGRAM_BOT_TOKEN --env production
pnpm exec wrangler secret put TELEGRAM_CHAT_ID --env production
pnpm exec wrangler secret put SENTRY_DSN --env production

# 查看已设置的 Secrets 列表（不输出明文内容）
pnpm exec wrangler secret list --env production
```

---

## R2 生命周期规则（手工步骤，必需）

R2 **不会**因为对象 metadata 里的时间戳过期而自动删除对象，桶默认只增不减。图片变体（`v2/{path}?w=...`）以 `immutable` + 7 天写入，如果桶上不配置 lifecycle rule，长期运行后桶会持续增长直至配额耗尽 —— 此时 `put` 会全部失败（现已通过 `alertThrottled('r2_put_failed', ...)` 告警，但数据仍写不进去），表现为缓存命中率持续下滑。

> `wrangler` 目前不支持声明式管理 R2 lifecycle rule，必须在 Dashboard 手工配置；**新建桶 / 新建环境时需要重做一次**。

### 配置步骤

1. 登录 Cloudflare Dashboard → **R2 Object Storage**
2. 进入图片缓存桶（默认 `img-host-cache`，对应 `wrangler.toml` 中的 `CACHE_BUCKET` 绑定）
3. 切换到 **Settings** → **Object lifecycle rules** → **Add rule**
4. 按下表填写：

| 字段 | 值 | 说明 |
|---|---|---|
| Rule name | `expire-image-variants-30d` | 任意可辨识名称 |
| Prefix | `v2/` | 只作用于当前变体前缀，不影响其它前缀对象 |
| Condition | `Delete objects after 30 days` | 按**对象年龄**（创建时长）判定（R2 不支持按 last access 淘汰） |
| Status | Enabled | 保存后**异步**生效，通常在 24 小时内开始回收，不是即时删除 |

5. 若桶中仍残留旧版本变体（`v1/` 前缀），可再加一条同参数、Prefix 为 `v1/` 的规则；确认无残留后即可删除该规则。

### 注意事项

- 规则按**对象年龄**判定：存量对象只要已满 30 天，也会被回收（不需要重新写入）；但回收是**异步**的，官方口径为「通常在 24 小时内完成」，「桶内对象数量多时可能更久」 —— R2 不承诺固定调度周期，别把「一天」当硬上界。
- TTL 应与业务预期对齐：变体是可随时重建的派生数据，生命周期不应短于 `CACHE_TTL_SECONDS`（默认 `604800` 秒 = 7 天），否则边缘缓存仍在命中而 R2 已删除，会造成无谓回源。
- 调整 TTL 无需重新部署 Worker，规则在桶级别生效；但变更同样是**异步**生效，存量对象可能先经历一段延迟，不是立即回收。

---

## 数据库架构与 D1 动态配置

项目所有元数据、多后端提供商注册、文件路径索引、变体缓存及审计日志均由 Cloudflare D1 关系型数据库统一存储（定义于 [scripts/schema.sql](../../scripts/schema.sql)）。

### D1 数据表说明

| 表名 | 用途说明 | 核心字段 |
|---|---|---|
| `repos` | GitHub 存储仓库注册表（多仓库支持） | `id`, `owner`, `name`, `branch`, `status` (`active`/`readonly`/`draining`/`archived`), `capacity_limit_bytes`, `used_bytes`, `file_count`, `token_secret_name` |
| `paths` | 文件路径索引热表（URL 路径 → 目标仓库） | `path` (主键), `repo_id`, `size_bytes`, `hash`, `created_at` |
| `providers` | 统一可插拔存储提供商表（当前仅支持 GitHub） | `id` (主键), `type` (`github`), `name`, `config` (JSON 格式配置), `status`, `capacity_limit_bytes`, `used_bytes`, `file_count` |
| `path_providers` | 提供商级别的文件路径映射（支持外部文件 ID） | `path` (主键), `provider_id`, `repo_id`, `size_bytes`, `hash`, `external_id` |
| `migration_tasks` | 跨仓库/跨存储提供商异步迁移任务追踪 | `id`, `source_path`, `target_path`, `status` (`pending`/`copied`/`verified`/`src_deleted`/`indexed`/`done`/`failed`), `file_size`, `source_repo_id`, `target_repo_id`, `error`, `start_time`, `last_update` |
| `cache_variants` | 图片缩放变体 URL 跟踪表（用于精准联动清缓存） | `id`, `path`, `variant_url`, `created_at` |
| `auth_tokens` | 管理端 API 访问令牌与细粒度权限控制 | `token` (主键), `name`, `permissions` (JSON 数组), `path_prefix`, `created_at`, `expires_at`, `last_used_at` |
| `audit_logs` | 管理操作与安全事件不可篡改审计日志 | `id`, `ts`, `action`, `user_email`, `ip`, `details` (JSON), `created_at` |
| `system_config` | 系统动态配置表（读写路由、功能开关等） | `key` (主键), `value`, `updated_at` |

### 动态配置管理示例

无需重新部署 Worker 即可通过管理面板或 D1 SQL 调整系统运行时行为：

```bash
# 1. 查询当前多存储提供商状态
pnpm exec wrangler d1 execute img-host --command "SELECT id, type, name, status, used_bytes, capacity_limit_bytes FROM providers;" --env production

# 2. 查看当前文件路径与提供商映射
pnpm exec wrangler d1 execute img-host --command "SELECT path, provider_id, external_id, size_bytes FROM path_providers LIMIT 10;" --env production

# 3. 检查迁移任务执行进度
pnpm exec wrangler d1 execute img-host --command "SELECT id, status, source_repo_id, target_repo_id, start_time, last_update FROM migration_tasks ORDER BY last_update DESC LIMIT 5;" --env production

# 4. 查看缓存变体记录
pnpm exec wrangler d1 execute img-host --command "SELECT path, variant_url FROM cache_variants LIMIT 10;" --env production

# 5. 查看审计日志
pnpm exec wrangler d1 execute img-host --command "SELECT ts, action, user_email, ip FROM audit_logs ORDER BY ts DESC LIMIT 10;" --env production
```

---

## 配置自检与验证

系统启动时会自动调用 Zod 校验模块（[src/utils/configCheck.ts](../../src/utils/configCheck.ts)）检查配置合法性：

1. **成对配置检查**：
   - `TELEGRAM_BOT_TOKEN` 与 `TELEGRAM_CHAT_ID` 必须成对提供。
   - `CF_ZONE_ID` 与 `CF_API_TOKEN` 必须成对提供。
2. **密钥长度限制**：`SIGN_SECRET` 必须至少 16 个字符。
3. **环境与限流**：`ENVIRONMENT` 必须为 `production` 或 `development`，`RATE_LIMIT_PER_MIN` 必须为正整数。

### 部署后验证端点

| 端点 | 验证方法与内容 |
|---|---|
| `/healthz` | 检查配置状态：`curl https://{域名}/healthz`，确认 `ok: true`、`config: "valid"` 及各特性开启状态 |
| `/` | 验证首页渲染正常，`APP_TITLE` / `APP_DESCRIPTION` 正确加载 |
| `/admin` | 验证管理面板权限与认证（Access / TOTP） |
| `/{path}` | 验证原图拉取与防盗链规则 |
| `/{path}?w=300` | 验证图片缩放管线正常，检查响应头中无 `X-Resize-Fallback` 告警头 |

---

## 常见配置故障排查

| 故障症状 | 可能原因 | 解决处置 |
|---|---|---|
| `/healthz` 返回 `config: invalid` | `SIGN_SECRET` 不足 16 字符，或 TG/CF 配置未成对 | 执行 `pnpm exec wrangler secret put SIGN_SECRET --env production`，补齐缺失配置 |
| 缩放响应带 `X-Resize-Fallback: auth` | `RESIZE_API_KEY` 与缩放端 key 不一致 | 重新设置 `RESIZE_API_KEY` Secret 确保与缩放后端匹配 |
| 缩放响应带 `X-Resize-Fallback: backend` | 缩放 Worker/PHP 服务返回 5xx 或处理超时 | 检查 `IMAGE_RESIZE_WORKER` 绑定或 `RESIZE_PHP_URL` 服务的连通性 |
| Google Drive 请求返回 401/403 | OAuth Refresh Token 失效或 Client ID/Secret 错误 | 重新生成并在生产环境注入 `GOOGLE_DRIVE_REFRESH_TOKEN` |
| 管理 API 频繁返回 429 | 管理端请求超出 `ADMIN_RATE_LIMIT_PER_MIN` | 在 `wrangler.toml` 中适当调大 `ADMIN_RATE_LIMIT_PER_MIN`（如 `300`） |
| 修改配置后线上未生效 | 环境变量或 bindings 修改后未执行部署 | 执行 `pnpm exec wrangler deploy --env production` 重新发布 |