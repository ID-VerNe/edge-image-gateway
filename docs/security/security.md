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
               │  - HMAC-SHA256 图片读取签名 │
               │  - 熔断开关 → 拦截未签名读取 │
               └────────────┬────────────────┘
                            │
               ┌────────────▼────────────┐
               │  L4: 管理端认证体系      │
               │  - Cloudflare Access JWT│
               │  - D1 Bearer Token      │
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

在 [src/middleware/rateLimit.ts](../../src/middleware/rateLimit.ts) 中实现多维防护：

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

在 [src/middleware/referer.ts](../../src/middleware/referer.ts) 中实现：

- **白名单机制**：通过 `ALLOWED_REFERERS` 配置允许引用的来源域名（多个域名以逗号分隔，支持通配符如 `*.example.com`）。
- **留空即禁用**：当 `ALLOWED_REFERERS` 为空字符串时，**禁用 Referer 校验**，所有请求直接放行。配置非空白名单后，无 `Referer`/`Origin` 的请求仅在 `Sec-Fetch-Dest: image` 时放行，以拦截无 Referer 的自动化爬虫。
- **安全跳过机制**：`/healthz`、`/`、`/admin/*`、严格签名路径（`/private/`、`/draft/`、`/raw/`）以及同时携带 `sig` 与 `exp` 参数的签名请求自动跳过 Referer 校验。

---

## 3. 请求签名认证与紧急熔断

在 [src/middleware/signature.ts](../../src/middleware/signature.ts) 中实现。`signatureGuard` **仅作用于图片读取路由**，会显式跳过 `/healthz`、`/` 与 `/admin/*`（管理端接口与写操作由 `adminAuthGuard` 独立保护）。

### 紧急熔断机制 (Emergency Lockdown)

- **一键止血**：当检测到公开图片盗刷或异常抓取时，将 `EMERGENCY_LOCKDOWN` 设为 `"true"` 并部署开启熔断。
- **拦截范围**：强制**所有图片读取请求**（包括原本可绕过签名的 `ALLOWED_REFERERS` 可信浏览器来源）都必须携带有效的 `sig` 与 `exp` 参数，未携带或签名无效时返回 `403 Forbidden`。`/admin/*` 管理端写操作不受 `EMERGENCY_LOCKDOWN` 拦截。

### HMAC-SHA256 签名机制

基于密钥 `SIGN_SECRET` 对图片读取路径计算 HMAC-SHA256 签名（消息格式 `${path}|${exp}`，通过查询参数 `?sig=...&exp=...` 传入）：

- **全局开关（`ENABLE_SIGNATURE`）**：设为 `"true"` 时，非可信来源的图片读取请求必须携带有效 `sig` 与 `exp`，否则返回 `403 Forbidden`（仍跳过 `/admin/*`、`/healthz` 与 `/`）。对于非敏感路径，来自 `ALLOWED_REFERERS` 白名单且 `Sec-Fetch-Dest: image`（或无该头）的未签名请求可绕过。
- **分级敏感路径**：`/private/`、`/draft/`、`/raw/` 前缀路径始终强制要求有效签名，即使来自可信 Referer 也不得绕过。
- **过期校验与恒定时间比较**：校验 `exp` Unix 时间戳未过期，并使用恒定时间比对算法（`timingSafeEqual`）防止时序攻击（Timing Attack）；只要请求携带了 `sig` 参数，无论 `ENABLE_SIGNATURE` 是否开启都会严格校验 `exp` 与签名有效性。

---

## 4. 管理员认证体系

在 [src/middleware/adminAuth.ts](../../src/middleware/adminAuth.ts) 中对 `/admin`（除静态资源 `/admin/assets/:filename` 外）实施认证，支持两套互补方案：

### 方案 A：Cloudflare Access (Zero Trust) JWT + HMAC Session Cookie（浏览器登录推荐）

- 生产环境通过 Cloudflare Zero Trust 保护 `/admin` 路径，并在 Worker 中配置 `ADMIN_EMAILS`、成对的 `CF_ACCESS_TEAM_DOMAIN` 与 `CF_ACCESS_AUD` 以及 `SIGN_SECRET`（至少 16 字符）。
- Worker 从 `Cf-Access-Jwt-Assertion` 请求头或 `CF_Authorization` Cookie 中读取 Cloudflare Access JWT，使用 `CF_ACCESS_TEAM_DOMAIN` 的 JWKS 公钥校验签名、`iss`、`aud`（匹配 `CF_ACCESS_AUD`）与有效期，再校验邮箱是否在 `ADMIN_EMAILS` 白名单中。
- 校验通过后自动签发 `HttpOnly`、`Secure`、`SameSite=Strict` 的 HMAC 签名 `admin_session` Cookie（路径限定为 `/admin`，有效期 24 小时），用于后续浏览器会话复用。

