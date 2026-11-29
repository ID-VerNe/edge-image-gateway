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
| **文件浏览** | 树形目录导航、列表/网格切换、实时搜索、多格式预览、批量选择 |
| **存储管理** | 管理 [`GitHubProvider`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/providers/github/GitHubProvider.ts)、[`GoogleDriveProvider`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/providers/googledrive/GoogleDriveProvider.ts) 等存储源，监控容量与读写状态 |
| **跨存储迁移** | 可视化任务触发，支持从旧仓库向新仓库后台异步迁移文件并自动更新 D1 索引 |
| **API 令牌** | 创建带权限（读/写/删）、路径前缀限制及有效期的 Bearer Token |
| **审计日志** | 查看所有敏感操作（文件上传、删除、移动、配置变更）的详细记录 |
| **缓存清除** | 支持全局或按路径精确清除 Cloudflare 边缘缓存与 R2 变体 |

---

## 上传图片与元数据脱敏

### 1. 纯 JS 零依赖元数据脱敏

当图片上传时，网关会自动在边缘执行纯 JS 元数据清洗（[`stripMetadata`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/utils/imageProcessor.ts)）：
- **JPEG**: 自动识别并剥离包含拍摄器材、GPS 地理坐标等隐私信息的 `APP1`~`APP15`（EXIF）段，仅保留 `APP0` (JFIF) 和图像内容。
- **PNG**: 自动过滤 `tEXt`、`zTXt`、`iTXt`、`pHYs`、`tIME`、`iCCP`、`eXIf` 等注释与辅助 Chunks。
- 全程在 Workers 内存中快速完成，零外部依赖且不损失画质。

### 2. 通过管理面板上传

1. 打开管理后台的文件浏览器，进入目标目录。
2. 点击 **添加文件** 按钮，或直接将图片拖拽到面板区域。
3. 上传完成后即时返回图片访问 URL。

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

两套后端对参数的解释一致，差异只在默认质量与 `q` 越界处理（见下表）。

### 支持的处理参数

| 参数 | 类型 | 说明 | 示例 |
|------|------|------|------|
| `w` | 整数 | 目标宽度（px），1–8000 | `?w=400` |
| `h` | 整数 | 目标高度（px），1–8000 | `?h=300` |
| `fit` | 字符串 | `cover`（默认）、`contain`、`inside`、`fill` | `?w=400&h=300&fit=contain` |
| `q` | 整数 | WebP 质量 1–100；worker 默认 **75**，PHP 默认 **80**。越界时 PHP 会 clamp 到 1–100，worker 不 clamp | `?w=400&q=80` |

约束与易错点：

- **必须至少给 `w` 或 `h`**，且取值需在 1–8000。只给 `q`/`fit`、给 `w=0`、或超过 8000，后端会返回 422；网关把它归入 `X-Resize-Fallback: backend`（60s 缓存 + 4h 节流告警），**不是静默回原图**——看到这类告警先检查调用方拼的参数。
- **缩放成功时输出恒为 WebP**，不存在 `format` 参数。传 `format=webp` 之类不会报错，但会被忽略，也不参与缓存键。
- 除 `w`/`h`/`q`/`fit` 与访问控制参数（`sig`、`exp`）外，其余参数一律忽略，同样不进缓存键——同一张图带不同 `format=` 会命中同一份缓存。
- 缩放变体的缓存键只由 `w` / `h` / `q` / `fit` 组成。

### fit 语义

| 取值 | 行为 | 是否裁剪 |
|------|------|----------|
| `cover` | 等比放大/缩小到**覆盖** `w×h` 框 | 否，输出尺寸可能大于 `w×h` |
| `contain` | 等比缩放到**装进** `w×h` 框 | 否 |
| `inside` | 与 `contain` 完全等价 | 否 |
| `fill` | 直接拉伸到 `w×h`，忽略原始比例 | 否（会变形） |

> `cover` 这个名字容易误解：本实现只做等比缩放、**不做裁剪**。需要严格 `w×h` 且可接受变形用 `fill`；需要严格 `w×h` 且等比裁切，请在客户端裁剪或在展示层用 CSS `object-fit: cover`。
>
> 另外，**没有"只缩不放"的限制**：`w`/`h` 大于原图时会等比放大。`srcset` 里不要声明超过原图宽度的候选项。

### 输入格式支持矩阵

| 格式 | 能否缩放 | 上限 | 备注 |
|------|----------|------|------|
| JPEG / PNG | ✅ | 24MP 且单边 ≤8000px | MP = 百万像素（24MP ≈ 2400 万像素） |
| WebP | ✅ | **8MP** 且单边 ≤8000px | 上限更低是因为 libwebp 解码峰值约为 RGBA 的 2 倍；动态 WebP 只取**首帧**；alpha 保留 |
| GIF / SVG / AVIF | ❌ | — | 带变换参数时原图直出，`X-Resize-Skipped: unsupported-input`，缓存 1 天 |

