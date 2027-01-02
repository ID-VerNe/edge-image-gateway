# Edge Image Gateway

> 基于 Cloudflare Workers 构建的多仓库边缘图片网关，具备图片托管、独立实时缩放（WASM SIMD / PHP 流式）、纯 JS 元数据脱敏、精细化访问控制及现代化管理面板等企业级功能。

<p align="center">
  <img src="https://img.shields.io/badge/runtime-Cloudflare%20Workers-f38020?style=flat-square&logo=cloudflare" alt="Cloudflare Workers">
  <img src="https://img.shields.io/badge/framework-Hono-3600ff?style=flat-square" alt="Hono">
  <img src="https://img.shields.io/badge/language-TypeScript-3178c6?style=flat-square&logo=typescript" alt="TypeScript">
  <img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="MIT License">
  <img src="https://img.shields.io/badge/status-production--ready-brightgreen?style=flat-square" alt="Production Ready">
  <br>
  <img src="https://img.shields.io/badge/database-D1%20(Primary)-f4a261?style=flat-square&logo=cloudflare" alt="Cloudflare D1">
  <img src="https://img.shields.io/badge/cache-R2%20%7C%20Edge-f38020?style=flat-square&logo=cloudflare" alt="R2 + Edge Cache">
  <img src="https://img.shields.io/badge/resizer-Worker%20%2F%20PHP%20Stream-00b4d8?style=flat-square" alt="Resize Worker / PHP">
  <img src="https://img.shields.io/badge/test-Vitest-6e9f18?style=flat-square&logo=vitest" alt="Vitest">
  <img src="https://img.shields.io/badge/package-pnpm-f69220?style=flat-square&logo=pnpm" alt="pnpm">
</p>

---

## 为什么选择 Edge Image Gateway？

| 痛点 | 传统方案 | Edge Image Gateway |
|------|----------|-------------------|
| **存储成本** | 云对象存储按月付费，外网流量费用高昂 | 支持多 GitHub 私有仓库作为后端存储，低成本甚至零额外存储开销 |
| **存储扩展** | 厂商锁定，多存储迁移困难 | 多仓库路由架构（[`repoRouter`](src/services/repoRouter.ts)），统一读写接口与跨仓库热迁移 |
| **图片处理** | 依赖高昂的云厂商付费处理服务，或受限于 Workers 10ms CPU 限制 | 独立 [`IMAGE_RESIZE_WORKER`](src/routes/image.ts) Service Binding + `RESIZE_PHP_URL` PHP 流式代理，配合原图降级与节流告警 |
| **隐私脱敏** | 原始 EXIF、地理位置信息随图泄露 | 纯 JS 零依赖元数据剥离（[`stripMetadata`](src/utils/imageProcessor.ts)），毫秒级移除 JPEG APPn / PNG 敏感 Chunks |
| **访问速度** | 单地域服务器，跨区域高延迟 | Cloudflare 全球边缘网络就近响应 + L1 Edge / L2 R2 / L3 Browser 多级缓存联动 |
| **安全防护** | 需额外配置 WAF、鉴权服务、防盗链 | 内置多层防护：令牌桶限流与 404 封禁、Referer 防盗链、HMAC 签名、一键熔断 |
| **元数据一致性** | KV 最终一致性与写限额难以支撑复杂状态 | **D1 作为唯一主数据库**，KV 严格退居为限流、告警节流与 GitHub 配额辅助 |

---

## 目录