### 方案 B：D1 Bearer API Token（程序化与第三方工具接入）

- 面向 PicGo、Typora、CI 脚本与 AI Agent，通过请求头 `Authorization: Bearer <token>` 认证。
- 令牌存储在 D1 `auth_tokens` 表中，支持 `read` / `write` / `delete` 权限范围、`expiresAt` 过期时间与 `pathPrefix` 目录前缀隔离（带 `pathPrefix` 的令牌自动禁止访问 `/repos/`、`/audit`、`/stats/`、`/cache/` 等系统端点）。

---

## 5. 精细化响应安全头与 CSP 策略

在 [src/index.ts](../../src/index.ts) 中，根据响应的 `Content-Type` 与请求路径实施分流策略：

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

在 [src/utils/notifications.ts](../../src/utils/notifications.ts) 中实现：

- **4 小时窗口节流 (`alertThrottled`)**：系统将告警时间戳写入本地内存与 KV，确保同类型的安全事件（如图片缩放鉴权失败、后端宕机、网络故障等）在 4 小时内只向 Telegram Bot 发送一次告警，避免在流量高峰或持续故障时产生告警风暴。
- **异步非阻塞**：通过 `ctx.waitUntil` 异步发送告警，不增加用户请求的响应时延。

---

## 7. 密钥安全与轮换矩阵

所有密钥必须通过 `pnpm exec wrangler secret put` 写入 Cloudflare 密钥库：

| 密钥名称 | 用途 | 泄漏影响 | 轮换周期建议 |
|---|---|---|---|
| `GITHUB_TOKEN` | GitHub API 读写凭证 | 存储仓库可能被读取或修改 | 90 天 |
| `SIGN_SECRET` | HMAC 签名密钥 | 图片访问签名与 `admin_session` Cookie 可被伪造 | 180 天 |
| `RESIZE_API_KEY` | 图片缩放服务通信密钥 | 缩放服务端被未授权调用 | 180 天 |
| `CF_API_TOKEN` | Cloudflare API (Purge Cache) | 攻击者可频繁清空边缘缓存 | 180 天 |
| `TELEGRAM_BOT_TOKEN` | Telegram Bot 凭证 | 告警信息可能被窃听或伪造 | 180 天 |

---

## 8. 不可篡改审计日志

所有敏感管理操作均通过 [src/routes/admin/api/audit.ts](../../src/routes/admin/api/audit.ts) 持久化至 D1 数据库 `audit_logs` 表：

- **记录事件**：文件删除、目录批量清理、仓库/提供商增删改、Token 生成与撤销、动态配置变更、管理面板登录。
- **记录元数据**：操作时间戳、操作员邮箱、客户端 IP、操作类型（Action）、详情 JSON。

---

## 9. 架构决策记录 (ADR)

### ADR-001: 图片访问签名采用 HMAC-SHA256
- **决策**：使用 HMAC-SHA256 对图片读取路径与过期时间戳（`${path}|${exp}`）计算数字签名，管理端浏览器会话则结合 Cloudflare Access JWT 与 HMAC 签名 Cookie。
- **理由**：算法简单、执行速度极快、占用边缘 CPU 极低，且签名参数（`sig`/`exp`）可直接通过 query 携带，完美兼容图片临时分享与私有路径保护。

### ADR-002: D1 作为唯一主数据源，KV 严格限定为辅助用途
- **决策**：D1 数据库作为核心元数据（仓库、提供商、路径映射、Token、审计日志）的单一真实源，`REPO_REGISTRY` KV 绑定仅用于跨 Isolate IP 封禁与告警节流。
- **理由**：D1 提供标准 SQL 与强一致性事务，彻底消除 KV 最终一致性带来的元数据不一致问题。

### ADR-003: 404 IP 自动封禁与双桶限流
- **决策**：区分 `admin` 与 `pub` 限流桶，并在检测到 1 分钟内 20 次 404 探测时实施 5 分钟 IP 自动封禁。
- **理由**：有效防御扫描器与目录爆破工具，同时避免管理员后台批量操作误伤。

### ADR-004: CSP 按内容分流与 SVG 脚本防御
- **决策**：对 HTML（管理页 vs 门户）与 SVG 实施差异化 CSP，SVG 设置 `default-src 'none'`。
- **理由**：彻底防御 SVG 存储型 XSS，同时保证浏览器直接浏览体验，并对管理面板提供必要的内联执行能力。