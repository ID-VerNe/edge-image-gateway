# 部署指南

## 前置准备

### 1. 账号与开发环境准备

1. **Cloudflare 账号**：访问 [dash.cloudflare.com](https://dash.cloudflare.com/) 注册并登录。
2. **Node.js 与 pnpm**：
   - Node.js >= 22（推荐 22+ LTS，wrangler 要求 >= 22.0.0）
   - 全局安装 pnpm：`npm install -g pnpm`
   - 全局或本地安装 wrangler 并登录：
     ```bash
     pnpm add -g wrangler
     pnpm exec wrangler login
     ```

### 2. 创建 GitHub 存储仓库与 Token

1. 在 GitHub 上创建私有仓库（如 `picbed-storage`），建议设为 Private 保护数据。
2. 生成 Personal Access Token（PAT）：
   - 访问 GitHub **Settings → Developer settings → Personal access tokens → Fine-grained tokens**（或 Classic Token）。
   - 权限选择：`Contents` (Read & Write) 与 `Metadata` (Read-only)。
   - 仓库范围：限定为刚创建的图床存储仓库。

### 3. 创建 Cloudflare D1 数据库（必须）

D1 关系型数据库是 Edge Image Gateway 的**唯一主元数据源**（存储仓库信息、提供商配置、路径索引、审计日志、迁移任务等）：

```bash
# 创建生产环境 D1 数据库
pnpm exec wrangler d1 create img-host

# 输出示例:
# ✅ Successfully created DB 'img-host'
# [[d1_databases]]
# binding = "DB"
# database_name = "img-host"
# database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
```

将输出的 `database_id` 填入 `wrangler.toml` 的 `[[d1_databases]]` 中。

> [!NOTE]
> **关于 KV 命名空间**：旧版本使用的 `REPO_REGISTRY` KV 绑定已**弃用 (DEPRECATED)**。所有元数据、配置和路径索引均已迁移至 D1 数据库。生产环境无需创建元数据 KV。

### 4. 创建 Cloudflare R2 存储桶（可选，推荐）

用于缓存图片缩放变体与加速分发，降低源端 GitHub API 请求频率：

```bash
pnpm exec wrangler r2 bucket create img-host-cache
```

将 bucket 名称配置到 `wrangler.toml` 的 `[[r2_buckets]]` 中。

### 5. 准备图片缩放方案（纯 JS Worker 或 PHP 代理）

项目支持免付费 Cloudflare Image Resizing 方案：

1. **方案 A：独立缩放 Worker（默认推荐）**
   - 项目内置 [workers/image-resize-worker](../../workers/image-resize-worker/)（WASM 解码/编码 + SIMD128 缩放 + EXIF 自动定向 + 静态 WebP 直通）。
   - 在主项目中配置 Service Binding：
     ```toml
     services = [
       { binding = "IMAGE_RESIZE_WORKER", service = "img-resize-worker" }
     ]
     ```
2. **方案 B：外部 PHP 缩放代理（适用于 24MP+ 高清大图）**
   - 部署 PHP 缩放服务端（`workers/image-resize-worker/php/resize.php`）及代理 Worker（[workers/resize-proxy](../../workers/resize-proxy/)），在 `wrangler.toml` 中配置 `RESIZE_PHP_URL = "https://resize-proxy.example.com/resize"`。
   - 配置通信鉴权 Secret：`pnpm exec wrangler secret put RESIZE_API_KEY --env production`。

---

## 部署步骤

### 1. 克隆项目并安装依赖

```bash
git clone <repo-url>
cd edge-image-gateway
pnpm install
```

### 2. 配置 wrangler.toml

```bash
cp wrangler.toml.example wrangler.toml
```

编辑 `wrangler.toml`，配置 D1 数据库 ID、R2 缓存桶名称、自定义域名及基础环境变量。

### 3. 配置 Secrets

使用 `pnpm exec wrangler secret put` 写入所有私密配置：

```bash
# 1. 核心存储与签名
pnpm exec wrangler secret put GITHUB_TOKEN --env production
pnpm exec wrangler secret put SIGN_SECRET --env production

# 2. 图片缩放认证密钥（与 resize-worker 或 PHP 服务一致）
pnpm exec wrangler secret put RESIZE_API_KEY --env production

# 3. Cloudflare Access JWT 校验配置（用于 /admin 浏览器登录）
pnpm exec wrangler secret put CF_ACCESS_TEAM_DOMAIN --env production
pnpm exec wrangler secret put CF_ACCESS_AUD --env production

# 4. 缓存清理与告警监控
pnpm exec wrangler secret put CF_API_TOKEN --env production
pnpm exec wrangler secret put TELEGRAM_BOT_TOKEN --env production
pnpm exec wrangler secret put TELEGRAM_CHAT_ID --env production
pnpm exec wrangler secret put SENTRY_DSN --env production
```

### 4. 初始化与迁移 D1 数据库 Schema

在首次部署前，必须执行建表脚本 [scripts/schema.sql](../../scripts/schema.sql)：

```bash
pnpm exec wrangler d1 execute img-host --file=scripts/schema.sql --env production
```

该脚本将自动初始化 `repos`、`paths`、`providers`、`path_providers`、`migration_tasks`、`cache_variants`、`auth_tokens`、`audit_logs` 和 `system_config` 等核心表。

若是从旧版本升级已有 D1 数据库，在部署新版 Worker 之前请按顺序执行增量迁移脚本：

```bash
# 1. 幂等补充缺失索引
pnpm exec wrangler d1 execute img-host --file=scripts/migrations/001_add_missing_indexes.sql --env production

# 2. 为 migration_tasks 补充累计进度字段（total_files / migrated_files / failed_files，仅需执行一次）
pnpm exec wrangler d1 execute img-host --file=scripts/migrations/002_add_migration_task_progress.sql --env production
```

### 5. 部署到生产环境

```bash
# 若修改过管理面板样式或脚本，先重新生成哈希静态产物
pnpm build:admin-assets

# 发布到生产环境
pnpm exec wrangler deploy --env production
```

部署成功后，控制台将输出绑定的 Worker 访问 URL 或自定义域名。

### 6. 验证部署与 GitHub Actions 自动化发布

推送至 `master` 分支并配置完部署 Secrets（可存放在 `production` 环境 Secrets 或仓库 Secrets 中）后，[`.github/workflows/deploy.yml`](../../.github/workflows/deploy.yml) 会自动执行生产部署：

1. **GitHub `production` 环境门禁与密钥校验**：`deploy` 任务绑定了 `production` 环境（关联线上地址 `https://img.yuuverne.site`），可在 GitHub 仓库的 **Settings → Environments → production** 中配置部署 Secrets、审批人（Required reviewers）或等待计时器，并保留完整的部署历史记录；也兼容 **Settings → Secrets and variables → Actions** 中的仓库 Secrets。
2. **自动化 `/healthz` 探针**：在 `wrangler deploy --env production` 完成后，CI 会对 `https://img.yuuverne.site/healthz` 执行带有限次重试与退避的 HTTP GET 探测，严格要求返回 **HTTP 200 且 JSON 响应体中 `ok === true`**。若返回 `ok: false`（如缺失绑定或密钥导致 `status: "config_error"`）、非 200 状态码或超时，部署任务会输出不含敏感值的 `status` 与 `issues` 诊断信息并置为失败。

手动验证时也可执行：

```bash
# 1. 健康检查与配置自检
curl https://{你的域名}/healthz

# 2. 首页访问测试
curl -I https://{你的域名}/

# 3. 登录管理面板
# 浏览器打开 https://{你的域名}/admin
```

---

## 存储提供商与高级配置

当前仅支持 GitHub 作为存储后端，配置方式见上文「GitHub 仓库配置」。系统通过 [`repoRouter`](../../src/services/repoRouter.ts) 统一调度读取与写入。

---

## 生产环境运维与监控

### 查看实时生产日志

```bash
# 实时跟踪生产环境调用日志
pnpm exec wrangler tail --env production

# 仅捕获异常错误
pnpm exec wrangler tail --status error --env production
```

### 自动化定时任务（Cron Triggers）

在 `wrangler.toml` 中配置定时容量同步与健康检查：

```toml
[triggers]
crons = ["0 */6 * * *"]  # 每 6 小时执行一次容量同步与状态巡检
```

---

## 回滚

如需紧急回退线上版本：

```bash
# 列出历史部署版本
pnpm exec wrangler versions list --env production

# 回滚到指定版本
pnpm exec wrangler rollback --version-id <version-id> --env production
```