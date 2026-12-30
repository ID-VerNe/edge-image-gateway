# 管理面板

## 概览

Edge Image Gateway 内置了一个完整的 Web 管理面板，提供文件管理、GitHub 多仓库管理、API 令牌管理与审计日志等功能。管理面板以单页应用（SPA）的形式深度集成在 Worker 中，样式与客户端脚本经 `pnpm build:admin-assets` 打包为带内容哈希的不可变静态资源（`/admin/assets/:filename`），HTML 外壳使用 `ETag` + `304 Not Modified` 协商缓存，首屏通过 `Promise.all` 并行加载当前视图与仓库统计，无需单独部署任何前端服务。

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
4. 在 **Policies** 中定义允许访问的管理员邮箱或身份提供商，并记下 Access Team Domain 与 Application Audience (AUD) Tag
5. 在 `wrangler.toml` 或 Secrets 中配置 `ADMIN_EMAILS` 白名单以及成对的 `CF_ACCESS_TEAM_DOMAIN` 和 `CF_ACCESS_AUD`

**验证流程：**

1. 用户访问 `/admin`
2. Cloudflare Access 验证身份并通过 `Cf-Access-Jwt-Assertion` 请求头或 `CF_Authorization` Cookie 传递签名 JWT
3. Worker 中间件使用 `CF_ACCESS_TEAM_DOMAIN` 的 JWKS 与 `CF_ACCESS_AUD` 校验 JWT 签名及有效性，并校验邮箱是否在 `ADMIN_EMAILS` 白名单中
4. 验证通过后，自动颁发由 `SIGN_SECRET` 签名的 HMAC `admin_session` 安全 Cookie（24 小时有效）

### 2. API 令牌认证（Bearer Token）

用于第三方工具（如 PicGo、Typora、Obsidian）、AI Agent 或自动化脚本的程序化访问。

- 请求头携带：`Authorization: Bearer <API_TOKEN>`
- 令牌信息存储于 D1 `auth_tokens` 表，支持配置细粒度权限（读/写/删）与路径前缀（`pathPrefix`）隔离。

---

## 功能视图

管理面板基于 Hash 路由切换视图（兼容旧版 `#<folder/path>` 目录哈希）：

