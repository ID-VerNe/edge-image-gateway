<?php
/**
 * image-resize-php
 *
 * PHP GD-based image resize server for Edge Image Gateway.
 * Replaces the Cloudflare Workers WASM resize worker (which exceeds
 * 10ms CPU limit for 24MP images on the free plan).
 *
 * Receives image bytes via POST, resizes with GD's `imagecopyresampled`,
 * and returns WebP output.
 *
 * Two body formats:
 *   1. Raw binary body (Content-Type: application/octet-stream)
 *      Params from query string: w, h, q, fit, enlarge, lossless
 *   2. JSON body: { image: "<base64>", width, height, quality, fit, enlarge, lossless }
 *
 * Query params / JSON fields:
 *   w / width       — target width (px)
 *   h / height      — target height (px)
 *   q / quality     — WebP quality 1-100 (default 80)
 *   fit             — cover | contain | inside | fill (default cover)
 *   enlarge         — 1/true to allow upscaling beyond source dimensions (default false)
 *   lossless        — 1/true for lossless WebP
 *
 * Auth: X-Api-Key header.
 *
 * Returns: 200 image/webp, 401 unauthorized, 413 too large, 415 bad format,
 *          422 bad params, 500 server error.
 */

// ─── Config ──────────────────────────────────────────────────────────────────
define('MAX_INPUT_PIXELS', 24_000_000);  // 24MP (e.g. 4000×6000)
define('MAX_DIM', 8000);                 // Long edge cap
define('UNSHARP_MAX_PX', 8_000_000);     // Unsharp only for ≤8MP target

// Load RESIZE_API_KEY from environment. Fails closed if unset/empty.
$envApiKey = getenv('RESIZE_API_KEY');
if (!is_string($envApiKey) || $envApiKey === '') {
    $envApiKey = $_SERVER['RESIZE_API_KEY'] ?? '';
}
$API_KEY = is_string($envApiKey) ? $envApiKey : '';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function jsonError(string $msg, int $status, array $headers = []): never {
    http_response_code($status);
    header('Content-Type: application/json');
    foreach ($headers as $name => $value) {
        header("{$name}: {$value}");
    }
    echo json_encode(['error' => $msg]);
    exit;
}

function detectFormat(string $bytes): ?string {
    if (strlen($bytes) < 8) return null;
    if (ord($bytes[0]) === 0xFF && ord($bytes[1]) === 0xD8 && ord($bytes[2]) === 0xFF) return 'jpeg';
    $pngSig = "\x89\x50\x4E\x47\x0D\x0A\x1A\x0A";
    if (str_starts_with($bytes, $pngSig)) return 'png';
    return null;
}

function numVal($v): ?float {
    if ($v === null || $v === '' || $v === false) return null;
    if (is_numeric($v)) {
        $f = (float)$v;
        return is_finite($f) ? $f : null;
    }
    return null;
}

function parseBoolParam($v): bool {
    if (is_bool($v)) return $v;
    if (is_int($v) || is_float($v)) return $v === 1 || $v === 1.0;
    if (is_string($v)) {
        $s = strtolower(trim($v));
        return $s === '1' || $s === 'true';
    }
    return false;
}

/**
 * Parse JPEG EXIF Orientation tag (0x0112, values 1–8) from APP1 segments in pure PHP
 * without requiring the PHP `exif` extension. Supports both little-endian ("II") and
 * big-endian ("MM") TIFF headers and returns 1 on missing/malformed EXIF.
 */