- [特性一览](#特性一览)
- [架构概览](#架构概览)
- [快速开始](#快速开始)
- [项目结构](#项目结构)
- [配置](#配置)
- [API 总览](#api-总览)
- [管理面板](#管理面板)
- [安全](#安全)
- [CI/CD](#cicd)
- [技术栈](#技术栈)
- [文档目录](#文档目录)
- [常见问题](#常见问题)
- [贡献指南](#贡献指南)
- [License](#license)

---

## 特性一览

| 类别 | 特性 | 说明 |
|------|------|------|
| **多仓库存储** | GitHub REST 客户端 | 通过 [`GitHubService`](src/services/github.ts) 统一封装私有/公开 GitHub 仓库读写、鉴权与配额监控 |
| **存储调度** | [`repoRouter`](src/services/repoRouter.ts) | 统一仓库路由中心，基于 D1 动态加载配置并维护 30s 内存缓存与读写路由解析 |
| **权威存储** | D1 唯一主数据库 | 使用 Cloudflare D1 (SQLite) 存储所有仓库、提供者、路径映射、令牌、配置与审计日志，**KV 不再承载业务元数据** |
| **图片缩放** | 弹性双引擎 Resizing | WebP 固定走 `IMAGE_RESIZE_WORKER` (Service Binding，WASM SIMD128 + EXIF 自动定向 + 静态 WebP 解码前直通)；JPEG/PNG 在配置了 `RESIZE_PHP_URL` 时优先走 PHP（半双工流式，适合大图），否则回落到 worker。支持 `w`/`h`（16–4096）、`q`（1–100，支持仅传 `q` 重编码）、`fit`（`cover`/`contain`/`inside`/`fill`）、9 点方向裁剪 `g`/`gravity`、`dpr`（1–4）与 `enlarge`（默认不放大），统一输出 WebP |
| **缩放降级** | 弹性回退与节流告警 | 缩放失败时自动优雅降级为原图输出（`X-Resize-Fallback: auth\|backend\|network\|unsupported`，故障类 60s 短缓存防固化），并通过 [`alertThrottled`](src/utils/notifications.ts) 发送 Telegram 节流告警 |
| **隐私安全** | 纯 JS 元数据剥离 | [`stripMetadata`](src/utils/imageProcessor.ts) 在边缘无依赖剥离 JPEG APPn (APP1-APP15) 及 PNG 辅助元数据 Chunks |
| **访问控制** | 多层防御 | Referer 防盗链、HMAC 签名认证、IP 令牌桶限流与 404 惩罚封禁、紧急熔断开关 |
| **访问控制** | 细粒度 API 令牌 | 支持创建指定权限（读/写/删）、路径前缀限制及有效期的 API 访问令牌，基于不透明 SHA-256 ID 撤销 |
| **管理面板** | Web SPA 管理后台 | 内置现代化管理后台，支持 `pnpm build:admin-assets` 内容哈希静态资源（`/admin/assets/:filename`）与并行启动、上传前 `Optimize (WebP)` 压缩开关、Lightbox 元数据/原图下载/实时缩放 URL 构建器、WCAG 2.2 无障碍与响应式布局、文件树浏览、批量管理、跨仓库迁移、Token 管理与审计日志 |
| **缓存体系** | 四级缓存联动 | L1 Workers Cache + L2 R2 变体缓存 + L3 Browser Cache + L4 Memory Registry Cache |
| **可观测性** | 监控与审计 | 结构化 JSON 日志、Telegram 告警（KV 节流去重）、Sentry 异常追踪、GitHub API 配额监控 |

---

## 架构概览

```
                    ┌─────────────────────────┐
                    │     客户端 / 浏览器      │
                    └────────────┬────────────┘
                                 │
                    ┌────────────▼────────────┐
                    │    Cloudflare Workers   │
                    │   (Edge Image Gateway)  │
                    │                         │
                    │  ┌─── 安全中间件链 ────┐ │
                    │  │ 1. 速率限制 (KV封禁) │ │
                    │  │ 2. Referer 防盗链   │ │
                    │  │ 3. HMAC 签名与熔断  │ │
                    │  │ 4. 管理面板鉴权      │ │
                    │  └─────────────────────┘ │
                    │  ┌─── 路由与调度 ───────┐ │
                    │  │ • repoRouter 调度    │ │
                    │  │ • 纯 JS 元数据剥离   │ │
                    │  │ • 四级缓存协同 (L1-L4)│ │
                    │  └──────────┬──────────┘ │
                    └─────────────┼───────────┘
                                  │
                    ┌─────────────▼─────────────┐
                    │       GitHubService       │
                    │   (REST API v3，多仓库)    │
                    │      Active / Readonly    │
                    └─────────────┬─────────────┘
                                  │
      ┌───────────────────────────┼───────────────────────────┐
      │                           │                           │
┌─────▼───────────────┐   ┌───────▼───────────────┐   ┌───────▼───────────────┐
│     持久化主存储     │   │      图片缩放集群     │   │     辅助与监控层      │
│ • Cloudflare D1     │   │ • IMAGE_RESIZE_WORKER │   │ • KV (仅限流/告警节流)│
│   (唯一权威元数据库)│   │   (Service Binding)   │   │ • Telegram 节流告警   │
│ • Cloudflare R2     │   │ • RESIZE_PHP_URL      │   │ • Sentry 异常追踪     │
│   (图片处理变体缓存)│   │   (PHP 流式大图代理)  │   │ • 结构化 JSON 日志    │
└─────────────────────┘   └───────────────────────┘   └───────────────────────┘
```

详细架构说明见 [docs/architecture/overview.md](docs/architecture/overview.md)（系统全景图）和 [docs/architecture/details.md](docs/architecture/details.md)（模块实现细节）。

---

## 快速开始

### 前置要求

- [Node.js](https://nodejs.org/) >= 22 LTS（`wrangler@4.95.0` 要求 `>= 22.0.0`）
- [pnpm](https://pnpm.io/) >= 9（**项目强制使用 pnpm**，`package.json` 中配置 `pnpm@10.27.0`）
- [Cloudflare 账号](https://dash.cloudflare.com/)（需 D1, R2, KV, Workers 权限）
- 至少一个 GitHub 存储仓库与 Personal Access Token（`repo` 权限）

### 本地开发

```bash
# 1. 克隆仓库
git clone <repo-url>
cd edge-image-gateway

# 2. 安装依赖（必须使用 pnpm，同时自动安装本地 Lefthook Git 钩子）
pnpm install

# 3. 复制配置模板
cp wrangler.toml.example wrangler.toml

# 4. 初始化本地/远程 D1 数据库结构（已有数据库升级可按顺序执行增量迁移）
pnpm exec wrangler d1 execute <DB_ID> --file=./scripts/schema.sql
pnpm exec wrangler d1 execute <DB_ID> --file=./scripts/migrations/001_add_missing_indexes.sql
pnpm exec wrangler d1 execute <DB_ID> --file=./scripts/migrations/002_add_migration_task_progress.sql

# 5. 运行代码质量、文档与测试检查
pnpm check:eol
pnpm check
pnpm check:docs
pnpm typecheck
pnpm test

# 6. 启动本地开发服务
pnpm dev
```

开发服务器默认运行在 `http://localhost:8787`。

### 常用命令

| 命令 | 说明 |
|------|------|
| `pnpm dev` | 启动本地开发服务器（热重载） |
| `pnpm build:admin-assets` | 重新打包压缩管理面板样式与脚本至内容哈希产物 `src/routes/admin/assets.generated.ts` |
| `pnpm test` | 运行 Vitest 单元测试与集成测试（本地需存在 `wrangler.toml`，可复制 `wrangler.ci.toml`） |
| `pnpm test:php` | 运行 PHP 缩放后端测试（需 PHP 8.3+ 与 `gd` 扩展） |
| `pnpm typecheck` | 运行 TypeScript 类型检查 |
| `pnpm lint` | 使用 Biome 执行代码检查 |
| `pnpm format` | 使用 Biome 自动格式化代码 |
| `pnpm check` | 运行 Biome 严格 CI 检查（lint + format） |
| `pnpm check:eol` | 校验 Git 索引中文本文件仅使用 LF 换行符 |
| `pnpm check:docs` | 运行文档链接校验与线上契约校验（`check-docs-links` + `check-docs-contracts`） |
| `pnpm check:docs-contracts` | 仅校验文档与线上源码（环境变量、变换参数、管理路由）契约一致性 |
| `pnpm check:bundle` | 使用 `wrangler.ci.toml` 执行生产打包干跑校验 |
| `pnpm deploy` | 部署到生产环境（映射至 `wrangler deploy --env production`） |
| `pnpm exec wrangler deploy --env production` | 标准化生产环境部署命令 |

### 生产环境部署

```bash
# 生产环境一键部署
pnpm exec wrangler deploy --env production
```

详细部署指南见 [docs/deployment/deployment.md](docs/deployment/deployment.md)。

---

## 项目结构

```
edge-image-gateway/
├── src/
│   ├── index.ts                  # 入口文件：全局中间件链、安全头、路由挂载、Cron 定时任务
│   ├── routes/
│   │   ├── image.ts              # 图片路由：参数归一化、双引擎缩放、原图降级、L1/L2 缓存
│   │   ├── admin.ts              # 管理面板入口（HTML 渲染、ETag/304、哈希静态资源与 API 聚合）
│   │   └── admin/
│   │       ├── assets.generated.ts # `pnpm build:admin-assets` 生成的内容哈希 CSS/JS 静态资源
│   │       ├── partials.ts       # 管理面板 HTML 模板骨架
│   │       ├── styles.ts         # 管理面板 CSS 样式源
│   │       ├── scripts.ts        # 管理面板客户端脚本聚合入口
│   │       ├── scripts/          # 管理面板 SPA 状态、路由、渲染、模态框与交互动作
│   │       └── api/              # 管理后台 RESTful API 端点
│   │           ├── files.ts      # 文件查询与管理
│   │           ├── repos.ts      # 仓库管理、同步与跨仓库迁移
│   │           ├── stats.ts      # 统计指标与 API Token 管理
│   │           ├── audit.ts      # 审计日志查询
│   │           ├── upload.ts     # 图片上传、魔数校验与 SHA-256 去重
│   │           └── files/        # 文件变更、查询与分享签名子路由
│   ├── middleware/
│   │   ├── rateLimit.ts          # 双桶令牌桶限流与 404 惩罚封禁 (KV)
│   │   ├── referer.ts            # Referer / Sec-Fetch-Dest 防盗链
│   │   ├── signature.ts          # HMAC-SHA256 签名校验与紧急熔断
│   │   ├── adminAuth.ts          # 管理员认证 (Token / CF Access JWT / Session)
│   │   └── requireD1.ts          # D1 绑定可用性守卫中间件
│   ├── services/
│   │   ├── database.ts           # D1 数据库访问层 (唯一持久化核心)
│   │   ├── github.ts             # GitHub REST API 客户端（含批量树删除与配额监控）
│   │   ├── repoRouter.ts         # 多仓库读写路由与 30s 内存快照缓存
│   │   ├── cron.ts               # Cron 定时任务 (容量同步与迁移恢复)
│   │   └── repoMigration.ts      # 跨仓库热迁移引擎（支持累计进度与断点续传）
│   └── utils/
│       ├── transformParams.ts    # 图片变换参数归一化、边界收敛与 DPR 折算
│       ├── imageProcessor.ts     # 纯 JS 零依赖元数据剥离 (JPEG APPn / PNG Chunks)
│       ├── notifications.ts      # Telegram 告警通知与 KV 节流 (alertThrottled)
│       ├── configCheck.ts        # 基于 Zod 的环境变量启动自检
│       ├── logger.ts             # 结构化日志记录器
│       ├── cache.ts              # 边缘缓存操作与变体管理
│       └── r2Cache.ts            # R2 图片变体缓存层 (L2)
├── workers/
│   ├── image-resize-worker/      # 独立缩放 Worker（WASM 解码/编码 + SIMD128 缩放 + PHP 后端）
│   └── resize-proxy/             # 外部 PHP 缩放代理 Worker（Cookie 桥接与本地求解回退）
├── scripts/
│   ├── schema.sql                # D1 数据库建表脚本
│   ├── migrations/               # D1 增量迁移脚本（001 索引、002 迁移进度字段）
│   ├── build-admin-assets.mjs    # 管理面板静态资源打包与哈希生成脚本
│   ├── check-docs-links.mjs      # Markdown 链接校验脚本
│   ├── check-docs-contracts.mjs  # 文档与线上源码契约一致性校验脚本
│   ├── check-eol.mjs             # Git 索引 LF 换行符守卫脚本
│   └── sign.ts                   # CLI 签名生成工具
├── tests/                        # Vitest 单元与集成测试套件
├── wrangler.ci.toml              # 无密钥 CI/本地验证配置模板
└── wrangler.toml.example         # 本地开发配置模板文件
```

---

## 配置

核心环境变量与绑定说明：

| 变量 / 绑定 | 必填 | 类型 | 说明 |
|-------------|------|------|------|
| `DB` | 是 | D1 Binding | **D1 数据库绑定（系统唯一主数据库）** |
| `CACHE_BUCKET` | 否 | R2 Binding | R2 存储桶绑定（用于 L2 处理后图片变体缓存） |
| `IMAGE_RESIZE_WORKER`| 否 | Service Binding | 独立图片缩放 Worker 服务绑定 |
| `RESIZE_PHP_URL` | 否 | 明文 Vars | PHP 大图流式缩放后端 URL（如 `https://resize.example.com/resize.php`） |
| `RESIZE_API_KEY` | 否 | Secret | 图片缩放后端鉴权密钥 |
| `REPO_REGISTRY` | 否 | KV Binding | **KV 命名空间（严格仅用于 IP 限流封禁与告警节流）** |
| `GITHUB_USER` | 是 | 明文 Vars | 默认 GitHub 用户名或组织名 |
| `GITHUB_REPO` | 是 | 明文 Vars | 默认 GitHub 存储仓库名 |
| `GITHUB_TOKEN` | 是 | Secret | 默认 GitHub Personal Access Token (`repo` 权限) |
| `SIGN_SECRET` | 是 | Secret | HMAC 签名密钥 (长度需 >= 16)，用于分享链接签名与 `admin_session` Cookie |
| `ADMIN_EMAILS` | 否 | 明文 Vars | 管理员邮箱白名单（逗号分隔，配合 Cloudflare Access JWT 与 `admin_session` Cookie 使用） |
| `CF_ACCESS_TEAM_DOMAIN` | 否 | 明文 Vars / Secret | Cloudflare Access Team Domain（如 `your-team.cloudflareaccess.com`），与 `CF_ACCESS_AUD` 成对配置用于 `/admin` 登录 |
| `CF_ACCESS_AUD` | 否 | 明文 Vars / Secret | Cloudflare Access Application Audience (AUD) Tag，与 `CF_ACCESS_TEAM_DOMAIN` 成对配置 |
| `EMERGENCY_LOCKDOWN`| 否 | 明文 Vars | 紧急熔断开关，设为 `"true"` 时所有图片读取请求均强制要求携带有效 HMAC 签名（未签名返回 HTTP 403）；跳过 `/admin/*`、`/healthz` 与 `/` |
| `ENABLE_SIGNATURE` | 否 | 明文 Vars | 全局图片读取签名开关，设为 `"true"` 时非可信来源的图片读取请求必须携带有效 HMAC 签名（HTTP 403）；跳过 `/admin/*`、`/healthz` 与 `/` |
| `RATE_LIMIT_PER_MIN`| 否 | 明文 Vars | 公共接口每分钟每 IP 最大请求数，默认 `600` |
| `ALLOWED_REFERERS` | 否 | 明文 Vars | 防盗链 Referer 允许域名列表（逗号分隔）；留空时禁用 Referer 校验 |

完整配置说明详见 [docs/deployment/configuration.md](docs/deployment/configuration.md)。

---

## API 总览

详细 API 说明文档见 [docs/features/api-reference.md](docs/features/api-reference.md)。

---

## 管理面板

系统内置现代化 Web 管理后台，访问 `https://{你的域名}/admin` 即可使用。管理后台认证支持三种方式：D1 Bearer API Token（`Authorization: Bearer <token>`）、Cloudflare Access 严格 JWT 校验（需配置 `ADMIN_EMAILS` + `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD`），以及通过 Cloudflare Access 验证后由 `SIGN_SECRET`（至少 16 字符）自动签发的 HMAC `admin_session` Cookie：

- **文件管理**：文件树检索、网格/列表切换、拖拽上传、上传前 `Optimize (WebP)` 客户端压缩开关、批量删除/移动/重命名
- **Lightbox 预览**：图片尺寸/体积/格式元数据展示、原图下载、实时缩放 URL 构建器（预设宽度与 `w`/`h`/`q`/`fit`/`enlarge` 参数）、多格式复制与临时签名链接生成
- **性能与无障碍**：静态 CSS/JS 经 `pnpm build:admin-assets` 打包为内容哈希不可变资产（`/admin/assets/:filename`），首屏并行拉取数据，符合 WCAG 2.2 无障碍与移动端响应式抽屉导航
- **仓库管理**：多 GitHub 仓库动态注册、容量监控、状态调度与断点续传跨仓库迁移
- **Token 权限**：生成指定有效期、读写权限与路径前缀绑定的 API 令牌，支持按不透明 SHA-256 ID 安全撤销
- **审计追溯**：完整记录所有文件变更、配置调整等管理操作
- **缓存控制**：全局或按路径清除 Cloudflare 边缘缓存与 R2 变体

详细说明见 [docs/features/admin-panel.md](docs/features/admin-panel.md)。

---

## 安全

Edge Image Gateway 采用深度防御体系：

```
请求入口 → 令牌桶限流 & 404 封禁 → Referer 防盗链 → HMAC 签名 & 熔断 → 管理鉴权 → 响应清洗
```

| 层级 | 机制 | 说明 |
|------|------|------|
| **L1** | IP 速率限制 + 404 封禁 | 令牌桶限流，高频 404 扫描触发 KV 全局封禁 5 分钟 |
| **L2** | Referer 防盗链 | 白名单域名校验（`ALLOWED_REFERERS` 留空时禁用），结合 `Sec-Fetch-Dest: image` 智能放行正常浏览器加载 |
| **L3** | HMAC 签名 + 紧急熔断 | 管控图片读取路由（跳过 `/admin/*`、`/healthz`、`/`）：敏感路径、开启 `ENABLE_SIGNATURE` 或 `EMERGENCY_LOCKDOWN` 时未携带有效签名返回 HTTP 403 |
| **L4** | 管理面板鉴权 | 支持 D1 Bearer API Token / Cloudflare Access 严格 JWT 校验（`ADMIN_EMAILS` + `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD`） / HMAC 签名 `admin_session` Cookie（`SIGN_SECRET >= 16`） |
| **L5** | 数据脱敏与响应安全 | 纯 JS 剥离 EXIF/元数据，清洗敏感响应头并配置严格的 CSP/nosniff |

详细安全设计见 [docs/security/security.md](docs/security/security.md)。

---

## CI/CD

项目内置 GitHub Actions 工作流（[deploy.yml](.github/workflows/deploy.yml)），分 `verify` / `verify-workers` / `deploy` 任务：

| 触发 | 行为 |
|------|------|
| Pull Request | 只做验证（`verify` 与 `verify-workers`，含生成产物新鲜度与 D1 迁移校验），**不部署**（没有预览环境） |
| push 到 `master` | 先跑同一套验证，`deploy` 在 `production` 环境内检查 Secrets，通过后按依赖顺序部署 `img-resize-worker` → `resize-proxy`（探活 `/health`）→ 基于 [`wrangler.ci.toml`](wrangler.ci.toml) 注入校验后的 `ADMIN_EMAILS` 并执行 D1 迁移 → `wrangler deploy --env production` 发布根网关 → 通过 `wrangler secret put` 将 `RESIZE_API_KEY` 同步为加密 Worker Secret → 探活 `/healthz` |
| 手动 `workflow_dispatch` | 同上（配好 Secrets 后想立刻部署一次，不必造空提交） |

CI 需要的部署 Secrets（可配置在 **Settings → Environments → production** 环境 Secrets，或 **Settings → Secrets and variables → Actions** 仓库 Secrets）：

| Secret | 用途 |
|--------|------|
| `CLOUDFLARE_API_TOKEN` | wrangler 部署与 D1 迁移凭据 |
| `CLOUDFLARE_ACCOUNT_ID` | 目标账号 |
| `RESIZE_API_KEY` | 根网关部署后通过 `wrangler secret put RESIZE_API_KEY --env production` 同步为加密 Worker Secret（不写入 `wrangler.toml`） |
| `ADMIN_EMAILS` | 经校验后注入 `wrangler.toml` 的 `[env.production.vars]` 生产管理员邮箱白名单 |

四者缺任意一个时 `deploy` 任务会**跳过后续部署步骤**并在 Actions 摘要里列出缺失项（不会让 master 变红）；补齐后下一次推送自动开始部署。

> 本地开发用的 `wrangler.toml` 已被 `.gitignore` 排除，仓库里只有无密钥的 `wrangler.ci.toml` 模板。

---

## 技术栈

| 技术 | 用途 |
|------|------|
| [Cloudflare Workers](https://workers.cloudflare.com/) | 无服务器边缘计算执行环境 |
| [Cloudflare D1](https://developers.cloudflare.com/d1/) | **主关系型数据库 (SQLite)**：元数据、路径、提供者、Token、审计日志权威存储 |
| [Cloudflare R2](https://developers.cloudflare.com/r2/) | 对象存储：图片缩放处理变体缓存 (L2) |
| [Cloudflare KV](https://developers.cloudflare.com/kv/) | 键值存储：**仅用于 IP 封禁与告警节流** |
| [Hono](https://hono.dev/) | 高性能轻量级 Web 框架 |
| [TypeScript](https://www.typescriptlang.org/) | 严谨的类型系统与类型安全保证 |
| [Service Binding / PHP Resizer](src/routes/image.ts) | 独立缩放 Worker 与 PHP 流式大图缩放集群 |
| [Pure-JS Image Processor](src/utils/imageProcessor.ts) | 边缘纯 JS 零依赖 JPEG/PNG EXIF 与元数据剥离 |
| [Zod](https://zod.dev/) | 环境变量运行时校验与配置防呆 |
| [Vitest](https://vitest.dev/) | 自动化测试框架 |
| [pnpm](https://pnpm.io/) | 快速、节省磁盘空间的包管理器 |

---

## 文档目录

| 文档 | 说明 |
|------|------|
| [文档导航](docs/index.md) | 全站文档索引与快速导航 |
| [使用指南](USAGE.md) | 基础使用、图片处理参数、签名生成、PicGo/Typora 接入 |
| [架构总览](docs/architecture/overview.md) | 系统全景图、可插拔 Provider 架构、双引擎缩放、请求生命周期 |
| [架构详解](docs/architecture/details.md) | 模块设计细节、D1 表结构、KV 限定用途、降级处理与数据流 |
| [管理面板](docs/features/admin-panel.md) | 管理后台功能操作与认证说明 |
| [配置说明](docs/deployment/configuration.md) | 完整环境变量与资源绑定参考 |
| [部署指南](docs/deployment/deployment.md) | 从零初始化 D1 并部署到生产环境 |
| [API 参考](docs/features/api-reference.md) | 核心图片接口与管理员 REST API 详解 |
| [安全指南](docs/security/security.md) | 深度防御体系、防盗链与鉴权细节 |
| [多仓库管理](docs/features/multi-repo.md) | 存储源水平扩展、容量分配与跨库迁移 |
| [开发指南](docs/development/development.md) | 本地开发、测试运行与代码贡献 |
| [接入指南](docs/integration/index.md) | Python / TypeScript / PHP 客户端集成 |
| [事故手册](docs/security/runbook.md) | 故障排查、应急响应与运维 Runbook |

---

## 常见问题

<details>
<summary><strong>支持哪些存储后端？</strong></summary>

当前仅支持 GitHub 仓库后端（[`GitHubService`](src/services/github.ts)），支持多仓库注册、容量监控与跨仓库热迁移，由 [`repoRouter`](src/services/repoRouter.ts) 统一调度。
</details>

<details>
<summary><strong>图片缩放是否需要开通 Cloudflare 昂贵的 Image Resizing 订阅？</strong></summary>

**不需要。** 项目采用了独立的纯 JS 缩放 Worker（[`IMAGE_RESIZE_WORKER`](src/routes/image.ts)）或外部 PHP 流式代理后端（`RESIZE_PHP_URL`），彻底摆脱了 Cloudflare 官方付费 Image Resizing 的依赖。若缩放服务发生故障，系统会自动优雅降级为原图输出并发送节流告警。
</details>

<details>
<summary><strong>为什么 D1 是唯一主数据库？KV 用于什么？</strong></summary>

D1 提供标准的 SQL 事务支持与高一致性，完全满足多仓库元数据、路径映射、API Token、系统配置与审计日志的权威持久化需求。KV 仅被严格限制用于高频、瞬态的辅助场景（IP 封禁缓存与 Telegram 告警节流去重），消除了过去双写 KV 的延迟与数据不一致问题。
</details>

<details>
<summary><strong>图片上传时如何保护隐私？</strong></summary>

系统在图片上传时会自动通过纯 JS 模块 [`stripMetadata`](src/utils/imageProcessor.ts) 对 JPEG 和 PNG 图片进行元数据清洗，剥离包含地理位置、拍摄器材参数在内的 EXIF / APPn 段以及 PNG 文本注释块。
</details>

---

## 贡献指南

1. Fork 本仓库并新建分支
2. 使用 `pnpm install` 安装依赖（自动安装 Lefthook 钩子）
3. 若修改了管理面板样式或脚本（`src/routes/admin/styles.ts` 或 `src/routes/admin/scripts/*`），运行 `pnpm build:admin-assets` 重新生成哈希静态产物
4. 确保所有检查与测试通过：`pnpm check:eol && pnpm check && pnpm check:docs && pnpm typecheck && pnpm test`
5. 提交 Pull Request 并附上修改说明

---

## License

MIT（见 `package.json` 的 `license` 字段；仓库暂未包含独立的 LICENSE 正文文件）