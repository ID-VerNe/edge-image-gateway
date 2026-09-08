# 管理面板

## 概览

Edge Image Gateway 内置了一个完整的 Web 管理面板，提供文件管理、多存储提供商管理、GitHub 仓库管理、API 令牌管理与审计日志等功能。管理面板以单页应用（SPA）的形式深度集成在 Worker 中，由原生 TypeScript 生成并在边缘渲染，无需单独部署任何前端服务。

**访问地址：**

```
https://{你的域名}/admin
```

---

## 认证与安全

管理面板支持多层级的安全防护与认证方式。

### 1. Cloudflare Access（推荐）

适用于企业与个人生产环境，安全性最高。

**配置步骤：**

1. 登录 [Cloudflare Zero Trust Dashboard](https://one.dash.cloudflare.com/)
2. 进入 **Access → Applications**，点击 **Add an application**
3. 选择 **Self-hosted**，应用域名填入 Worker 域名，路径设为 `/admin`
4. 在 **Policies** 中定义允许访问的管理员邮箱或身份提供商
5. 在 `wrangler.toml` 中设置 `ADMIN_EMAILS` 白名单作为应用层双重校验

**验证流程：**

1. 用户访问 `/admin`
2. Cloudflare Access 验证身份并在请求头中附加 `Cf-Access-Authenticated-User-Email`
3. Worker 中间件校验邮箱是否在 `ADMIN_EMAILS` 白名单中
4. 验证通过后，自动颁发 HMAC 签名的 `admin_session` 安全 Cookie（24 小时有效）

### 2. API 令牌认证（Bearer Token）

用于第三方工具（如 PicGo、Typora、Obsidian）、AI Agent 或自动化脚本的程序化访问。

- 请求头携带：`Authorization: Bearer <API_TOKEN>`
- 令牌信息存储于 D1 `auth_tokens` 表，支持配置细粒度权限（读/写/删）与路径前缀（`pathPrefix`）隔离。

---

## 功能视图

管理面板基于 Hash 路由切换视图：

```
/admin#main-files        # 文件管理与浏览
/admin#main-providers    # 存储提供商管理
/admin#main-repos        # GitHub 仓库与系统概览
/admin#main-tokens       # API 令牌管理
/admin#main-audit        # 审计日志
```

---

### 1. 文件管理（File Browser）

**视图标识：** `#main-files`

提供现代化的云存储文件管理体验，支持网格/列表切换、多级目录导航、批量操作及 Lightbox 快速分享。

```
+-----------------------------------------------------------------------------+
|  All Files > blog > 2026                 [Search files...]   [Add file]     |
+-----------------------------------------------------------------------------+
|  [Select All] [None] [Invert]  |  [Delete] [Move] [Rename]  (Bulk Toolbar)  |
|                                                                             |
|  +--------------------+  +--------------------+  +--------------------+     |
|  | [x] 📁 travel      |  | [ ] 🖼️ sunset.webp |  | [ ] 🖼️ banner.png  |     |
|  +--------------------+  +--------------------+  +--------------------+     |
+-----------------------------------------------------------------------------+
```

#### 核心功能与操作：

| 功能 | 操作方式 | 说明 |
|------|----------|------|
| **目录树与面包屑** | 左侧边栏 / 顶部面包屑 | 点击快速在多层级目录中穿梭，支持新建文件夹（`New folder`） |
| **拖拽与批量上传** | 拖拽文件到窗口或点击 `Add file` | 上传到当前所在目录（自动填充 `targetDir`）。支持单文件最大 25MB，自动去重与魔数检测 |
| **Lightbox 预览与格式生成** | 点击图片预览图 | 打开 Lightbox 弹窗，一键复制 Direct Link、Markdown、HTML、BBCode，以及生成指定过期时间的临时签名 URL |
| **批量选择与工具栏** | 快捷按钮（All / None / Invert）或点击勾选框 | 勾选文件后顶部滑出黄色批量操作栏（显示已选数量） |
| **批量删除** | 批量栏点击 `Delete` | 确认后并行执行删除，自动维护 D1 索引并清理 Cloudflare 边缘缓存（目录删除需二次确认） |
| **批量移动** | 批量栏点击 `Move` | 输入目标路径（如 `archived/2026`），后台异步执行跨路径迁移 |
| **批量重命名** | 批量栏点击 `Rename` | 支持字符查找与替换（Search & Replace），批量重命名所选文件名 |

#### Lightbox 快速分享面板：

点击任意图片即可弹出全屏预览弹窗：
- **Privacy Guard**：提示 EXIF 元数据已自动抹除
- **多种格式复制**：
  - Markdown：`![filename.jpg](https://img.example.com/path/filename.jpg)`
  - Direct Link：`https://img.example.com/path/filename.jpg`
  - HTML：`<img src="https://img.example.com/path/filename.jpg" alt="filename.jpg">`
  - BBCode：`[img]https://img.example.com/path/filename.jpg[/img]`
- **临时签名链接（Signed URL）**：
  - 可选择有效期：`1 Hour` / `24 Hours` / `7 Days`
  - 点击 `Generate` 自动调用后端 `/admin/api/files/sign` 生成带 HMAC 签名与 `exp` 的受保护访问链接

---

### 2. 存储提供商管理（Storage Providers）

**视图标识：** `#main-providers`

管理统一的多存储后端架构。

**支持的后端类型：**
1. **GitHub**（`github`）：使用 GitHub 仓库作为后端，配置 owner、repo、branch 和 Token Secret。

**提供商管理操作：**
- **添加提供商（Add Provider）**：设置 Provider ID、显示名称、类型与 JSON 配置参数。
- **编辑提供商（Edit Provider）**：调整容量上限（`capacityLimitBytes`）、运行状态（`active` / `readonly` / `draining` / `archived`）及配置项。
- **切换活跃写入目标（Set Active Write）**：将指定存储提供商设为当前的写入目标，所有后续上传将写入该提供商。
- **删除提供商（Delete）**：注销存储提供商（必须在无任何关联文件时方可删除）。

---

### 3. GitHub 仓库与系统设置（Managed Repositories）

**视图标识：** `#main-repos`

展示存储统计大盘与 GitHub 专用仓库管理：

**统计大盘：**
- **Total Repositories**：已注册的仓库/提供商总数
- **Total Images**：全局已索引的图片总数
- **Total Storage Used**：已使用的总存储用量（格式化展示）

**管理操作：**
- **Register New Repo**：注册新的 GitHub 仓库（若 GitHub 上仓库不存在，系统将自动调用 API 创建私有仓库并初始化 `.keep` 分支）。
- **Sync**：手动从 GitHub Tree API 重新全量同步文件数量与总存储大小。
- **Migrate**：发起跨仓库异步数据搬迁任务。
- **Purge Edge Cache**：一键调用 Cloudflare 官方接口清理全局边缘缓存。

---

### 4. API 令牌管理（API Tokens）

**视图标识：** `#main-tokens`

为第三方工具（如 PicGo、Obsidian、CI 脚本、AI Agent）颁发具有细粒度权限的访问令牌。

**生成令牌选项：**
- **Token Name**：标识用途（如 `PicGo-MacBook`）
- **Permissions**：多选权限控制
  - `Read`：允许查询文件列表与统计
  - `Write`：允许上传文件、创建目录与重命名
  - `Delete`：允许删除文件或目录
- **Path Prefix（可选）**：限制令牌操作的目录前缀（如 `/photos/`）。设置后，该令牌**仅能**访问或上传到指定前缀下，且自动阻断对 `/repos/`、`/providers/`、`/audit`、`/stats/` 等系统接口的访问。
- **Expiration**：有效期限设置（永久有效、7 天、30 天、1 年）。

> **安全提示**：令牌生成后仅在弹窗中明文展示一次，关闭后无法再次查看。请立即复制保存。

---

### 5. 审计日志（Audit Logs）

**视图标识：** `#main-audit`

基于 D1 `audit_logs` 表记录所有控制台与 API 的关键操作，提供安全合规追溯能力。

**核心审计事件：**

| 事件名称 | 说明 | 记录字段 |
|----------|------|----------|
| `UPLOAD_FILE` | 文件上传 | 路径、文件大小、存储目标、是否通过 API |
| `DELETE_FILE` | 删除单文件 | 路径、操作人 |
| `DELETE_DIR` | 递归删除目录 | 路径、删除文件总数 |
| `MKDIR` | 新建目录 | 目录路径 |
| `MOVE_FILE` | 移动文件/重命名 | 源路径、目标路径 |
| `CREATE_PROVIDER` | 创建存储提供商 | 提供商 ID、类型、名称 |
| `UPDATE_PROVIDER` | 更新提供商配置 | 提供商 ID、变更字段 |
| `DELETE_PROVIDER` | 删除存储提供商 | 提供商 ID |
| `SWITCH_WRITE_PROVIDER` | 切换写提供商 | 目标提供商 ID |
| `CREATE_REPO` / `DELETE_REPO` | 仓库增删 | 仓库 ID、Owner、Name |
| `SWITCH_WRITE_REPO` | 切换写仓库 | 目标仓库 ID |
| `SYNC_REPO` | 同步仓库统计 | 仓库 ID、文件数、字节数 |

---

## 技术架构与实现

管理面板完全运行在 Cloudflare Workers 边缘轻量运行时中，无外部 CDN 脚本或复杂前端构建依赖。

| 模块 | 源码文件 | 实现说明 |
|------|----------|----------|
| **HTML 骨架** | [src/routes/admin/partials.ts](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/routes/admin/partials.ts) | 模块化 HTML Partial 模板生成 |
| **样式体系** | [src/routes/admin/styles.ts](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/routes/admin/styles.ts) | 原生 CSS 变量设计系统（支持响应式与自适应布局） |
| **状态与路由** | [src/routes/admin/scripts/](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/routes/admin/scripts/) | 纯原生 JS，Hash 路由监听与全局响应式状态分发 |
| **操作动作层** | [src/routes/admin/scripts/actions/](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/routes/admin/scripts/actions/) | 解耦的 `fileActions`、`providerActions`、`repoActions`、`tokenActions` 与 `shareActions` |
| **持久化层** | [scripts/schema.sql](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/scripts/schema.sql) | D1 数据库支撑的 `providers`, `path_providers`, `repos`, `paths`, `auth_tokens`, `audit_logs` |