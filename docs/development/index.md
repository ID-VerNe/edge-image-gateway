# 开发与架构概览

本地开发、技术栈与项目结构说明。

## 项目结构

```
edge-image-gateway/
├── src/                      # Worker 核心源码
│   ├── index.ts              # 入口：全局中间件、安全头、路由装载、Cron 触发器
│   ├── routes/               # 路由处理器（管理面板与哈希资产于 routes/admin/，图片服务于 routes/image.ts）
│   ├── middleware/           # 中间件（双桶限流与 404 封禁、HMAC 签名、管理认证、防盗链、D1 守卫）
│   ├── services/             # 业务逻辑（D1 数据访问、GitHub 交互、跨仓库迁移、路由调度、Cron）
│   ├── utils/                # 工具函数（参数归一化、Zod 自检、缓存管理、Telegram 节流告警、日志）
│   └── types/                # 类型定义（env.d.ts 等）
├── workers/                  # 独立配套 Worker
│   ├── image-resize-worker/  # WASM SIMD128 图片缩放独立 Worker（含 PHP 缩放后端）
│   └── resize-proxy/         # 外部 PHP 图片缩放代理 Worker（Cookie 桥接与本地求解）
├── scripts/                  # 运维、构建与校验脚本
│   ├── build-admin-assets.mjs # 管理面板静态资源打包与哈希生成
│   ├── check-docs-links.mjs  # Markdown 文档链接校验
│   ├── check-docs-contracts.mjs # 文档与源码契约一致性校验
│   ├── check-eol.mjs         # Git 索引 LF 换行符校验
│   ├── migrations/           # D1 增量迁移脚本（001 / 002）
│   ├── sign.ts               # HMAC 签名生成命令行工具
│   └── schema.sql            # D1 数据库全量建表 Schema
├── tests/                    # 单元与集成测试（Vitest）
├── wrangler.ci.toml          # CI/本地验证无密钥配置模板
├── wrangler.toml.example     # 配置模板
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

## 核心技术栈

- **边缘运行时**：Cloudflare Workers (TypeScript + ES Module)
- **Web 框架**：[Hono](https://hono.dev/)
- **持久化元数据**：Cloudflare D1 关系型数据库（唯一真实源，存储仓库、提供商、路径索引、任务与审计日志）
- **变体缓存**：Cloudflare R2 对象存储（缓存缩放图片变体，避免重复计算与回源）
- **存储后端**：多 GitHub 仓库架构，通过 `GitHubService`（REST API v3）与 `repoRouter` 统一读写调度
- **图片缩放管线**：WASM SIMD128 Service Binding (`IMAGE_RESIZE_WORKER`) + 外部 PHP 代理 (`RESIZE_PHP_URL`) 双引擎与原图降级方案
- **测试与质量工具**：Vitest + `@cloudflare/vitest-pool-workers`、Biome、Lefthook

## 常用命令

```bash
# 安装依赖（必须使用 pnpm，自动安装 Lefthook 钩子）
pnpm install

# 重新打包管理面板哈希静态资产（修改 admin 样式/脚本后执行）
pnpm build:admin-assets

# 启动本地开发服务器（支持热更新）
pnpm dev

# 运行代码规范、换行符、文档契约与打包检查
pnpm check:eol
pnpm check
pnpm check:docs
pnpm check:docs-contracts
pnpm check:bundle

# 执行 TypeScript 严格类型检查
pnpm typecheck

# 执行全量单元测试与集成测试
pnpm test

# 生产环境部署
pnpm exec wrangler deploy --env production
```

详细架构与开发规范请参考 [开发指南](development.md)。