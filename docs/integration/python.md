# Python 接入指南

本文档介绍如何在 Python 应用中接入 Edge Image Gateway 图床服务。

更多通用信息（认证方式、API 端点、工具集成等）请参考 [接入指南总览](index.md)。

---

## 目录

- [安装依赖](#安装依赖)
- [客户端封装](#客户端封装)
- [常用操作示例](#常用操作示例)
  - [上传图片与去重](#上传图片与去重)
  - [移动与重命名文件](#移动与重命名文件)
  - [删除文件或目录](#删除文件或目录)
  - [生成签名访问链接](#生成签名访问链接)
  - [图片实时缩放与处理](#图片实时缩放与处理)
  - [批量上传本地目录](#批量上传本地目录)
- [完整客户端代码](#完整客户端代码)

---

## 安装依赖

```bash
pip install requests
```

---

## 客户端封装

```python
import requests
from pathlib import Path
from typing import Optional, Dict, Any
import hmac
import hashlib
import base64
import time


class ImageHost:
    """Edge Image Gateway Python 客户端"""

    def __init__(self, base_url: str, token: str):
        """
        初始化图床客户端

        Args:
            base_url: 图床域名，如 https://img.yuuverne.site
            token:    API 访问令牌，在管理面板 (/admin#main-tokens) 中生成
        """
        self.base_url = base_url.rstrip("/")
        self.token = token

    def _headers(self, extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
        headers = {"Authorization": f"Bearer {self.token}"}
        if extra:
            headers.update(extra)
        return headers

    # ---------- 上传 ----------

    def upload(self, file_path: str, target_dir: str = "", dedupe: str = "reuse") -> Dict[str, Any]:
        """
        上传本地图片文件

        Args:
            file_path:  本地文件路径
            target_dir: 存储目录（如 "blog/2026"）
            dedupe:     去重策略，默认 "reuse"

        Returns:
            {
                "url": "https://img.yuuverne.site/blog/2026/photo-a1b2-xyz.jpg",
                "fullUrl": "https://img.yuuverne.site/blog/2026/photo-a1b2-xyz.jpg",
                "path": "blog/2026/photo-a1b2-xyz.jpg",
                "repo": "github-main",
                "size": 102400,
                "sha256": "abc123...",
                "uploadedAt": "2026-08-28T08:00:00.000Z",
                "deduplicated": false
            }
        """
        url = f"{self.base_url}/admin/api/upload"

        with open(file_path, "rb") as f:
            files = {"file": (Path(file_path).name, f)}
            data = {}
            if target_dir:
                data["targetDir"] = target_dir
            if dedupe:
                data["dedupe"] = dedupe

            resp = requests.post(url, headers=self._headers(), files=files, data=data)

        resp.raise_for_status()
        return resp.json()

    def upload_bytes(self, data: bytes, filename: str, target_dir: str = "", dedupe: str = "reuse") -> Dict[str, Any]:
        """上传内存中的图片字节流（适用于 Pillow 生成的图片等）"""
        url = f"{self.base_url}/admin/api/upload"
        files = {"file": (filename, data)}
        form_data = {}
        if target_dir:
            form_data["targetDir"] = target_dir
        if dedupe:
            form_data["dedupe"] = dedupe

        resp = requests.post(url, headers=self._headers(), files=files, data=form_data)
        resp.raise_for_status()
        return resp.json()

    # ---------- 移动与重命名 ----------

    def move(self, path: str, target_dir: str) -> Dict[str, Any]:
        """将文件移动到新目录"""
        url = f"{self.base_url}/admin/api/files/{path.lstrip('/')}/move"
        resp = requests.post(url, headers=self._headers({"Content-Type": "application/json"}), json={"targetDir": target_dir})
        resp.raise_for_status()
        return resp.json()

    def rename(self, path: str, new_path: str) -> Dict[str, Any]:
        """重命名文件"""
        url = f"{self.base_url}/admin/api/files/mutate"
        payload = {
            "action": "rename",
            "path": path.lstrip("/"),
            "newPath": new_path.lstrip("/")
        }
        resp = requests.post(url, headers=self._headers({"Content-Type": "application/json"}), json=payload)
        resp.raise_for_status()
        return resp.json()

    # ---------- 删除 ----------

    def delete_file(self, path: str) -> Dict[str, Any]:
        """删除单个文件"""
        url = f"{self.base_url}/admin/api/files/{path.lstrip('/')}"
        resp = requests.delete(url, headers=self._headers())
        resp.raise_for_status()
        return resp.json()

    def delete_directory(self, dir_path: str) -> Dict[str, Any]:
        """递归删除目录（单次最多 50 个文件）"""
        url = f"{self.base_url}/admin/api/files/{dir_path.lstrip('/')}?type=dir&confirm=true"
        resp = requests.delete(url, headers=self._headers())
        resp.raise_for_status()
        return resp.json()

    # ---------- 签名访问链接 ----------

    def sign(self, path: str, expires_in: int = 86400) -> Dict[str, Any]:
        """通过服务端 API 生成签名访问链接"""
        url = f"{self.base_url}/admin/api/files/sign"
        payload = {"path": "/" + path.lstrip("/"), "expires": expires_in}
        resp = requests.post(url, headers=self._headers({"Content-Type": "application/json"}), json=payload)
        resp.raise_for_status()
        return resp.json()

    # ---------- 文件列表与统计 ----------

    def list_files(self, prefix: str = "") -> Dict[str, Any]:
        """列出文件列表"""
        url = f"{self.base_url}/admin/api/files"
        params = {}
        if prefix:
            params["prefix"] = prefix.lstrip("/")
        resp = requests.get(url, headers=self._headers(), params=params)
        resp.raise_for_status()
        return resp.json()

    def stats(self) -> Dict[str, Any]:
        """获取存储统计信息"""
        url = f"{self.base_url}/admin/api/stats"
        resp = requests.get(url, headers=self._headers())
        resp.raise_for_status()
        return resp.json()

    # ---------- 本地离线签名生成（静态方法） ----------

    @staticmethod
    def generate_signed_url(base_url: str, path: str, secret: str, expires_in: int = 3600) -> str:
        """
        本地计算 HMAC-SHA256 签名，生成受保护路径的访问 URL

        Args:
            base_url:   图床域名
            path:       文件路径（如 /private/photo.jpg）
            secret:     SIGN_SECRET 环境变量
            expires_in: 有效期（秒）
        """
        exp = int(time.time()) + expires_in
        normalized_path = "/" + path.lstrip("/")
        message = f"{normalized_path}|{exp}"

        sig_bytes = hmac.new(
            secret.encode("utf-8"),
            message.encode("utf-8"),
            hashlib.sha256
        ).digest()

        sig = base64.urlsafe_b64encode(sig_bytes).rstrip(b"=").decode("ascii")
        return f"{base_url.rstrip('/')}{normalized_path}?sig={sig}&exp={exp}"
```

---

## 常用操作示例

### 上传图片与去重

```python
client = ImageHost("https://img.yuuverne.site", "<你的API令牌>")

# 1. 上传文件到指定目录
res = client.upload("cover.png", target_dir="blog/2026")
print("图片地址:", res["fullUrl"])

# 2. 检查是否触发 SHA-256 去重
if res.get("deduplicated"):
    print("检测到相同图片，已秒传并复用已有链接")

# 3. 内存中图片上传（如 Pillow / Matplotlib）
from PIL import Image
import io

img = Image.new("RGB", (300, 300), color="indigo")
buffer = io.BytesIO()
img.save(buffer, format="PNG")

res_mem = client.upload_bytes(buffer.getvalue(), "indigo_box.png", target_dir="generated")
print("内存图片上传:", res_mem["fullUrl"])
```

### 移动与重命名文件

```python
# 移动文件到归档目录
client.move("blog/2026/photo.jpg", target_dir="archived/2026")

# 重命名文件
client.rename("blog/2026/old-name.jpg", "blog/2026/new-name.jpg")
```

### 删除文件或目录

```python
# 删除单个文件
client.delete_file("blog/2026/photo.jpg")

# 递归删除整个目录
client.delete_directory("blog/2026/temp")
```

### 生成签名访问链接

```python
# 方式一：通过 API 生成
signed = client.sign("private/confidential.png", expires_in=3600)
print("服务端签名链接:", signed["url"])

# 方式二：本地离线计算签名（无需发起网络请求）
offline_url = ImageHost.generate_signed_url(
    "https://img.yuuverne.site",
    "/private/confidential.png",
    "<你的SIGN_SECRET>",
    expires_in=3600
)
print("本地离线签名链接:", offline_url)
```

### 图片实时缩放与处理

直接在图片的公网 URL 拼接查询参数：

```python
origin_url = res["fullUrl"]

# 缩放至宽 800，高 600，居中裁剪，质量 85
thumbnail_url = f"{origin_url}?w=800&h=600&fit=cover&q=85"
print("缩略图地址:", thumbnail_url)
```

### 批量上传本地目录

```python
from pathlib import Path

def batch_upload_dir(client: ImageHost, local_dir: str, target_dir: str):
    valid_exts = {".jpg", ".jpeg", ".png", ".webp", ".avif", ".gif", ".svg"}
    for p in Path(local_dir).rglob("*"):
        if p.is_file() and p.suffix.lower() in valid_exts:
            try:
                rel_parent = p.relative_to(local_dir).parent
                sub_dir = f"{target_dir}/{rel_parent}".strip("/.")
                out = client.upload(str(p), target_dir=sub_dir)
                status = "[秒传]" if out.get("deduplicated") else "[上传]"
                print(f"{status} {p.name} -> {out['fullUrl']}")
            except Exception as e:
                print(f"[失败] {p.name}: {e}")

batch_upload_dir(client, "./photos", "gallery/2026")
```

---

## 完整客户端代码

可将上述 `ImageHost` 类保存为 `image_host.py` 直接在项目中导入使用：

```python
from image_host import ImageHost

client = ImageHost("https://img.yuuverne.site", "imgtok_xxxxxxxx")
result = client.upload("banner.png", target_dir="homepage")
print("Banner URL:", result["fullUrl"])
```