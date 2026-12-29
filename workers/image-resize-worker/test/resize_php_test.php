<?php
/**
 * Verification & regression test suite for workers/image-resize-worker/php/resize.php.
 *
 * Run with:
 *   php workers/image-resize-worker/test/resize_php_test.php
 */

declare(strict_types=1);

$resizePhpPath = realpath(__DIR__ . '/../php/resize.php');
if ($resizePhpPath === false) {
    fwrite(STDERR, "FAIL: resize.php not found\n");
    exit(1);
}

$failures = 0;

function assertTrue(bool $cond, string $label): void {
    global $failures;
    if ($cond) {
        echo "PASS: {$label}\n";
    } else {
        $failures++;
        fwrite(STDERR, "FAIL: {$label}\n");
    }
}

// ─── 1. Static inspection checks ─────────────────────────────────────────────

$src = file_get_contents($resizePhpPath);
assertTrue($src !== false, 'read resize.php source');

assertTrue(
    preg_match('/\$API_KEY\s*=\s*[\'"]([^\'"]+)[\'"]\s*;/', $src) === 0,
    'no hardcoded non-empty literal $API_KEY in resize.php'
);

assertTrue(
    !str_contains($src, "\$_GET['key']") && !str_contains($src, '$_GET["key"]'),
    'no $_GET[key] query-string authentication in resize.php'
);

$phpInputReads = preg_match_all("/file_get_contents\(\s*['\"]php:\/\/input['\"]\s*\)/", $src);
assertTrue(
    $phpInputReads === 1,
    "file_get_contents('php://input') appears exactly once (found {$phpInputReads})"
);

assertTrue(str_contains($src, 'hash_equals('), 'uses constant-time hash_equals()');
assertTrue(str_contains($src, 'getimagesizefromstring('), 'uses getimagesizefromstring() preflight');

// ─── 2. Helpers for live HTTP tests via php -S ───────────────────────────────

function pickFreePort(): int {
    $sock = stream_socket_server('tcp://127.0.0.1:0', $errno, $errstr);
    if (!$sock) {
        throw new RuntimeException("Failed to bind ephemeral port: {$errstr}");
    }
    $name = stream_socket_get_name($sock, false);
    fclose($sock);
    $parts = explode(':', $name);
    return (int)end($parts);
}

function startPhpServer(string $docRoot, int $port, ?string $apiKey): array {
    $cmd = [PHP_BINARY, '-d', 'post_max_size=32M', '-d', 'memory_limit=64M', '-S', "127.0.0.1:{$port}", '-t', $docRoot];
    $env = getenv();
    if ($apiKey === null) {
        unset($env['RESIZE_API_KEY']);
    } else {
        $env['RESIZE_API_KEY'] = $apiKey;
    }
    $descriptors = [
        0 => ['pipe', 'r'],
        1 => ['pipe', 'w'],
        2 => ['pipe', 'w'],
    ];
    $proc = proc_open($cmd, $descriptors, $pipes, $docRoot, $env);
    if (!is_resource($proc)) {
        throw new RuntimeException('Failed to start php -S');
    }
    // Wait until port accepts connections
    $deadline = microtime(true) + 5.0;
    while (microtime(true) < $deadline) {
        $conn = @fsockopen('127.0.0.1', $port, $e, $es, 0.1);
        if ($conn) {
            fclose($conn);
            return [$proc, $pipes];
        }
        usleep(50_000);
    }
    proc_terminate($proc);
    throw new RuntimeException('Timed out waiting for php -S');
}

function stopPhpServer($proc, array $pipes): void {
    foreach ($pipes as $p) {
        if (is_resource($p)) fclose($p);
    }
    if (is_resource($proc)) {
        proc_terminate($proc);
        proc_close($proc);
    }
}