超出上限不会 500：WebP 在解码前先从文件头读出尺寸、超限直接返回 413；JPEG/PNG 在解码完成后校验尺寸，同样返回 413。网关拿到 413 后按"这个输入后端处理不了"降级（见下一节 `unsupported`）。极端大的 JPEG 可能在解码阶段就被 128MB 内存上限打断，此时表现为 422 或 `network` 降级而非 413。

> 细节：JPEG/PNG 超 24MP 时，若该请求走的是 PHP 后端，PHP 的 413 会被判为**后端故障**（60s + 告警），因为对 PHP 链路来说 413 也可能来自宿主机上传限制；只有 worker 返回的 413/415 才按 `unsupported` 处理。

### 缩放请求示例

```text
https://你的域名/photos/example-a1b2c3.jpg?w=800&q=85
https://你的域名/photos/example-a1b2c3.png?w=400&h=300&fit=contain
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

> `X-Cache: UNSUPPORTED` / `SKIP` 只出现在**未命中**的那一次。响应进了边缘缓存后，再次访问会显示 `X-Cache: HIT`，但 `X-Resize-Fallback: unsupported` 或 `X-Resize-Skipped` 仍会保留，据此仍可判断"这是原图而不是缩略图"。

设计要点：

- **故障类降级只给 60 秒**：后端恢复后下一个请求立刻重试，避免把临时故障钉成 7 天静态原图。
- **不支持类只给 1 天**：结果是确定的（这张图在这个尺寸下就是缩不了），重试无意义，但也不写成 `immutable`，以便重新上传或后端能力升级后自愈。
- **降级 / 不支持 / 跳过都不写 R2**：R2 变体是 `immutable` + 7 天且不自动过期，写入会把原图长期钉在缩略图 key 上。
- 只有 `auth` / `backend` / `network` 触发告警；`unsupported` 与 `skipped` 属预期行为，不打扰运维。

### 跨 Isolate 节流告警（[`alertThrottled`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/utils/notifications.ts)）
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
curl -X DELETE "https://你的域名/admin/api/files/photos" \
  -H "Authorization: Bearer <你的API令牌>" \
  -H "Content-Type: application/json" \
  -d '{"type": "dir"}'
```

---

## 生成分享链接

临时分享链接自带 HMAC 签名和过期时间，可直接绕过 Referer 防盗链机制，方便分享给第三方。

### 通过管理面板生成
在文件浏览器中选定文件，点击侧边栏的 **生成分享链接**，选择有效时长即可一键复制。

### 通过 API 生成

```bash
curl -X POST https://你的域名/admin/api/files/share \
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

[vars]
ENVIRONMENT = "production"
GITHUB_USER = "your-github-username"
GITHUB_REPO = "your-github-repo"
GITHUB_BRANCH = "main"
APP_TITLE = "Edge Image Gateway"
APP_DESCRIPTION = "High-performance Edge Image Gateway"
EMERGENCY_LOCKDOWN = "false"
ALLOWED_REFERERS = "yourdomain.com,blog.yourdomain.com"
CACHE_TTL_SECONDS = "604800"
ENABLE_SIGNATURE = "true"
RATE_LIMIT_PER_MIN = "600"
# 可选 PHP 大图流式缩放后端
# RESIZE_PHP_URL = "https://resize.yourdomain.com/resize.php"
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

网关由 [`ProviderRegistry`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/providers/registry.ts) 统一管理各存储提供者（[`GitHubProvider`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/providers/github/GitHubProvider.ts)、[`GoogleDriveProvider`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/providers/googledrive/GoogleDriveProvider.ts) 等）：
- **自动分流**：写入时优先选取当前活跃且容量充裕的 Provider，当达到容量阈值时自动切换写目标。
- **路径寻址**：D1 维护毫秒级路径索引（`paths` / `path_providers` 表），读取时自动精准定位到所在存储源。
- **内存加速**：Provider 配置在 Worker Isolate 内存中缓存 30 秒，极大降低数据库查询开销。

---

## 常见问题

**Q: 为什么缩放请求返回了未缩放的原图？**  
A: 先看响应头区分两类原因：
- `X-Resize-Fallback: auth | backend | network` + `X-Cache: FALLBACK`（60s）：后端不可用、网络超时或密钥未配置。检查 `IMAGE_RESIZE_WORKER` 绑定、`RESIZE_PHP_URL` / `RESIZE_API_KEY` 配置。
- `X-Resize-Fallback: unsupported`（1 天）或 `X-Resize-Skipped: unsupported-input`：输入超出后端能力（如 >8MP 的 WebP、gif/svg/avif）。这类不是故障，重试无意义，见上文「输入格式支持矩阵」。

**Q: 上传图片后 EXIF 信息丢失了？**  
A: 这是网关的安全特性。所有上传的 JPEG 和 PNG 图片都会自动经过纯 JS 模块 [`stripMetadata`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/utils/imageProcessor.ts) 进行隐私脱敏，剥离 GPS 和设备参数。

**Q: 如何部署到生产环境？**  
A: 执行标准化生产部署命令：`pnpm exec wrangler deploy --env production`。
