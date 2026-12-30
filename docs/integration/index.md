# 接入指南

第三方应用接入 Edge Image Gateway 图床服务的总览文档。

---

## 接入要素

| 要素 | 说明 | 示例 |
|------|------|------|
| **服务域名** | 部署后的图床域名 | `https://img.yuuverne.site` |
| **API 令牌** | 管理面板（`/admin#main-tokens`）生成的 Bearer 令牌 | `imgtok_xxxxxxxx` |
| **SIGN_SECRET** | 部署时配置的环境变量（用于受保护路径的签名 URL 生成） | `your_secret_key_min_16_chars` |

---

## 认证与授权

- **公开图片读取**：`GET /{path}` 直接访问，无需认证。
- **API 令牌认证**：请求头携带 `Authorization: Bearer <API_TOKEN>`，用于上传、删除、移动和生成签名等操作。
  - 令牌支持细粒度权限控制（`Read` / `Write` / `Delete`）。
  - 令牌支持路径前缀约束（`pathPrefix`），自动限制操作范围并阻断系统管理接口。
- **签名访问保护**：针对私有受保护路径（如 `/private/`、`/draft/`、`/raw/`），通过 URL 参数 `?sig=xxx&exp=xxx` 验证访问权限。

---

## 核心 API 端点速查

| 端点 | 方法 | 认证要求 | 说明 |
|------|------|----------|------|
| `/{path}` | GET | 无（公开） | 获取图片内容，支持实时图片缩放参数（`?w=&h=&q=&fit=&g=&dpr=&enlarge=`） |
| `/admin/api/upload` | POST | Bearer 令牌 | 上传图片（`multipart/form-data`，参数：`file`, `targetDir`, `dedupe`） |
| `/admin/api/files/{path}` | DELETE | Bearer 令牌 | 删除指定文件（目录删除需带 `?type=dir&confirm=true`） |
| `/admin/api/files/{path}/move` | POST | Bearer 令牌 | 移动文件到目标目录（`{"targetDir": "..."}`） |
| `/admin/api/files/mutate` | POST | Bearer 令牌 | 重命名文件（`{"action":"rename", "path":"...", "newPath":"..."}`） |
| `/admin/api/files/sign` | POST | Bearer 令牌 | 生成带有效期的签名访问链接（`{"path":"...", "expires":86400}`） |
| `/admin/api/files` | GET | Bearer 令牌 | 列出指定目录下的文件（支持 `prefix` 参数） |
| `/healthz` | GET | 无 | 健康检查与配置自检接口 |

---

## 各语言与客户端接入

| 客户端 / 语言 | 接入指南与 SDK 封装 |
|---------------|-------------------|
| **Python** | [Python 接入指南](python.md) |
| **TypeScript / Node.js** | [TypeScript 接入指南](typescript.md) |
| **PHP** | [PHP 接入指南](php.md) |
| **AI Agent** | [AI Agent 接入指南](ai-agent.md) |

---

## 常见工具配置

### 1. PicGo

- **图床配置类型**：自定义 Web 图床
- **API 地址**：`https://{你的域名}/admin/api/upload`
- **POST 参数名**：`file`
- **自定义请求头**：`{"Authorization": "Bearer <你的API令牌>"}`
- **自定义 Body（可选）**：`{"targetDir": "picgo"}`
- **JSON 路径**：`url` 或 `fullUrl`

### 2. Typora

- **设置 → 图像 → 上传服务**：Custom Command
- **命令**：
  ```bash
  curl -s -X POST "https://{你的域名}/admin/api/upload" \
    -H "Authorization: Bearer <你的API令牌>" \
    -F "file=@$1" \
    -F "targetDir=typora" | jq -r '.fullUrl'
  ```

### 3. Obsidian

- **插件**：Image Auto Upload Plugin
- **Upload URL**：`https://{你的域名}/admin/api/upload`
- **Headers**：`{"Authorization": "Bearer <你的API令牌>"}`
- **Form Data**：`targetDir: obsidian`
- **Image URL Path in JSON**：`fullUrl`

---

## 核心特性与规格限制

1. **文件大小限制**：单文件最大 **25MB**。
2. **支持格式**：`png`, `jpg`, `jpeg`, `gif`, `webp`, `avif`, `svg`, `bmp`, `ico`, `tiff`。
3. **SHA-256 哈希去重**：上传时自动计算内容哈希。若重复上传相同图片，接口自动返回已有文件链接并将响应中的 `deduplicated` 字段设为 `true`。
4. **图片缩放与优化**（自动保留 JPEG EXIF 方向，静态 WebP 无变更直通）：
   - 宽度：`?w=800`（`16`–`4096`）
   - 高度：`?h=600`（`16`–`4096`）
   - 质量：`?q=80`（`1`–`100`，默认 `80`）
   - 裁剪缩放模式：`?fit=cover`（仅支持 `cover` / `contain` / `inside` / `fill`，默认 `cover`）
   - 方向锚点：`?g=no` 或 `?gravity=no`（支持 9 点方向 `ce` / `no` / `so` / `ea` / `we` / `noea` / `nowe` / `soea` / `sowe`，仅在 `fit=cover` 时生效）
   - 高分屏缩放：`?dpr=2`（`1`–`4`，由网关折算进 `w`/`h`）
   - 允许放大：`?enlarge=1`（`1` / `true`，默认禁止超过原图尺寸放大）
5. **签名算法**：HMAC-SHA256，签名消息格式为 `{path}|{exp}`，输出 Base64URL 编码（无填充）。