function httpPost(int $port, string $path, string $body, array $headers = []): array {
    $headerLines = [];
    foreach ($headers as $k => $v) {
        $headerLines[] = "{$k}: {$v}";
    }
    $ctx = stream_context_create([
        'http' => [
            'method' => 'POST',
            'header' => implode("\r\n", $headerLines),
            'content' => $body,
            'ignore_errors' => true,
            'timeout' => 10,
        ],
    ]);
    $t0 = microtime(true);
    $respBody = @file_get_contents("http://127.0.0.1:{$port}{$path}", false, $ctx);
    $elapsedMs = (microtime(true) - $t0) * 1000.0;
    $status = 0;
    $contentType = '';
    foreach ($http_response_header ?? [] as $line) {
        if (preg_match('/^HTTP\/\S+\s+(\d+)/', $line, $m)) {
            $status = (int)$m[1];
        } elseif (stripos($line, 'Content-Type:') === 0) {
            $contentType = trim(substr($line, strlen('Content-Type:')));
        }
    }
    return [
        'status' => $status,
        'contentType' => $contentType,
        'body' => $respBody === false ? '' : $respBody,
        'elapsedMs' => $elapsedMs,
    ];
}

function makeRealPng(int $w, int $h): string {
    $im = imagecreatetruecolor($w, $h);
    ob_start();
    imagepng($im);
    $bytes = ob_get_clean();
    imagedestroy($im);
    return $bytes;
}

function makeRealJpeg(int $w, int $h): string {
    $im = imagecreatetruecolor($w, $h);
    ob_start();
    imagejpeg($im, null, 85);
    $bytes = ob_get_clean();
    imagedestroy($im);
    return $bytes;
}

function makeSyntheticOversizedPng(int $w, int $h): string {
    $ihdrData = pack('NNCCCCC', $w, $h, 8, 2, 0, 0, 0);
    $ihdrChunk = pack('N', 13) . 'IHDR' . $ihdrData . pack('N', crc32('IHDR' . $ihdrData));
    $iendChunk = pack('N', 0) . 'IEND' . pack('N', crc32('IEND'));
    return "\x89PNG\r\n\x1a\n" . $ihdrChunk . $iendChunk;
}

function makeSyntheticOversizedJpeg(int $w, int $h): string {
    // SOI + SOF0 (length=11, precision=8, height, width, 1 component) + EOI
    $sof = "\xFF\xC0" . pack('nCnnCCCC', 11, 8, $h, $w, 1, 1, 0x11, 0);
    return "\xFF\xD8" . $sof . "\xFF\xD9";
}

$docRoot = dirname($resizePhpPath);
$validPng = makeRealPng(4, 4);
$validJpeg = makeRealJpeg(4, 4);

// ─── 3. Unconfigured RESIZE_API_KEY fails closed (HTTP 500) ──────────────────

$portUnconfigured = pickFreePort();
[$proc0, $pipes0] = startPhpServer($docRoot, $portUnconfigured, null);
try {
    $r = httpPost($portUnconfigured, '/resize.php?w=2', $validPng, [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => 'anything',
    ]);
    assertTrue($r['status'] === 500, "unconfigured RESIZE_API_KEY fails closed with HTTP 500 (got {$r['status']})");
} finally {
    stopPhpServer($proc0, $pipes0);
}

// ─── 4. Configured RESIZE_API_KEY tests ──────────────────────────────────────

$testKey = 'test-key-php-hardening-2026';
$port = pickFreePort();
[$proc, $pipes] = startPhpServer($docRoot, $port, $testKey);

