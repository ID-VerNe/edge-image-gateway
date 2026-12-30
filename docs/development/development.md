# 开发指南

## 环境准备

### 前置依赖

| 工具 | 版本要求 | 说明 |
|---|---|---|
| Node.js | >= 22（推荐 22+ LTS） | JavaScript 运行时（wrangler 要求 >= 22.0.0） |
| pnpm | >= 9（项目指定 `pnpm@10.27.0`） | 唯一包管理器（严禁使用 npm/yarn） |
| wrangler | 最新版 | Cloudflare Workers CLI 工具 |

### 本地开发环境搭建

```bash
# 1. 克隆项目
git clone <repo-url>
cd edge-image-gateway

# 2. 安装依赖
pnpm install

# 3. 复制本地开发配置文件
cp wrangler.toml.example wrangler.toml

# 4. 初始化本地 D1 数据库（如需要本地调试数据库）
pnpm exec wrangler d1 execute DB --local --file=scripts/schema.sql

# 5. 启动本地开发服务器
pnpm dev
```

开发服务器将在 `http://localhost:8787` 启动，支持热重载（HMR）。

---

## 项目结构

```
edge-image-gateway/
├── src/
│   ├── index.ts                      # 入口：应用初始化、安全响应头分流、全局中间件、Cron 触发器
│   ├── routes/
│   │   ├── admin.ts                  # 管理面板路由聚合（HTML 视图、ETag/304、哈希静态资源 + API）
│   │   ├── image.ts                  # 图片处理核心路由（参数归一化、缩放降级管线、L1/L2 缓存）
│   │   └── admin/
│   │       ├── api/
│   │       │   ├── audit.ts          # 审计日志 API
│   │       │   ├── files.ts          # 文件管理主路由
│   │       │   ├── repos.ts          # 仓库管理、同步与跨仓库迁移 API
│   │       │   ├── stats.ts          # 统计指标与 API Token 管理 API
│   │       │   ├── upload.ts         # 管理面板与 API 上传（魔数校验、去重、脱敏）
│   │       │   └── files/
│   │       │       ├── mutate.ts     # 文件删除（含批量树删除）、移动与重命名
│   │       │       ├── query.ts      # 文件分页与路径检索
│   │       │       └── share.ts      # 分享链接签名管理
│   │       ├── scripts/              # 管理面板前端交互脚本（Vanilla JS 模板拼接）
│   │       │   ├── actions.ts        # 前端操作聚合
│   │       │   ├── events.ts         # 事件监听与 Lightbox 缩放构建器
│   │       │   ├── modals.ts         # 模态框、焦点管理与移动端抽屉导航
│   │       │   ├── navigation.ts     # Hash 路由切换与首屏并行加载
│   │       │   ├── render.ts         # 列表/网格视图与文件树渲染
│   │       │   ├── selection.ts      # 批量选择控制
│   │       │   ├── state.ts          # 前端状态存储
│   │       │   ├── utils.ts          # 辅助工具与 XSS 转义
│   │       │   └── actions/          # 具体交互动作（fileActions / repoActions / shareActions / tokenActions）
│   │       ├── assets.generated.ts   # `pnpm build:admin-assets` 生成的内容哈希 CSS/JS 产物
│   │       ├── formHelpers.ts        # 表单字段与无障碍辅助组件
│   │       ├── partials.ts           # HTML 模板骨架
│   │       ├── scripts.ts            # 前端脚本文本聚合
│   │       ├── styles.ts             # 管理后台样式
│   │       └── uiHelpers.ts          # SVG 图标与按钮渲染辅助
│   ├── middleware/
│   │   ├── adminAuth.ts              # 管理员认证（Cloudflare Access JWT / admin_session / Bearer Token）
│   │   ├── rateLimit.ts              # 双桶限流与 404 IP 自动封禁
│   │   ├── referer.ts                # 防盗链白名单验证
│   │   ├── requireD1.ts              # D1 绑定可用性检查守卫
│   │   └── signature.ts              # HMAC 请求签名验证与紧急熔断检查
│   ├── services/
│   │   ├── cron.ts                   # 定时任务（容量同步、迁移任务自动恢复）
│   │   ├── database.ts               # D1 数据库 CRUD 封装层
│   │   ├── github.ts                 # GitHub API 客户端（含 Git Tree 批量删除）
│   │   ├── repoMigration.ts          # 跨仓库数据迁移引擎（支持累计进度与断点续传）
│   │   └── repoRouter.ts             # 多仓库读写路由与 30s 内存快照缓存
│   ├── utils/
│   │   ├── accessControl.ts          # Cloudflare Access JWKS 拉取与并发合并验证
│   │   ├── cache.ts                  # 缓存策略与 Purge 逻辑
│   │   ├── configCheck.ts            # Zod 启动自检与配置校验
│   │   ├── escape.ts                 # HTML / JS 转义安全工具
│   │   ├── favicon.ts                # 静态 Favicon Base64
│   │   ├── githubError.ts            # GitHub API 错误归一化
│   │   ├── hash.ts                   # SHA-256 哈希工具
│   │   ├── hmac.ts                   # HMAC-SHA256 签名工具
│   │   ├── imageProcessor.ts         # 纯 JS EXIF 剥离与无符号 PNG Chunk 解析
│   │   ├── logger.ts                 # 结构化日志工具
│   │   ├── mime.ts                   # MIME 类型映射
│   │   ├── notifications.ts          # Telegram 告警推送与 4h 节流去重
│   │   ├── path.ts                   # 路径标准化与点段（`.`/`..`）安全拦截
│   │   ├── r2Cache.ts                # R2 缓存层集成
│   │   └── transformParams.ts        # 图片变换参数归一化、边界收敛与 DPR 折算
│   └── types/
│       └── env.d.ts                  # Worker Bindings & Environment 类型定义
├── workers/
│   ├── image-resize-worker/          # WASM SIMD128 图片缩放独立 Worker（含 PHP 后端）
│   └── resize-proxy/                 # 外部 PHP 图片缩放代理 Worker
├── scripts/
│   ├── build-admin-assets.mjs        # 管理面板 CSS/JS 压缩打包与内容哈希生成
│   ├── check-docs-contracts.mjs      # 文档与线上源码契约一致性校验
│   ├── check-docs-links.mjs          # Markdown 相对链接与绝对路径体检
│   ├── check-eol.mjs                 # Git 索引 LF 换行符与二进制白名单校验
│   ├── migrations/
│   │   ├── 001_add_missing_indexes.sql       # 幂等补充索引
│   │   └── 002_add_migration_task_progress.sql # 补充 migration_tasks 累计进度列
│   ├── sign.ts                       # CLI 签名生成辅助脚本
│   └── schema.sql                    # D1 数据库全量建表 Schema
├── tests/                            # Vitest 测试套件
├── wrangler.ci.toml                  # CI 与本地验证用无密钥配置模板
├── wrangler.toml.example             # 本地开发配置示例模板
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

---

## 核心架构与中间件设计

### 1. 中间件链执行顺序

```
请求接入 
   │
   ▼
