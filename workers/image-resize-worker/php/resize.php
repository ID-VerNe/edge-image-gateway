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
 *      Params from query string: w, h, q, fit, lossless
 *   2. JSON body: { image: "<base64>", width, height, quality, fit, lossless }
 *
 * Query params / JSON fields:
 *   w / width       — target width (px)
 *   h / height      — target height (px)
 *   q / quality     — WebP quality 1-100 (default 80)
 *   fit             — cover | contain | inside | fill (default cover)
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

function jsonError(string $msg, int $status): never {
    http_response_code($status);
    header('Content-Type: application/json');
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
    if (is_numeric($v)) return (float)$v;
    return null;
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
    $quality = numVal($body['quality'] ?? null);
    $fit     = $body['fit'] ?? 'cover';
    $lossless = !empty($body['lossless']);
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
    $quality = numVal($_GET['q'] ?? $_GET['quality'] ?? null);
    $fit     = $_GET['fit'] ?? 'cover';
    $lossless = ($_GET['lossless'] ?? '') === '1' || ($_GET['lossless'] ?? '') === 'true';
}

$quality = $quality ?? 80;
$quality = max(1, min(100, (int)$quality));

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
        jsonError("input image too large: {$preflightW}x{$preflightH}", 413);
    }
}

// ─── Decode ──────────────────────────────────────────────────────────────────

$src = null;
$srcW = 0;
$srcH = 0;
$hasAlpha = false;

if ($fmt === 'jpeg') {
    $src = @imagecreatefromstring($imageBytes);
    if (!$src) jsonError('jpeg decode failed', 422);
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
    jsonError("input image too large: {$srcW}x{$srcH}", 413);
}

// ─── Compute target ──────────────────────────────────────────────────────────

if (!$width && !$height) {
    imagedestroy($src);
    jsonError('width or height required', 422);
}

$aspect = $srcW / $srcH;

switch ($fit) {
    case 'cover':
        if ($width && $height) {
            $scale = max($width / $srcW, $height / $srcH);
            $tW = (int)round($srcW * $scale);
            $tH = (int)round($srcH * $scale);
        } elseif ($width) {
            $tW = (int)$width;
            $tH = (int)round($tW / $aspect);
        } else {
            $tH = (int)$height;
            $tW = (int)round($tH * $aspect);
        }
        break;
    case 'contain':
    case 'inside':
        if ($width && $height) {
            $scale = min($width / $srcW, $height / $srcH);
            $tW = (int)round($srcW * $scale);
            $tH = (int)round($srcH * $scale);
        } elseif ($width) {
            $tW = (int)$width;
            $tH = (int)round($tW / $aspect);
        } else {
            $tH = (int)$height;
            $tW = (int)round($tH * $aspect);
        }
        break;
    case 'fill':
        $tW = $width ? (int)$width : (int)round(($height ?: 1) * $aspect);
        $tH = $height ? (int)$height : (int)round($tW / $aspect);
        break;
    default:
        imagedestroy($src);
        jsonError("unsupported fit: {$fit}", 422);
}

$tW = max(1, $tW);
$tH = max(1, $tH);

if ($tW > MAX_DIM || $tH > MAX_DIM) {
    imagedestroy($src);
    jsonError("target exceeds " . MAX_DIM . "px", 422);
}

// ─── Resize ──────────────────────────────────────────────────────────────────

$targetPx = $tW * $tH;

// If no resize needed, output directly
if ($tW === $srcW && $tH === $srcH) {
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
    imagecopyresampled($dst, $src, 0, 0, 0, 0, $tW, $tH, $srcW, $srcH);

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