try {
    // 4a. Missing X-Api-Key -> 401
    $r = httpPost($port, '/resize.php?w=2', $validPng, [
        'Content-Type' => 'application/octet-stream',
    ]);
    assertTrue($r['status'] === 401, "missing X-Api-Key returns HTTP 401 (got {$r['status']})");

    // 4b. Wrong X-Api-Key -> 401
    $r = httpPost($port, '/resize.php?w=2', $validPng, [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => 'wrong-key',
    ]);
    assertTrue($r['status'] === 401, "wrong X-Api-Key returns HTTP 401 (got {$r['status']})");

    // 4c. Valid key in ?key= query param without X-Api-Key -> 401
    $r = httpPost($port, "/resize.php?w=2&key={$testKey}", $validPng, [
        'Content-Type' => 'application/octet-stream',
    ]);
    assertTrue($r['status'] === 401, "?key= query param without X-Api-Key returns HTTP 401 (got {$r['status']})");

    // 4d. Valid X-Api-Key with raw PNG -> 200 image/webp
    $r = httpPost($port, '/resize.php?w=2', $validPng, [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    assertTrue(
        $r['status'] === 200 && str_contains($r['contentType'], 'image/webp') && str_starts_with($r['body'], 'RIFF'),
        "valid X-Api-Key with PNG returns HTTP 200 image/webp (got {$r['status']}, {$r['contentType']})"
    );

    // 4e. Valid X-Api-Key with raw JPEG -> 200 image/webp
    $r = httpPost($port, '/resize.php?w=2', $validJpeg, [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    assertTrue(
        $r['status'] === 200 && str_contains($r['contentType'], 'image/webp') && str_starts_with($r['body'], 'RIFF'),
        "valid X-Api-Key with JPEG returns HTTP 200 image/webp (got {$r['status']}, {$r['contentType']})"
    );

    // 4f. Valid X-Api-Key with JSON base64 body -> 200 image/webp
    $jsonBody = json_encode(['image' => base64_encode($validPng), 'width' => 2]);
    $r = httpPost($port, '/resize.php', $jsonBody, [
        'Content-Type' => 'application/json',
        'X-Api-Key' => $testKey,
    ]);
    assertTrue(
        $r['status'] === 200 && str_contains($r['contentType'], 'image/webp'),
        "valid X-Api-Key with JSON body returns HTTP 200 image/webp (got {$r['status']})"
    );

    // 4g. Oversized synthetic 9000x5000 PNG -> 413 (note: 64MB memory_limit would OOM if GD decoded 9000x5000 = 180MB+)
    $oversizedPng = makeSyntheticOversizedPng(9000, 5000);
    $r = httpPost($port, '/resize.php?w=300', $oversizedPng, [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    assertTrue(
        $r['status'] === 413,
        sprintf('oversized 9000x5000 PNG returns HTTP 413 before GD decode (got %d in %.2fms)', $r['status'], $r['elapsedMs'])
    );

    // 4h. Oversized synthetic 9000x5000 JPEG -> 413
    $oversizedJpeg = makeSyntheticOversizedJpeg(9000, 5000);
    $r = httpPost($port, '/resize.php?w=300', $oversizedJpeg, [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    assertTrue(
        $r['status'] === 413,
        sprintf('oversized 9000x5000 JPEG returns HTTP 413 before GD decode (got %d in %.2fms)', $r['status'], $r['elapsedMs'])
    );

    // 4i. Corrupt PNG -> 422
    $r = httpPost($port, '/resize.php?w=2', "\x89PNG\r\n\x1a\ncorrupt", [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    assertTrue($r['status'] === 422, "corrupt PNG returns HTTP 422 (got {$r['status']})");

    // 4j. Unsupported format -> 415
    $r = httpPost($port, '/resize.php?w=2', "GIF89a1234567890", [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    assertTrue($r['status'] === 415, "unsupported format returns HTTP 415 (got {$r['status']})");

    // 4k. 10 MB oversized PNG payload (still fits easily in 64MB memory_limit with single input read)
    $largeOversizedPng = $oversizedPng . str_repeat("\0", 10 * 1024 * 1024);
    $r = httpPost($port, '/resize.php?w=300', $largeOversizedPng, [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    assertTrue(
        $r['status'] === 413,
        sprintf('10MB oversized PNG returns HTTP 413 cleanly (got %d in %.2fms)', $r['status'], $r['elapsedMs'])
    );
} finally {
    stopPhpServer($proc, $pipes);
}

if ($failures > 0) {
    fwrite(STDERR, "\n{$failures} test(s) FAILED\n");
    exit(1);
}
echo "\nAll resize.php tests PASSED!\n";