function readJpegOrientation(string $bytes): int {
    $len = strlen($bytes);
    if ($len < 4 || ord($bytes[0]) !== 0xFF || ord($bytes[1]) !== 0xD8) {
        return 1;
    }

    $offset = 2;
    while ($offset < $len) {
        if (ord($bytes[$offset]) !== 0xFF) return 1;
        while ($offset < $len && ord($bytes[$offset]) === 0xFF) {
            $offset++;
        }
        if ($offset >= $len) return 1;

        $marker = ord($bytes[$offset++]);
        if ($marker === 0x01 || ($marker >= 0xD0 && $marker <= 0xD8)) {
            continue;
        }
        if ($marker === 0x00 || $marker === 0xD9 || $marker === 0xDA) {
            return 1;
        }

        if ($offset + 2 > $len) return 1;
        $segLen = (ord($bytes[$offset]) << 8) | ord($bytes[$offset + 1]);
        if ($segLen < 2 || $offset + $segLen > $len) return 1;

        if ($marker === 0xE1 && $segLen >= 16) {
            $payloadStart = $offset + 2;
            $payloadEnd = $offset + $segLen;
            if (substr($bytes, $payloadStart, 6) === "Exif\x00\x00") {
                $tiffStart = $payloadStart + 6;
                $endian = substr($bytes, $tiffStart, 2);
                if ($endian === 'II' || $endian === 'MM') {
                    $le = ($endian === 'II');
                    $u16Fmt = $le ? 'v' : 'n';
                    $u32Fmt = $le ? 'V' : 'N';
                    $magic = unpack($u16Fmt, substr($bytes, $tiffStart + 2, 2))[1];
                    if ($magic === 0x002A) {
                        $ifd0Offset = unpack($u32Fmt, substr($bytes, $tiffStart + 4, 4))[1];
                        if ($ifd0Offset >= 8 && $tiffStart + $ifd0Offset + 2 <= $payloadEnd) {
                            $ifd0Pos = $tiffStart + $ifd0Offset;
                            $entryCount = unpack($u16Fmt, substr($bytes, $ifd0Pos, 2))[1];
                            for ($e = 0; $e < $entryCount; $e++) {
                                $entryPos = $ifd0Pos + 2 + ($e * 12);
                                if ($entryPos + 12 > $payloadEnd) break;
                                $tag = unpack($u16Fmt, substr($bytes, $entryPos, 2))[1];
                                if ($tag === 0x0112) {
                                    $type = unpack($u16Fmt, substr($bytes, $entryPos + 2, 2))[1];
                                    $count = unpack($u32Fmt, substr($bytes, $entryPos + 4, 4))[1];
                                    if ($type === 3 && $count === 1) {
                                        $val = unpack($u16Fmt, substr($bytes, $entryPos + 8, 2))[1];
                                        if ($val >= 1 && $val <= 8) {
                                            return $val;
                                        }
                                    }
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }

        $offset += $segLen;
    }

    return 1;
}

/**
 * Apply EXIF Orientation (1–8) to a GD image resource so pixels and dimensions
 * are upright before target calculation, cropping, and WebP encoding.
 */
function applyExifOrientation(GdImage $src, int $orientation): GdImage {
    switch ($orientation) {
        case 2:
            imageflip($src, IMG_FLIP_HORIZONTAL);
            return $src;
        case 3:
            imageflip($src, IMG_FLIP_BOTH);
            return $src;
        case 4:
            imageflip($src, IMG_FLIP_VERTICAL);
            return $src;
        case 5:
            imageflip($src, IMG_FLIP_HORIZONTAL);
            $rotated = imagerotate($src, 90, 0);
            if ($rotated !== false) {
                imagedestroy($src);
                return $rotated;
            }
            return $src;
        case 6:
            $rotated = imagerotate($src, 270, 0);
            if ($rotated !== false) {
                imagedestroy($src);
                return $rotated;
            }
            return $src;
        case 7:
            imageflip($src, IMG_FLIP_HORIZONTAL);
            $rotated = imagerotate($src, 270, 0);
            if ($rotated !== false) {
                imagedestroy($src);
                return $rotated;
            }
            return $src;
        case 8:
            $rotated = imagerotate($src, 90, 0);
            if ($rotated !== false) {
                imagedestroy($src);
                return $rotated;
            }
            return $src;
        default:
            return $src;
    }
}

// ─── Auth ────────────────────────────────────────────────────────────────────

if ($API_KEY === '') {
    jsonError('RESIZE_API_KEY is not configured', 500);
}

$providedKey = $_SERVER['HTTP_X_API_KEY'] ?? '';
if (!is_string($providedKey) || $providedKey === '' || !hash_equals($API_KEY, $providedKey)) {
    jsonError('unauthorized', 401);
}

// ─── POST size check & single input read ─────────────────────────────────────
// PHP's built-in server may silently truncate the body if post_max_size is too
// small. Read php://input exactly once and compare against Content-Length.
$contentLength = (int)($_SERVER['CONTENT_LENGTH'] ?? 0);
$rawInput = file_get_contents('php://input');
if ($rawInput === false) {
    $rawInput = '';
}
$receivedLen = strlen($rawInput);
if ($contentLength > 0 && $receivedLen < $contentLength) {
    unset($rawInput);
    jsonError(
        "request body truncated: received {$receivedLen} of {$contentLength} bytes"
        . " (try increasing post_max_size/upload_max_filesize in php.ini)",
        413
    );
}

// ─── Parse request ───────────────────────────────────────────────────────────

$contentType = strtolower($_SERVER['CONTENT_TYPE'] ?? '');

if (str_contains($contentType, 'application/json')) {
    $body = json_decode($rawInput, true);
    unset($rawInput);
    if (!$body || !isset($body['image']) || !is_string($body['image'])) {
        jsonError('json body must contain "image" field', 400);
    }
    $imageBytes = base64_decode($body['image'], true);
    if ($imageBytes === false) {
        jsonError('image field must be valid base64', 400);
    }
    $width   = numVal($body['width'] ?? null);
    $height  = numVal($body['height'] ?? null);
    $rawQuality = numVal($body['quality'] ?? null);
    $fit     = $body['fit'] ?? 'cover';
    $enlarge = parseBoolParam($body['enlarge'] ?? false);
    $lossless = parseBoolParam($body['lossless'] ?? false);
    unset($body);
} else {
    // Raw binary body
    if ($receivedLen === 0) {
        unset($rawInput);
        jsonError('empty request body', 400);
    }
    $imageBytes = $rawInput;
    unset($rawInput);
    $width   = numVal($_GET['w'] ?? $_GET['width'] ?? null);
    $height  = numVal($_GET['h'] ?? $_GET['height'] ?? null);
    $rawQuality = numVal($_GET['q'] ?? $_GET['quality'] ?? null);
    $fit     = $_GET['fit'] ?? 'cover';
    $enlarge = parseBoolParam($_GET['enlarge'] ?? '');
    $lossless = parseBoolParam($_GET['lossless'] ?? '');
}

$hasQualityParam = ($rawQuality !== null);
$quality = $rawQuality ?? 80;
$quality = max(1, min(100, (int)round($quality)));

// ─── Detect format ───────────────────────────────────────────────────────────

$fmt = detectFormat($imageBytes);
if (!$fmt) {
    jsonError('unsupported input format', 415);
}

// ─── Header preflight (before GD bitmap allocation) ──────────────────────────

$imgInfo = @getimagesizefromstring($imageBytes);
if ($imgInfo !== false) {
    $preflightW = (int)($imgInfo[0] ?? 0);
    $preflightH = (int)($imgInfo[1] ?? 0);
    if ($preflightW > MAX_DIM || $preflightH > MAX_DIM || ($preflightW * $preflightH) > MAX_INPUT_PIXELS) {
        jsonError("input image too large: {$preflightW}x{$preflightH}", 413, ['X-Resize-Error' => 'input-too-large']);
    }
}

// ─── Decode ──────────────────────────────────────────────────────────────────

$src = null;
$srcW = 0;
$srcH = 0;
$hasAlpha = false;

if ($fmt === 'jpeg') {
    $orientation = readJpegOrientation($imageBytes);
    $src = @imagecreatefromstring($imageBytes);
    if (!$src) jsonError('jpeg decode failed', 422);
    if ($orientation > 1) {
        $src = applyExifOrientation($src, $orientation);
    }
} elseif ($fmt === 'png') {
    $src = @imagecreatefromstring($imageBytes);
    if (!$src) jsonError('png decode failed', 422);
    // Preserve alpha for PNG
    $hasAlpha = true;
    imagepalettetotruecolor($src);
    imagealphablending($src, true);
    imagesavealpha($src, true);
}
unset($imageBytes);

$srcW = imagesx($src);
$srcH = imagesy($src);

// Check input bounds
if ($srcW > MAX_DIM || $srcH > MAX_DIM || ($srcW * $srcH) > MAX_INPUT_PIXELS) {
    imagedestroy($src);
    jsonError("input image too large: {$srcW}x{$srcH}", 413, ['X-Resize-Error' => 'input-too-large']);
}

// ─── Compute target & centered source crop ───────────────────────────────────

$allowQualityOnly = $hasQualityParam || $lossless;
$hasW = ($width !== null);
$hasH = ($height !== null);

$srcX = 0;
$srcY = 0;
$cropW = $srcW;
$cropH = $srcH;

if (!$hasW && !$hasH) {
    if ($allowQualityOnly) {
        $tW = $srcW;
        $tH = $srcH;
    } else {
        imagedestroy($src);
        jsonError('width or height required', 422);
    }
} else {
    if (($hasW && $width <= 0) || ($hasH && $height <= 0)) {
        imagedestroy($src);
        jsonError('target dimensions must be >= 1', 422);
    }

    if (!in_array($fit, ['cover', 'contain', 'inside', 'fill'], true)) {
        imagedestroy($src);
        jsonError("unsupported fit: {$fit}", 422);
    }

    $aspect = $srcW / $srcH;

    if (!$hasW || !$hasH) {
        // Single-dimension request: aspect-preserving scaling without cropping.
        if ($hasW) {
            $scale = $width / $srcW;
            if (!$enlarge && $scale >= 1.0) {
                $tW = $srcW;
                $tH = $srcH;
            } else {
                $tW = max(1, (int)round($width));
                $tH = max(1, (int)round($tW / $aspect));
            }
        } else {
            $scale = $height / $srcH;
            if (!$enlarge && $scale >= 1.0) {
                $tW = $srcW;
                $tH = $srcH;
            } else {
                $tH = max(1, (int)round($height));
                $tW = max(1, (int)round($tH * $aspect));
            }
        }
    } else {
        switch ($fit) {
            case 'cover':
                if (!$enlarge && ($width > $srcW || $height > $srcH)) {
                    $boxScale = min($srcW / $width, $srcH / $height);
                    $tW = min($srcW, max(1, (int)round($width * $boxScale)));
                    $tH = min($srcH, max(1, (int)round($height * $boxScale)));
                } else {
                    $tW = max(1, (int)round($width));
                    $tH = max(1, (int)round($height));
                }

                $targetAspect = $tW / $tH;
                if ($aspect > $targetAspect) {
                    $cropH = $srcH;
                    $cropW = max(1, min($srcW, (int)round($srcH * $targetAspect)));
                    $srcX = intdiv($srcW - $cropW, 2);
                    $srcY = 0;
                } elseif ($aspect < $targetAspect) {
                    $cropW = $srcW;
                    $cropH = max(1, min($srcH, (int)round($srcW / $targetAspect)));
                    $srcX = 0;
                    $srcY = intdiv($srcH - $cropH, 2);
                }
                break;
            case 'contain':
            case 'inside':
                $scale = min($width / $srcW, $height / $srcH);
                if (!$enlarge && $scale >= 1.0) {
                    $tW = $srcW;
                    $tH = $srcH;
                } else {
                    $tW = max(1, (int)round($srcW * $scale));
                    $tH = max(1, (int)round($srcH * $scale));
                }
                break;
            case 'fill':
                $tW = max(1, (int)round($width));
                $tH = max(1, (int)round($height));
                if (!$enlarge) {
                    $tW = min($srcW, $tW);
                    $tH = min($srcH, $tH);
                }
                break;
        }
    }
}

if ($tW < 1 || $tH < 1) {
    imagedestroy($src);
    jsonError('target dimensions must be >= 1', 422);
}

if ($tW > MAX_DIM || $tH > MAX_DIM) {
    imagedestroy($src);
    jsonError("target exceeds " . MAX_DIM . "px", 422);
}

// ─── Resize ──────────────────────────────────────────────────────────────────

$targetPx = $tW * $tH;
$isFullFrame = ($srcX === 0 && $srcY === 0 && $cropW === $srcW && $cropH === $srcH);

// If no crop or resize needed, output directly
if ($isFullFrame && $tW === $srcW && $tH === $srcH) {
    $dst = $src;
} else {
    $dst = imagecreatetruecolor($tW, $tH);
    if (!$dst) {
        imagedestroy($src);
        jsonError('failed to create destination image', 500);
    }
    if ($hasAlpha) {
        imagealphablending($dst, false);
        imagesavealpha($dst, true);
    } else {
        // Fill with white background (JPEG input, no transparency)
        $bg = imagecolorallocate($dst, 255, 255, 255);
        imagefill($dst, 0, 0, $bg);
    }
    imagecopyresampled($dst, $src, 0, 0, $srcX, $srcY, $tW, $tH, $cropW, $cropH);

    // ─── Unsharp mask (only for ≤8MP target) ────────────────────────────────
    // GD doesn't have a built-in unsharp mask, so we skip this for now.
    // A simple unsharp mask can be implemented with imageconvolution() if needed.
    imagedestroy($src);
}

// ─── Encode WebP ─────────────────────────────────────────────────────────────

if ($lossless) {
    $webpQuality = -1;  // GD: -1 means lossless
} else {
    $webpQuality = $quality;
}

ob_start();
$encoded = imagewebp($dst, null, $webpQuality);
$webpBytes = ob_get_clean();
imagedestroy($dst);

if (!$encoded || $webpBytes === false) {
    jsonError('webp encode failed', 500);
}

header('Content-Type: image/webp');
header('Cache-Control: no-store');
header('X-Resize-Source: ' . $srcW . 'x' . $srcH);
header('X-Resize-Target: ' . $tW . 'x' . $tH);
echo $webpBytes;