[全局安全响应头拦截] ── 根据 Content-Type / 路径动态注入 Strict CSP、HSTS、nosniff
   │
   ▼
[rateLimitGuard] ───── 双桶隔离（admin / pub）+ 404 IP 自动封禁 (5 分钟)
   │
   ▼
[refererGuard] ────── 验证防盗链白名单（带有效分享签名自动跳过）
   │
   ▼
[signatureGuard] ──── 校验图片读取 HMAC-SHA256 签名与紧急熔断 (EMERGENCY_LOCKDOWN，跳过 /admin/*、/healthz、/)
   │
   ├─► /admin/* ──► [adminAuthGuard] ──► 管理面板 HTML / API
   │
   └─► /* ────────► [handleImageRequest] ──► 变体缓存 → 存储提供商读取 → 缩放降级管线
```

### 2. 安全响应头分流机制 (CSP)

在 [src/index.ts](../../src/index.ts) 中对不同内容类型实施精细化 CSP 策略：

- **管理端 HTML (`/admin/*`)**：
  `default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com; base-uri 'self'; form-action 'self'`
  （允许管理面板渲染所需的内联脚本与样式，并支持 Cloudflare Web Analytics）。
- **首页门户 HTML**：
  `default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self'; base-uri 'self'`
  （严格禁止内联脚本执行）。
- **SVG 矢量图片 (`image/svg+xml`)**：
  `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
  （彻底禁止 SVG 内部内嵌 `<script>` 等 XSS 载荷，同时允许直接在浏览器中展示与内联样式渲染）。
- **点击劫持防护 (`X-Frame-Options: DENY`)**：
  仅对 HTML 页面响应注入，避免破坏 `<iframe>` / `<object>` 等正常图片嵌入使用场景。

### 3. 限流与 404 封禁算法

在 [src/middleware/rateLimit.ts](../../src/middleware/rateLimit.ts) 中实现：

1. **双桶限流**：
   - 管理端流量 (`/admin/*`) 使用 `admin` 独立计数桶，阈值由 `ADMIN_RATE_LIMIT_PER_MIN`（默认 120）控制；
   - 公共图片流量使用 `pub` 独立计数桶，阈值由 `RATE_LIMIT_PER_MIN`（默认 600）控制；
   - 互不挤占额度。
2. **404 攻击封禁**：
   - 针对非 `/admin` 路径，统计单 IP 每分钟 404 错误次数；
   - 当单 IP 1 分钟内产生超过 20 次 404，判定为扫描攻击，自动实施 **5 分钟全局封禁**（写入本地内存并在绑定 KV 时写入跨 isolate 全局封禁）；
   - `/admin` 路径产生的 404 不计入惩罚，防止管理员正常操作误触封禁。

---

## 环境变量与类型定义

核心 Bindings 声明于 [src/types/env.d.ts](../../src/types/env.d.ts)：

```typescript
export interface Bindings {
  // 仅用于跨 Isolate IP 限流封禁与 Telegram 告警节流（可选）
  REPO_REGISTRY?: KVNamespace;

  // D1 关系型数据库（核心元数据与系统配置单一真实源）
  DB: D1Database;

  // R2 存储桶（图片缩放变体缓存）
  CACHE_BUCKET: R2Bucket;

  // 纯 JS 图片缩放 Worker 服务绑定（可选）
  IMAGE_RESIZE_WORKER?: Fetcher;

  // 外部 PHP 缩放服务端 URL（处理高清大图）
  RESIZE_PHP_URL?: string;

  // 缩放服务通信密钥（注入 X-Api-Key）
  RESIZE_API_KEY?: string;

  // 基础存储配置（默认 GitHub 仓库）
  GITHUB_USER: string;
  GITHUB_REPO: string;
  GITHUB_BRANCH: string;
  GITHUB_TOKEN: string;

  // 运行环境与安全参数
  ENVIRONMENT: string;
  ALLOWED_REFERERS: string;
  CACHE_TTL_SECONDS: string;
  ENABLE_SIGNATURE: string;
  RATE_LIMIT_PER_MIN: string;
  ADMIN_RATE_LIMIT_PER_MIN?: string;
  APP_TITLE: string;
  APP_DESCRIPTION: string;
  APP_URL?: string;
  EMERGENCY_LOCKDOWN: string;
  ADMIN_EMAILS: string;

  // 核心 Secrets 与可选集成
  SIGN_SECRET: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  CF_ZONE_ID?: string;
  CF_API_TOKEN?: string;
  SENTRY_DSN?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
}

export type AppEnvironment = {
  Bindings: Bindings;
  Variables: {
    tokenInfo?: any;
    user?: { email: string } | any;
  };
};
```

---

## 数据库 Schema 与迁移

建表脚本位于 [scripts/schema.sql](../../scripts/schema.sql)，包含 9 张核心表：

1. `repos`：GitHub 仓库池管理与配额限制
2. `paths`：URL 路径到 GitHub 仓库的热映射
3. `providers`：存储提供商元信息表（当前仅支持 `github`）
4. `path_providers`：提供商级路径映射（向后兼容保留）
5. `migration_tasks`：跨仓库迁移与文件移动异步任务（含 `total_files`、`migrated_files`、`failed_files` 累计进度）
6. `cache_variants`：图片缩放变体 URL 跟踪记录
7. `auth_tokens`：API 访问令牌与细粒度权限
8. `audit_logs`：管理员操作审计日志
9. `system_config`：系统运行时动态配置表

存量 D1 数据库升级时，按顺序执行 `scripts/migrations/` 下的增量脚本：
- [`scripts/migrations/001_add_missing_indexes.sql`](../../scripts/migrations/001_add_missing_indexes.sql)：幂等补充查询索引。
- [`scripts/migrations/002_add_migration_task_progress.sql`](../../scripts/migrations/002_add_migration_task_progress.sql)：为 `migration_tasks` 新增累计进度列（仅需执行一次）。

---

## 管理面板静态资源构建

管理面板的 CSS 与客户端 JS 由 [`scripts/build-admin-assets.mjs`](../../scripts/build-admin-assets.mjs) 打包压缩，并生成带 12 位 SHA-256 内容哈希的静态产物 [`src/routes/admin/assets.generated.ts`](../../src/routes/admin/assets.generated.ts)（线上通过 `/admin/assets/:filename` 以 `Cache-Control: public, max-age=31536000, immutable` 对外提供）。

**每次修改 `src/routes/admin/styles.ts` 或 `src/routes/admin/scripts/*` 后，必须重新运行：**

```bash
pnpm build:admin-assets
```

并将更新后的 `src/routes/admin/assets.generated.ts` 一并提交。

---

## 测试与代码质量

### 本地 Git 钩子（Lefthook）

执行 `pnpm install` 会通过 `prepare` 自动安装本地 Lefthook Git 钩子（在 `CI=true` 或无 `.git` 目录时自动跳过）：

- **`pre-commit`**（并行执行）：对暂存文件运行 Biome 检查（`pnpm exec biome check --staged --no-errors-on-unmatched`）、运行 `pnpm check:eol`（校验索引 LF 换行符与二进制声明），以及在暂存 `**/*.md` 文件时运行 `pnpm check:docs`。
- **`pre-push`**：运行 `pnpm typecheck`。

### 运行测试与质量检查

```bash
# 校验 Git 索引换行符（仅允许 LF）
pnpm check:eol

# Biome 代码检查与格式化
pnpm lint
pnpm format
pnpm check

# 运行 TypeScript 类型检查
pnpm typecheck

# 校验 Markdown 文档链接与线上契约一致性
pnpm check:docs
pnpm check:docs-contracts

# 重新打包管理面板哈希静态资产
pnpm build:admin-assets

# Wrangler 生产打包干跑校验（使用 wrangler.ci.toml）
pnpm check:bundle

# 运行全部测试（本地若无 wrangler.toml，可先执行 cp wrangler.ci.toml wrangler.toml）
pnpm test

# 运行 PHP 缩放后端测试（需 PHP 8.3+ 与 gd 扩展）
pnpm test:php

# 监听模式运行指定测试
pnpm test -- tests/unit/rateLimit.spec.ts --watch

# 独立验证配套 Worker（image-resize-worker 的 PHP 测试需 PHP 8.3+ 与 gd 扩展）
(cd workers/image-resize-worker && pnpm install --frozen-lockfile && pnpm typecheck && pnpm test:php && pnpm check:bundle)
(cd workers/resize-proxy && pnpm install --frozen-lockfile && pnpm typecheck && pnpm check:bundle)
```

### 生产部署流程

```bash
# 1. 严格检查换行符、代码规范、类型、文档链接、打包与测试
pnpm check:eol
pnpm check
pnpm typecheck
pnpm check:docs
pnpm check:bundle
pnpm test

# 2. 部署至生产环境
pnpm exec wrangler deploy --env production

# 3. 验证线上健康状态
curl -s https://{你的域名}/healthz | jq .
```