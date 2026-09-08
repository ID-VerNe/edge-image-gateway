# 安全指南

## 安全架构

Edge Image Gateway 采用纵深防御（Defense in Depth）多层安全防护体系，覆盖流量管控、访问鉴权、数据隔离、传输加密与运行时安全等多个维度。

```
                        请求接入
                            │
               ┌────────────▼────────────┐
               │  L1: 智能限流与 404 封禁  │
               │  - 双桶隔离 (admin/pub) │
               │  - 404 探测自动封禁 (5m) │
               └────────────┬────────────┘
                            │
               ┌────────────▼────────────┐
               │  L2: 防盗链防护 (Referer)│
               │  - 白名单匹配与通配符   │
               │  - 签名分享自动跳过     │
               └────────────┬────────────┘
                            │
               ┌────────────▼────────────────┐
               │  L3: 签名认证与紧急熔断      │
               │  - HMAC-SHA256 防重放验证   │
               │  - 熔断开关 → 拦截写操作     │
               └────────────┬────────────────┘
                            │
               ┌────────────▼────────────┐
               │  L4: 管理端多因素认证    │
               │  - Cloudflare Access    │
               │  - 或 TOTP 双因素认证   │
               └────────────┬────────────┘
                            │
               ┌────────────▼────────────┐
               │  L5: 精细化安全响应头   │
               │  - 分流 CSP 策略        │
               │  - SVG 脚本彻底免疫     │
               │  - HSTS & nosniff       │
               └─────────────────────────┘
```

---

## 1. 智能速率限制与 404 IP 封禁

在 [src/middleware/rateLimit.ts](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/middleware/rateLimit.ts) 中实现多维防护：

### 双桶配额隔离

系统将请求划分为两大类桶，防止管理端操作与公共图片请求互相挤占：

- **管理端桶 (`admin`)**：用于 `/admin/*` 路径及管理 API，受 `ADMIN_RATE_LIMIT_PER_MIN`（默认 `120` 次/分钟）限制。
- **公共服务桶 (`pub`)**：用于常规图片展示与静态资源，受 `RATE_LIMIT_PER_MIN`（默认 `600` 次/分钟）限制。
- 超限返回 `HTTP 429 Too Many Requests` 并携带 `Retry-After: 60`。

### 404 扫描攻击自动封禁

为抵御路径遍历与文件探测攻击：

- 系统实时统计单 IP 每分钟产生的 404 响应数量。
- 当单 IP 在 1 分钟内触发 **超过 20 次 404** 时，判定为恶意探测，自动触发 **5 分钟全局封禁**。
- 封禁检查优先查询本地内存，若绑定 KV 则同步写入 `ban::<ip>` 跨 Worker isolate 生效，直接返回 `403 Forbidden: Temporarily banned.`。
- **安全保护**：`/admin` 路径的 404 响应不计入惩罚，防止管理员正常操作或误触路径导致自封。

---

## 2. 防盗链与临时分享签名

在 [src/middleware/referer.ts](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/middleware/referer.ts) 中实现：

- **白名单机制**：通过 `ALLOWED_REFERERS` 配置允许引用的来源域名（支持通配符如 `https://*.example.com`）。
- **直接访问控制**：配置为空字符串时，仅允许无 Referer 的直接请求（如 App 或命令行）；默认允许空 Referer。
- **安全跳过机制**：带有合法未过期 `__share_sig` 分享签名的请求，自动豁免 Referer 检查，便于在受限外部平台分享受控图片。

---

## 3. 请求签名认证与紧急熔断

在 [src/middleware/signature.ts](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/middleware/signature.ts) 中实现：

### 紧急熔断机制 (Emergency Lockdown)

- **一键止血**：当检测到攻击、Token 泄露或异常写流量时，通过管理面板或将 `EMERGENCY_LOCKDOWN` 设为 `true` 开启熔断。
- **拦截范围**：立即拒绝所有 `POST`、`PUT`、`DELETE`、`PATCH` 写操作与后台迁移任务（返回 `503 Service Unavailable`），读请求不受影响。

### HMAC-SHA256 签名机制

所有敏感写操作（上传、删除）与分享链接支持基于密钥 `SIGN_SECRET` 的 HMAC-SHA256 签名校验：

- **时间戳防重放**：强制检查 `X-Timestamp` 或 `expires` 参数，只允许 5 分钟时间窗口内的请求。
- **恒定时间比较**：签名比对使用恒定时间比对算法（Constant-time comparison），防止时序攻击（Timing Attack）。

---

## 4. 管理员认证体系

在 [src/middleware/adminAuth.ts](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/middleware/adminAuth.ts) 中支持两套认证方案：

### 方案 A：Cloudflare Access (Zero Trust)（推荐）

- 生产环境建议通过 Cloudflare Zero Trust 保护 `/admin` 路径。
- Worker 校验 Cloudflare 注入的 `Cf-Access-Authenticated-User-Email` 头，并严格匹配 `ADMIN_EMAILS` 白名单。
- 校验 JWT 签名与有效性，确保请求未经伪造。

### 方案 B：内置 TOTP 双因素认证

- 针对未部署 Zero Trust 的场景，基于 RFC 6238 标准提供 6 位动态验证码校验。
- 密钥由 `ADMIN_TOTP_SECRET` Secret 保管，支持 Google Authenticator、1Password 等工具扫码绑定。
- 实施失败延迟策略防爆破。

---

## 5. 精细化响应安全头与 CSP 策略

在 [src/index.ts](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/index.ts) 中，根据响应的 `Content-Type` 与请求路径实施分流策略：

