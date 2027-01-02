<?php
// Router script for PHP built-in server
// Set these BEFORE the request is handled
ini_set('post_max_size', '32M');
ini_set('upload_max_filesize', '32M');
ini_set('memory_limit', '512M');

$rejectNotFound = static function (): bool {
    http_response_code(404);
    header('Content-Type: application/json');
    echo json_encode(['error' => 'Not Found']);
    return true;
};

$requestUri = $_SERVER['REQUEST_URI'] ?? '/';
$rawPath = parse_url($requestUri, PHP_URL_PATH);
if (!is_string($rawPath) || $rawPath === '') {
    return $rejectNotFound();
}

// Decode percent-encoded characters (repeatedly to catch double-encoded dot segments like /%252eenv)
$decodedPath = $rawPath;
for ($i = 0; $i < 3; $i++) {
    $nextPath = rawurldecode($decodedPath);
    if ($nextPath === $decodedPath) {
        break;
    }
    $decodedPath = $nextPath;
}

// Normalize backslashes and collapse repeated slashes
$normalizedPath = str_replace('\\', '/', $decodedPath);
$normalizedPath = preg_replace('#/+#', '/', $normalizedPath) ?? $normalizedPath;

// Reject null bytes and any dot-prefixed segment (e.g. /.env, /%2eenv, //.env, /..)
$segments = explode('/', trim($normalizedPath, '/'));
foreach ($segments as $segment) {
    if ($segment !== '' && ($segment[0] === '.' || str_contains($segment, "\0"))) {
        return $rejectNotFound();
    }
}

// Strip trailing slash except for root '/'
$routePath = $normalizedPath === '/' ? '/' : rtrim($normalizedPath, '/');

// Dispatch only explicit resize routes; never return false (which falls back to static file serving)
$allowedRoutes = ['/', '/resize', '/resize.php'];
if (!in_array($routePath, $allowedRoutes, true)) {
    return $rejectNotFound();
}

require __DIR__ . '/resize.php';
return true;
