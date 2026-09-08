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

Edge Image Gateway 采用先进的双引擎缩放架构：
1. **独立缩放 Worker（[`IMAGE_RESIZE_WORKER`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/routes/image.ts)）**：通过 Service Binding 调用独立部署的纯 JS 缩放 Worker，高效处理常规尺寸图片。
2. **PHP 流式代理后端（`RESIZE_PHP_URL`）**：针对 20MB~50MB 的超大原始图，网关支持使用半双工流式转发（`duplex: 'half'`）至外部 PHP 缩放后端，彻底突破 Workers 10ms CPU 时间与 128MB 内存限制。

### 支持的处理参数

| 参数 | 类型 | 说明 | 示例 |
|------|------|------|------|
| `w` | 整数 | 目标宽度（像素） | `?w=400` |
| `h` | 整数 | 目标高度（像素） | `?h=300` |
| `fit` | 字符串 | 缩放模式：`cover`、`contain`、`scale-down`、`crop`、`pad` | `?fit=cover` |
| `format` | 字符串 | 输出格式：`webp`、`avif`、`jpeg`、`png` | `?format=webp` |
| `q` | 整数 | 图片质量（1~100） | `?q=80` |

### 缩放请求示例

```text
https://你的域名/photos/example-a1b2c3.jpg?w=800&h=600&fit=cover&format=webp&q=85
```

---

## 缩放降级与监控告警

网关具备高可用的弹性容灾与自愈能力：

### 1. 原图无缝降级（Fallback）
若缩放后端因网络抖动、鉴权配置错误或服务未就绪而失败，网关将**自动流式重新拉取源存储的原图返回给客户端**，保证页面不出现裂图。
- 响应头中携带标识：`X-Resize-Fallback: auth|backend|network`
- 响应头中缓存标记：`X-Cache: FALLBACK`
- 采用短缓存 TTL：`Cache-Control: public, max-age=60`（**且绝对不写入 R2 变体缓存**，防止在后端恢复后被长缓存固化原图）

### 2. 跨 Isolate 节流告警（[`alertThrottled`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/utils/notifications.ts)）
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
A: 当缩放后端不可用、网络超时或密钥未配置时，网关会执行弹性降级策略，返回原图并附带 `X-Resize-Fallback` 响应头与 60s 短缓存。请检查 `IMAGE_RESIZE_WORKER` 绑定或 `RESIZE_PHP_URL` / `RESIZE_API_KEY` 配置。

**Q: 上传图片后 EXIF 信息丢失了？**  
A: 这是网关的安全特性。所有上传的 JPEG 和 PNG 图片都会自动经过纯 JS 模块 [`stripMetadata`](file:///c:/Users/VerNe/Downloads/Documents/image-proxy/src/utils/imageProcessor.ts) 进行隐私脱敏，剥离 GPS 和设备参数。

**Q: 如何部署到生产环境？**  
A: 执行标准化生产部署命令：`pnpm exec wrangler deploy --env production`。