```
                              响应内容类型判断
                                     │
         ┌───────────────────────────┼───────────────────────────┐
         ▼                           ▼                           ▼
   /admin 的 HTML              常规门户 HTML               SVG 矢量图片
         │                           │                           │
  [放宽 CSP]                  [严格 CSP]                  [完全禁用脚本]
  - unsafe-inline 脚本/样式   - 仅 self 脚本              - default-src 'none'
  - Google Fonts / CF 埋点    - 禁止 unsafe-inline 脚本   - style-src 'unsafe-inline'
  - X-Frame-Options: DENY     - X-Frame-Options: DENY     - 杜绝 SVG XSS 载荷
```

### 具体策略配置

1. **管理端 HTML (`/admin/*`)**：
   ```http
   Content-Security-Policy: default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com; base-uri 'self'; form-action 'self'
   X-Frame-Options: DENY
   ```
2. **门户首页 HTML**：
   ```http
   Content-Security-Policy: default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self'; base-uri 'self'
   X-Frame-Options: DENY
   ```
3. **SVG 矢量图片 (`image/svg+xml`)**：
   ```http
   Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
   ```
   > **优势**：彻底杜绝攻击者上传包含 `<script>` 的恶意 SVG 文件实施存储型 XSS，同时保留浏览器原生渲染与内联样式展示，无需降级为附件下载。
4. **点击劫持防护**：`X-Frame-Options: DENY` 仅作用于 HTML 页面，图片与媒体响应不包含此头，避免破坏正常网页通过 `<iframe>` 或 `<object>` 嵌入图片的场景。
5. **基础传输安全**：
   ```http
   Strict-Transport-Security: max-age=31536000; includeSubDomains
   X-Content-Type-Options: nosniff
   Referrer-Policy: strict-origin-when-cross-origin
   Permissions-Policy: camera=(), microphone=(), geolocation=()
   ```

---

## 6. Telegram 安全告警与节流机制

在 [src/utils/notifications.ts](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/utils/notifications.ts) 中实现：

- **4 小时窗口节流 (`alertThrottled`)**：系统将告警时间戳写入本地内存与 KV，确保同类型的安全事件（如图片缩放鉴权失败、后端宕机、网络故障等）在 4 小时内只向 Telegram Bot 发送一次告警，避免在流量高峰或持续故障时产生告警风暴。
- **异步非阻塞**：通过 `ctx.waitUntil` 异步发送告警，不增加用户请求的响应时延。

---

## 7. 密钥安全与轮换矩阵

所有密钥必须通过 `pnpm exec wrangler secret put` 写入 Cloudflare 密钥库：

| 密钥名称 | 用途 | 泄漏影响 | 轮换周期建议 |
|---|---|---|---|
| `GITHUB_TOKEN` | GitHub API 读写凭证 | 存储仓库可能被读取或修改 | 90 天 |
| `SIGN_SECRET` | HMAC 签名密钥 | 上传签名被伪造，分享链接可被未授权生成 | 180 天 |
| `RESIZE_API_KEY` | 图片缩放服务通信密钥 | 缩放服务端被未授权调用 | 180 天 |
| `GOOGLE_DRIVE_CLIENT_SECRET` | Google Drive OAuth 密钥 | Google Drive 文件被未授权访问 | 180 天 |
| `GOOGLE_DRIVE_REFRESH_TOKEN` | Google Drive 长期刷新令牌 | Google Drive 授权被劫持 | 90 天 |
| `ADMIN_TOTP_SECRET` | 管理面板 TOTP 种子密钥 | 管理端双因素认证被绕过 | 每年或管理员变更时 |
| `CF_API_TOKEN` | Cloudflare API (Purge Cache) | 攻击者可频繁清空边缘缓存 | 180 天 |
| `TELEGRAM_BOT_TOKEN` | Telegram Bot 凭证 | 告警信息可能被窃听或伪造 | 180 天 |

---

## 8. 不可篡改审计日志

所有敏感管理操作均通过 [src/routes/admin/api/audit.ts](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/routes/admin/api/audit.ts) 持久化至 D1 数据库 `audit_logs` 表：

- **记录事件**：文件删除、目录批量清理、仓库/提供商增删改、Token 生成与撤销、动态配置变更、管理面板登录。
- **记录元数据**：操作时间戳、操作员邮箱、客户端 IP、操作类型（Action）、详情 JSON。

---

## 9. 架构决策记录 (ADR)

### ADR-001: 采用 HMAC-SHA256 替代 JWT
- **决策**：使用 HMAC-SHA256 对 URL 参数与写请求计算数字签名。
- **理由**：算法简单、执行速度极快、占用边缘 CPU 极低，且签名参数可直接通过 query 携带，完美兼容图片临时分享。

### ADR-002: D1 作为唯一主数据源，KV 弃用元数据存储
- **决策**：D1 数据库作为核心元数据（仓库、提供商、路径映射、审计日志）的单一真实源，`REPO_REGISTRY` KV 绑定弃用。
- **理由**：D1 提供标准 SQL 与强一致性事务，彻底消除 KV 最终一致性带来的元数据不一致问题。

### ADR-003: 404 IP 自动封禁与双桶限流
- **决策**：区分 `admin` 与 `pub` 限流桶，并在检测到 1 分钟内 20 次 404 探测时实施 5 分钟 IP 自动封禁。
- **理由**：有效防御扫描器与目录爆破工具，同时避免管理员后台批量操作误伤。

### ADR-004: CSP 按内容分流与 SVG 脚本防御
- **决策**：对 HTML（管理页 vs 门户）与 SVG 实施差异化 CSP，SVG 设置 `default-src 'none'`。
- **理由**：彻底防御 SVG 存储型 XSS，同时保证浏览器直接浏览体验，并对管理面板提供必要的内联执行能力。