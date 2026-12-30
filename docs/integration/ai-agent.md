# AI Agent 接入指南

本文档面向各类 AI Agent（如 Claude、Cursor、ChatGPT、自动化工作流等），提供接入 Edge Image Gateway 图床服务的完整操作规范与 API 协议。单文件自包含，可直接投喂给 Agent 作为 Tool 或 Action 上下文使用。

---

## 接入参数

Agent 需要配置以下两个核心环境变量：

| 参数 | 说明 | 示例 |
|------|------|------|
| `BASE_URL` | 图床服务基础 URL | `https://img.yuuverne.site` |
| `TOKEN` | API 访问令牌（在管理面板 `/admin#main-tokens` 生成） | `imgtok_xxxxxxxx` |

---

## 认证方式

所有写操作与管理接口统一使用 Bearer Token 认证：

```http
Authorization: Bearer <TOKEN>
```

公开读取图片（`GET /{path}`）无需携带认证头，除非该路径属于私有受保护路径或开启了签名防盗链。

---

## 核心操作与接口协议

### 1. 上传图片（最常用）

```http
POST {BASE_URL}/admin/api/upload
Authorization: Bearer <TOKEN>
Content-Type: multipart/form-data
```

**请求体（FormData）：**

| 字段 | 必填 | 说明 |
|------|------|------|
| `file` | 是 | 二进制文件对象（支持 png、jpg、jpeg、webp、avif、gif、svg 等） |
| `targetDir` | 否 | 存储目标目录（不含文件名），如 `agent/drawings`。若留空则上传到根目录 |
| `dedupe` | 否 | 去重策略，默认 `reuse`（SHA-256 内容哈希一致时直接返回已有链接） |

**curl 示例：**

```bash
curl -X POST "https://img.yuuverne.site/admin/api/upload" \
  -H "Authorization: Bearer <TOKEN>" \
  -F "file=@photo.jpg" \
  -F "targetDir=agent"
```

**成功响应（200 OK）：**

```json
{
  "url": "https://img.yuuverne.site/agent/photo-a1b2-xyz123.jpg",
  "fullUrl": "https://img.yuuverne.site/agent/photo-a1b2-xyz123.jpg",
  "path": "agent/photo-a1b2-xyz123.jpg",
  "repo": "github-main",
  "size": 102400,
  "sha256": "abc123456789...",
  "uploadedAt": "2026-08-28T08:00:00.000Z",
  "deduplicated": false
}
```

**Agent 注意事项：**
- 携带 `Authorization` 头上传时，响应中的 `url` 与 `fullUrl` 均为完整的外部可访问绝对 URL，Agent 可直接将此 URL 插入 Markdown 或返回给用户。
- `deduplicated: true` 表示该图片已在图床中存在，系统直接复用了已有文件，无需重复上传。
- 若令牌配置了 `pathPrefix`（如 `/agent/`），上传将自动限定在该前缀下；若请求指定了 `targetDir`，必须以该前缀开头，否则返回 `403 Forbidden`。

---

### 2. 读取图片与动态图片处理

上传完成后，直接通过公网 URL 读取图片：

```http
GET {BASE_URL}/{path}
```

支持在 URL 尾部拼接动态缩放与格式转换参数：

| 参数 | 说明 | 示例 |
|------|------|------|
| `w` | 缩放目标宽度（像素，`16`–`4096`，越界自动收敛） | `?w=800` |
| `h` | 缩放目标高度（像素，`16`–`4096`，越界自动收敛） | `?h=600` |
| `q` | WebP 压缩质量（`1`–`100`，默认 `80`） | `?q=80` |
| `fit` | 缩放裁剪模式（仅支持 `cover` / `contain` / `inside` / `fill`，默认 `cover`；需配合 `w` 或 `h`） | `?fit=cover` |
| `g` / `gravity` | 9 点方向裁剪锚点（`ce` / `no` / `so` / `ea` / `we` / `noea` / `nowe` / `soea` / `sowe`，默认 `ce`；仅在 `fit=cover` 且指定尺寸时生效） | `?w=400&h=400&fit=cover&g=no` |
| `dpr` | 设备像素比缩放倍数（`1`–`4`，由网关折算进 `w`/`h`；需配合 `w` 或 `h`） | `?w=400&dpr=2` |
| `enlarge` | 是否允许放大超过原图尺寸（`1` / `true` 启用，默认禁止放大；需配合 `w` 或 `h`） | `?w=1200&h=800&enlarge=1` |

> 缩放后端会自动保留 JPEG EXIF 方向（Orientation 1–8），并对无变更的静态 WebP 执行解码前直通（passthrough）。

**示例（生成 400x400 头像缩略图）：**

```
https://img.yuuverne.site/agent/photo-a1b2-xyz123.jpg?w=400&h=400&fit=cover&q=80
```

---

