import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import resizeProxyApp, {
  resetCookieCacheForTests,
  type Env,
} from '../../workers/resize-proxy/src/index';

const WEBP_BYTES = new Uint8Array([
  0x52,
  0x49,
  0x46,
  0x46, // RIFF
  0x10,
  0x00,
  0x00,
  0x00,
  0x57,
  0x45,
  0x42,
  0x50, // WEBP
  0x56,
  0x50,
  0x38,
  0x20,
]);

const CHALLENGE_HTML =
  '<html><body><script src="/aes.js"></script><script>c=toNumbers("0123456789abcdef0123456789abcdef");</script></body></html>';

const BASE_ENV: Env = {
  RESIZE_API_KEY: 'test-proxy-key',
  RESIZE_PHP_BACKEND: 'https://php.example.com/',
  COOKIE_BRIDGE_URL: 'https://bridge.example.com/cookie',
  COOKIE_BRIDGE_KEY: 'bridge-secret',
};

function makeResizeRequest(
  query = 'w=300&q=70',
  apiKey: string | null = BASE_ENV.RESIZE_API_KEY!,
): Request {
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
  };
  if (apiKey !== null) {
    headers['X-Api-Key'] = apiKey;
  }
  return new Request(`http://localhost/resize?${query}`, {
    method: 'POST',
    headers,
    body: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
  });
}

function getHeader(init: RequestInit | undefined, name: string): string | null {
  if (!init?.headers) return null;
  if (init.headers instanceof Headers) return init.headers.get(name);
  if (Array.isArray(init.headers)) {
    const entry = init.headers.find(([k]) => k.toLowerCase() === name.toLowerCase());
    return entry ? entry[1] : null;
  }
  const record = init.headers as Record<string, string>;
  const key = Object.keys(record).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? record[key] : null;
}

function extractUrl(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
}