```
/admin#files              # 文件管理与浏览（或 /admin#files/<path>）
/admin#view=repos         # GitHub 仓库与系统设置
/admin#view=tokens        # API 令牌管理
/admin#view=audit         # 审计日志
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
| **目录树与面包屑** | 左侧边栏 / 顶部面包屑 / 移动端抽屉导航 | 点击快速在多层级目录中穿梭，支持新建文件夹（`New folder`）与实时搜索过滤 |
| **拖拽、批量上传与 WebP 优化** | 拖拽文件到窗口或点击 `Add file` | 上传到当前所在目录（自动填充 `targetDir`）。支持单文件最大 25MB、自动去重与魔数检测；开启工具栏 **`Optimize (WebP)`** 开关可在浏览器端先将光栅图片压缩转换为 WebP（最大 8MP）后再上传 |
| **Lightbox 预览、元数据与缩放构建器** | 点击图片预览图 | 打开 Lightbox 弹窗，支持查看尺寸/体积/格式元数据、下载原图、前后张切换、交互式拼装缩放查询 URL、一键复制多种格式以及生成临时签名 URL |
| **批量选择与工具栏** | 勾选复选框或快捷按钮（Invert / Clear） | 勾选文件后顶部滑出吸顶批量操作栏（显示已选数量） |
| **批量删除** | 批量栏点击 `Delete` | 确认后执行删除（目录删除走 Git Tree 批量删除并需二次确认），自动维护 D1 索引并清理 Cloudflare 边缘缓存 |
| **批量移动** | 批量栏点击 `Move` | 输入目标路径（如 `archived/2026`），后台异步执行跨路径迁移 |
| **批量重命名** | 批量栏点击 `Rename` | 支持字符查找与替换（Search & Replace），批量重命名所选文件名 |

#### Lightbox 预览与缩放 URL 构建器：

点击任意图片即可弹出全屏 `<dialog>` 预览弹窗：
- **元数据与原图下载**：展示图片宽高分辨率、文件体积与格式标签，顶部提供 **Download** 按钮一键下载原图，并支持左右按钮 / 键盘切换、加载态与失败重试（`Retry`）
- **Privacy Guard**：提示 EXIF 元数据已自动抹除
- **Resize Query Builder（实时缩放 URL 构建器）**：
  - 快捷宽度预设：`Original` / `320w` / `640w` / `1280w` / `1920w`
  - 自定义参数：`Width (w)`（`16`–`4096`）、`Height (h)`（`16`–`4096`）、`Quality (q)`（`1`–`100`）、`Fit`（`cover` / `contain` / `inside` / `fill`）、`Enlarge` 开关与 `Reset` 重置
  - 修改参数后下方所有复制框的 URL 会实时同步更新
- **多种格式复制**：
  - Markdown：`![filename.jpg](https://img.example.com/path/filename.jpg)`
  - Direct Link：`https://img.example.com/path/filename.jpg`
  - HTML：`<img src="https://img.example.com/path/filename.jpg" alt="filename.jpg">`
  - BBCode：`[img]https://img.example.com/path/filename.jpg[/img]`
- **临时签名链接（Signed URL）**：
  - 可选择有效期：`1 Hour` / `24 Hours` / `7 Days`
  - 点击 `Generate` 自动调用后端 `/admin/api/files/sign` 生成带 HMAC 签名与 `exp` 的受保护访问链接

---

### 2. GitHub 仓库与系统设置（System Settings / Managed Repositories）

**视图标识：** `#view=repos`

展示存储统计大盘与 GitHub 仓库管理：

**统计大盘：**
- **Total Repositories**：已注册的 GitHub 仓库总数
- **Total Images**：全局已索引的图片总数
- **Total Storage Used**：已使用的总存储用量（格式化展示）

**管理操作：**
- **Register New Repo**：注册新的 GitHub 仓库（若 GitHub 上仓库不存在，系统将自动调用 API 创建私有仓库并初始化 `.keep` 分支）。
- **Set Active Write**：切换当前活跃写入仓库。
- **Sync**：手动从 GitHub Tree API 重新全量同步文件数量与总存储大小。
- **Migrate**：发起跨仓库异步数据搬迁任务（展示累计进度 `migratedFiles / totalFiles` 与失败计数，支持中断后恢复）。
- **Purge Edge Cache**：一键调用 Cloudflare 官方接口清理全局边缘缓存。

---

### 3. API 令牌管理（API Tokens）

**视图标识：** `#view=tokens`

为第三方工具（如 PicGo、Obsidian、CI 脚本、AI Agent）颁发具有细粒度权限的访问令牌。

**生成与撤销令牌：**
- **Token Name**：标识用途（如 `PicGo-MacBook`）
- **Permissions**：多选权限控制
  - `Read`：允许查询文件列表与统计
  - `Write`：允许上传文件、创建目录与重命名
  - `Delete`：允许删除文件或目录
- **Path Prefix（可选）**：限制令牌操作的目录前缀（如 `/photos/`）。设置后，该令牌**仅能**访问或上传到指定前缀下，且自动阻断对 `/repos/`、`/audit`、`/stats/`、`/cache/` 等系统接口的访问。
- **Expiration**：有效期限设置（永久有效、7 天、30 天、1 年）。
- **安全撤销**：列表仅返回脱敏预览与 64 位 SHA-256 不透明 ID，撤销请求调用 `DELETE /admin/api/stats/tokens/:id` 避免明文令牌暴露在 URL 或 DOM 中。

> **安全提示**：令牌生成后仅在弹窗中明文展示一次，关闭后无法再次查看。请立即复制保存。

---

### 4. 审计日志（Audit Logs）

**视图标识：** `#view=audit`

基于 D1 `audit_logs` 表记录所有控制台与 API 的关键操作，提供安全合规追溯能力。

**核心审计事件：**

| 事件名称 | 说明 | 记录字段 |
|----------|------|----------|
| `UPLOAD_FILE` | 文件上传 | 路径、文件大小、存储目标、是否通过 API |
| `DELETE_FILE` | 删除单文件 | 路径、操作人 |
| `DELETE_DIR` | 递归删除目录 | 路径、删除文件总数 |
| `MKDIR` | 新建目录 | 目录路径 |
| `MOVE_FILE` | 移动文件/重命名 | 源路径、目标路径 |
| `CREATE_REPO` / `DELETE_REPO` | 仓库增删 | 仓库 ID、Owner、Name |
| `SWITCH_WRITE_REPO` | 切换写仓库 | 目标仓库 ID |
| `SYNC_REPO` | 同步仓库统计 | 仓库 ID、文件数、字节数 |

---

## 无障碍、响应式与技术实现

管理面板完全运行在 Cloudflare Workers 边缘轻量运行时中，符合 **WCAG 2.2** 无障碍实践：
- **语义与焦点管理**：使用原生 `<dialog>` 承载 Lightbox、移动端侧边栏抽屉与表单模态框；关闭弹窗或执行删改后自动恢复焦点至合理目标；通过 `role="status"`（`#sr-status`）与 `role="alert"`（`#sr-alert`）向屏幕阅读器播报状态变化。
- **安全渲染**：避免在动态数据中拼接未转义 `innerHTML` 或内联事件处理器，统一采用 DOM API / 事件委托与 `eHtml` / `eAttr` 转义。
- **高性能静态资源**：`pnpm build:admin-assets` 将样式与脚本压缩打包为内容哈希产物 [`src/routes/admin/assets.generated.ts`](../../src/routes/admin/assets.generated.ts)，通过 `/admin/assets/:filename` 以 1 年 `immutable` 缓存提供（零用户数据与密钥），`/admin` HTML 壳使用 `ETag` + `304` 协商缓存，首屏通过 `Promise.all` 并行加载视图与仓库数据。

| 模块 | 源码文件 | 实现说明 |
|------|----------|----------|
| **HTML 骨架** | [src/routes/admin/partials.ts](../../src/routes/admin/partials.ts) | 模块化 HTML Partial 模板（含无障碍标签与 Lightbox 构建器） |
| **样式体系** | [src/routes/admin/styles.ts](../../src/routes/admin/styles.ts) | 原生 CSS 变量设计系统（支持暗色模式、吸顶工具栏与移动端响应式抽屉） |
| **静态产物** | [src/routes/admin/assets.generated.ts](../../src/routes/admin/assets.generated.ts) | `pnpm build:admin-assets` 生成的内容哈希 CSS/JS 静态资源 |
| **状态与路由** | [src/routes/admin/scripts/](../../src/routes/admin/scripts/) | 原生 JS，Hash 路由监听、首屏并行初始化、模态框焦点管理与 Lightbox 缩放构建器 |
| **操作动作层** | [src/routes/admin/scripts/actions/](../../src/routes/admin/scripts/actions/) | 解耦的 `fileActions`、`repoActions`、`tokenActions` 与 `shareActions` |
| **持久化层** | [scripts/schema.sql](../../scripts/schema.sql) | D1 数据库支撑的 `repos`, `paths`, `migration_tasks`, `cache_variants`, `auth_tokens`, `audit_logs`, `system_config` |