### 3. 删除文件或目录

- **删除单个文件**：
  ```http
  DELETE {BASE_URL}/admin/api/files/{path}
  Authorization: Bearer <TOKEN>
  ```

  ```bash
  curl -X DELETE "https://img.yuuverne.site/admin/api/files/agent/photo.jpg" \
    -H "Authorization: Bearer <TOKEN>"
  ```

- **递归删除目录**（需附带 `type=dir&confirm=true`）：
  ```bash
  curl -X DELETE "https://img.yuuverne.site/admin/api/files/agent?type=dir&confirm=true" \
    -H "Authorization: Bearer <TOKEN>"
  ```

  **响应：**
  ```json
  { "success": true, "deletedCount": 5 }
  ```

---

### 4. 移动与重命名文件

- **移动文件到新目录**：
  ```http
  POST {BASE_URL}/admin/api/files/{path}/move
  Authorization: Bearer <TOKEN>
  Content-Type: application/json

  {
    "targetDir": "archived/agent"
  }
  ```

- **重命名文件**：
  ```http
  POST {BASE_URL}/admin/api/files/mutate
  Authorization: Bearer <TOKEN>
  Content-Type: application/json

  {
    "action": "rename",
    "path": "agent/old-name.jpg",
    "newPath": "agent/new-name.jpg"
  }
  ```

---

### 5. 生成临时签名访问链接

为私有路径或限时分享生成受保护的签名访问链接：

```http
POST {BASE_URL}/admin/api/files/sign
Authorization: Bearer <TOKEN>
Content-Type: application/json

{
  "path": "/agent/secret.png",
  "expires": 3600
}
```

**响应：**

```json
{
  "success": true,
  "sig": "5a4b3c2d...",
  "exp": 1717200000,
  "url": "https://img.yuuverne.site/agent/secret.png?sig=5a4b3c2d...&exp=1717200000"
}
```

---

### 6. 列出文件

```http
GET {BASE_URL}/admin/api/files?prefix=agent
Authorization: Bearer <TOKEN>
```

**响应：**

```json
{
  "files": [
    {
      "name": "photo-a1b2-xyz123.jpg",
      "path": "agent/photo-a1b2-xyz123.jpg",
      "size": 102400,
      "sha": "abc123def456"
    }
  ]
}
```

---

### 7. 服务健康检查

```http
GET {BASE_URL}/healthz
```

无需认证。在初始化或诊断故障时，可先调用该端点确认图床服务状态正常。

---

## 规格限制与校验规则

| 规则 | 说明 |
|------|------|
| **单文件大小上限** | 25MB（超过返回 HTTP 413） |
| **支持的扩展名** | `png`, `jpg`, `jpeg`, `gif`, `webp`, `avif`, `svg`, `bmp`, `ico`, `tiff` |
| **魔数严格匹配** | 文件二进制头（Magic Bytes）必须与文件扩展名一致，伪造格式将返回 400 |
| **元数据剥离** | 自动剥离 EXIF 隐私元数据 |
| **路径安全限制** | 严格禁止路径遍历（`..`），非法路径返回 400 |

---

## 错误代码与 Agent 决策建议

| HTTP 状态码 | 典型原因 | Agent 处理建议 |
|-------------|----------|---------------|
| `400 Bad Request` | 缺少文件、格式不支持、内容与扩展名不符 | 检查输入文件与文件格式，不可盲目重试 |
| `401 Unauthorized` | 缺少 Token 或 Token 无效 | 提示用户配置正确的 `TOKEN` |
| `403 Forbidden` | 权限不足或操作路径超出 Token 的 `pathPrefix` | 检查操作路径是否在授权目录内 |
| `404 Not Found` | 文件或资源不存在 | 确认文件路径是否准确 |
| `413 Payload Too Large` | 文件超过 25MB 上限 | 建议压缩图片后重试 |
| `429 Too Many Requests` | 触发速率限制 | 读取 `Retry-After` 响应头，等待相应秒数后重试 |
| `500 Internal Error` | 上游存储或服务异常 | 采用指数退避策略重试 1-2 次 |

---

## 最小可用自检脚本（Python）

```python
import requests

BASE_URL = "https://img.yuuverne.site"
TOKEN = "imgtok_xxxxxxxx"

# 1. 健康检查
health = requests.get(f"{BASE_URL}/healthz").json()
assert health["ok"] is True

# 2. 上传 1x1 像素测试图片
headers = {"Authorization": f"Bearer {TOKEN}"}
files = {"file": ("test.png", b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\rIDATx\x9cc\x00\x01\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82", "image/png")}
data = {"targetDir": "agent-test"}

resp = requests.post(f"{BASE_URL}/admin/api/upload", headers=headers, files=files, data=data)
resp.raise_for_status()

result = resp.json()
print("上传成功，图片访问地址:", result["fullUrl"])
```