describe('resize-proxy query forwarding, header preservation, and retry contract', () => {
  beforeEach(() => {
    resetCookieCacheForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetCookieCacheForTests();
  });

  it('forwards enlarge=1 to resize.php on both initial and challenge-cookie retry requests', async () => {
    let bridgeCalls = 0;
    const phpUrls: URL[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = extractUrl(input);

      if (url === BASE_ENV.COOKIE_BRIDGE_URL) {
        bridgeCalls += 1;
        return new Response(
          JSON.stringify({
            cookie: `cookie-${bridgeCalls}`,
            expires: Date.now() + 3600_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/resize/resize.php')) {
        phpUrls.push(new URL(url));
        if (phpUrls.length === 1) {
          return new Response(CHALLENGE_HTML, {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        return new Response(WEBP_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await resizeProxyApp.request(
      makeResizeRequest('w=800&h=600&q=85&fit=contain&enlarge=1'),
      undefined,
      BASE_ENV,
    );

    expect(res.status).toBe(200);
    expect(phpUrls).toHaveLength(2);
    for (const phpUrl of phpUrls) {
      expect(phpUrl.searchParams.get('w')).toBe('800');
      expect(phpUrl.searchParams.get('h')).toBe('600');
      expect(phpUrl.searchParams.get('q')).toBe('85');
      expect(phpUrl.searchParams.get('fit')).toBe('contain');
      expect(phpUrl.searchParams.get('enlarge')).toBe('1');
      expect(phpUrl.searchParams.get('lossless')).toBe('0');
    }
  });

  it('omits enlarge from resize.php query params when not provided or empty', async () => {
    const phpUrls: URL[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = extractUrl(input);

      if (url === BASE_ENV.COOKIE_BRIDGE_URL) {
        return new Response(
          JSON.stringify({ cookie: 'valid-cookie', expires: Date.now() + 3600_000 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/resize/resize.php')) {
        phpUrls.push(new URL(url));
        return new Response(WEBP_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await resizeProxyApp.request(
      makeResizeRequest('w=300&enlarge='),
      undefined,
      BASE_ENV,
    );

    expect(res.status).toBe(200);
    expect(phpUrls).toHaveLength(1);
    expect(phpUrls[0].searchParams.has('enlarge')).toBe(false);
  });

  it('preserves HTTP 413 and X-Resize-Error: input-too-large on initial request without leaking internal headers', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = extractUrl(input);

      if (url === BASE_ENV.COOKIE_BRIDGE_URL) {
        return new Response(
          JSON.stringify({ cookie: 'valid-cookie', expires: Date.now() + 3600_000 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/resize/resize.php')) {
        return new Response('image dimensions exceed limit', {
          status: 413,
          headers: {
            'Content-Type': 'text/plain',
            'X-Resize-Error': 'input-too-large',
            'Set-Cookie': '__test=secret; Path=/',
            'X-Powered-By': 'PHP/8.3.0',
          },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV);

    expect(res.status).toBe(413);
    expect(res.headers.get('X-Resize-Error')).toBe('input-too-large');
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(res.headers.get('X-Powered-By')).toBeNull();
    const json = (await res.json()) as { error: string; detail: string };
    expect(json.error).toBe('php resize failed: 413');
    expect(json.detail).toContain('image dimensions exceed limit');
  });

  it('preserves HTTP 413 and X-Resize-Error: input-too-large on challenge-cookie retry path', async () => {
    let bridgeCalls = 0;
    let phpCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = extractUrl(input);

      if (url === BASE_ENV.COOKIE_BRIDGE_URL) {
        bridgeCalls += 1;
        return new Response(
          JSON.stringify({
            cookie: `cookie-${bridgeCalls}`,
            expires: Date.now() + 3600_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/resize/resize.php')) {
        phpCalls += 1;
        if (phpCalls === 1) {
          return new Response(CHALLENGE_HTML, {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        return new Response('image exceeds 24MP limit', {
          status: 413,
          headers: {
            'Content-Type': 'text/plain',
            'X-Resize-Error': 'input-too-large',
            'Set-Cookie': '__test=retry-secret; Path=/',
            'X-Powered-By': 'PHP/8.3.0',
          },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV);

    expect(phpCalls).toBe(2);
    expect(res.status).toBe(413);
    expect(res.headers.get('X-Resize-Error')).toBe('input-too-large');
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(res.headers.get('X-Powered-By')).toBeNull();
    const json = (await res.json()) as { error: string; detail: string };
    expect(json.error).toBe('php resize failed: 413');
    expect(json.detail).toContain('image exceeds 24MP limit');
  });

  it('preserves HTTP 413 without synthesizing X-Resize-Error when upstream omits it (initial and retry)', async () => {
    let bridgeCalls = 0;
    let phpCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = extractUrl(input);

      if (url === BASE_ENV.COOKIE_BRIDGE_URL) {
        bridgeCalls += 1;
        return new Response(
          JSON.stringify({
            cookie: `cookie-${bridgeCalls}`,
            expires: Date.now() + 3600_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/resize/resize.php')) {
        phpCalls += 1;
        if (phpCalls === 1) {
          return new Response('413 Request Entity Too Large (nginx)', {
            status: 413,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        if (phpCalls === 2) {
          return new Response(CHALLENGE_HTML, {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        return new Response('413 Request Entity Too Large (retry nginx)', {
          status: 413,
          headers: { 'Content-Type': 'text/html' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    // Initial path
    const initialRes = await resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV);
    expect(initialRes.status).toBe(413);
    expect(initialRes.headers.get('X-Resize-Error')).toBeNull();
    const initialJson = (await initialRes.json()) as { error: string };
    expect(initialJson.error).toBe('php resize failed: 413');

    // Retry path
    const retryRes = await resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV);
    expect(retryRes.status).toBe(413);
    expect(retryRes.headers.get('X-Resize-Error')).toBeNull();
    const retryJson = (await retryRes.json()) as { error: string };
    expect(retryJson.error).toBe('php resize failed: 413');
  });

  it('preserves X-Resize-Source and X-Resize-Target on 200 WebP without leaking internal headers (initial and retry)', async () => {
    let bridgeCalls = 0;
    let phpCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = extractUrl(input);

      if (url === BASE_ENV.COOKIE_BRIDGE_URL) {
        bridgeCalls += 1;
        return new Response(
          JSON.stringify({
            cookie: `cookie-${bridgeCalls}`,
            expires: Date.now() + 3600_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/resize/resize.php')) {
        phpCalls += 1;
        if (phpCalls === 1) {
          return new Response(WEBP_BYTES, {
            status: 200,
            headers: {
              'Content-Type': 'image/webp',
              'X-Resize-Source': '1200x900',
              'X-Resize-Target': '400x300',
              'Set-Cookie': '__test=leak1; Path=/',
              'X-Powered-By': 'PHP/8.3.0',
            },
          });
        }
        if (phpCalls === 2) {
          return new Response(CHALLENGE_HTML, {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        return new Response(WEBP_BYTES, {
          status: 200,
          headers: {
            'Content-Type': 'image/webp',
            'X-Resize-Source': '600x400',
            'X-Resize-Target': '1200x800',
            'Set-Cookie': '__test=leak2; Path=/',
            'X-Powered-By': 'PHP/8.3.0',
          },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    // Initial 200 WebP
    const initialRes = await resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV);
    expect(initialRes.status).toBe(200);
    expect(initialRes.headers.get('Content-Type')).toBe('image/webp');
    expect(initialRes.headers.get('Cache-Control')).toBe('no-store');
    expect(initialRes.headers.get('X-Resize-Source')).toBe('1200x900');
    expect(initialRes.headers.get('X-Resize-Target')).toBe('400x300');
    expect(initialRes.headers.get('Set-Cookie')).toBeNull();
    expect(initialRes.headers.get('X-Powered-By')).toBeNull();

    // Retry 200 WebP
    const retryRes = await resizeProxyApp.request(
      makeResizeRequest('w=1200&enlarge=1'),
      undefined,
      BASE_ENV,
    );
    expect(retryRes.status).toBe(200);
    expect(retryRes.headers.get('Content-Type')).toBe('image/webp');
    expect(retryRes.headers.get('Cache-Control')).toBe('no-store');
    expect(retryRes.headers.get('X-Resize-Source')).toBe('600x400');
    expect(retryRes.headers.get('X-Resize-Target')).toBe('1200x800');
    expect(retryRes.headers.get('Set-Cookie')).toBeNull();
    expect(retryRes.headers.get('X-Powered-By')).toBeNull();
  });

  it('sends identical upstream headers, X-Api-Key, and a fresh AbortSignal on retry, and returns 502 on repeated challenge HTML', async () => {
    let bridgeCalls = 0;
    const phpInits: Array<RequestInit | undefined> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = extractUrl(input);

      if (url === BASE_ENV.COOKIE_BRIDGE_URL) {
        bridgeCalls += 1;
        return new Response(
          JSON.stringify({
            cookie: `cookie-${bridgeCalls}`,
            expires: Date.now() + 3600_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/resize/resize.php')) {
        phpInits.push(init);
        return new Response(CHALLENGE_HTML, {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await resizeProxyApp.request(makeResizeRequest(), undefined, BASE_ENV);

    expect(res.status).toBe(502);
    const json = (await res.json()) as { error: string; detail: string };
    expect(json.error).toBe('cookie rejected (retry)');
    expect(json.detail).toContain('toNumbers');

    expect(phpInits).toHaveLength(2);
    const [firstInit, retryInit] = phpInits;
    expect(getHeader(firstInit, 'Content-Type')).toBe('application/octet-stream');
    expect(getHeader(retryInit, 'Content-Type')).toBe('application/octet-stream');
    expect(getHeader(firstInit, 'User-Agent')).toBe(getHeader(retryInit, 'User-Agent'));
    expect(getHeader(firstInit, 'Referer')).toBe('https://php.example.com/?i=2');
    expect(getHeader(retryInit, 'Referer')).toBe('https://php.example.com/?i=2');
    expect(getHeader(firstInit, 'Origin')).toBe('https://php.example.com');
    expect(getHeader(retryInit, 'Origin')).toBe('https://php.example.com');
    expect(getHeader(firstInit, 'X-Api-Key')).toBe(BASE_ENV.RESIZE_API_KEY);
    expect(getHeader(retryInit, 'X-Api-Key')).toBe(BASE_ENV.RESIZE_API_KEY);
    expect(getHeader(firstInit, 'Cookie')).toBe('__test=cookie-1; CONSENT=YES+');
    expect(getHeader(retryInit, 'Cookie')).toBe('__test=cookie-2; CONSENT=YES+');
    expect(firstInit?.signal).toBeDefined();
    expect(retryInit?.signal).toBeDefined();
    expect(retryInit?.signal).not.toBe(firstInit?.signal);
  });

  it('omits X-Api-Key header when RESIZE_API_KEY is unset in dev mode', async () => {
    const phpInits: Array<RequestInit | undefined> = [];
    const devEnv: Env = {
      ALLOW_UNAUTHENTICATED_DEV: 'true',
      RESIZE_PHP_BACKEND: 'https://php.example.com',
      COOKIE_BRIDGE_URL: 'https://bridge.example.com/cookie',
      COOKIE_BRIDGE_KEY: 'bridge-secret',
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = extractUrl(input);

      if (url === devEnv.COOKIE_BRIDGE_URL) {
        return new Response(
          JSON.stringify({ cookie: 'dev-cookie', expires: Date.now() + 3600_000 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/resize/resize.php')) {
        phpInits.push(init);
        return new Response(WEBP_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await resizeProxyApp.request(makeResizeRequest('w=300', null), undefined, devEnv);
    expect(res.status).toBe(200);
    expect(phpInits).toHaveLength(1);
    expect(getHeader(phpInits[0], 'X-Api-Key')).toBeNull();
  });

  it('forwards g (and gravity alias as g), dpr, and enlarge to resize.php on initial and retry requests', async () => {
    let bridgeCalls = 0;
    const phpUrls: URL[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = extractUrl(input);

      if (url === BASE_ENV.COOKIE_BRIDGE_URL) {
        bridgeCalls += 1;
        return new Response(
          JSON.stringify({
            cookie: `cookie-${bridgeCalls}`,
            expires: Date.now() + 3600_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/resize/resize.php')) {
        phpUrls.push(new URL(url));
        if (phpUrls.length === 1) {
          return new Response(CHALLENGE_HTML, {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        return new Response(WEBP_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await resizeProxyApp.request(
      makeResizeRequest('w=400&h=300&fit=cover&g=no&dpr=2&enlarge=1'),
      undefined,
      BASE_ENV,
    );

    expect(res.status).toBe(200);
    expect(phpUrls).toHaveLength(2);
    for (const phpUrl of phpUrls) {
      expect(phpUrl.searchParams.get('w')).toBe('400');
      expect(phpUrl.searchParams.get('h')).toBe('300');
      expect(phpUrl.searchParams.get('fit')).toBe('cover');
      expect(phpUrl.searchParams.get('g')).toBe('no');
      expect(phpUrl.searchParams.get('dpr')).toBe('2');
      expect(phpUrl.searchParams.get('enlarge')).toBe('1');
    }

    // Alias gravity=soea forwarded as g=soea; absent dpr omitted
    const resAlias = await resizeProxyApp.request(
      makeResizeRequest('w=300&h=300&fit=cover&gravity=soea'),
      undefined,
      BASE_ENV,
    );
    expect(resAlias.status).toBe(200);
    expect(phpUrls).toHaveLength(3);
    expect(phpUrls[2].searchParams.get('g')).toBe('soea');
    expect(phpUrls[2].searchParams.has('dpr')).toBe(false);
    expect(phpUrls[2].searchParams.has('enlarge')).toBe(false);
  });

  it('preserves full .php URL in RESIZE_PHP_BACKEND without appending /resize/resize.php', async () => {
    const phpUrls: string[] = [];
    const customEnv: Env = {
      ...BASE_ENV,
      RESIZE_PHP_BACKEND: 'https://php.example.com/custom/path/resize.php',
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = extractUrl(input);
      if (url === customEnv.COOKIE_BRIDGE_URL) {
        return new Response(
          JSON.stringify({ cookie: 'valid-cookie', expires: Date.now() + 3600_000 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://php.example.com/custom/path/resize.php')) {
        phpUrls.push(url);
        return new Response(WEBP_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await resizeProxyApp.request(makeResizeRequest('w=300'), undefined, customEnv);
    expect(res.status).toBe(200);
    expect(phpUrls).toHaveLength(1);
    expect(new URL(phpUrls[0]).pathname).toBe('/custom/path/resize.php');
  });

  it('forwards RESIZE_CHALLENGE_DOMAIN as ?domain= with X-Bridge-Key to COOKIE_BRIDGE_URL', async () => {
    let bridgeUrlSeen: string | null = null;
    let bridgeKeySeen: string | null = null;
    const domainEnv: Env = {
      ...BASE_ENV,
      RESIZE_CHALLENGE_DOMAIN: 'challenge.example.com',
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = extractUrl(input);
      if (url.startsWith(domainEnv.COOKIE_BRIDGE_URL!)) {
        bridgeUrlSeen = url;
        bridgeKeySeen = getHeader(init, 'X-Bridge-Key');
        return new Response(
          JSON.stringify({ cookie: 'domain-cookie', expires: Date.now() + 3600_000 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/resize/resize.php')) {
        return new Response(WEBP_BYTES, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await resizeProxyApp.request(makeResizeRequest('w=300'), undefined, domainEnv);
    expect(res.status).toBe(200);
    expect(bridgeUrlSeen).toBe('https://bridge.example.com/cookie?domain=challenge.example.com');
    expect(bridgeKeySeen).toBe('bridge-secret');
  });

  it('uses RESIZE_CHALLENGE_DOMAIN as challenge origin when COOKIE_BRIDGE_URL is unset', async () => {
    const requestedUrls: string[] = [];
    const localChallengeEnv: Env = {
      RESIZE_API_KEY: 'test-proxy-key',
      RESIZE_PHP_BACKEND: 'https://php.example.com',
      RESIZE_CHALLENGE_DOMAIN: 'challenge-only.example.com',
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = extractUrl(input);
      requestedUrls.push(url);
      if (url.startsWith('https://challenge-only.example.com/')) {
        // Return a non-challenge HTML so solveChallenge fails gracefully with a predictable error
        return new Response('<html>no challenge</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await resizeProxyApp.request(
      makeResizeRequest('w=300'),
      undefined,
      localChallengeEnv,
    );
    expect(res.status).toBe(502);
    expect(requestedUrls[0]).toBe('https://challenge-only.example.com/api/api.php');
  });
});
