# 文档导航

Edge Image Gateway 官方完整技术文档与架构索引。

---

## 核心架构与特性索引

| 专题模块 | 文档链接 | 说明 |
|----------|----------|------|
| **快速入门** | [入门指南](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/getting-started/index.md) | 项目概览、核心概念与 5 分钟快速上手 |
| **日常使用** | [使用指南](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/USAGE.md) | 图片访问、缩放参数、元数据脱敏、分享链接与客户端集成 |
| **系统架构** | [架构总览](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/architecture/overview.md) | 系统全景图、可插拔 Provider 体系、双引擎缩放、请求生命周期与缓存体系 |
| **架构详解** | [架构说明](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/architecture/details.md) | 模块设计、D1 关系型数据模型、KV 限定用途、原图降级与核心数据流 |
| **部署配置** | [部署指南](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/deployment/deployment.md) | D1 数据库初始化与基于 pnpm 的生产环境部署流程 |
| **配置参考** | [配置说明](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/deployment/configuration.md) | 环境变量、Service Binding、PHP 缩放后端与 Secret 密钥配置 |
| **功能特性** | [管理面板](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/features/admin-panel.md) | Web SPA 管理后台功能、认证机制与操作手册 |
| **多存储管理** | [多仓库与存储管理](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/features/multi-repo.md) | Provider 动态注册、容量监控与跨存储迁移引擎 |
| **API 参考** | [API 参考](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/features/api-reference.md) | 图片服务接口与管理员 RESTful API 全量定义 |
| **安全指南** | [安全防护](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/security/security.md) | 令牌桶限流、404 封禁、防盗链、HMAC 签名与一键熔断机制 |
| **运维手册** | [事故处理手册 (Runbook)](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/security/runbook.md) | 10+ 类故障场景排查、告警分析与应急恢复演练 |
| **系统集成** | [接入指南](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/integration/index.md) | Python / TypeScript / PHP / AI Agent 客户端集成方案 |
| **开发指南** | [开发与测试](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/development/index.md) | 本地开发环境搭建、Vitest 测试套件与规范 |

---

## 按角色推荐阅读

| 角色 | 推荐阅读路径 |
|------|-------------|
| **新用户 / 运维** | [入门指南](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/getting-started/index.md) → [部署指南](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/deployment/deployment.md) → [配置说明](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/deployment/configuration.md) |
| **核心开发者** | [架构总览](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/architecture/overview.md) → [架构说明](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/architecture/details.md) → [开发与测试](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/development/index.md) |
| **客户端 / 应用开发者** | [使用指南](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/USAGE.md) → [接入指南](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/integration/index.md) → [API 参考](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/features/api-reference.md) |
| **安全与运维工程师** | [安全防护](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/security/security.md) → [事故处理手册 (Runbook)](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/security/runbook.md) |

---

## 典型应用场景

| 场景 | 对应核心文档 |
|------|-------------|
| 从零初始化 D1 数据库并部署生产环境 | [部署指南](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/deployment/deployment.md) |
| 配置 GitHub / Google Drive 存储提供者 | [多仓库与存储管理](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/features/multi-repo.md) |
| 配置独立 Resize Worker 与 PHP 流式大图后端 | [配置说明](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/deployment/configuration.md) |
| 设置防盗链与 HMAC 签名防篡改 | [安全防护](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/security/security.md) |
| 排查缩放降级、限流封禁与 Telegram 告警 | [事故处理手册](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/docs/security/runbook.md) |