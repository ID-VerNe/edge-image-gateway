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
 *      Params from query string: w, h, q, fit, g/gravity, dpr, enlarge, lossless
 *   2. JSON body: { image: "<base64>", width, height, quality, fit, g, gravity, dpr, enlarge, lossless }
 *
 * Query params / JSON fields:
 *   w / width       — target width (px)
 *   h / height      — target height (px)
 *   q / quality     — WebP quality 1-100 (default 80)
 *   fit             — cover | contain | inside | fill (default cover)
 *   g / gravity     — ce | no | so | ea | we | noea | nowe | soea | sowe (default ce)
 *   dpr             — device pixel ratio multiplier (> 0, default 1)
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
define('MAX_ICC_PROFILE_BYTES', 1_048_576); // 1MB ICC profile safety cap

// Load RESIZE_API_KEY from environment. Fails closed if unset/empty.
$envApiKey = getenv('RESIZE_API_KEY');
if (!is_string($envApiKey) || $envApiKey === '') {
    $envApiKey = $_SERVER['RESIZE_API_KEY'] ?? '';
}
// Optional fallback for hosts without env-var support: read RESIZE_API_KEY
// from a .env file next to this script (e.g. /resize/.env). Plain PHP does not
// load .env automatically, so this is the only way it takes effect here.
// Only KEY=VALUE lines are parsed; quotes and '#' comments are supported.
// Keep .env out of public reach (deny dotfiles, or place it outside web root).
if (!is_string($envApiKey) || $envApiKey === '') {
    $envFile = __DIR__ . '/.env';
    if (is_file($envFile) && is_readable($envFile)) {
        $envLines = @file($envFile, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) ?: [];
        foreach ($envLines as $envLine) {
            $envLine = trim($envLine);
            if ($envLine === '' || str_starts_with($envLine, '#')) continue;
            if (str_starts_with($envLine, 'export ')) $envLine = trim(substr($envLine, 7));
            $eq = strpos($envLine, '=');
            if ($eq === false) continue;
            if (trim(substr($envLine, 0, $eq)) !== 'RESIZE_API_KEY') continue;
            $envValue = trim(substr($envLine, $eq + 1));
            if (strlen($envValue) >= 2 && (($envValue[0] === '"' && str_ends_with($envValue, '"')) || ($envValue[0] === "'" && str_ends_with($envValue, "'")))) {
                $envValue = substr($envValue, 1, -1);
            }
            if ($envValue !== '') $envApiKey = $envValue;
            break;
        }
    }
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

function parseGravityParam($v): ?string {
    if ($v === null || $v === '') return null;
    if (!is_string($v)) return '__invalid__';
    return strtolower(trim($v));
}

function parseStrictDpr($v): ?float {
    if ($v === null || $v === '') return null;
    if (is_bool($v) || !is_numeric($v)) return -1.0;
    $f = (float)$v;
    return is_finite($f) ? $f : -1.0;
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

/**
 * Map a crop rectangle defined in upright (post-EXIF-orientation) coordinates
 * back to raw sensor coordinates (`$rawW x $rawH`) for EXIF orientations 1–8.
 *
 * @return array{0:int,1:int,2:int,3:int} [$rawX, $rawY, $rawCropW, $rawCropH]
 */
function mapUprightCropToRaw(
    int $x,
    int $y,
    int $w,
    int $h,
    int $rawW,
    int $rawH,
    int $orientation
): array {
    switch ($orientation) {
        case 2:
            return [$rawW - $x - $w, $y, $w, $h];
        case 3:
            return [$rawW - $x - $w, $rawH - $y - $h, $w, $h];
        case 4:
            return [$x, $rawH - $y - $h, $w, $h];
        case 5:
            return [$y, $x, $h, $w];
        case 6:
            return [$y, $rawH - $x - $w, $h, $w];
        case 7:
            return [$rawW - $y - $h, $rawH - $x - $w, $h, $w];
        case 8:
            return [$rawW - $y - $h, $x, $h, $w];
        default:
            return [$x, $y, $w, $h];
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
    $rawGravity = (($body['g'] ?? null) !== null && $body['g'] !== '') ? $body['g'] : ($body['gravity'] ?? null);
    $gravity = parseGravityParam($rawGravity) ?? 'ce';
    $dpr     = parseStrictDpr($body['dpr'] ?? null);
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
    $rawGravity = (($_GET['g'] ?? '') !== '') ? $_GET['g'] : ($_GET['gravity'] ?? null);
    $gravity = parseGravityParam($rawGravity) ?? 'ce';
    $dpr     = parseStrictDpr($_GET['dpr'] ?? null);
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
$rawW = 0;
$rawH = 0;
$srcW = 0;
$srcH = 0;
$orientation = 1;
$hasAlpha = false;

if ($fmt === 'jpeg') {
    $orientation = readJpegOrientation($imageBytes);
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
$iccProfile = null;
if ($fmt === 'jpeg') {
    $iccProfile = extractJpegIccProfile($imageBytes);
} elseif ($fmt === 'png') {
    $iccProfile = extractPngIccProfile($imageBytes);
}
unset($imageBytes);

$rawW = imagesx($src);
$rawH = imagesy($src);

// Check input bounds on raw decoded dimensions
if ($rawW > MAX_DIM || $rawH > MAX_DIM || ($rawW * $rawH) > MAX_INPUT_PIXELS) {
    imagedestroy($src);
    jsonError("input image too large: {$rawW}x{$rawH}", 413, ['X-Resize-Error' => 'input-too-large']);
}

// Compute upright source dimensions for target/gravity calculation and response headers
$needsExifOrient = ($fmt === 'jpeg' && $orientation > 1);
$swappedOrientation = ($needsExifOrient && $orientation >= 5 && $orientation <= 8);
$srcW = $swappedOrientation ? $rawH : $rawW;
$srcH = $swappedOrientation ? $rawW : $rawH;

// ─── Compute target & gravity-anchored source crop ───────────────────────────

$allowedGravities = ['ce', 'no', 'so', 'ea', 'we', 'noea', 'nowe', 'soea', 'sowe'];
if (!in_array($gravity, $allowedGravities, true)) {
    imagedestroy($src);
    jsonError("unsupported gravity: {$gravity}", 422);
}

if ($dpr !== null && (!is_finite($dpr) || $dpr <= 0.0)) {
    imagedestroy($src);
    jsonError('dpr must be > 0', 422);
}
$effectiveDpr = $dpr ?? 1.0;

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

    $scaledW = $hasW ? ($width * $effectiveDpr) : null;
    $scaledH = $hasH ? ($height * $effectiveDpr) : null;
    $aspect = $srcW / $srcH;

    if (!$hasW || !$hasH) {
        // Single-dimension request: aspect-preserving scaling without cropping.
        if ($hasW) {
            $scale = $scaledW / $srcW;
            if (!$enlarge && $scale >= 1.0) {
                $tW = $srcW;
                $tH = $srcH;
            } else {
                $tW = max(1, (int)round($scaledW));
                $tH = max(1, (int)round($tW / $aspect));
            }
        } else {
            $scale = $scaledH / $srcH;
            if (!$enlarge && $scale >= 1.0) {
                $tW = $srcW;
                $tH = $srcH;
            } else {
                $tH = max(1, (int)round($scaledH));
                $tW = max(1, (int)round($tH * $aspect));
            }
        }
    } else {
        switch ($fit) {
            case 'cover':
                if (!$enlarge && ($scaledW > $srcW || $scaledH > $srcH)) {
                    $boxScale = min($srcW / $scaledW, $srcH / $scaledH);
                    $tW = min($srcW, max(1, (int)round($scaledW * $boxScale)));
                    $tH = min($srcH, max(1, (int)round($scaledH * $boxScale)));
                } else {
                    $tW = max(1, (int)round($scaledW));
                    $tH = max(1, (int)round($scaledH));
                }

                $targetAspect = $tW / $tH;
                if ($aspect > $targetAspect) {
                    $cropH = $srcH;
                    $cropW = max(1, min($srcW, (int)round($srcH * $targetAspect)));
                    $maxX = $srcW - $cropW;
                    if (in_array($gravity, ['we', 'nowe', 'sowe'], true)) {
                        $srcX = 0;
                    } elseif (in_array($gravity, ['ea', 'noea', 'soea'], true)) {
                        $srcX = $maxX;
                    } else {
                        $srcX = intdiv($maxX, 2);
                    }
                    $srcY = 0;
                } elseif ($aspect < $targetAspect) {
                    $cropW = $srcW;
                    $cropH = max(1, min($srcH, (int)round($srcW / $targetAspect)));
                    $srcX = 0;
                    $maxY = $srcH - $cropH;
                    if (in_array($gravity, ['no', 'noea', 'nowe'], true)) {
                        $srcY = 0;
                    } elseif (in_array($gravity, ['so', 'soea', 'sowe'], true)) {
                        $srcY = $maxY;
                    } else {
                        $srcY = intdiv($maxY, 2);
                    }
                }
                break;
            case 'contain':
            case 'inside':
                $scale = min($scaledW / $srcW, $scaledH / $srcH);
                if (!$enlarge && $scale >= 1.0) {
                    $tW = $srcW;
                    $tH = $srcH;
                } else {
                    $tW = max(1, (int)round($srcW * $scale));
                    $tH = max(1, (int)round($srcH * $scale));
                }
                break;
            case 'fill':
                $tW = max(1, (int)round($scaledW));
                $tH = max(1, (int)round($scaledH));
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
$rawPx = $rawW * $rawH;
// Defer EXIF orientation until after crop/downscale and freeing $src when
// targetPx <= rawPx; for enlarge=1 upscales (targetPx > rawPx), orient the
// smaller source buffer before scaling.
$deferExifOrient = ($needsExifOrient && $targetPx <= $rawPx);

if ($needsExifOrient && !$deferExifOrient) {
    $src = applyExifOrientation($src, $orientation);
}

if ($deferExifOrient) {
    [$rawCropX, $rawCropY, $rawCropW, $rawCropH] = mapUprightCropToRaw(
        $srcX,
        $srcY,
        $cropW,
        $cropH,
        $rawW,
        $rawH,
        $orientation
    );
    $rawTW = $swappedOrientation ? $tH : $tW;
    $rawTH = $swappedOrientation ? $tW : $tH;
    $isRawFullFrame = ($rawCropX === 0 && $rawCropY === 0 && $rawCropW === $rawW && $rawCropH === $rawH);

    if ($isRawFullFrame && $rawTW === $rawW && $rawTH === $rawH) {
        // Full-frame quality-only path: orient $src directly without an extra resample.
        $dst = applyExifOrientation($src, $orientation);
    } else {
        $dst = imagecreatetruecolor($rawTW, $rawTH);
        if (!$dst) {
            imagedestroy($src);
            jsonError('failed to create destination image', 500);
        }
        $bg = imagecolorallocate($dst, 255, 255, 255);
        imagefill($dst, 0, 0, $bg);
        imagecopyresampled($dst, $src, 0, 0, $rawCropX, $rawCropY, $rawTW, $rawTH, $rawCropW, $rawCropH);
        // Destroy full-resolution $src before orienting $dst so two full bitmaps never coexist.
        imagedestroy($src);
        $dst = applyExifOrientation($dst, $orientation);
    }
} else {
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

// ─── ICC Profile Extraction & WebP VP8X+ICCP Muxing ─────────────────────────

function extractJpegIccProfile(string $raw): ?string {
    $len = strlen($raw);
    if ($len < 4 || ord($raw[0]) !== 0xFF || ord($raw[1]) !== 0xD8) {
        return null;
    }

    $chunks = [];
    $expectedTotal = null;
    $totalSize = 0;
    $i = 2;

    while ($i < $len) {
        if (ord($raw[$i]) !== 0xFF) break;
        while ($i < $len && ord($raw[$i]) === 0xFF) $i++;
        if ($i >= $len) break;

        $marker = ord($raw[$i++]);
        if ($marker === 0x01 || ($marker >= 0xD0 && $marker <= 0xD8)) continue;
        if ($marker === 0x00 || $marker === 0xD9 || $marker === 0xDA) break;

        if ($i + 2 > $len) break;
        $segLen = (ord($raw[$i]) << 8) | ord($raw[$i + 1]);
        if ($segLen < 2 || $i + $segLen > $len) break;

        $payloadStart = $i + 2;
        $payloadLen = $segLen - 2;

        if ($marker === 0xE2 && $payloadLen > 14 && substr($raw, $payloadStart, 12) === "ICC_PROFILE\0") {
            $seqNum = ord($raw[$payloadStart + 12]);
            $totalChunks = ord($raw[$payloadStart + 13]);
            if ($seqNum < 1 || $totalChunks < 1 || $seqNum > $totalChunks) {
                return null;
            }
            if ($expectedTotal === null) {
                $expectedTotal = $totalChunks;
            } elseif ($expectedTotal !== $totalChunks) {
                return null;
            }
            if (isset($chunks[$seqNum])) {
                return null;
            }
            $chunkData = substr($raw, $payloadStart + 14, $payloadLen - 14);
            $totalSize += strlen($chunkData);
            if ($totalSize > MAX_ICC_PROFILE_BYTES) {
                return null;
            }
            $chunks[$seqNum] = $chunkData;
        }

        $i += $segLen;
    }

    if ($expectedTotal === null || count($chunks) !== $expectedTotal || $totalSize === 0) {
        return null;
    }

    $out = '';
    for ($seq = 1; $seq <= $expectedTotal; $seq++) {
        if (!isset($chunks[$seq])) return null;
        $out .= $chunks[$seq];
    }
    return $out;
}

function extractPngIccProfile(string $raw): ?string {
    $len = strlen($raw);
    if ($len < 8 || substr($raw, 0, 8) !== "\x89PNG\r\n\x1a\n") {
        return null;
    }

    $i = 8;
    while ($i + 12 <= $len) {
        $unpacked = unpack('Nlen', substr($raw, $i, 4));
        if (!$unpacked) break;
        $chunkLen = $unpacked['len'];
        if ($chunkLen > 0x7FFFFFFF || $chunkLen > $len - $i - 12) break;

        $type = substr($raw, $i + 4, 4);
        if ($type === 'iCCP') {
            $payload = substr($raw, $i + 8, $chunkLen);
            $nulPos = strpos($payload, "\0");
            if ($nulPos === false || $nulPos < 1 || $nulPos > 79 || $nulPos + 2 >= $chunkLen) {
                return null;
            }
            if (ord($payload[$nulPos + 1]) !== 0) {
                return null;
            }
            $compressed = substr($payload, $nulPos + 2);
            if ($compressed === '' || !function_exists('gzuncompress')) {
                return null;
            }
            $inflated = @gzuncompress($compressed, MAX_ICC_PROFILE_BYTES);
            if ($inflated === false || $inflated === '') {
                return null;
            }
            return $inflated;
        }

        if ($type === 'IEND' || $type === 'IDAT') break;
        $i += $chunkLen + 12;
    }
    return null;
}

function muxWebpIccProfile(string $webpBytes, string $iccProfile, int $width, int $height): string {
    $iccLen = strlen($iccProfile);
    if ($iccLen === 0 || $iccLen > MAX_ICC_PROFILE_BYTES || $width < 1 || $height < 1 || $width > 0x1000000 || $height > 0x1000000) {
        return $webpBytes;
    }
    $len = strlen($webpBytes);
    if ($len < 12 || substr($webpBytes, 0, 4) !== 'RIFF' || substr($webpBytes, 8, 4) !== 'WEBP') {
        return $webpBytes;
    }

    $preserved = '';
    $vp8xFlags = 0;
    $hasAlpha = false;
    $pos = 12;

    while ($pos + 8 <= $len) {
        $fourcc = substr($webpBytes, $pos, 4);
        $sizeArr = unpack('Vsize', substr($webpBytes, $pos + 4, 4));
        if (!$sizeArr) return $webpBytes;
        $chunkSize = $sizeArr['size'];
        $paddedEnd = $pos + 8 + $chunkSize + ($chunkSize & 1);
        if ($paddedEnd > $len) return $webpBytes;

        if ($fourcc === 'VP8X') {
            if ($chunkSize >= 10) {
                $vp8xFlags = ord($webpBytes[$pos + 8]);
            }
        } elseif ($fourcc === 'ICCP') {
            // Skip existing ICCP chunk
        } else {
            if ($fourcc === 'ALPH') {
                $hasAlpha = true;
            } elseif ($fourcc === 'VP8L' && $chunkSize >= 5 && ord($webpBytes[$pos + 8]) === 0x2F) {
                if ((ord($webpBytes[$pos + 8 + 4]) & 0x10) !== 0) {
                    $hasAlpha = true;
                }
            }
            $preserved .= substr($webpBytes, $pos, $paddedEnd - $pos);
        }

        $pos = $paddedEnd;
    }

    if ($preserved === '') {
        return $webpBytes;
    }

    $flags = $vp8xFlags | 0x20 | ($hasAlpha ? 0x10 : 0);
    $wMinus1 = $width - 1;
    $hMinus1 = $height - 1;
    $vp8xPayload = chr($flags)
        . "\x00\x00\x00"
        . chr($wMinus1 & 0xFF) . chr(($wMinus1 >> 8) & 0xFF) . chr(($wMinus1 >> 16) & 0xFF)
        . chr($hMinus1 & 0xFF) . chr(($hMinus1 >> 8) & 0xFF) . chr(($hMinus1 >> 16) & 0xFF);
    $vp8xChunk = 'VP8X' . pack('V', 10) . $vp8xPayload;

    $iccpChunk = 'ICCP' . pack('V', $iccLen) . $iccProfile . (($iccLen & 1) ? "\x00" : '');
    $body = 'WEBP' . $vp8xChunk . $iccpChunk . $preserved;
    return 'RIFF' . pack('V', strlen($body)) . $body;
}

if ($iccProfile !== null && $iccProfile !== '') {
    $webpBytes = muxWebpIccProfile($webpBytes, $iccProfile, $tW, $tH);
}

header('Content-Type: image/webp');
header('Cache-Control: no-store');
header('X-Resize-Source: ' . $srcW . 'x' . $srcH);
header('X-Resize-Target: ' . $tW . 'x' . $tH);
echo $webpBytes;