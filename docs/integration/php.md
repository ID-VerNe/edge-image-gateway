# PHP 接入指南

本文档介绍如何在 PHP 应用中接入 Edge Image Gateway 图床服务。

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
- [完整客户端代码](#完整客户端代码)

---

## 环境要求

- PHP 7.4+（推荐 PHP 8.0+）
- 启用 `curl` 与 `json` 扩展
- 使用 PHP 原生标准库，无须任何第三方 Composer 依赖

---

## 客户端封装

```php
<?php

class ImageHost
{
    private string $baseUrl;
    private string $token;

    /**
     * @param string $baseUrl 图床域名，如 https://img.yuuverne.site
     * @param string $token   API 访问令牌，在管理面板 (/admin#main-tokens) 中生成
     */
    public function __construct(string $baseUrl, string $token)
    {
        $this->baseUrl = rtrim($baseUrl, '/');
        $this->token = $token;
    }

    /**
     * 通用 HTTP 请求底层封装
     */
    private function request(string $method, string $path, array $options = []): array
    {
        $url = $this->baseUrl . $path;
        $ch = curl_init();

        curl_setopt($ch, CURLOPT_URL, $url);
        curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
        curl_setopt($ch, CURLOPT_CUSTOMREQUEST, $method);

        $headers = ["Authorization: Bearer {$this->token}"];

        if ($method === 'POST' || $method === 'PUT') {
            if (isset($options['json'])) {
                $body = json_encode($options['json'], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
                curl_setopt($ch, CURLOPT_POSTFIELDS, $body);
                $headers[] = 'Content-Type: application/json';
            } elseif (isset($options['multipart'])) {
                curl_setopt($ch, CURLOPT_POSTFIELDS, $options['multipart']);
            }
        }

        if (isset($options['query'])) {
            curl_setopt($ch, CURLOPT_URL, $url . '?' . http_build_query($options['query']));
        }

        curl_setopt($ch, CURLOPT_HTTPHEADER, $headers);
        curl_setopt($ch, CURLOPT_TIMEOUT, 30);

        $response = curl_exec($ch);
        $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $error = curl_error($ch);
        curl_close($ch);

        if ($error) {
            throw new \RuntimeException("请求异常: {$error}");
        }

        $data = json_decode($response, true);

        if ($httpCode >= 400) {
            $msg = $data['error'] ?? $response;
            throw new \RuntimeException("请求失败 [{$httpCode}]: {$msg}");
        }

        return $data ?? [];
    }

    // ========== 上传 ==========

    /**
     * 上传本地图片
     *
     * @param string $filePath  本地图片绝对/相对路径
     * @param string $targetDir 存储目标目录（如 "blog/2026"）
     * @param string $dedupe    去重策略，默认 "reuse"
     * @return array
     */
    public function upload(string $filePath, string $targetDir = '', string $dedupe = 'reuse'): array
    {
        if (!file_exists($filePath)) {
            throw new \InvalidArgumentException("文件不存在: {$filePath}");
        }

        $mimeType = mime_content_type($filePath) ?: 'application/octet-stream';
        $fileName = basename($filePath);

        $postFields = [
            'file' => new \CURLFile($filePath, $mimeType, $fileName),
            'dedupe' => $dedupe,
        ];

        if ($targetDir !== '') {
            $postFields['targetDir'] = $targetDir;
        }

        return $this->request('POST', '/admin/api/upload', [
            'multipart' => $postFields,
        ]);
    }

    /**
     * 上传内存中的图片二进制数据（如 GD 或 Imagick 生成的图片）
     */
    public function uploadData(string $data, string $fileName, string $targetDir = '', string $dedupe = 'reuse'): array
    {
        $tmpFile = tempnam(sys_get_temp_dir(), 'img_');
        file_put_contents($tmpFile, $data);

        try {
            $result = $this->upload($tmpFile, $targetDir, $dedupe);
            unlink($tmpFile);
            return $result;
        } catch (\Exception $e) {
            if (file_exists($tmpFile)) {
                unlink($tmpFile);
            }
            throw $e;
        }
    }

    // ========== 移动与重命名 ==========

    /**
     * 移动文件到新目录
     */
    public function move(string $path, string $targetDir): array
    {
        $encoded = rawurlencode(ltrim($path, '/'));
        return $this->request('POST', "/admin/api/files/{$encoded}/move", [
            'json' => ['targetDir' => $targetDir],
        ]);
    }

    /**
     * 重命名文件
     */
    public function rename(string $path, string $newPath): array
    {
        return $this->request('POST', '/admin/api/files/mutate', [
            'json' => [
                'action' => 'rename',
                'path' => ltrim($path, '/'),
                'newPath' => ltrim($newPath, '/'),
            ],
        ]);
    }

    // ========== 删除 ==========

    /**
     * 删除单个文件
     */
    public function deleteFile(string $path): array
    {
        $encoded = rawurlencode(ltrim($path, '/'));
        return $this->request('DELETE', "/admin/api/files/{$encoded}");
    }

    /**
     * 递归删除目录（单次最多 50 个文件）
     */
    public function deleteDirectory(string $dirPath): array
    {
        $encoded = rawurlencode(ltrim($dirPath, '/'));
        return $this->request('DELETE', "/admin/api/files/{$encoded}?type=dir&confirm=true");
    }

    // ========== 签名访问链接 ==========

    /**
     * 服务端 API 生成临时签名访问链接
     */
    public function sign(string $path, int $expires = 86400): array
    {
        $normalized = '/' . ltrim($path, '/');
        return $this->request('POST', '/admin/api/files/sign', [
            'json' => ['path' => $normalized, 'expires' => $expires],
        ]);
    }

    // ========== 文件列表与统计 ==========

    public function listFiles(string $prefix = ''): array
    {
        $query = [];
        if ($prefix !== '') {
            $query['prefix'] = ltrim($prefix, '/');
        }
        return $this->request('GET', '/admin/api/files', ['query' => $query]);
    }

    public function stats(): array
    {
        return $this->request('GET', '/admin/api/stats');
    }

    // ========== 本地离线签名生成（静态方法） ==========

    /**
     * 本地生成 HMAC-SHA256 签名链接（无需请求后端）
     */
    public static function generateSignedUrl(
        string $baseUrl,
        string $path,
        string $secret,
        int $expiresIn = 3600
    ): string {
        $exp = time() + $expiresIn;
        $normalized = '/' . ltrim($path, '/');
        $message = "{$normalized}|{$exp}";

        $sig = hash_hmac('sha256', $message, $secret, true);
        $base64Url = rtrim(strtr(base64_encode($sig), '+/', '-_'), '=');

        return rtrim($baseUrl, '/') . "{$normalized}?sig={$base64Url}&exp={$exp}";
    }
}
```

---

## 常用操作示例

### 上传图片与去重

```php
<?php

require_once 'ImageHost.php';

$client = new ImageHost('https://img.yuuverne.site', '<你的API令牌>');

// 1. 上传本地图片到 blog/2026 目录
$res = $client->upload('cover.jpg', 'blog/2026');
echo "图片访问地址: " . $res['fullUrl'] . PHP_EOL;

// 2. 检查去重状态
if (!empty($res['deduplicated'])) {
    echo "SHA-256 命中，已秒传复用已有图片！" . PHP_EOL;
}

// 3. 上传 GD 库绘制的内存图片
$img = imagecreatetruecolor(200, 200);
$bgColor = imagecolorallocate($img, 79, 70, 229);
imagefill($img, 0, 0, $bgColor);

ob_start();
imagepng($img);
$rawBytes = ob_get_clean();
imagedestroy($img);

$memRes = $client->uploadData($rawBytes, 'indigo_tile.png', 'generated');
echo "内存图片地址: " . $memRes['fullUrl'] . PHP_EOL;
```

### 移动与重命名文件

```php
// 移动文件到归档目录
$client->move('blog/2026/cover.jpg', 'archived/2026');

// 重命名文件
$client->rename('archived/2026/cover.jpg', 'archived/2026/cover_v2.jpg');
```

### 删除文件或目录

```php
// 删除单文件
$client->deleteFile('archived/2026/cover_v2.jpg');

// 递归删除整个目录
$client->deleteDirectory('archived/2026');
```

### 生成签名访问链接

```php
// 方式一：调用图床 API 生成（24 小时有效）
$signData = $client->sign('private/statement.pdf', 86400);
echo "服务端签名链接: " . $signData['url'] . PHP_EOL;

// 方式二：本地离线计算签名
$offlineUrl = ImageHost::generateSignedUrl(
    'https://img.yuuverne.site',
    '/private/statement.pdf',
    '<你的SIGN_SECRET>',
    86400
);
echo "本地离线签名链接: " . $offlineUrl . PHP_EOL;
```

### 图片实时缩放与处理

```php
$originUrl = $res['fullUrl'];

// 拼接查询参数：宽 800、高 600、居中裁剪、质量 85
$thumbUrl = "{$originUrl}?w=800&h=600&fit=cover&q=85";
echo "缩略图地址: " . $thumbUrl . PHP_EOL;
```

### 批量上传本地目录

```php
<?php

function batchUploadDir(ImageHost $client, string $dir, string $targetDir)
{
    $validExts = ['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif', 'svg'];
    $files = glob(rtrim($dir, '/') . '/*');

    foreach ($files as $file) {
        if (is_dir($file)) {
            batchUploadDir($client, $file, $targetDir . '/' . basename($file));
        } else {
            $ext = strtolower(pathinfo($file, PATHINFO_EXTENSION));
            if (in_array($ext, $validExts, true)) {
                try {
                    $out = $client->upload($file, $targetDir);
                    $tag = !empty($out['deduplicated']) ? '[秒传]' : '[上传]';
                    echo "{$tag} " . basename($file) . " -> " . $out['fullUrl'] . PHP_EOL;
                } catch (\Exception $e) {
                    echo "[失败] " . basename($file) . ": " . $e->getMessage() . PHP_EOL;
                }
            }
        }
    }
}

$client = new ImageHost('https://img.yuuverne.site', '<你的API令牌>');
batchUploadDir($client, './photos', 'gallery/2026');
```

---

## 完整客户端代码

将封装的 `ImageHost` 保存为 `ImageHost.php`，直接在业务代码中包含并调用：

```php
<?php

require_once 'ImageHost.php';

$client = new ImageHost('https://img.yuuverne.site', 'imgtok_xxxxxxxx');
$res = $client->upload('avatar.jpg', 'users/1001');
echo $res['fullUrl'];
```