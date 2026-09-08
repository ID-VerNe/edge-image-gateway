# 运维与应急响应手册 (Runbook)

本文档列出 Edge Image Gateway 常见系统异常、安全事件与组件故障的标准排查处置步骤。发生事故时请按对应场景操作。

---

## 场景 1: 疑似受到攻击 / 恶意写入，需要紧急止血

- **症状**: 写入请求激增、审计日志出现异常、收到 Telegram 告警。
- **处置**: 开启紧急熔断 (`EMERGENCY_LOCKDOWN`)。
  - **即时生效操作**：
    1. 在管理面板「系统设置」中一键开启「紧急熔断」。
    2. 或在 `wrangler.toml` 中配置 `EMERGENCY_LOCKDOWN = "true"` 并执行 `pnpm exec wrangler deploy --env production`。
  - **效果**: 立即拦截所有写操作（Upload, Delete, Migrate），返回 `503 Service Unavailable`；读操作与图片访问完全不受影响。
- **恢复**: 威胁排除后，将熔断开关设回 `"false"`。
- **验证**: 发送测试请求确认读写恢复正常；检查 `/healthz` 的 `lockdown` 状态。

---

## 场景 2: 图片缩放失败与降级排查 (Resize Fallback)

- **症状**: 图片访问正常但缩放参数（如 `?w=300`）未生效，返回原始尺寸图片，或收到 Telegram 缩放告警。
- **排查诊断**:
  检查响应 Header 中的 `X-Resize-Fallback` 字段：
  
  | `X-Resize-Fallback` 值 | 故障原因 | 处置步骤 |
  |---|---|---|
  | `auth` | 鉴权失败（缩放服务返回 401/403） | 检查 `RESIZE_API_KEY` Secret 是否与 `image-resize-worker` 或 PHP 代理服务配置一致。运行 `pnpm exec wrangler secret put RESIZE_API_KEY --env production` 重新设置 |
  | `backend` | 缩放服务端内部错误（返回 5xx 或图片尺寸超出后端上限） | 1. 检查外部 PHP 缩放服务端 (`RESIZE_PHP_URL`) 负载与运行状态；<br>2. 若使用 Worker 缩放，排查是否超过免费版 Workers 10ms CPU 限制（建议高清大图切换至 PHP 代理） |
  | `network` | 网络连接超时或 Fetch 异常 | 检查 `RESIZE_PHP_URL` 服务网络连通性或 `IMAGE_RESIZE_WORKER` 服务绑定配置 |

- **系统降级保护机制**：
  - 触发缩放失败时，网关会自动退化拉取原图响应客户端，并将缓存头降级为短缓存 `Cache-Control: public, max-age=60`（防止 7 天长缓存固化原图）。
  - 系统通过 Telegram 触发带 4 小时节流去重的告警通知。
- **恢复验证**：修复密钥或后端后，重新请求带参数的图片 URL，确认 `X-Resize-Fallback` 响应头消失，图片按指定尺寸缩放。

---

## 场景 3: Google Drive 存储提供商故障 / OAuth 凭证过期

- **症状**: Google Drive 后端存储的图片返回 502/403，日志记录 `Google OAuth token refresh failed: invalid_grant`。
- **原因分析**:
  1. Google Cloud Console 中 OAuth Consent Screen 处于 **Testing** 状态（Refresh Token 7 天自动失效）；
  2. Refresh Token 超过 6 个月未曾使用；
  3. Google 账号修改密码或撤销了应用授权。
- **处置步骤**:
  1. 将 Google Cloud Console 中的 OAuth Consent Screen 发布为 **In Production**（避免 7 天过期限制）。
  2. 使用 Google OAuth Playground 重新获取长效 Refresh Token。
  3. 更新生产环境 Secret：
     ```bash
     pnpm exec wrangler secret put GOOGLE_DRIVE_REFRESH_TOKEN --env production
     ```
  4. 检查 `GOOGLE_DRIVE_CLIENT_ID` 与 `GOOGLE_DRIVE_CLIENT_SECRET` 是否匹配。
- **验证**: 访问 Google Drive 存储的图片，确认返回 200 且数据正常。

---

## 场景 4: 存储提供商数据迁移与容量配额管理

- **架构背景**：
  系统支持 GitHub、Google Drive、S3 等多后端存储，状态定义于 D1 数据库 `providers` / `repos` 表（`active`, `readonly`, `draining`, `archived`），迁移任务追踪于 `migration_tasks` 表。
- **容量超限预警处置**：
  1. **标记只读**：当某存储提供商使用量接近上限时，进入管理面板将其状态调整为 `readonly`（或 `draining`），阻止新文件写入。
  2. **切换写入后端**：在管理面板「路由规则」或通过 API 将新写操作引导至具备空闲容量的后端提供商。
  3. **发起跨提供商迁移**：
     - 在管理面板或调用迁移 API 发起异步迁移任务；
     - 任务执行状态流转：`pending` → `copied` → `verified` → `src_deleted` → `indexed` → `done`；
     - 系统自动维护 `migration_tasks` 表中的断点游标，支持中断后自动断点续传。
- **监控迁移进度**：
  ```bash
  pnpm exec wrangler d1 execute img-host --command "SELECT id, status, source_repo_id, target_repo_id, last_update, error FROM migration_tasks ORDER BY last_update DESC LIMIT 5;" --env production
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
- **验证**: 发起一次上传与读取测试，检查 `/healthz` 响应确认 `config: "valid"` 且 GitHub Rate 恢复。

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
  2. 检查 [wrangler.toml](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/wrangler.toml) 中 `database_id` 与绑定名称是否配置正确。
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