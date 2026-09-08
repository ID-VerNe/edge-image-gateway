# TypeScript / Node.js 接入指南

本文档介绍如何在 TypeScript、Node.js 或前端浏览器应用中接入 Edge Image Gateway 图床服务。

更多通用信息（认证方式、API 端点、工具集成等）请参考 [接入指南总览](index.md)。

---

## 目录

- [环境要求](#环境要求)
- [客户端封装](#客户端封装)
- [常用操作示例](#常用操作示例)
  - [上传图片与去重](#上传图片与去重)
  - [移动与重命名文件](#移动与重命名文件)
  - [删除文件或目录](#删除文件或目录)
  - [生成签名访问链接](#生成签名访问链接)
  - [图片实时缩放与处理](#图片实时缩放与处理)
  - [批量上传本地目录](#批量上传本地目录)
  - [浏览器环境前端上传](#浏览器环境前端上传)
- [完整客户端代码](#完整客户端代码)

---

## 环境要求

- Node.js 18+（原生支持 `fetch`、`FormData` 与 `Blob`）
- 纯标准 API 实现，无需安装任何额外 npm 依赖

---

## 客户端封装

```typescript
// imageHost.ts

export interface UploadResult {
  url: string;
  fullUrl: string;
  path: string;
  repo: string;
  size: number;
  sha256: string;
  uploadedAt: string;
  deduplicated: boolean;
}

export interface SignResult {
  success: boolean;
  sig: string;
  exp: number;
  url: string;
}

export interface MigrationTaskResult {
  success: boolean;
  taskId: string;
  status: string;
}

export class ImageHost {
  private baseUrl: string;
  private token: string;

  /**
   * @param baseUrl 图床服务基础 URL，如 https://img.yuuverne.site
   * @param token   API 访问令牌，在管理面板 (/admin#main-tokens) 中生成
   */
  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.token = token;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      ...extra,
    };
  }

  // ========== 上传 ==========

  /**
   * 从本地文件路径上传（Node.js 环境）
   *
   * @param filePath  本地图片路径
   * @param targetDir 存储目标目录（如 "blog/2026"）
   * @param dedupe    去重策略，默认 "reuse"
   */
  async upload(filePath: string, targetDir?: string, dedupe: string = "reuse"): Promise<UploadResult> {
    const fs = await import("node:fs");
    const path = await import("node:path");

    const buffer = fs.readFileSync(filePath);
    const fileName = path.basename(filePath);

    const form = new FormData();
    form.append("file", new Blob([buffer]), fileName);
    if (targetDir) form.append("targetDir", targetDir);
    if (dedupe) form.append("dedupe", dedupe);

    const resp = await fetch(`${this.baseUrl}/admin/api/upload`, {
      method: "POST",
      headers: this.headers(),
      body: form,
    });

    if (!resp.ok) {
      throw new Error(`上传失败 [${resp.status}]: ${await resp.text()}`);
    }
    return resp.json();
  }

  /**
   * 从 Buffer 二进制上传（Node.js 环境）
   */
  async uploadBuffer(buffer: Buffer | Uint8Array, fileName: string, targetDir?: string): Promise<UploadResult> {
    const form = new FormData();
    form.append("file", new Blob([buffer]), fileName);
    if (targetDir) form.append("targetDir", targetDir);

    const resp = await fetch(`${this.baseUrl}/admin/api/upload`, {
      method: "POST",
      headers: this.headers(),
      body: form,
    });

    if (!resp.ok) {
      throw new Error(`上传失败 [${resp.status}]: ${await resp.text()}`);
    }
    return resp.json();
  }

  /**
   * 从 File 对象上传（浏览器前端环境）
   */
  async uploadFile(file: File, targetDir?: string): Promise<UploadResult> {
    const form = new FormData();
    form.append("file", file);
    if (targetDir) form.append("targetDir", targetDir);

    const resp = await fetch(`${this.baseUrl}/admin/api/upload`, {
      method: "POST",
      headers: this.headers(),
      body: form,
    });

    if (!resp.ok) {
      throw new Error(`上传失败 [${resp.status}]: ${await resp.text()}`);
    }
    return resp.json();
  }

  // ========== 移动与重命名 ==========

  /**
   * 移动文件到新目录
   */
  async move(filePath: string, targetDir: string): Promise<MigrationTaskResult> {
    const encoded = encodeURIComponent(filePath.replace(/^\/+/, ""));
    const resp = await fetch(`${this.baseUrl}/admin/api/files/${encoded}/move`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ targetDir }),
    });

    if (!resp.ok) {
      throw new Error(`移动失败 [${resp.status}]: ${await resp.text()}`);
    }
    return resp.json();
  }

  /**
   * 重命名文件
   */
  async rename(oldPath: string, newPath: string): Promise<MigrationTaskResult> {
    const resp = await fetch(`${this.baseUrl}/admin/api/files/mutate`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        action: "rename",
        path: oldPath.replace(/^\/+/, ""),
        newPath: newPath.replace(/^\/+/, ""),
      }),
    });

    if (!resp.ok) {
      throw new Error(`重命名失败 [${resp.status}]: ${await resp.text()}`);
    }
    return resp.json();
  }

  // ========== 删除 ==========

  /**
   * 删除单个文件
   */
  async deleteFile(filePath: string): Promise<{ success: boolean }> {
    const encoded = encodeURIComponent(filePath.replace(/^\/+/, ""));
    const resp = await fetch(`${this.baseUrl}/admin/api/files/${encoded}`, {
      method: "DELETE",
      headers: this.headers(),
    });

    if (!resp.ok) {
      throw new Error(`删除文件失败 [${resp.status}]: ${await resp.text()}`);
    }
    return resp.json();
  }

  /**
   * 递归删除目录（单次最多 50 个文件）
   */
  async deleteDirectory(dirPath: string): Promise<{ success: boolean; deletedCount?: number }> {
    const encoded = encodeURIComponent(dirPath.replace(/^\/+/, ""));
    const resp = await fetch(`${this.baseUrl}/admin/api/files/${encoded}?type=dir&confirm=true`, {
      method: "DELETE",
      headers: this.headers(),
    });

    if (!resp.ok) {
      throw new Error(`删除目录失败 [${resp.status}]: ${await resp.text()}`);
    }
    return resp.json();
  }

  // ========== 签名访问链接 ==========

  /**
   * 服务端生成临时签名访问链接
   */
  async sign(filePath: string, expiresIn: number = 86400): Promise<SignResult> {
    const normalized = "/" + filePath.replace(/^\/+/, "");
    const resp = await fetch(`${this.baseUrl}/admin/api/files/sign`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ path: normalized, expires: expiresIn }),
    });

    if (!resp.ok) {
      throw new Error(`生成签名失败 [${resp.status}]: ${await resp.text()}`);
    }
    return resp.json();
  }

  // ========== 文件列表与统计 ==========

  async listFiles(prefix: string = ""): Promise<{ files: Array<{ name: string; path: string; size: number; sha?: string }> }> {
    const params = new URLSearchParams();
    if (prefix) params.set("prefix", prefix.replace(/^\/+/, ""));

    const resp = await fetch(`${this.baseUrl}/admin/api/files?${params}`, {
      headers: this.headers(),
    });

    if (!resp.ok) {
      throw new Error(`获取文件列表失败 [${resp.status}]: ${await resp.text()}`);
    }
    return resp.json();
  }

  async stats(): Promise<any> {
    const resp = await fetch(`${this.baseUrl}/admin/api/stats`, {
      headers: this.headers(),
    });

    if (!resp.ok) {
      throw new Error(`获取统计失败 [${resp.status}]: ${await resp.text()}`);
    }
    return resp.json();
  }

  // ========== 本地离线签名生成（静态方法） ==========

  /**
   * Node.js 环境下离线生成 HMAC-SHA256 签名链接
   */
  static generateSignedUrl(
    baseUrl: string,
    filePath: string,
    secret: string,
    expiresIn: number = 3600
  ): string {
    const { createHmac } = require("node:crypto");
    const exp = Math.floor(Date.now() / 1000) + expiresIn;
    const normalized = "/" + filePath.replace(/^\/+/, "");
    const message = `${normalized}|${exp}`;

    const sig = createHmac("sha256", secret)
      .update(message)
      .digest("base64url");

    return `${baseUrl.replace(/\/$/, "")}${normalized}?sig=${sig}&exp=${exp}`;
  }

  /**
   * 浏览器环境下离线生成 HMAC-SHA256 签名链接（基于 Web Crypto API）
   */
  static async generateSignedUrlBrowser(
    baseUrl: string,
    filePath: string,
    secret: string,
    expiresIn: number = 3600
  ): Promise<string> {
    const exp = Math.floor(Date.now() / 1000) + expiresIn;
    const normalized = "/" + filePath.replace(/^\/+/, "");
    const message = `${normalized}|${exp}`;

    const encoder = new TextEncoder();
    const keyData = encoder.encode(secret);
    const messageData = encoder.encode(message);

    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      keyData,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );

    const signature = await crypto.subtle.sign("HMAC", cryptoKey, messageData);
    const base64 = btoa(String.fromCharCode(...new Uint8Array(signature)));
    const sig = base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

    return `${baseUrl.replace(/\/$/, "")}${normalized}?sig=${sig}&exp=${exp}`;
  }
}
```

---

## 常用操作示例

### 上传图片与去重

```typescript
import { ImageHost } from "./imageHost";

const client = new ImageHost("https://img.yuuverne.site", "<你的API令牌>");

// 1. 上传本地文件到指定目录
const res = await client.upload("./screenshot.png", "docs/v2");
console.log("图片访问地址:", res.fullUrl);

// 2. 检查去重状态
if (res.deduplicated) {
  console.log("SHA-256 哈希命中，已秒传并复用已有链接");
}
```

### 移动与重命名文件

```typescript
// 移动文件
await client.move("docs/v2/screenshot.png", "archived/docs");

// 重命名文件
await client.rename("archived/docs/screenshot.png", "archived/docs/screenshot_final.png");
```

### 删除文件或目录

```typescript
// 删除单文件
await client.deleteFile("archived/docs/screenshot_final.png");

// 递归删除整个目录
await client.deleteDirectory("archived/docs");
```

### 生成签名访问链接

```typescript
// 方式一：调用 API 生成（24 小时有效）
const signRes = await client.sign("private/contract.pdf", 86400);
console.log("签名访问地址:", signRes.url);

// 方式二：Node.js 本地离线生成
const signedUrl = ImageHost.generateSignedUrl(
  "https://img.yuuverne.site",
  "/private/contract.pdf",
  "<你的SIGN_SECRET>",
  86400
);
console.log("离线签名地址:", signedUrl);
```

### 图片实时缩放与处理

```typescript
const fullUrl = res.fullUrl;

// 拼接缩放参数：宽 600、高 400、居中裁剪、质量 80
const thumbUrl = `${fullUrl}?w=600&h=400&fit=cover&q=80`;
console.log("缩略图地址:", thumbUrl);
```

### 批量上传本地目录

```typescript
import { readdir, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { ImageHost } from "./imageHost";

const ALLOWED_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".avif", ".gif", ".svg"]);

async function batchUploadDir(client: ImageHost, dir: string, targetDir: string) {
  const entries = await readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await batchUploadDir(client, fullPath, `${targetDir}/${entry.name}`);
    } else if (ALLOWED_EXTS.has(extname(entry.name).toLowerCase())) {
      try {
        const out = await client.upload(fullPath, targetDir);
        const prefix = out.deduplicated ? "[秒传]" : "[上传]";
        console.log(`${prefix} ${entry.name} -> ${out.fullUrl}`);
      } catch (err) {
        console.error(`[失败] ${entry.name}:`, err);
      }
    }
  }
}

// 执行批量上传
const client = new ImageHost("https://img.yuuverne.site", "<你的API令牌>");
await batchUploadDir(client, "./photos", "gallery/2026");
```

### 浏览器环境前端上传

```typescript
import { ImageHost } from "./imageHost";

const client = new ImageHost("https://img.yuuverne.site", "<你的API令牌>");

const fileInput = document.getElementById("fileInput") as HTMLInputElement;
fileInput.addEventListener("change", async () => {
  const file = fileInput.files?.[0];
  if (!file) return;

  try {
    const result = await client.uploadFile(file, "user-uploads");
    console.log("上传成功:", result.fullUrl);
  } catch (e) {
    console.error("上传失败:", e);
  }
});
```

> **安全提示**：在前端浏览器代码中直接暴露 API 令牌存在被盗用的风险。对于多用户公共 Web 应用，建议通过您自己的业务后端中转代理上传，或使用具有只写/指定 `pathPrefix` 的受限令牌。