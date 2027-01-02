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

function startPhpServer(string $docRoot, int $port, ?string $apiKey, ?string $routerScript = null): array {
    $cmd = [PHP_BINARY, '-d', 'post_max_size=32M', '-d', 'memory_limit=64M', '-S', "127.0.0.1:{$port}", '-t', $docRoot];
    if ($routerScript !== null) {
        $cmd[] = $routerScript;
    }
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
    $respHeaders = [];
    foreach ($http_response_header ?? [] as $line) {
        if (preg_match('/^HTTP\/\S+\s+(\d+)/', $line, $m)) {
            $status = (int)$m[1];
        } elseif (str_contains($line, ':')) {
            [$hk, $hv] = explode(':', $line, 2);
            $hkLower = strtolower(trim($hk));
            $hvTrim = trim($hv);
            $respHeaders[$hkLower] = $hvTrim;
            if ($hkLower === 'content-type') {
                $contentType = $hvTrim;
            }
        }
    }
    return [
        'status' => $status,
        'contentType' => $contentType,
        'headers' => $respHeaders,
        'body' => $respBody === false ? '' : $respBody,
        'elapsedMs' => $elapsedMs,
    ];
}

function httpGet(int $port, string $path, array $headers = []): array {
    $headerLines = [];
    foreach ($headers as $k => $v) {
        $headerLines[] = "{$k}: {$v}";
    }
    $ctx = stream_context_create([
        'http' => [
            'method' => 'GET',
            'header' => implode("\r\n", $headerLines),
            'ignore_errors' => true,
            'timeout' => 10,
        ],
    ]);
    $respBody = @file_get_contents("http://127.0.0.1:{$port}{$path}", false, $ctx);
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

    // 4l. EXIF Orientation 1–8 auto-orient + swapped dimensions (both II and MM endianness)
    // Build a 40x20 upright reference with 4 distinct solid color quadrants:
    //   top-left = red (255,0,0), top-right = green (0,255,0),
    //   bottom-left = blue (0,0,255), bottom-right = yellow (255,255,0).
    // For each orientation o=1..8, transform the reference by the INVERSE of o so that
    // applying EXIF orientation o restores the exact upright 40x20 image!
    $makeExifApp1 = static function (int $orientation, bool $littleEndian): string {
        $u16 = $littleEndian ? 'v' : 'n';
        $u32 = $littleEndian ? 'V' : 'N';
        $tiff = ($littleEndian ? 'II' : 'MM')
            . pack($u16, 0x002A)
            . pack($u32, 8)
            . pack($u16, 1)
            . pack($u16, 0x0112)
            . pack($u16, 3)
            . pack($u32, 1)
            . pack($u16, $orientation) . "\x00\x00"
            . pack($u32, 0);
        $payload = "Exif\x00\x00" . $tiff;
        return "\xFF\xE1" . pack('n', strlen($payload) + 2) . $payload;
    };

    $makeOrientedJpeg = static function (int $orientation, bool $littleEndian) use ($makeExifApp1): string {
        $im = imagecreatetruecolor(40, 20);
        $red = imagecolorallocate($im, 255, 0, 0);
        $green = imagecolorallocate($im, 0, 255, 0);
        $blue = imagecolorallocate($im, 0, 0, 255);
        $yellow = imagecolorallocate($im, 255, 255, 0);
        imagefilledrectangle($im, 0, 0, 19, 9, $red);
        imagefilledrectangle($im, 20, 0, 39, 9, $green);
        imagefilledrectangle($im, 0, 10, 19, 19, $blue);
        imagefilledrectangle($im, 20, 10, 39, 19, $yellow);

        // Apply inverse of EXIF orientation so raw pixels are stored rotated/flipped:
        switch ($orientation) {
            case 2:
                imageflip($im, IMG_FLIP_HORIZONTAL);
                break;
            case 3:
                imageflip($im, IMG_FLIP_BOTH);
                break;
            case 4:
                imageflip($im, IMG_FLIP_VERTICAL);
                break;
            case 5:
                // Self-inverse: flipH then rotate 90 CCW
                imageflip($im, IMG_FLIP_HORIZONTAL);
                $rot = imagerotate($im, 90, 0);
                imagedestroy($im);
                $im = $rot;
                break;
            case 6:
                // Inverse of 90 CW is 90 CCW (imagerotate 90)
                $rot = imagerotate($im, 90, 0);
                imagedestroy($im);
                $im = $rot;
                break;
            case 7:
                // Self-inverse: flipH then rotate 270 CCW
                imageflip($im, IMG_FLIP_HORIZONTAL);
                $rot = imagerotate($im, 270, 0);
                imagedestroy($im);
                $im = $rot;
                break;
            case 8:
                // Inverse of 90 CCW is 90 CW (imagerotate 270)
                $rot = imagerotate($im, 270, 0);
                imagedestroy($im);
                $im = $rot;
                break;
        }

        ob_start();
        imagejpeg($im, null, 100);
        $rawJpeg = ob_get_clean();
        imagedestroy($im);

        // Inject APP1 EXIF right after SOI (FF D8)
        return substr($rawJpeg, 0, 2) . $makeExifApp1($orientation, $littleEndian) . substr($rawJpeg, 2);
    };

    for ($o = 1; $o <= 8; $o++) {
        $le = ($o % 2 === 0);
        $jpeg = $makeOrientedJpeg($o, $le);
        $r = httpPost($port, '/resize.php?w=40&lossless=1', $jpeg, [
            'Content-Type' => 'application/octet-stream',
            'X-Api-Key' => $testKey,
        ]);
        $decoded = $r['status'] === 200 ? @imagecreatefromstring($r['body']) : false;
        $ok = false;
        if ($decoded !== false) {
            $dw = imagesx($decoded);
            $dh = imagesy($decoded);
            $tl = imagecolorsforindex($decoded, imagecolorat($decoded, 5, 5));
            $tr = imagecolorsforindex($decoded, imagecolorat($decoded, 34, 5));
            $bl = imagecolorsforindex($decoded, imagecolorat($decoded, 5, 14));
            $br = imagecolorsforindex($decoded, imagecolorat($decoded, 34, 14));
            imagedestroy($decoded);

            $ok = ($dw === 40 && $dh === 20)
                && ($tl['red'] > 200 && $tl['green'] < 60 && $tl['blue'] < 60)
                && ($tr['green'] > 200 && $tr['red'] < 60 && $tr['blue'] < 60)
                && ($bl['blue'] > 200 && $bl['red'] < 60 && $bl['green'] < 60)
                && ($br['red'] > 200 && $br['green'] > 200 && $br['blue'] < 60);
        }
        $endianLabel = $le ? 'II' : 'MM';
        assertTrue($ok, "EXIF orientation {$o} ({$endianLabel}) produces upright 40x20 WebP with matching quadrants");
    }

    // 4m. 9-point directional gravity crop parity on landscape (120x80) and portrait (80x120) under fit=cover
    // Landscape 120x80 divided into 3 vertical stripes of 40px each:
    //   x=0..39   (west):   red   (255, 0, 0)
    //   x=40..79  (center): green (0, 255, 0)
    //   x=80..119 (east):   blue  (0, 0, 255)
    // Cropping to 80x80 (cropW=80, cropH=80):
    //   we/nowe/sowe (x=0):  left half red (x=20), right half green (x=60)
    //   ce/no/so     (x=20): left edge red (x=5), center green (x=40), right edge blue (x=75)
    //   ea/noea/soea (x=40): left half green (x=20), right half blue (x=60)
    $landIm = imagecreatetruecolor(120, 80);
    imagefilledrectangle($landIm, 0, 0, 39, 79, imagecolorallocate($landIm, 255, 0, 0));
    imagefilledrectangle($landIm, 40, 0, 79, 79, imagecolorallocate($landIm, 0, 255, 0));
    imagefilledrectangle($landIm, 80, 0, 119, 79, imagecolorallocate($landIm, 0, 0, 255));
    ob_start();
    imagepng($landIm);
    $landscapePng = ob_get_clean();
    imagedestroy($landIm);

    $landscapeGravities = [
        'we'   => 'left',
        'nowe' => 'left',
        'sowe' => 'left',
        'ce'   => 'center',
        'no'   => 'center',
        'so'   => 'center',
        'ea'   => 'right',
        'noea' => 'right',
        'soea' => 'right',
    ];
    foreach ($landscapeGravities as $g => $expectedBand) {
        $r = httpPost($port, "/resize.php?w=80&h=80&fit=cover&g={$g}&lossless=1", $landscapePng, [
            'Content-Type' => 'application/octet-stream',
            'X-Api-Key' => $testKey,
        ]);
        $decoded = $r['status'] === 200 ? @imagecreatefromstring($r['body']) : false;
        $ok = false;
        if ($decoded !== false && imagesx($decoded) === 80 && imagesy($decoded) === 80) {
            $pLeft = imagecolorsforindex($decoded, imagecolorat($decoded, 10, 40));
            $pMid = imagecolorsforindex($decoded, imagecolorat($decoded, 40, 40));
            $pRight = imagecolorsforindex($decoded, imagecolorat($decoded, 70, 40));
            if ($expectedBand === 'left') {
                // x=0..79 of source -> x=10 is red, x=70 is green
                $ok = ($pLeft['red'] > 200 && $pLeft['green'] < 40)
                    && ($pRight['green'] > 200 && $pRight['blue'] < 40);
            } elseif ($expectedBand === 'center') {
                // x=20..99 of source -> x=10 is red (src x=30), x=40 is green (src x=60), x=70 is blue (src x=90)
                $ok = ($pLeft['red'] > 200 && $pLeft['green'] < 40)
                    && ($pMid['green'] > 200 && $pMid['red'] < 40)
                    && ($pRight['blue'] > 200 && $pRight['green'] < 40);
            } else {
                // x=40..119 of source -> x=10 is green (src x=50), x=70 is blue (src x=110)
                $ok = ($pLeft['green'] > 200 && $pLeft['red'] < 40)
                    && ($pRight['blue'] > 200 && $pRight['green'] < 40);
            }
            imagedestroy($decoded);
        }
        assertTrue($ok, "landscape 120x80 fit=cover g={$g} anchors crop to {$expectedBand}");
    }

    // Portrait 80x120 divided into 3 horizontal stripes of 40px each:
    //   y=0..39   (north):  red   (255, 0, 0)
    //   y=40..79  (center): green (0, 255, 0)
    //   y=80..119 (south):  blue  (0, 0, 255)
    $portIm = imagecreatetruecolor(80, 120);
    imagefilledrectangle($portIm, 0, 0, 79, 39, imagecolorallocate($portIm, 255, 0, 0));
    imagefilledrectangle($portIm, 0, 40, 79, 79, imagecolorallocate($portIm, 0, 255, 0));
    imagefilledrectangle($portIm, 0, 80, 79, 119, imagecolorallocate($portIm, 0, 0, 255));
    ob_start();
    imagepng($portIm);
    $portraitPng = ob_get_clean();
    imagedestroy($portIm);

    $portraitGravities = [
        'no'   => 'top',
        'noea' => 'top',
        'nowe' => 'top',
        'ce'   => 'center',
        'ea'   => 'center',
        'we'   => 'center',
        'so'   => 'bottom',
        'soea' => 'bottom',
        'sowe' => 'bottom',
    ];
    foreach ($portraitGravities as $g => $expectedBand) {
        $r = httpPost($port, "/resize.php?w=80&h=80&fit=cover&g={$g}&lossless=1", $portraitPng, [
            'Content-Type' => 'application/octet-stream',
            'X-Api-Key' => $testKey,
        ]);
        $decoded = $r['status'] === 200 ? @imagecreatefromstring($r['body']) : false;
        $ok = false;
        if ($decoded !== false && imagesx($decoded) === 80 && imagesy($decoded) === 80) {
            $pTop = imagecolorsforindex($decoded, imagecolorat($decoded, 40, 10));
            $pMid = imagecolorsforindex($decoded, imagecolorat($decoded, 40, 40));
            $pBot = imagecolorsforindex($decoded, imagecolorat($decoded, 40, 70));
            if ($expectedBand === 'top') {
                $ok = ($pTop['red'] > 200 && $pTop['green'] < 40)
                    && ($pBot['green'] > 200 && $pBot['blue'] < 40);
            } elseif ($expectedBand === 'center') {
                $ok = ($pTop['red'] > 200 && $pTop['green'] < 40)
                    && ($pMid['green'] > 200 && $pMid['red'] < 40)
                    && ($pBot['blue'] > 200 && $pBot['green'] < 40);
            } else {
                $ok = ($pTop['green'] > 200 && $pTop['red'] < 40)
                    && ($pBot['blue'] > 200 && $pBot['green'] < 40);
            }
            imagedestroy($decoded);
        }
        assertTrue($ok, "portrait 80x120 fit=cover g={$g} anchors crop to {$expectedBand}");
    }

    // 4n. gravity alias & DPR scaling (query + JSON) and 422 validation
    $r = httpPost($port, '/resize.php?w=40&h=40&fit=cover&gravity=no&dpr=2&lossless=1', $portraitPng, [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    $decoded = $r['status'] === 200 ? @imagecreatefromstring($r['body']) : false;
    $dprQueryOk = false;
    if ($decoded !== false) {
        $pTop = imagecolorsforindex($decoded, imagecolorat($decoded, 40, 10));
        $dprQueryOk = (imagesx($decoded) === 80 && imagesy($decoded) === 80 && $pTop['red'] > 200 && $pTop['green'] < 40);
        imagedestroy($decoded);
    }
    assertTrue($dprQueryOk, 'query gravity=no&dpr=2 scales 40x40 to 80x80 with top anchor');

    $jsonGravityBody = json_encode([
        'image' => base64_encode($portraitPng),
        'width' => 40,
        'height' => 40,
        'fit' => 'cover',
        'g' => 'so',
        'dpr' => 2,
        'lossless' => true,
    ]);
    $r = httpPost($port, '/resize.php', $jsonGravityBody, [
        'Content-Type' => 'application/json',
        'X-Api-Key' => $testKey,
    ]);
    $decoded = $r['status'] === 200 ? @imagecreatefromstring($r['body']) : false;
    $dprJsonOk = false;
    if ($decoded !== false) {
        $pBot = imagecolorsforindex($decoded, imagecolorat($decoded, 40, 70));
        $dprJsonOk = (imagesx($decoded) === 80 && imagesy($decoded) === 80 && $pBot['blue'] > 200 && $pBot['green'] < 40);
        imagedestroy($decoded);
    }
    assertTrue($dprJsonOk, 'JSON g=so&dpr=2 scales 40x40 to 80x80 with bottom anchor');

    // Unknown gravity -> 422
    $r = httpPost($port, '/resize.php?w=40&h=40&fit=cover&g=sm', $portraitPng, [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    assertTrue($r['status'] === 422, "unknown gravity g=sm returns HTTP 422 (got {$r['status']})");

    // Non-positive / invalid dpr -> 422
    foreach (['0', '-2', 'abc'] as $badDpr) {
        $r = httpPost($port, "/resize.php?w=40&dpr={$badDpr}", $portraitPng, [
            'Content-Type' => 'application/octet-stream',
            'X-Api-Key' => $testKey,
        ]);
        assertTrue($r['status'] === 422, "invalid dpr={$badDpr} returns HTTP 422 (got {$r['status']})");
    }

    // DPR exceeding MAX_DIM (8000) with enlarge=1 -> 422
    $r = httpPost($port, '/resize.php?w=5000&dpr=2&enlarge=1', $portraitPng, [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    assertTrue($r['status'] === 422, "DPR exceeding MAX_DIM with enlarge=1 returns HTTP 422 (got {$r['status']})");

    // 4o. ICC color profile preservation for JPEG (APP2) and PNG (iCCP) -> extended WebP (VP8X + ICCP)
    $parseWebpChunks = static function (string $webp): array {
        $chunks = [];
        $len = strlen($webp);
        if ($len < 12 || substr($webp, 0, 4) !== 'RIFF' || substr($webp, 8, 4) !== 'WEBP') {
            return $chunks;
        }
        $off = 12;
        while ($off + 8 <= $len) {
            $fourcc = substr($webp, $off, 4);
            $size = unpack('V', substr($webp, $off + 4, 4))[1];
            $start = $off + 8;
            if ($start + $size > $len) break;
            $chunks[$fourcc] = substr($webp, $start, $size);
            $off = $start + $size + ($size % 2);
        }
        return $chunks;
    };

    $syntheticIcc = "DISPLAY-P3-PHP-TEST-ICC-PROFILE-PAYLOAD";
    // Inject APP2 ICC_PROFILE into real JPEG
    $iccApp2Payload = "ICC_PROFILE\x00\x01\x01" . $syntheticIcc;
    $iccApp2Seg = "\xFF\xE2" . pack('n', strlen($iccApp2Payload) + 2) . $iccApp2Payload;
    $jpegWithIcc = substr($validJpeg, 0, 2) . $iccApp2Seg . substr($validJpeg, 2);

    $r = httpPost($port, '/resize.php?w=2', $jpegWithIcc, [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    $jpegChunks = $parseWebpChunks($r['body']);
    $jpegIccOk = $r['status'] === 200
        && isset($jpegChunks['VP8X'], $jpegChunks['ICCP'])
        && ((ord($jpegChunks['VP8X'][0]) & 0x20) !== 0)
        && $jpegChunks['ICCP'] === $syntheticIcc
        && (@imagecreatefromstring($r['body']) !== false);
    assertTrue($jpegIccOk, 'JPEG with APP2 ICC_PROFILE produces decodable extended WebP with VP8X ICC flag and ICCP chunk');

    // Inject iCCP chunk into real PNG right after IHDR
    $iccpPayload = "Display P3\x00\x00" . gzcompress($syntheticIcc);
    $iccpChunk = pack('N', strlen($iccpPayload)) . 'iCCP' . $iccpPayload . pack('N', crc32('iCCP' . $iccpPayload));
    // PNG sig (8) + IHDR chunk (4 len + 4 type + 13 data + 4 crc = 25) = 33
    $pngWithIcc = substr($validPng, 0, 33) . $iccpChunk . substr($validPng, 33);

    $r = httpPost($port, '/resize.php?w=2', $pngWithIcc, [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    $pngChunks = $parseWebpChunks($r['body']);
    $pngIccOk = $r['status'] === 200
        && isset($pngChunks['VP8X'], $pngChunks['ICCP'])
        && ((ord($pngChunks['VP8X'][0]) & 0x20) !== 0)
        && $pngChunks['ICCP'] === $syntheticIcc
        && (@imagecreatefromstring($r['body']) !== false);
    assertTrue($pngIccOk, 'PNG with iCCP produces decodable extended WebP with VP8X ICC flag and ICCP chunk');

    // 4p. Deferred EXIF orientation parity (8 orientations x 9 gravities, downscale, crop-only, enlarge=1 upscale)
    $makeAsymmetricOrientedJpeg = static function (int $orientation) use ($makeExifApp1): string {
        // Upright 60x40 image with 9 distinct solid-color cells (3 cols x 3 rows)
        // so every gravity anchor produces a unique spatial fingerprint.
        $im = imagecreatetruecolor(60, 40);
        $palette = [
            [255, 0, 0],     [0, 255, 0],     [0, 0, 255],
            [255, 255, 0],   [255, 0, 255],   [0, 255, 255],
            [240, 128, 0],   [128, 0, 240],   [0, 128, 128],
        ];
        for ($row = 0; $row < 3; $row++) {
            $y0 = (int)floor($row * 40 / 3);
            $y1 = ($row === 2) ? 39 : (int)floor(($row + 1) * 40 / 3) - 1;
            for ($col = 0; $col < 3; $col++) {
                $x0 = $col * 20;
                $x1 = ($col === 2) ? 59 : ($col + 1) * 20 - 1;
                [$rC, $gC, $bC] = $palette[$row * 3 + $col];
                imagefilledrectangle($im, $x0, $y0, $x1, $y1, imagecolorallocate($im, $rC, $gC, $bC));
            }
        }
        switch ($orientation) {
            case 2:
                imageflip($im, IMG_FLIP_HORIZONTAL);
                break;
            case 3:
                imageflip($im, IMG_FLIP_BOTH);
                break;
            case 4:
                imageflip($im, IMG_FLIP_VERTICAL);
                break;
            case 5:
                imageflip($im, IMG_FLIP_HORIZONTAL);
                $rot = imagerotate($im, 90, 0);
                imagedestroy($im);
                $im = $rot;
                break;
            case 6:
                $rot = imagerotate($im, 90, 0);
                imagedestroy($im);
                $im = $rot;
                break;
            case 7:
                imageflip($im, IMG_FLIP_HORIZONTAL);
                $rot = imagerotate($im, 270, 0);
                imagedestroy($im);
                $im = $rot;
                break;
            case 8:
                $rot = imagerotate($im, 270, 0);
                imagedestroy($im);
                $im = $rot;
                break;
        }
        ob_start();
        imagejpeg($im, null, 100);
        $rawJpeg = ob_get_clean();
        imagedestroy($im);
        return substr($rawJpeg, 0, 2) . $makeExifApp1($orientation, true) . substr($rawJpeg, 2);
    };

    $allGravities = ['ce', 'no', 'so', 'ea', 'we', 'noea', 'nowe', 'soea', 'sowe'];
    $baseOriented = [];
    foreach ($allGravities as $g) {
        // Orientation 1 serves as the upright reference for each gravity under fit=cover downscale (20x20)
        $rRef = httpPost($port, "/resize.php?w=20&h=20&fit=cover&g={$g}&lossless=1", $makeAsymmetricOrientedJpeg(1), [
            'Content-Type' => 'application/octet-stream',
            'X-Api-Key' => $testKey,
        ]);
        $baseOriented[$g] = $rRef['status'] === 200 ? @imagecreatefromstring($rRef['body']) : false;
        assertTrue(
            $baseOriented[$g] !== false && ($rRef['headers']['x-resize-source'] ?? '') === '60x40' && ($rRef['headers']['x-resize-target'] ?? '') === '20x20',
            "deferred EXIF reference o=1 g={$g} returns 20x20 with upright headers"
        );
    }

    $parityFailures = 0;
    for ($o = 2; $o <= 8; $o++) {
        $jpeg = $makeAsymmetricOrientedJpeg($o);
        foreach ($allGravities as $g) {
            $r = httpPost($port, "/resize.php?w=20&h=20&fit=cover&g={$g}&lossless=1", $jpeg, [
                'Content-Type' => 'application/octet-stream',
                'X-Api-Key' => $testKey,
            ]);
            $dec = $r['status'] === 200 ? @imagecreatefromstring($r['body']) : false;
            $ref = $baseOriented[$g];
            $ok = false;
            if (
                $dec !== false && $ref !== false
                && imagesx($dec) === 20 && imagesy($dec) === 20
                && ($r['headers']['x-resize-source'] ?? '') === '60x40'
                && ($r['headers']['x-resize-target'] ?? '') === '20x20'
            ) {
                // Compare interior sample points (away from JPEG 8x8 block edges)
                $maxDiff = 0;
                foreach ([4, 10, 15] as $sx) {
                    foreach ([4, 10, 15] as $sy) {
                        $c1 = imagecolorsforindex($dec, imagecolorat($dec, $sx, $sy));
                        $c2 = imagecolorsforindex($ref, imagecolorat($ref, $sx, $sy));
                        $maxDiff = max(
                            $maxDiff,
                            abs($c1['red'] - $c2['red']),
                            abs($c1['green'] - $c2['green']),
                            abs($c1['blue'] - $c2['blue'])
                        );
                    }
                }
                // JPEG chroma subsampling/quantization introduces small differences when rotated before JPEG encoding
                $ok = $maxDiff <= 15;
            }
            if ($dec !== false) {
                imagedestroy($dec);
            }
            if (!$ok) {
                $parityFailures++;
            }
        }
    }
    foreach ($baseOriented as $refIm) {
        if ($refIm !== false) {
            imagedestroy($refIm);
        }
    }
    assertTrue($parityFailures === 0, "deferred EXIF fit=cover downscale matches upright reference across all 63 non-trivial orientation x gravity cases (failures={$parityFailures})");

    // Crop-only path (oriented 60x40 -> 40x40 fit=cover, no scaling)
    $rCropRef = httpPost($port, '/resize.php?w=40&h=40&fit=cover&g=ea&lossless=1', $makeAsymmetricOrientedJpeg(1), [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    $rCropO6 = httpPost($port, '/resize.php?w=40&h=40&fit=cover&g=ea&lossless=1', $makeAsymmetricOrientedJpeg(6), [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    $cropOk = false;
    if ($rCropRef['status'] === 200 && $rCropO6['status'] === 200) {
        $imRef = @imagecreatefromstring($rCropRef['body']);
        $imO6 = @imagecreatefromstring($rCropO6['body']);
        if ($imRef !== false && $imO6 !== false && imagesx($imO6) === 40 && imagesy($imO6) === 40) {
            $cRef = imagecolorsforindex($imRef, imagecolorat($imRef, 30, 6));
            $cO6 = imagecolorsforindex($imO6, imagecolorat($imO6, 30, 6));
            $cropOk = abs($cRef['red'] - $cO6['red']) <= 15
                && abs($cRef['green'] - $cO6['green']) <= 15
                && abs($cRef['blue'] - $cO6['blue']) <= 15
                && ($rCropO6['headers']['x-resize-source'] ?? '') === '60x40'
                && ($rCropO6['headers']['x-resize-target'] ?? '') === '40x40';
        }
        if ($imRef !== false) imagedestroy($imRef);
        if ($imO6 !== false) imagedestroy($imO6);
    }
    assertTrue($cropOk, 'EXIF orientation 6 crop-only (60x40 -> 40x40 fit=cover g=ea) matches upright reference');

    // Upscale path (enlarge=1, targetPx > rawPx): orient before upscale
    $rUpRef = httpPost($port, '/resize.php?w=120&enlarge=1&lossless=1', $makeAsymmetricOrientedJpeg(1), [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    $rUpO6 = httpPost($port, '/resize.php?w=120&enlarge=1&lossless=1', $makeAsymmetricOrientedJpeg(6), [
        'Content-Type' => 'application/octet-stream',
        'X-Api-Key' => $testKey,
    ]);
    $upOk = false;
    if ($rUpRef['status'] === 200 && $rUpO6['status'] === 200) {
        $imRef = @imagecreatefromstring($rUpRef['body']);
        $imO6 = @imagecreatefromstring($rUpO6['body']);
        if ($imRef !== false && $imO6 !== false && imagesx($imO6) === 120 && imagesy($imO6) === 80) {
            $cRef = imagecolorsforindex($imRef, imagecolorat($imRef, 100, 12));
            $cO6 = imagecolorsforindex($imO6, imagecolorat($imO6, 100, 12));
            $upOk = abs($cRef['red'] - $cO6['red']) <= 15
                && abs($cRef['green'] - $cO6['green']) <= 15
                && abs($cRef['blue'] - $cO6['blue']) <= 15
                && ($rUpO6['headers']['x-resize-source'] ?? '') === '60x40'
                && ($rUpO6['headers']['x-resize-target'] ?? '') === '120x80';
        }
        if ($imRef !== false) imagedestroy($imRef);
        if ($imO6 !== false) imagedestroy($imO6);
    }
    assertTrue($upOk, 'EXIF orientation 6 enlarge=1 upscale (60x40 -> 120x80) matches upright reference');
} finally {
    stopPhpServer($proc, $pipes);
}

// ─── 5. server.php router security tests (dotfile blocking & route allowlist) ─

$serverPhpPath = realpath(__DIR__ . '/../php/server.php');
assertTrue($serverPhpPath !== false, 'server.php exists');

if ($serverPhpPath !== false) {
    $tmpDir = sys_get_temp_dir() . '/resize-php-router-test-' . bin2hex(random_bytes(6));
    mkdir($tmpDir, 0700, true);
    $canaryKey = 'canary-router-secret-2026';
    copy($resizePhpPath, $tmpDir . '/resize.php');
    copy($serverPhpPath, $tmpDir . '/server.php');
    file_put_contents($tmpDir . '/.env', "RESIZE_API_KEY={$canaryKey}\n");
    file_put_contents($tmpDir . '/secret.txt', "should-not-be-served\n");

    $portRouter = pickFreePort();
    [$procRouter, $pipesRouter] = startPhpServer($tmpDir, $portRouter, null, $tmpDir . '/server.php');
    try {
        // 5a. Confirm .env is loaded by resize.php (unauthenticated POST returns 401, not 500)
        $r = httpPost($portRouter, '/resize.php?w=2', $validPng, [
            'Content-Type' => 'application/octet-stream',
        ]);
        assertTrue(
            $r['status'] === 401,
            "server.php loads .env via resize.php (unauthenticated POST /resize.php -> 401, got {$r['status']})"
        );

        // 5b. Confirm /.env, encoded variants, double-slash, and non-allowed files are blocked with 404
        $blockedPaths = [
            '/.env',
            '/%2eenv',
            '/%252eenv',
            '//.env',
            '/.env/',
            '/server.php',
            '/secret.txt',
            '/nonexistent',
        ];
        foreach ($blockedPaths as $blockedPath) {
            $r = httpGet($portRouter, $blockedPath);
            $leaked = str_contains($r['body'], $canaryKey) || str_contains($r['body'], 'RESIZE_API_KEY') || str_contains($r['body'], 'should-not-be-served');
            assertTrue(
                $r['status'] === 404 && !$leaked,
                "server.php blocks GET {$blockedPath} with HTTP 404 and no secret leak (got {$r['status']})"
            );
        }

        // 5c. Confirm authenticated POST /resize.php, /resize, and / all resize normally
        foreach (['/resize.php?w=2', '/resize?w=2', '/?w=2'] as $allowedRoute) {
            $r = httpPost($portRouter, $allowedRoute, $validPng, [
                'Content-Type' => 'application/octet-stream',
                'X-Api-Key' => $canaryKey,
            ]);
            assertTrue(
                $r['status'] === 200 && str_contains($r['contentType'], 'image/webp'),
                "server.php routes authenticated POST {$allowedRoute} to resize.php (got {$r['status']}, {$r['contentType']})"
            );
        }
    } finally {
        stopPhpServer($procRouter, $pipesRouter);
        @unlink($tmpDir . '/.env');
        @unlink($tmpDir . '/secret.txt');
        @unlink($tmpDir . '/resize.php');
        @unlink($tmpDir . '/server.php');
        @rmdir($tmpDir);
    }
}

if ($failures > 0) {
    fwrite(STDERR, "\n{$failures} test(s) FAILED\n");
    exit(1);
}
echo "\nAll resize.php tests PASSED!\n";
