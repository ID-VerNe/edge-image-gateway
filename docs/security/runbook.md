# 运维与应急响应手册 (Runbook)

本文档列出 Edge Image Gateway 常见系统异常、安全事件与组件故障的标准排查处置步骤。发生事故时请按对应场景操作。

---

## 场景 1: 疑似受到公开图片盗刷 / 异常抓取，需要紧急止血

- **症状**: 公开图片读取流量激增、出现异常爬虫访问或收到告警。
- **处置**: 开启紧急熔断 (`EMERGENCY_LOCKDOWN`)。
  - **操作**：
    在 `wrangler.toml` 中配置 `EMERGENCY_LOCKDOWN = "true"` 并执行 `pnpm exec wrangler deploy --env production`。
  - **效果**: 强制所有图片读取请求（包括原本可绕过签名的 `ALLOWED_REFERERS` 可信来源）均必须携带有效 HMAC 签名，否则返回 `403 Forbidden`。`/admin/*`、`/healthz` 与 `/` 路径不受 `EMERGENCY_LOCKDOWN` 拦截（若需阻断异常写流量，请在管理面板撤销泄露的 API 令牌）。
- **恢复**: 威胁排除后，将 `EMERGENCY_LOCKDOWN` 设回 `"false"` 并重新部署。
- **验证**: 发送未签名图片读取测试请求确认恢复正常响应。

---

## 场景 2: 图片缩放失败与降级排查 (Resize Fallback)

- **症状**: 图片访问正常但缩放参数（如 `?w=300`）未生效，返回原始尺寸图片，或收到 Telegram 缩放告警。
- **排查诊断**:
  检查响应 Header 中的 `X-Resize-Fallback` 字段：
  
  | `X-Resize-Fallback` / `X-Resize-Skipped` 值 | 故障原因 | 处置步骤 |
  |---|---|---|
  | `X-Resize-Fallback: auth` | 鉴权失败（缩放服务返回 401/403） | 检查 `RESIZE_API_KEY` Secret 是否与 `image-resize-worker` 或 PHP 代理服务配置一致。运行 `pnpm exec wrangler secret put RESIZE_API_KEY --env production` 重新设置 |
  | `X-Resize-Fallback: backend` | 缩放服务端内部错误（返回 5xx、422 或不含 `X-Resize-Error: input-too-large` 的 PHP 413/415） | 1. 检查外部 PHP 缩放服务端 (`RESIZE_PHP_URL`) 负载与运行状态；<br>2. 若使用 Worker 缩放，排查是否超过免费版 Workers 10ms CPU 限制（建议高清大图切换至 PHP 代理） |
  | `X-Resize-Fallback: network` | 网络连接超时或 Fetch 异常 | 检查 `RESIZE_PHP_URL` 服务网络连通性或 `IMAGE_RESIZE_WORKER` 服务绑定配置 |
  | `X-Resize-Fallback: unsupported` | 输入超出后端能力（worker 返回 413/415，或 PHP 返回 413 且携带 `X-Resize-Error: input-too-large`） | 预期行为（不告警，边缘缓存 1 天，不写 R2）：检查源图是否超过 24MP（WebP 为 8MP）或单边 8000px |
  | `X-Resize-Skipped: unsupported-input` / `unconfigured` | 格式本身不可缩放（gif/svg/avif，缓存 1 天）或未配置缩放后端（缓存 60s） | 不可缩放格式属预期行为；若为 `unconfigured`，请配置 `IMAGE_RESIZE_WORKER` 或 `RESIZE_PHP_URL` |

- **系统降级保护机制**：
  - 触发缩放失败时，网关会自动退化拉取原图响应客户端，并将缓存头降级为短缓存 `Cache-Control: public, max-age=60`（防止 7 天长缓存固化原图）。
  - 系统通过 Telegram 触发带 4 小时节流去重的告警通知。
- **恢复验证**：修复密钥或后端后，重新请求带参数的图片 URL，确认 `X-Resize-Fallback` 响应头消失，图片按指定尺寸缩放。

---

## 场景 3: 存储仓库数据迁移与容量配额管理

- **架构背景**：
  系统以多 GitHub 仓库作为存储后端，状态定义于 D1 数据库 `repos` 表（`active`, `readonly`, `full`, `draining`, `inactive`, `archived`），迁移任务追踪于 `migration_tasks` 表。
