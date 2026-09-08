# 开发与架构概览

本地开发、技术栈与项目结构说明。

## 项目结构

```
edge-image-gateway/
├── src/                      # Worker 核心源码
│   ├── index.ts              # 入口：全局中间件、安全头、路由装载、Cron 触发器
│   ├── routes/               # 路由处理器（管理面板集成于 routes/admin/，图片服务于 routes/image.ts）
│   ├── middleware/            # 中间件（双桶限流与 404 封禁、HMAC 签名、管理认证、防盗链）
│   ├── providers/            # 可插拔多存储后端（GitHub, Google Drive, Memory 等）
│   ├── services/             # 业务逻辑（D1 数据访问、GitHub 交互、数据迁移、路由调度）
│   ├── utils/                # 工具函数（Zod 自检、缓存管理、Telegram 节流告警、日志）
│   └── types/                # 类型定义（env.d.ts 等）
├── workers/                  # 独立辅助 Worker
│   ├── image-resize-worker/  # 纯 JS 图片缩放独立 Worker（Service Binding 接入）
│   └── resize-proxy/         # PHP / libvips 图片缩放代理服务端
├── scripts/                  # 运维与数据库脚本
│   ├── sign.ts               # HMAC 签名生成命令行工具
│   └── schema.sql            # D1 数据库全量建表 Schema
├── tests/                    # 单元与集成测试（Vitest）
├── wrangler.toml.example     # 配置模板
├── wrangler.toml             # 生产与开发环境配置
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

## 核心技术栈

- **边缘运行时**：Cloudflare Workers (TypeScript + ES Module)
- **Web 框架**：[Hono](https://hono.dev/)
- **持久化元数据**：Cloudflare D1 关系型数据库（唯一真实源，存储仓库、提供商、路径索引、任务与审计日志）
- **变体缓存**：Cloudflare R2 对象存储（缓存缩放图片变体，避免重复计算与回源）
- **存储后端**：多后端存储架构，支持 GitHub API、Google Drive API（OAuth 2.0 自动刷新）与内存存储
- **图片缩放管线**：纯 JS Service Binding (`IMAGE_RESIZE_WORKER`) + 外部 PHP / libvips 代理 (`RESIZE_PHP_URL`) 级联降级方案
- **测试框架**：Vitest + `@cloudflare/vitest-pool-workers`

## 常用命令

```bash
# 安装依赖（必须使用 pnpm）
pnpm install

# 启动本地开发服务器（支持热更新）
pnpm dev

# 执行全量单元测试与集成测试
pnpm test

# 执行 TypeScript 严格类型检查
pnpm typecheck

# 生产环境部署
pnpm exec wrangler deploy --env production
```

详细架构与开发规范请参考 [开发指南](development.md)。