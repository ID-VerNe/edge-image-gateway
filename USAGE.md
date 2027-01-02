# 使用指南

本文档介绍 Edge Image Gateway 的日常使用方法，包括多存储提供者文件管理、实时图片缩放、弹性降级机制、分享链接生成以及第三方客户端集成。

---

## 目录

- [管理面板](#管理面板)
- [上传图片与元数据脱敏](#上传图片与元数据脱敏)
- [访问与引用图片](#访问与引用图片)
- [图片实时缩放与处理](#图片实时缩放与处理)
- [缩放降级与监控告警](#缩放降级与监控告警)
- [删除文件与跨存储操作](#删除文件与跨存储操作)
- [生成分享链接](#生成分享链接)
- [生成签名 URL](#生成签名-url)
- [命令行签名工具](#命令行签名工具)
- [API 令牌管理](#api-令牌管理)
- [配置参考](#配置参考)
- [实用客户端集成示例](#实用客户端集成示例)
- [多存储与多仓库调度](#多存储与多仓库调度)
- [常见问题](#常见问题)

---

## 管理面板

部署完成后，在浏览器中访问 `https://你的域名/admin` 进入 Web SPA 管理面板。

管理面板提供以下核心能力：

| 功能模块 | 说明 |
|----------|------|
| **文件浏览** | 树形目录导航、列表/网格切换、实时搜索、上传前 `Optimize (WebP)` 压缩开关、Lightbox 元数据/下载/缩放 URL 构建器、批量选择与操作 |
| **仓库管理** | 在 Settings 视图中管理 [`GitHubService`](src/services/github.ts) 仓库存储源，监控容量与读写状态 |
| **跨仓库迁移** | 可视化任务触发，支持从旧仓库向新仓库后台异步迁移文件（带累计进度与断点续传）并自动更新 D1 索引 |
| **API 令牌** | 创建带权限（读/写/删）、路径前缀限制及有效期的 Bearer Token，支持基于不透明 ID 撤销 |
| **审计日志** | 查看所有敏感操作（文件上传、删除、移动、配置变更）的详细记录 |
| **缓存清除** | 支持全局或按路径精确清除 Cloudflare 边缘缓存与 R2 变体 |

---

## 上传图片与元数据脱敏

### 1. 纯 JS 零依赖元数据脱敏

当图片上传时，网关会自动在边缘执行纯 JS 元数据清洗（[`stripMetadata`](src/utils/imageProcessor.ts)）：
- **JPEG**: 自动识别并剥离包含拍摄器材、GPS 地理坐标、XMP、IPTC 等隐私信息的 `APP1`~`APP15` 段，仅保留 `APP0` (JFIF)、最小化方向标签（Orientation 2–8）以及色彩空间标记（`APP2` `ICC_PROFILE` 与 `APP14` `Adobe`）和图像内容。
- **PNG**: 自动过滤 `tEXt`、`zTXt`、`iTXt`、`pHYs`、`tIME`、`eXIf` 等隐私与注释 Chunks，默认保留 `iCCP`、`sRGB`、`cHRM`、`gAMA` 等色彩配置 Chunks 以避免广色域图片（Display P3 / Adobe RGB）失真。
- **可选强制剥离色彩配置**: 如需极致压缩体积，可在环境变量中设置 `STRIP_COLOR_PROFILE="true"`，或在单次 `POST /admin/api/upload` 请求中传入表单字段 `stripColorProfile=true` 以剥离 `APP2` `ICC_PROFILE`、`APP14` 与 PNG `iCCP`。
- 全程在 Workers 内存中快速完成，零外部依赖且不损失画质。

### 2. 通过管理面板上传

1. 打开管理后台的文件浏览器，进入目标目录。
2. 如需在浏览器端先将光栅图片压缩转换为 WebP（最大 8MP）再上传，可开启工具栏上的 **Optimize (WebP)** 开关。
3. 点击 **Add file** 按钮，或直接将图片拖拽到面板区域。
4. 上传完成后即时返回图片访问 URL，点击图片可在 Lightbox 中查看尺寸/大小/格式元数据、下载原图或直接拼装缩放链接。

### 3. 通过 API 上传

```bash
curl -X POST https://你的域名/admin/api/upload \
  -H "Authorization: Bearer <你的API令牌>" \
  -F "file=@/path/to/photo.jpg"
```

- **支持格式**：`image/png`、`image/jpeg`、`image/webp`、`image/avif`、`image/gif`、`image/svg+xml`
- **单文件上限**：**25MB**

**上传响应示例：**

```json
{
  "url": "/photos/example-a1b2c3.jpg",
  "fullUrl": "https://你的域名/photos/example-a1b2c3.jpg",
  "path": "photos/example-a1b2c3.jpg",
  "repo": "picbed-storage",
  "size": 102400,
  "sha256": "abc12345...",
  "uploadedAt": "2026-08-28T08:00:00.000Z",
  "deduplicated": false
}
```

> **提示**：上传时会自动校验内容 SHA-256 哈希避免重复存储；如果所用 Token 绑定了 `pathPrefix`，文件会自动写入该前缀目录下。

---

## 访问与引用图片

上传成功后，可通过返回的相对路径或完整 URL 引用：

```markdown
![图片示例](https://你的域名/photos/example-a1b2c3.jpg)
```

```html
<img src="https://你的域名/photos/example-a1b2c3.jpg" alt="图片示例">
```

---

## 图片实时缩放与处理

网关内置两套零依赖缩放后端，按 **URL 扩展名**与**是否配置 PHP 后端**自动分流：

| 扩展名 | 实际后端 | 说明 |
|--------|----------|------|
| `.webp` | `IMAGE_RESIZE_WORKER`（Service Binding） | PHP/GD 侧不具备 WebP 解码能力，WebP 强制走 Workers WASM 管线 |
| `.jpg` / `.jpeg` / `.png` | `RESIZE_PHP_URL`（若已配置），否则 `IMAGE_RESIZE_WORKER` | 配置了 PHP 后端时，JPEG/PNG 优先走 PHP |

> 分流看的是**扩展名**，不是文件真实内容。把 WebP 存成 `.jpg` 会被送去 PHP，PHP 解码失败后走 `backend` 降级并告警；反之把 JPEG 存成 `.webp` 会在 worker 侧 415。上传时网关会校验「扩展名与魔数是否一致」，正常通过上传接口的图片不会错位。

两套后端的参数语义完全对齐，入口网关会在转发与构建缓存键前统一完成参数归一化与边界收敛（见 [`src/utils/transformParams.ts`](src/utils/transformParams.ts)）。

### 支持的处理参数

| 参数 | 类型 | 默认值 | 说明 | 示例 |
|------|------|--------|------|------|
| `w` | 整数 | 原图宽度 | 目标宽度（px），网关收敛到 `16`–`4096`（非数字丢弃，小数四舍五入） | `?w=400` |
| `h` | 整数 | 原图高度 | 目标高度（px），网关收敛到 `16`–`4096`（非数字丢弃，小数四舍五入） | `?h=300` |
| `q` | 整数 | `80` | WebP 输出质量 `1`–`100`（网关自动收敛）。支持仅传 `q`（如 `?q=80`）进行无缩放 WebP 重编码 | `?w=400&q=80` / `?q=80` |
| `fit` | 字符串 | `cover` | 缩放模式，仅支持 `cover`、`contain`、`inside`、`fill`；未指定 `w`/`h` 或取值不在白名单时丢弃 | `?w=400&h=300&fit=contain` |
| `g` / `gravity` | 字符串 | `ce` | 9 点方向裁剪锚点（`ce`/`no`/`so`/`ea`/`we`/`noea`/`nowe`/`soea`/`sowe`），网关归一化为 `g`（默认 `ce` 省略）；仅在指定尺寸且 `fit=cover` 时生效 | `?w=400&h=400&fit=cover&g=no` |
| `dpr` | 数值 | `1` | 设备像素比倍数，网关收敛到 `1`–`4` 并在 `[16, 4096]` 收敛前乘入 `w`/`h`；未指定 `w`/`h` 时丢弃 | `?w=400&dpr=2` |
| `enlarge` | 布尔 | `false` | 是否允许放大超出原图尺寸（`1` / `true` 启用）；默认禁止放大，未指定 `w`/`h` 时丢弃 | `?w=1200&h=800&enlarge=1` |

约束与易错点：

- **支持仅传 `q` 重编码**：例如 `?q=80` 可在不改变分辨率的情况下输出 WebP；若所有参数均被丢弃（如 `?w=abc`），则退化为无变换原图请求，不会产生多余缓存变体。
- **参数调整诊断头**：当参数被网关收敛、取整或丢弃时，响应会附带 `X-Transform-Adjusted`（例如 `w:clamped=4096, fit:dropped`），方便排查调用方拼参问题。
- **缩放成功时输出恒为 WebP**，不存在 `f` 或 `format` 参数。传 `f=avif`、`format=webp` 之类不会报错，但会被忽略，也不参与缓存键。
- **JPEG EXIF 自动定向与静态 WebP 直通**：两套后端都会在裁剪/缩放前自动应用 JPEG EXIF Orientation（1–8）；对于未改变尺寸且未显式指定 `q` 的静态 WebP 请求，worker 会在解码前直接透传原始字节。
- **规范缓存键**：网关用归一化后的 `w` / `h` / `q` / `fit` / `g` / `enlarge` 构建 L1/L2 缓存键（`dpr` 已折算进 `w`/`h`，默认 `g=ce` 与 `enlarge=false` 省略），因此 `?w=400&dpr=2` 与 `?w=800` 共享同一份缓存变体。

### fit 语义

| 取值 | 行为 | 是否裁剪 |
|------|------|----------|
| `cover` | 同时指定 `w` 和 `h` 时按目标比例**等比缩放并按 `g`（默认居中 `ce`）裁剪**填满 `w×h`；仅指定单边时保持原图比例缩放不裁剪 | 同时指定 `w` 和 `h` 时裁剪 |
| `contain` | 等比缩放到**装进** `w×h` 框，保持原图宽高比 | 否 |
| `inside` | 与 `contain` 完全等价 | 否 |
| `fill` | 直接拉伸到 `w×h`，忽略原始比例 | 否（会变形） |

> **默认不放大（no-upscaling）**：未传 `enlarge=1`（或 `enlarge=true`）时，请求尺寸大于原图不会把图片放大——`cover` 会按目标宽高比等比缩小输出框后再裁剪。确实需要放大时显式传 `enlarge=1`。

### 输入格式支持矩阵

| 格式 | 能否缩放 | 上限 | 备注 |
|------|----------|------|------|
| JPEG / PNG | ✅ | 24MP 且单边 ≤8000px | MP = 百万像素（24MP ≈ 2400 万像素）；JPEG 自动应用 EXIF Orientation 1–8 |
| WebP | ✅ | **8MP** 且单边 ≤8000px | 上限更低是因为 libwebp 解码峰值约为 RGBA 的 2 倍；无变更静态 WebP 解码前直通；动态 WebP 只取首帧；alpha 保留 |
| GIF / SVG / AVIF | ❌ | — | 带变换参数时原图直出，`X-Resize-Skipped: unsupported-input`，缓存 1 天 |

超出上限不会 500：worker 在解码前先读取文件头尺寸，超限直接返回 413；PHP 后端超像素/尺寸上限时返回 413 并附带 `X-Resize-Error: input-too-large`。网关将这两种情况均归类为 `X-Resize-Fallback: unsupported`（1 天边缘缓存，不触发故障告警）。若 PHP 链路返回不带 `X-Resize-Error: input-too-large` 的 413（如上游代理请求体限制）或 415，则仍视为 `backend` 故障（60s 短缓存 + 4h 节流告警）。

### 缩放请求示例

```text
https://你的域名/photos/example-a1b2c3.jpg?w=800&q=85
https://你的域名/photos/example-a1b2c3.png?w=400&h=300&fit=contain
https://你的域名/photos/example-a1b2c3.jpg?w=400&h=400&fit=cover&g=no&dpr=2
https://你的域名/photos/example-a1b2c3.jpg?q=80
```

响应式 `srcset` 用法：

```html
<img
  src="https://你的域名/photos/example.jpg?w=1200"
  srcset="https://你的域名/photos/example.jpg?w=480 480w,
          https://你的域名/photos/example.jpg?w=960 960w,
          https://你的域名/photos/example.jpg?w=1440 1440w"
  sizes="(max-width: 600px) 480px, 960px"
  alt="示例">
```

---

## 缩放降级与监控告警

缩放失败不会 500、也不会裂图：网关一律回退到源存储的原图。按失败原因分四类，缓存策略与告警行为不同。

### 响应头与缓存策略

| 场景 | 响应头 | `Cache-Control` | 写 R2 | 告警 |
|------|--------|-----------------|-------|------|
| 缩放成功 | `X-Cache: MISS`（首次）/ `HIT`（边缘）/ `R2-HIT`（R2 变体） | `public, max-age=<CACHE_TTL_SECONDS>, s-maxage=<同左>, immutable`（默认 604800） | ✅ | — |
| 后端鉴权失败 | `X-Resize-Fallback: auth`、`X-Cache: FALLBACK` | `public, max-age=60` | ❌ | ✅ 4h 节流 |
| 后端故障 / 网络异常 | `X-Resize-Fallback: backend` / `network`、`X-Cache: FALLBACK` | `public, max-age=60` | ❌ | ✅ 4h 节流 |
| 输入超出后端能力（worker 的 413/415） | `X-Resize-Fallback: unsupported`、`X-Cache: UNSUPPORTED` | `public, max-age=86400` | ❌ | ❌ |
| 格式本身不可缩放（gif/svg/avif 带参数） | `X-Resize-Skipped: unsupported-input`、`X-Cache: SKIP` | `public, max-age=86400` | ❌ | ❌ |
| 未配置缩放后端（无 `RESIZE_PHP_URL` 与 `IMAGE_RESIZE_WORKER`） | `X-Resize-Skipped: unconfigured`、`X-Cache: SKIP` | `public, max-age=60` | ❌ | ❌ |

> `X-Cache: UNSUPPORTED` / `SKIP` 只出现在**未命中**的那一次。响应进了边缘缓存后，再次访问会显示 `X-Cache: HIT`，但 `X-Resize-Fallback: unsupported` 或 `X-Resize-Skipped` 仍会保留，据此仍可判断"这是原图而不是缩略图"。

设计要点：

- **故障类降级只给 60 秒**：后端恢复后下一个请求立刻重试，避免把临时故障钉成 7 天静态原图。
- **不支持类只给 1 天**：结果是确定的（这张图在这个尺寸下就是缩不了），重试无意义，但也不写成 `immutable`，以便重新上传或后端能力升级后自愈。
- **降级 / 不支持 / 跳过都不写 R2**：R2 变体是 `immutable` + 7 天且不自动过期，写入会把原图长期钉在缩略图 key 上。
- 只有 `auth` / `backend` / `network` 触发告警；`unsupported` 与 `skipped` 属预期行为，不打扰运维。

### 跨 Isolate 节流告警（[`alertThrottled`](src/utils/notifications.ts)）
当触发降级或 5xx 错误时，网关通过 KV 与内存混合去重机制向管理员 Telegram 频道发送告警（默认 4 小时内同一类错误仅告警一次，避免告警风暴）。

---

## 删除文件与跨存储操作

### 通过管理面板删除
在管理面板文件列表中勾选文件，点击 **删除** 即可。删除操作会同步更新 D1 数据库记录并清除对应边缘及 R2 缓存。

### 通过 API 删除

**删除单个文件：**
```bash
curl -X DELETE "https://你的域名/admin/api/files/photos/example-a1b2c3.jpg" \
  -H "Authorization: Bearer <你的API令牌>"
```

**批量删除目录：**
```bash
curl -X DELETE "https://你的域名/admin/api/files/photos?type=dir&confirm=true" \
  -H "Authorization: Bearer <你的API令牌>"
```

---

## 生成分享链接

临时分享链接自带 HMAC 签名和过期时间，可直接绕过 Referer 防盗链机制，方便分享给第三方。

### 通过管理面板生成
在文件浏览器中选定文件，点击侧边栏的 **生成分享链接**，选择有效时长即可一键复制。

### 通过 API 生成

```bash
curl -X POST https://你的域名/admin/api/files/sign \
  -H "Authorization: Bearer <你的API令牌>" \
  -H "Content-Type: application/json" \
  -d '{"path": "/photos/example-a1b2c3.jpg", "expires": 3600}'
```

**响应示例：**
```json
{
  "success": true,
  "sig": "b1a2c3...",
  "exp": 1780000000,
  "url": "https://你的域名/photos/example-a1b2c3.jpg?sig=b1a2c3...&exp=1780000000"
}
```

---

## 生成签名 URL

### 命令行签名工具

项目内置了 TypeScript 签名脚本：

```bash
# 使用 pnpm 执行签名工具
pnpm exec tsx scripts/sign.ts /photos/example-a1b2c3.jpg 3600 your-sign-secret
```

| 参数序号 | 参数说明 |
|----------|----------|
| 1 | 文件路径（以 `/` 开头） |
| 2 | 有效期（秒） |
| 3 | `SIGN_SECRET` 密钥 |

输出结果示例：
```text
Signature: 8f7e6d...
Expires:   1780003600
URL:       https://你的域名/photos/example-a1b2c3.jpg?sig=8f7e6d...&exp=1780003600
```

---

## API 令牌管理

在管理面板的 **API 令牌** 标签页中：
1. 点击 **新建令牌**，输入描述名称。
2. 配置权限范围（`read` / `write` / `delete`）及绑定的 `pathPrefix`。
3. 复制生成的 Bearer Token（仅展示一次）。

所有持有 Token 的请求均由 D1 鉴权并自动写入审计日志表。

---

## 配置参考

### `wrangler.toml` 关键配置项

```toml
name = "img-proxy"
main = "src/index.ts"
compatibility_date = "2024-05-31"
compatibility_flags = ["nodejs_compat"]

# 1. 主数据库绑定 (D1 是唯一主数据源)
[[d1_databases]]
binding = "DB"
database_name = "img-host"
database_id = "your-d1-database-id"

# 2. R2 变体缓存绑定
[[r2_buckets]]
binding = "CACHE_BUCKET"
bucket_name = "img-host-cache"

# 3. 独立缩放 Worker Service Binding (可选)
services = [
  { binding = "IMAGE_RESIZE_WORKER", service = "img-resize-worker" }
]

# 4. KV 绑定 (仅用于限流与告警节流)
[[kv_namespaces]]
binding = "REPO_REGISTRY"
id = "your-kv-namespace-id"

# 5. 定时任务（容量同步与迁移任务恢复）
[triggers]
crons = ["0 */6 * * *"]

[vars]
ENVIRONMENT = "production"
GITHUB_USER = "your-github-username"
GITHUB_REPO = "your-github-repo"
GITHUB_BRANCH = "main"
APP_TITLE = "Edge Image Gateway"
APP_DESCRIPTION = "High-performance Edge Image Gateway"
EMERGENCY_LOCKDOWN = "false"
ADMIN_EMAILS = "admin@example.com"
# Cloudflare Access 严格 JWT 校验（用于 /admin 面板登录）
# CF_ACCESS_TEAM_DOMAIN = "your-team.cloudflareaccess.com"
# CF_ACCESS_AUD = "your-cf-access-aud-tag"
ALLOWED_REFERERS = "yourdomain.com,blog.yourdomain.com"
CACHE_TTL_SECONDS = "604800"
ENABLE_SIGNATURE = "true"
RATE_LIMIT_PER_MIN = "600"
# 可选 PHP 大图流式缩放后端
# RESIZE_PHP_URL = "https://resize.yourdomain.com/resize"
```

---

## 实用客户端集成示例

### 1. PicGo 图床客户端

1. 打开 PicGo 设置 → 图床设置 → 自定义 Web 图床。
2. **API 地址**：`https://你的域名/admin/api/upload`
3. **POST 参数名**：`file`
4. **自定义请求头**：`{"Authorization": "Bearer 你的API令牌"}`
5. **自定义 Body**：留空
6. **JSON 路径**：`url`（或 `fullUrl`）

### 2. Typora 自动上传

在 Typora 偏好设置 → 图像 → 上传服务选择 **Custom Command**，命令填写：

```bash
curl -s -X POST https://你的域名/admin/api/upload \
  -H "Authorization: Bearer 你的API令牌" \
  -F "file=@$1" | jq -r '.url'
```

### 3. Python 上传脚本

```python
import requests

def upload_image(file_path: str, domain: str, token: str):
    url = f"https://{domain}/admin/api/upload"
    headers = {"Authorization": f"Bearer {token}"}
    with open(file_path, "rb") as f:
        files = {"file": f}
        resp = requests.post(url, headers=headers, files=files)
        resp.raise_for_status()
        return resp.json()

res = upload_image("photo.jpg", "img.example.com", "YOUR_API_TOKEN")
print("图片地址:", res["fullUrl"])
```

### 4. Node.js / TypeScript 上传脚本

```typescript
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

async function uploadImage(filePath: string, domain: string, token: string) {
  const fileBuffer = await readFile(filePath);
  const formData = new FormData();
  formData.append('file', new Blob([fileBuffer]), basename(filePath));

  const response = await fetch(`https://${domain}/admin/api/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
    },
    body: formData,
  });

  if (!response.ok) {
    throw new Error(`Upload failed: ${response.statusText}`);
  }

  const data = await response.json();
  return data.fullUrl;
}
```

---

## 多存储与多仓库调度

网关由 [`repoRouter`](src/services/repoRouter.ts) 统一管理各 GitHub 存储仓库（通过 [`GitHubService`](src/services/github.ts) 访问）：
- **自动分流**：写入时优先选取当前活跃且容量充裕的 Provider，当达到容量阈值时自动切换写目标。
- **路径寻址**：D1 维护毫秒级路径索引（`paths` / `path_providers` 表），读取时自动精准定位到所在存储源。
- **内存加速**：Provider 配置在 Worker Isolate 内存中缓存 30 秒，极大降低数据库查询开销。

---

## 常见问题

**Q: 为什么缩放请求返回了未缩放的原图？**  
A: 先看响应头区分两类原因：
- `X-Resize-Fallback: auth | backend | network` + `X-Cache: FALLBACK`（60s）：后端不可用、网络超时或密钥未配置。检查 `IMAGE_RESIZE_WORKER` 绑定、`RESIZE_PHP_URL` / `RESIZE_API_KEY` 配置。
- `X-Resize-Fallback: unsupported`（1 天）或 `X-Resize-Skipped: unsupported-input`：输入超出后端能力（如 >8MP 的 WebP、gif/svg/avif）。这类不是故障，重试无意义，见上文「输入格式支持矩阵」。
- `X-Resize-Skipped: unconfigured` + `X-Cache: SKIP`（60s）：当前环境未配置可用的缩放后端（未设置 `RESIZE_PHP_URL` 或未绑定 `IMAGE_RESIZE_WORKER`），网关已直接返回原图且不写 R2；配置好缩放后端后即可恢复实时缩放。

**Q: 上传图片后 EXIF 信息丢失了？**  
A: 这是网关的安全特性。所有上传的 JPEG 和 PNG 图片都会自动经过纯 JS 模块 [`stripMetadata`](src/utils/imageProcessor.ts) 进行隐私脱敏，剥离 GPS 和设备参数。

**Q: 如何部署到生产环境？**  
A: 执行标准化生产部署命令：`pnpm exec wrangler deploy --env production`。