- **容量超限预警处置**：
  1. **标记只读**：当某存储提供商使用量接近上限时，进入管理面板将其状态调整为 `readonly`（或 `draining`），阻止新文件写入。
  2. **切换写入后端**：在管理面板「路由规则」或通过 API 将新写操作引导至具备空闲容量的后端提供商。
  3. **发起跨提供商迁移**：
     - 在管理面板或调用迁移 API 发起异步迁移任务；
     - 任务执行状态流转：`pending` → `copied` → `verified` → `src_deleted` → `indexed` → `done`；
     - 系统自动维护 `migration_tasks` 表中的断点游标，支持中断后自动断点续传。
- **监控迁移进度**：
  ```bash
  pnpm exec wrangler d1 execute img-host --command "SELECT id, status, source_repo_id, target_repo_id, total_files, migrated_files, failed_files, last_update, error FROM migration_tasks ORDER BY last_update DESC LIMIT 5;" --env production
  ```

---

## 场景 5: 客户端触发 404 IP 自动封禁误伤

- **症状**: 某正常用户或爬虫连续访问不存在资源后，所有请求被拦截并返回 `403 Forbidden: Temporarily banned.`。
- **原因**: 单 IP 在 1 分钟内触发超过 20 次 404 响应，触发系统防扫描全局封禁（默认封禁 5 分钟）。
- **处置步骤**:
  1. **自动解封**：等待 5 分钟后系统将自动解除封禁。
  2. **手动立即解封**（若绑定了 KV）：
     ```bash
     pnpm exec wrangler kv:key delete --binding=REPO_REGISTRY "ban::<用户IP>" --env production
     ```
  3. **预防建议**：检查客户端是否存在并发失效链接死循环；管理员批量操作建议在 `/admin/*` 路径下执行（该路径免除 404 封禁）。

---

## 场景 6: GitHub Token 泄露或失效

- **处置**:
  1. 立即登录 GitHub 后台撤销泄露的 Token（**Settings → Developer settings → Personal access tokens**）。
  2. 重新生成具备 `repo` 作用域或 `Contents: Read & Write` 权限的新 Token。
  3. 更新 Worker 生产 Secret：
     ```bash
     pnpm exec wrangler secret put GITHUB_TOKEN --env production
     ```
- **验证**: 发起一次上传与读取测试，检查 `/healthz` 响应确认返回 HTTP 200 且 `ok: true`、`status: "ok"`。

---

## 场景 7: GitHub API Rate Limit 耗尽

- **症状**: 日志出现 `github_rate_limit` 错误，读写出现 403。
- **处置**:
  1. 检查是否有全量同步或高频迁移任务正在运行，如有可暂停定时迁移。
  2. 确认 `CACHE_TTL_SECONDS` 配置生效（建议 7 天以上），确保 R2 变体缓存正常命中，减少对源端 GitHub API 的回源。
  3. 在多仓库架构中添加新的存储提供商/仓库，并配置独立的 `token_secret_name` 分担 API 配额。
- **验证**: 等待整点 GitHub 配额重置，通过 `/healthz` 观察配额恢复。

---

## 场景 8: D1 数据库连接异常

- **症状**: 管理面板加载失败，日志出现 `d1_database_error`。
- **处置**:
  1. 检查 Cloudflare Dashboard 中 D1 数据库状态与配额使用情况。
  2. 检查 `wrangler.toml` 中 `database_id` 与绑定名称是否配置正确。
  3. 若数据库表损坏或丢失，重新应用建表脚本：
     ```bash
     pnpm exec wrangler d1 execute img-host --file=scripts/schema.sql --env production
     ```

---

## 场景 9: R2 缓存存储桶故障

- **症状**: 缩放变体生成缓慢，日志出现 `r2_cache_error`。
- **影响范围**: 仅影响变体缓存层，系统会自动降级回源实时缩放并返回图片，原图访问完全正常。
- **处置**:
  1. 确认 R2 Bucket 状态：`pnpm exec wrangler r2 bucket list`。
  2. 检查 `CACHE_BUCKET` 绑定配置。
- **恢复**: R2 恢复后，新请求会自动重新填充缓存。

---

## 场景 10: 生产环境部署失败与紧急回滚

- **排查常见错误**:
  | 错误信息 | 原因 | 解决办法 |
  |---|---|---|
  | `Authentication error` | wrangler 未登录或授权失效 | 运行 `pnpm exec wrangler login` 重新登录 |
  | `Secret not found` | 依赖的必要 Secret 未设置 | 运行 `pnpm exec wrangler secret list --env production` 检查补齐 |
  | `Script size exceeded` | 打包体积超出上限 | 检查是否误打包大文件，优化依赖树 |
- **版本回滚**:
  ```bash
  # 查看部署历史
  pnpm exec wrangler versions list --env production

  # 回退到稳定版本
  pnpm exec wrangler rollback --version-id <version-id> --env production
  ```